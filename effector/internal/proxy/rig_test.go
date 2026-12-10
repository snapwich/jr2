package proxy

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// The rig: a `proxy` on loopback, with upstreams on loopback under a CA of the test's own. The
// dial guard exempts 127.0.0.1 alone (its test seam), so 127.0.0.2 and up are loopback that it
// refuses. Each name of an upstream resolves through the Lookup seam.

// lockedBuf is the log of the rig.
type lockedBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// seen is one request that an upstream got.
type seen struct {
	Method string
	Host   string
	Path   string
	URI    string // the request target as the upstream got it, its encoding kept
	Query  string
	Header http.Header
	Proto  string
	Remote string // the address of the connection that carried it: which pooled connection `proxy` used
}

type upstream struct {
	mu   sync.Mutex
	reqs []seen
	// hooks by path
	sse    chan struct{} // each receive lets the SSE handler write its next event
	gone   chan struct{} // closed when the abort handler sees its client go
	tlsL   net.Listener
	httpL  net.Listener
	rawL   net.Listener
	badL   net.Listener // a server whose certificate the test CA did not sign
	tls10L net.Listener // a server that speaks TLS 1.0 alone
	closeL net.Listener // a server that closes after it reads the request
}

func (u *upstream) got() []seen {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]seen(nil), u.reqs...)
}

func (u *upstream) last(t *testing.T) seen {
	t.Helper()
	r := u.got()
	if len(r) == 0 {
		t.Fatal("the upstream got no request")
	}
	return r[len(r)-1]
}

func (u *upstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	u.mu.Lock()
	u.reqs = append(u.reqs, seen{Method: r.Method, Host: r.Host, Path: r.URL.Path, URI: r.RequestURI, Query: r.URL.RawQuery, Header: r.Header.Clone(), Proto: r.Proto, Remote: r.RemoteAddr})
	u.mu.Unlock()
	switch r.URL.Path {
	case "/sse":
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		for i := range 3 {
			<-u.sse
			_, _ = fmt.Fprintf(w, "data: %d\n\n", i)
			w.(http.Flusher).Flush()
		}
		return
	case "/abort":
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
		for i := 0; ; i++ {
			if _, err := fmt.Fprintf(w, "data: %d\n\n", i); err != nil {
				break
			}
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
				close(u.gone)
				return
			case <-time.After(20 * time.Millisecond):
			}
		}
		close(u.gone)
		return
	case "/redirect":
		w.Header().Set("Location", "https://elsewhere.test/")
		w.WriteHeader(302)
		return
	case "/altsvc":
		w.Header().Set("Alt-Svc", `h3=":443"`)
	}
	_, _ = io.WriteString(w, "ok")
}

// testCA is the CA of the upstreams.
type testCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
	pem  []byte
}

func newTestCA(t *testing.T) *testCA {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "upstream CA"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := x509.ParseCertificate(der)
	return &testCA{cert: c, key: key, pem: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})}
}

func (ca *testCA) leaf(t *testing.T, names ...string) tls.Certificate {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: names[0]}, DNSNames: names,
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

var upstreamNames = []string{"api.test", "git.test", "paths.test", "model.test", "open.test", "bound-open.test", "tunnel.test", "x.wild.test", "deep.x.wild.test", "plain.test", "untrusted.test", "old.test", "closer.test", "nobody.test", "tls2222.test", "meta.wild.test", "lan.wild.test"}

type rig struct {
	t        *testing.T
	srv      *Server
	up       *upstream
	ca       *testCA
	log      *lockedBuf
	dir      string
	sandbox  *x509.CertPool // trusts the Sandbox's CA and the upstream CA
	lookups  int
	lookupMu sync.Mutex
}

func serveTLS(t *testing.T, h http.Handler, cfg *tls.Config) net.Listener {
	l, err := tls.Listen("tcp", "127.0.0.1:0", cfg)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h, ErrorLog: log.New(io.Discard, "", 0)}
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { _ = srv.Close() })
	return l
}

func port(l net.Listener) int { return l.Addr().(*net.TCPAddr).Port }

