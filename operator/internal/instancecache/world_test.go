/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// The world of a test: a remote that serves git over smart HTTP (git's own
// http-backend) and Git LFS, and counts each request that it gets; the cache
// on loopback; and a stand-in for a Custodian's `proxy`, which maps a Repo's
// path to its url, removes each Jr2-* header that the "Sandbox" sent, and
// sets the cache's headers, as ADR-0053 says `proxy` does. A "Sandbox" is a
// real git and git-lfs that clone through the stand-in.
//
// The cache serves no caller on its own pod's address (ownCaller), and the
// test's own git-lfs, as the cache's, is on 127.0.0.1. So the stand-in and
// each request of a test that goes to the cache directly connect from
// testCaller, which the world's cache permits (Options.LocalCallers).

var testCaller = netip.MustParseAddr("127.0.0.2")

// callerDialer connects from testCaller.
var callerDialer = &net.Dialer{LocalAddr: &net.TCPAddr{IP: net.IP(testCaller.AsSlice())}, Timeout: 10 * time.Second}

// rawCaller is an http transport that connects from testCaller.
var rawCaller = &http.Transport{DialContext: callerDialer.DialContext}

// callerClient is an http client that connects from testCaller and, as a
// Custodian does, gives each request a capability of the Repo that its
// Jr2-Repo-Url names, unless the request carries one (capability.go).
var callerClient = &http.Client{Transport: capabilityTransport{rawCaller}}

// testCapabilityKey signs the capabilities of the tests; the world's cache
// has its public half, and testNamespace as its namespace.
var testCapabilityKey = ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, ed25519.SeedSize))

const testNamespace = "jr2-test"

// testCapability is a capability of testNamespace for the identities.
func testCapability(identities ...string) string {
	c, err := SignCapability(testCapabilityKey, testNamespace, "pair-test", identities)
	if err != nil {
		panic(err)
	}
	return c
}

type capabilityTransport struct{ next http.RoundTripper }

func (c capabilityTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Header.Get(HeaderCapability) == "" {
		if repo, err := ParseRepo(r.Header.Get(HeaderRepo)); err == nil {
			r = r.Clone(r.Context())
			r.Header.Set(HeaderCapability, testCapability(repo.Identity))
		}
	}
	return c.next.RoundTrip(r)
}

type remote struct {
	t     *testing.T
	root  string // the folder of the remote's bare repositories
	srv   *httptest.Server
	mu    sync.Mutex
	paths []string
	lfs   map[string][]byte // oid → content, the remote's LFS store
	down  bool
	// auths are the Authorization headers that the remote got, "" for a
	// request with none.
	auths []string
	// want, when not "", is the Authorization header that the remote
	// requires; a request with another gets 401.
	want string
	// redirect, when not "", sends each request to this url with a 302.
	redirect string
}

func newRemote(t *testing.T) *remote { return startRemote(t, false) }

// newTLSRemote is a remote on https, with httptest's certificate, which
// SSL_CERT_FILE makes the cache's git and git-lfs trust.
func newTLSRemote(t *testing.T) *remote { return startRemote(t, true) }

func startRemote(t *testing.T, useTLS bool) *remote {
	t.Helper()
	rm := &remote{t: t, root: t.TempDir(), lfs: map[string][]byte{}}
	gitPath, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git is not on PATH")
	}
	backend := &cgi.Handler{
		Path: gitPath,
		Args: []string{"http-backend"},
		Env: []string{"GIT_PROJECT_ROOT=" + rm.root, "GIT_HTTP_EXPORT_ALL=1", "GIT_CONFIG_NOSYSTEM=1",
			"GIT_CONFIG_GLOBAL=" + os.DevNull},
		// GIT_PROTOCOL rides an http header, which cgi passes as HTTP_GIT_PROTOCOL.
		InheritEnv: []string{"PATH"},
	}
	rm.srv = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rm.mu.Lock()
		rm.paths = append(rm.paths, r.Method+" "+r.URL.Path)
		rm.auths = append(rm.auths, r.Header.Get("Authorization"))
		down, want, redirect := rm.down, rm.want, rm.redirect
		rm.mu.Unlock()
		if down {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		if want != "" && r.Header.Get("Authorization") != want {
			w.Header().Set("WWW-Authenticate", `Basic realm="remote"`)
			if strings.Contains(r.URL.Path, "/info/lfs/") {
				w.Header().Set("Lfs-Authenticate", `Basic realm="remote"`)
			}
			http.Error(w, "credentials", http.StatusUnauthorized)
			return
		}
		if redirect != "" {
			http.Redirect(w, r, redirect+r.URL.RequestURI(), http.StatusFound)
			return
		}
		if strings.Contains(r.URL.Path, "/info/lfs/") {
			rm.serveLFS(w, r)
			return
		}
		if p := r.Header.Get("Git-Protocol"); p != "" {
			r.Header.Set("Git-Protocol", p)
		}
		backend.ServeHTTP(w, r)
	}))
	if useTLS {
		rm.srv.StartTLS()
		ca := filepath.Join(t.TempDir(), "ca.pem")
		block := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: rm.srv.Certificate().Raw})
		if err := os.WriteFile(ca, block, 0o644); err != nil {
			t.Fatal(err)
		}
		t.Setenv("SSL_CERT_FILE", ca)
	} else {
		rm.srv.Start()
	}
	t.Cleanup(rm.srv.Close)
	return rm
}

// authorizations are the Authorization headers that the remote got.
func (rm *remote) authorizations() []string {
	rm.mu.Lock()
	defer rm.mu.Unlock()
	return append([]string(nil), rm.auths...)
}

func (rm *remote) serveLFS(w http.ResponseWriter, r *http.Request) {
	if strings.HasSuffix(r.URL.Path, "/objects/batch") {
		var req lfsBatchRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		ans := lfsBatchAnswer{Transfer: "basic"}
		for _, o := range req.Objects {
			rm.mu.Lock()
			_, ok := rm.lfs[o.OID]
			rm.mu.Unlock()
			a := lfsAnswerObject{OID: o.OID, Size: o.Size}
			if ok {
				a.Actions = map[string]lfsAction{"download": {Href: rm.srv.URL + "/lfs-store/info/lfs/" + o.OID}}
			} else {
				a.Error = &lfsError{Code: 404, Message: "no such object"}
			}
			ans.Objects = append(ans.Objects, a)
		}
		w.Header().Set("Content-Type", lfsMediaType)
		_ = json.NewEncoder(w).Encode(ans)
		return
	}
	oid := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
	rm.mu.Lock()
	content, ok := rm.lfs[oid]
	rm.mu.Unlock()
	if !ok {
		http.NotFound(w, r)
		return
	}
	_, _ = w.Write(content)
}

// count is the number of requests whose "METHOD path" holds part.
func (rm *remote) count(part string) int {
	rm.mu.Lock()
	defer rm.mu.Unlock()
	n := 0
	for _, p := range rm.paths {
		if strings.Contains(p, part) {
			n++
		}
	}
	return n
}

func (rm *remote) total() int {
	rm.mu.Lock()
	defer rm.mu.Unlock()
	return len(rm.paths)
}

func (rm *remote) setDown(down bool) {
	rm.mu.Lock()
	rm.down = down
	rm.mu.Unlock()
}

// url is the remote url of a repository of the remote.
func (rm *remote) url(name string) string { return rm.srv.URL + "/" + name + ".git" }

// repo makes a bare repository on the remote, and gives a work clone of it
// with which the test commits and pushes.
func (rm *remote) repo(name string) (work string) {
	t := rm.t
	t.Helper()
	bare := filepath.Join(rm.root, name+".git")
	run(t, "", "init", "-q", "--bare", "-b", "main", bare)
	run(t, bare, "config", "http.receivepack", "false")
	work = filepath.Join(t.TempDir(), "work")
	run(t, "", "init", "-q", "-b", "main", work)
	run(t, work, "remote", "add", "origin", bare)
	return work
}

// putLFS stores content in the remote's LFS store and gives the pointer
// text and the oid.
func (rm *remote) putLFS(content []byte) (pointer, oid string) {
	sum := sha256.Sum256(content)
	oid = hex.EncodeToString(sum[:])
	rm.mu.Lock()
	rm.lfs[oid] = content
	rm.mu.Unlock()
	return fmt.Sprintf("%s\noid sha256:%s\nsize %d\n", lfsPointerVersion, oid, len(content)), oid
}