// baseConfig is the rig's config; mutate changes it before the start.
func (r *rig) baseConfig() map[string]any {
	file := func(name, v string) string {
		p := filepath.Join(r.dir, name)
		if err := os.WriteFile(p, []byte(v), 0o600); err != nil {
			r.t.Fatal(err)
		}
		return p
	}
	rootsFile := file("roots.pem", string(r.ca.pem))
	return map[string]any{
		"address": "10.96.4.17",
		"listen": map[string]any{
			"dns": "127.0.0.1:0", "http": "127.0.0.1:0", "tls": "127.0.0.1:0", "keys": "127.0.0.1:0",
			"health": "127.0.0.1:0", "harness": "127.0.0.1:0", "ports": map[string]string{"2222": "127.0.0.1:0"},
		},
		"egress": []map[string]any{
			{"host": "tunnel.test"},
			{"host": "plain.test"},
			{"host": "*.wild.test"},
			{"host": "model.test"},
			{"host": "open.test", "intercept": true},
			{"host": "bound-open.test"},
			{"host": "raw.test", "port": 2222, "raw": true},
			{"host": "tls2222.test", "port": 2222},
			{"host": "closer.test", "intercept": true},
			{"host": "nobody.test", "intercept": true},
			{"host": "untrusted.test", "intercept": true},
			{"host": "old.test", "intercept": true},
		},
		"secrets": []map[string]any{
			{"name": "API_KEY", "file": file("API_KEY", "sk-real-1\n"), "hosts": []string{"api.test"}, "sandbox": true},
			{"name": "API_KEY2", "file": file("API_KEY2", "sk-real-2\r\n"), "hosts": []string{"api.test"}, "headers": []string{"x-api-key"}, "sandbox": true},
			{"name": "GIT_TOKEN", "file": file("GIT_TOKEN", "ghp-real"), "hosts": []string{"git.test"}, "headers": []string{"authorization"}, "basic": true, "sandbox": true},
			{"name": "PATH_KEY", "file": file("PATH_KEY", "pk-real"), "hosts": []string{"paths.test"}, "paths": []string{"/allowed/"}, "sandbox": true},
			{"name": "BOUND_OPEN", "file": file("BOUND_OPEN", "bo-real"), "hosts": []string{"bound-open.test"}, "sandbox": true},
			{"name": "MODEL_KEY", "file": file("MODEL_KEY", "mk-real"), "hosts": []string{"model.test"}},
			{"name": "BAD_KEY", "file": filepath.Join(r.dir, "missing"), "hosts": []string{"api.test"}, "headers": []string{"x-bad-key"}, "sandbox": true},
		},
		"targets": []map[string]any{
			{"id": "model", "url": "https://model.test/v1", "secrets": []string{"MODEL_KEY"}},
			{"id": "local", "url": "http://plain.test:80/base"},
		},
		"roots":        rootsFile,
		"clusterCidrs": []string{"203.0.113.0/24"},
	}
}