// world is the cache with its stand-in proxy and one remote.
type world struct {
	t      *testing.T
	remote *remote
	cache  *Server
	srv    *httptest.Server // the cache
	proxy  *httptest.Server // the stand-in for `proxy`
	mu     sync.Mutex
	repos  map[string]string // request path prefix → Repo url
	bases  map[string]string
	// ports are the loopback ports that the cache's dial guard permits: the
	// test's own servers, and no other.
	ports map[string]bool
	// answers are the cache's answers that the stand-in carried, in order.
	answers []answer
}

// answer is one answer of the cache, as the stand-in for `proxy` got it.
type answer struct {
	// what is "METHOD path" and, for a git-upload-pack request, its v2
	// command: "POST /org/app.git/git-upload-pack ls-refs".
	what   string
	status int
	header http.Header
}

// answersSince are the answers after the first n.
func (w *world) answersSince(n int) []answer {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]answer(nil), w.answers[n:]...)
}

func (w *world) answerCount() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.answers)
}

// v2Command is the command of a v2 upload-pack request body, gzip or not.
func v2Command(body []byte, encoding string) string {
	if encoding == "gzip" {
		zr, err := gzip.NewReader(bytes.NewReader(body))
		if err != nil {
			return ""
		}
		body, _ = io.ReadAll(io.LimitReader(zr, 1<<20))
	}
	if len(body) < 4 {
		return ""
	}
	n, err := strconv.ParseUint(string(body[:4]), 16, 16)
	if err != nil || n < 4 || int(n) > len(body) {
		return ""
	}
	return strings.TrimSuffix(strings.TrimPrefix(string(body[4:n]), "command="), "\n")
}

// allow makes the cache's dial guard permit the loopback port of a test
// server of the world.
func (w *world) allow(serverURL string) {
	u, err := url.Parse(serverURL)
	if err != nil {
		w.t.Fatal(err)
	}
	w.mu.Lock()
	w.ports[u.Port()] = true
	w.mu.Unlock()
}

func newWorld(t *testing.T, change ...func(*Options)) *world {
	t.Helper()
	isolate(t)
	return newWorldOn(t, newRemote(t), change...)
}

// newWorldOn is the world with a remote that the test made.
func newWorldOn(t *testing.T, rm *remote, change ...func(*Options)) *world {
	t.Helper()
	isolate(t)
	w := &world{t: t, remote: rm, repos: map[string]string{}, bases: map[string]string{},
		ports: map[string]bool{}}
	w.allow(w.remote.srv.URL)
	o := Options{
		CacheDir:     t.TempDir(),
		ScratchDir:   t.TempDir(),
		SecretsDir:   t.TempDir(),
		Limits:       DefaultLimits(),
		LocalCallers: func(ip netip.Addr) bool { return ip == testCaller },
		AllowLoopback: func(port string) bool {
			w.mu.Lock()
			defer w.mu.Unlock()
			return w.ports[port]
		},
		Config: Config{Credentials: []CredentialEntry{{Match: "*"}}},
		Logf:   t.Logf,
	}
	o.LFSHref = func(repo Repo, oid string) string {
		return w.proxy.URL + repo.httpsPath() + ".git/info/lfs/objects/" + oid
	}
	for _, c := range change {
		c(&o)
	}
	if o.Config.Namespace == "" {
		// A test that states a namespace states the key too, or none.
		o.Config.Namespace = testNamespace
		o.Config.CapabilityKey = base64.StdEncoding.EncodeToString(testCapabilityKey.Public().(ed25519.PublicKey))
	}
	s, err := NewServer(o)
	if err != nil {
		t.Fatal(err)
	}
	w.cache = s
	ln, err := s.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	w.srv = &httptest.Server{Listener: ln, Config: s.HTTPServer()}
	w.srv.Start()
	target, _ := url.Parse(w.srv.URL)
	w.proxy = httptest.NewServer(&httputil.ReverseProxy{Transport: callerClient.Transport, Rewrite: func(pr *httputil.ProxyRequest) {
		pr.SetURL(target)
		what := pr.In.Method + " " + pr.In.URL.Path
		if strings.HasSuffix(pr.In.URL.Path, "/git-upload-pack") && pr.Out.Body != nil {
			body, _ := io.ReadAll(pr.Out.Body)
			pr.Out.Body = io.NopCloser(bytes.NewReader(body))
			what += " " + v2Command(body, pr.In.Header.Get("Content-Encoding"))
		}
		pr.Out.Header.Set("Jr2-Test-What", what)
		for k := range pr.In.Header {
			if strings.HasPrefix(strings.ToLower(k), "jr2-") {
				pr.Out.Header.Del(k)
			}
		}
		w.mu.Lock()
		defer w.mu.Unlock()
		for prefix, u := range w.repos {
			if strings.HasPrefix(pr.In.URL.Path, prefix+".git/") || strings.HasPrefix(pr.In.URL.Path, prefix+"/") {
				pr.Out.Header.Set(HeaderRepo, u)
				if b := w.bases[prefix]; b != "" {
					pr.Out.Header.Set(HeaderBase, b)
				}
			}
		}
	}, ModifyResponse: func(res *http.Response) error {
		// The stand-in records the cache's headers and removes them, as
		// `proxy` does before it answers its Sandbox.
		w.mu.Lock()
		w.answers = append(w.answers, answer{what: res.Request.Header.Get("Jr2-Test-What"), status: res.StatusCode,
			header: res.Header.Clone()})
		w.mu.Unlock()
		for k := range res.Header {
			if strings.HasPrefix(strings.ToLower(k), "jr2-") {
				res.Header.Del(k)
			}
		}
		return nil
	}})
	t.Cleanup(func() {
		w.proxy.Close()
		w.srv.Close()
		s.Close()
	})
	return w
}

// route makes the stand-in proxy send the paths of a remote repository to
// the cache, and gives the url that a "Sandbox" clones.
func (w *world) route(name string) string {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.repos["/"+name] = w.remote.url(name)
	return w.proxy.URL + "/" + name + ".git"
}

func (w *world) repoOf(name string) Repo {
	r, err := ParseRepo(w.remote.url(name))
	if err != nil {
		w.t.Fatal(err)
	}
	return r
}

// isolate keeps the developer's git config and any proxy out of the test.
func isolate(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not on PATH")
	}
	home := t.TempDir()
	global := filepath.Join(home, "gitconfig")
	if err := os.WriteFile(global, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_CONFIG_GLOBAL", global)
	for _, k := range []string{"HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"} {
		t.Setenv(k, "")
	}
	t.Setenv("NO_PROXY", "*")
	t.Setenv("no_proxy", "*")
}

func requireLFS(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("git-lfs"); err != nil {
		t.Skip("git-lfs is not on PATH")
	}
}

// run runs git for the test and fails it on an error.
func run(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := tryGit(dir, args...)
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(out)
}

func tryGit(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", append([]string{"-c", "protocol.version=2"}, args...)...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t",
		"GIT_COMMITTER_EMAIL=t@t", "GIT_TERMINAL_PROMPT=0")
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func write(t *testing.T, path string, content []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, content, 0o644); err != nil {
		t.Fatal(err)
	}
}

func randomBytes(t *testing.T, n int) []byte {
	t.Helper()
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return b
}

// post sends a request to the cache through the stand-in proxy.
func (w *world) post(path, contentType string, body []byte, header map[string]string) (int, string) {
	w.t.Helper()
	req, err := http.NewRequest(http.MethodPost, w.proxy.URL+path, bytes.NewReader(body))
	if err != nil {
		w.t.Fatal(err)
	}
	req.Header.Set("Content-Type", contentType)
	for k, v := range header {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		w.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

// direct sends a request to the cache with no stand-in proxy.
func (w *world) direct(method, path string, header map[string]string, body []byte) (int, string) {
	w.t.Helper()
	req, err := http.NewRequest(method, w.srv.URL+path, bytes.NewReader(body))
	if err != nil {
		w.t.Fatal(err)
	}
	for k, v := range header {
		req.Header.Set(k, v)
	}
	res, err := callerClient.Do(req)
	if err != nil {
		w.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

// v2 frames a v2 request: the command, the capabilities, a delimiter, the
// arguments and a flush.
func v2(command string, caps []string, args ...string) []byte {
	var b strings.Builder
	b.Write(pktLine("command=" + command + "\n"))
	for _, c := range caps {
		b.Write(pktLine(c + "\n"))
	}
	b.WriteString("0001")
	for _, a := range args {
		b.Write(pktLine(a + "\n"))
	}
	b.WriteString("0000")
	return []byte(b.String())
}

var gitV2 = map[string]string{"Git-Protocol": "version=2"}

// eventually waits for cond, at most 10 seconds.
func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("%s did not happen within 10 seconds", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

var _ = net.Dial

func newGzip(w io.Writer) *gzip.Writer { return gzip.NewWriter(w) }