func newRig(t *testing.T, mutate func(cfg map[string]any, o *Options)) *rig {
	t.Helper()
	r := &rig{t: t, up: &upstream{sse: make(chan struct{}), gone: make(chan struct{})}, ca: newTestCA(t), log: &lockedBuf{}, dir: t.TempDir()}
	cfgMap := r.baseConfig()
	leaf := r.ca.leaf(t, upstreamNames...)
	r.up.tlsL = serveTLS(t, r.up, &tls.Config{Certificates: []tls.Certificate{leaf}, NextProtos: []string{"h2", "http/1.1"}})
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	hs := &http.Server{Handler: r.up}
	go func() { _ = hs.Serve(hl) }()
	t.Cleanup(func() { _ = hs.Close() })
	r.up.httpL = hl
	// A raw host that speaks first, then echoes.
	rl, _ := net.Listen("tcp", "127.0.0.1:0")
	go func() {
		for {
			c, err := rl.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = c.Close() }()
				_, _ = io.WriteString(c, "SSH-2.0-raw\r\n")
				_, _ = io.Copy(c, c)
			}()
		}
	}()
	t.Cleanup(func() { _ = rl.Close() })
	r.up.rawL = rl
	other := newTestCA(t)
	r.up.badL = serveTLS(t, r.up, &tls.Config{Certificates: []tls.Certificate{other.leaf(t, "untrusted.test")}})
	r.up.tls10L = serveTLS(t, r.up, &tls.Config{Certificates: []tls.Certificate{leaf}, MaxVersion: tls.VersionTLS10, MinVersion: tls.VersionTLS10})
	cl, _ := net.Listen("tcp", "127.0.0.1:0")
	go func() {
		for {
			c, err := cl.Accept()
			if err != nil {
				return
			}
			go func() {
				tc := tls.Server(c, &tls.Config{Certificates: []tls.Certificate{leaf}})
				buf := make([]byte, 4096)
				_, _ = tc.Read(buf)
				_ = c.Close()
			}()
		}
	}()
	t.Cleanup(func() { _ = cl.Close() })
	r.up.closeL = cl
	closed, _ := net.Listen("tcp", "127.0.0.1:0")
	closedPort := port(closed)
	_ = closed.Close()

	o := Options{
		Stdout:       r.log,
		KeyDir:       t.TempDir(),
		HelloTimeout: 2 * time.Second,
		RawWait:      300 * time.Millisecond,
		GuardExempt:  []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
		Lookup: func(_ context.Context, host string) ([]netip.Addr, error) {
			r.lookupMu.Lock()
			r.lookups++
			r.lookupMu.Unlock()
			switch host {
			case "meta.wild.test":
				return []netip.Addr{netip.MustParseAddr("169.254.169.254")}, nil
			case "lan.wild.test":
				return []netip.Addr{netip.MustParseAddr("10.0.0.1")}, nil
			case "cluster.wild.test":
				return []netip.Addr{netip.MustParseAddr("203.0.113.5")}, nil
			case "loop.wild.test":
				return []netip.Addr{netip.MustParseAddr("127.0.0.2")}, nil
			}
			return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
		},
		UpstreamPort: func(host string, p int) int {
			switch {
			case host == "raw.test":
				return port(r.up.rawL)
			case host == "untrusted.test":
				return port(r.up.badL)
			case host == "old.test":
				return port(r.up.tls10L)
			case host == "closer.test":
				return port(r.up.closeL)
			case host == "nobody.test":
				return closedPort
			case p == 80:
				return port(r.up.httpL)
			}
			return port(r.up.tlsL)
		},
	}
	if mutate != nil {
		mutate(cfgMap, &o)
	}
	// "_runRepos" is not a field of the config: it is the content of repos.json (repos_test.go).
	runRepos, hasRun := cfgMap["_runRepos"]
	delete(cfgMap, "_runRepos")
	data, _ := json.Marshal(cfgMap)
	rules, err := Parse(data)
	if err != nil {
		t.Fatalf("config: %v", err)
	}
	if hasRun {
		b, _ := json.Marshal(runRepos)
		if err := rules.AddRunRepos(b, rules.skipped); err != nil {
			t.Fatalf("repos.json: %v", err)
		}
	}
	srv, err := New(rules, o)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(srv.Close)
	r.srv = srv
	r.sandbox = x509.NewCertPool()
	r.sandbox.AppendCertsFromPEM(srv.CA().CertPEM)
	r.sandbox.AppendCertsFromPEM(r.ca.pem)
	return r
}

// client is a client in the Sandbox: the Fence brings each connection to `proxy`, so it dials the
// port of `proxy` that the URL's port names, whatever the name.
func (r *rig) client(h2 bool) *http.Client {
	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) {
			_, p, _ := net.SplitHostPort(addr)
			var to string
			switch p {
			case "443":
				to = r.srv.Addr("tls")
			case "80":
				to = r.srv.Addr("http")
			default:
				to = r.srv.Addr("port:" + p)
			}
			return (&net.Dialer{}).DialContext(ctx, "tcp", to)
		},
		TLSClientConfig:   &tls.Config{RootCAs: r.sandbox},
		ForceAttemptHTTP2: h2,
		DisableKeepAlives: false,
	}
	if !h2 {
		tr.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
	}
	r.t.Cleanup(tr.CloseIdleConnections)
	return &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Timeout: 10 * time.Second}
}

func (r *rig) do(c *http.Client, method, url string, hdr map[string]string) (int, string, http.Header) {
	r.t.Helper()
	req, _ := http.NewRequest(method, url, nil)
	for k, v := range hdr {
		if strings.EqualFold(k, "host") {
			req.Host = v
			continue
		}
		req.Header.Set(k, v)
	}
	res, err := c.Do(req)
	if err != nil {
		r.t.Fatalf("%s %s: %v", method, url, err)
	}
	defer func() { _ = res.Body.Close() }()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b), res.Header
}

// raw sends bytes to a port of `proxy` and gives what comes back before the close (bounded).
func (r *rig) raw(addr string, send []byte, wait time.Duration) string {
	c, err := net.Dial("tcp", addr)
	if err != nil {
		r.t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if send != nil {
		_, _ = c.Write(send)
	}
	_ = c.SetReadDeadline(time.Now().Add(wait))
	b, _ := io.ReadAll(c)
	return string(b)
}

func (r *rig) logHas(t *testing.T, parts ...string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		for line := range strings.SplitSeq(r.log.String(), "\n") {
			all := true
			for _, p := range parts {
				if !strings.Contains(line, p) {
					all = false
					break
				}
			}
			if all {
				return
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("no log line holds %q; the log:\n%s", parts, r.log.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func itoa(n int) string { return strconv.Itoa(n) }
