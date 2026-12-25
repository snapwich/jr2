package proxy

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// ---- 1. The config ----

func TestConfigRefusesEachWrongConfigWithOneLine(t *testing.T) {
	cases := map[string]string{
		`{"address":"10.0.0.1","egress":[{"host":"1.2.3.4"}]}`:                                                                                         "an address is never an entry",
		`{"address":"10.0.0.1","egress":[{"host":"[::1]"}]}`:                                                                                           "an address is never an entry",
		`{"address":"10.0.0.1","egress":[{"host":"a.test","port":22,"raw":true},{"host":"b.test","port":22,"raw":true}]}`:                              "two hosts that speak neither",
		`{"address":"10.0.0.1","egress":[{"host":"*.a.test","intercept":true}]}`:                                                                       "intercept and raw take an exact name",
		`{"address":"10.0.0.1","egress":[{"host":"a.test","port":80,"raw":true}]}`:                                                                     "port 80 carries HTTP alone",
		`{"address":"10.0.0.1","egress":[{"host":"a.test","port":8443}]}`:                                                                              "a port of the Custodian itself",
		`{"address":"10.0.0.1","egress":[{"host":"A.test"}]}`:                                                                                          "not a lowercase host name",
		`{"address":"10.0.0.1","bogus":1}`:                                                                                                             "unknown field",
		`{"address":"nope"}`:                                                                                                                           "is not an address",
		`{"address":"10.0.0.1","secrets":[{"name":"K","file":"/x","hosts":["a.test"],"headers":["host"]}]}`:                                            "may carry a credential",
		`{"address":"10.0.0.1","secrets":[{"name":"K","file":"/x","hosts":["a.test"],"paths":["/a/../b"]}]}`:                                           "must start with /",
		`{"address":"10.0.0.1","secrets":[{"name":"K","file":"/x","hosts":["1.2.3.4"]}]}`:                                                              "not an exact lowercase name",
		`{"address":"10.0.0.1","secrets":[{"name":"K","file":"/x","hosts":["a.test"]}],"targets":[{"id":"m","url":"http://a.test","secrets":["K"]}]}`:  "plain-HTTP url carries no secret",
		`{"address":"10.0.0.1","secrets":[{"name":"K","file":"/x","hosts":["a.test"]}],"targets":[{"id":"m","url":"https://b.test","secrets":["K"]}]}`: "is not bound to b.test",
		`{"address":"10.0.0.1","listen":{"health":"0.0.0.0:9081"}}`:                                                                                    "must be a loopback address",
		`{"role":"instance","address":"10.0.0.1"}`:                                                                                                     "the Instance Custodian has no Sandbox",
		`{"address":"10.0.0.1","clusterCidrs":["x"]}`:                                                                                                  "is not a CIDR",
	}
	for cfg, want := range cases {
		_, err := Parse([]byte(cfg))
		if err == nil {
			t.Errorf("%s: no error, want %q", cfg, want)
			continue
		}
		if !strings.Contains(err.Error(), want) || strings.Contains(err.Error(), "\n") {
			t.Errorf("%s: %q, want one line with %q", cfg, err, want)
		}
	}
	if _, err := Parse([]byte(`{"address":"10.0.0.1","egress":[{"host":"a.test"},{"host":"*.b.test"},{"host":"*"}]}`)); err != nil {
		t.Errorf("a good config: %v", err)
	}
}

// ---- 2. The resolver ----

func query(name string, qtype uint16) []byte {
	q := []byte{0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0}
	for l := range strings.SplitSeq(name, ".") {
		q = append(q, byte(len(l)))
		q = append(q, l...)
	}
	q = append(q, 0, byte(qtype>>8), byte(qtype), 0, 1)
	return q
}

func udpAsk(t *testing.T, addr string, q []byte) []byte {
	t.Helper()
	c, err := net.Dial("udp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	_, _ = c.Write(q)
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 1500)
	n, err := c.Read(buf)
	if err != nil {
		return nil
	}
	return buf[:n]
}

func rcode(a []byte) int { return int(a[3] & 0xf) }
func ancount(a []byte) int {
	return int(binary.BigEndian.Uint16(a[6:8]))
}

func TestResolverAnswersByTheList(t *testing.T) {
	r := newRig(t, nil)
	addr := r.srv.Addr("dns")
	for _, name := range []string{"tunnel.test", "TUNNEL.test", "api.test", "open.test", "x.wild.test", "deep.x.wild.test", "raw.test", "model.test"} {
		a := udpAsk(t, addr, query(name, typeA))
		if a == nil || rcode(a) != 0 || ancount(a) != 1 {
			t.Fatalf("%s: answer %v", name, a)
		}
		if got := a[len(a)-4:]; string(got) != string([]byte{10, 96, 4, 17}) {
			t.Fatalf("%s: address %v", name, got)
		}
		if a[0] != 0x12 || a[1] != 0x34 {
			t.Fatalf("%s: the ID is not the query's", name)
		}
		// One address of one family: AAAA is empty at once.
		a6 := udpAsk(t, addr, query(name, typeAAAA))
		if rcode(a6) != 0 || ancount(a6) != 0 {
			t.Fatalf("%s AAAA: rcode %d, %d answers", name, rcode(a6), ancount(a6))
		}
	}
	for _, name := range []string{"evil.test", "wild.test", "localhost", "127.0.0.1", "github.com"} {
		a := udpAsk(t, addr, query(name, typeA))
		if rcode(a) != rcodeNXDom {
			t.Fatalf("%s: rcode %d, want NXDOMAIN", name, rcode(a))
		}
	}
	// TCP, two queries on one connection.
	c, err := net.Dial("tcp", r.srv.Addr("dns-tcp"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	for _, name := range []string{"tunnel.test", "evil.test"} {
		q := query(name, typeA)
		_, _ = c.Write(append([]byte{byte(len(q) >> 8), byte(len(q))}, q...))
		var l [2]byte
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, err := io.ReadFull(c, l[:]); err != nil {
			t.Fatal(err)
		}
		a := make([]byte, binary.BigEndian.Uint16(l[:]))
		_, _ = io.ReadFull(c, a)
		want := 0
		if name == "evil.test" {
			want = rcodeNXDom
		}
		if rcode(a) != want {
			t.Fatalf("tcp %s: rcode %d", name, rcode(a))
		}
	}
	r.logHas(t, "jr2.custodian action=refuse via=dns name=evil.test type=1 reason=not-listed")
	if r.lookups != 0 {
		t.Fatalf("the resolver asked %d lookups; it asks no server", r.lookups)
	}
	// A name with bytes that are no host name is quoted and escaped by the log form (ADR-0087), so
	// it cannot add a pair or a line.
	q := query("a b\"=\n", typeA)
	if a := udpAsk(t, addr, q); rcode(a) != rcodeNXDom {
		t.Fatalf("a b: rcode %d", rcode(a))
	}
	r.logHas(t, `jr2.custodian action=refuse via=dns name="a b\"=\n" type=1 reason=not-listed`)
	// A wildcard of `*` never answers an address in any spelling.
	r2 := newRig(t, func(cfg map[string]any, _ *Options) {
		cfg["egress"] = []map[string]any{{"host": "*"}, {"host": "api.test"}}
		delete(cfg["listen"].(map[string]any), "ports")
	})
	for _, name := range []string{"127.1", "2130706433", "0x7f.1", "localhost", "a.localhost", "169.254.169.254"} {
		if a := udpAsk(t, r2.srv.Addr("dns"), query(name, typeA)); rcode(a) != rcodeNXDom {
			t.Fatalf("`*` answered %s", name)
		}
	}
	if a := udpAsk(t, r2.srv.Addr("dns"), query("anything.example", typeA)); ancount(a) != 1 {
		t.Fatal("`*` did not answer a name")
	}
}

func TestResolverSurvivesHostileQueries(t *testing.T) {
	r := newRig(t, nil)
	// Each query below gets FORMERR, NOTIMP, or nothing, and never a panic.
	bad := [][]byte{
		{},
		{1, 2, 3},
		{0x12, 0x34, 0x81, 0, 0, 1, 0, 0, 0, 0, 0, 0},                         // an answer, not a query
		{0x12, 0x34, 0x01, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1},          // two questions
		{0x12, 0x34, 0x01, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 0x0c, 0, 1, 0, 1}, // a pointer
		{0x12, 0x34, 0x01, 0, 0, 1, 0, 0, 0, 0, 0, 0, 63, 'a'},                // a label past the end
		{0x12, 0x34, 0x29, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1},          // opcode 5
		make([]byte, MaxQueryBytes+1),
	}
	for _, q := range bad {
		out, err := r.srv.answer(q)
		if err == nil && len(out) < 12 {
			t.Fatalf("%v: short answer", q)
		}
		if err == nil && rcode(out) == 0 {
			t.Fatalf("%v: NOERROR", q)
		}
	}
	rng := rand.New(rand.NewPCG(1, 2))
	for range 20000 {
		q := make([]byte, rng.IntN(300))
		for i := range q {
			q[i] = byte(rng.UintN(256))
		}
		if len(q) > 5 && rng.IntN(2) == 0 {
			q[2], q[4], q[5] = 0x01, 0, 1
		}
		_, _ = r.srv.answer(q)
	}
	// A query of 300 labels of 63 bytes is refused: a name is at most 255 bytes.
	long := make([]byte, 0, 12+20*64+5)
	long = append(long, 0x12, 0x34, 0x01, 0, 0, 1, 0, 0, 0, 0, 0, 0)
	for range 20 {
		long = append(long, 63)
		long = append(long, strings.Repeat("a", 63)...)
	}
	long = append(long, 0, 0, 1, 0, 1)
	if out, err := r.srv.answer(long); err == nil && rcode(out) != rcodeFormErr {
		t.Fatalf("a long name: rcode %d", rcode(out))
	}
}

func TestResolverRateIsBounded(t *testing.T) {
	r := newRig(t, func(_ map[string]any, o *Options) { o.DNSRate, o.DNSBurst = 5, 5 })
	c, _ := net.Dial("udp", r.srv.Addr("dns"))
	defer func() { _ = c.Close() }()
	for range 50 {
		_, _ = c.Write(query("tunnel.test", typeA))
	}
	got := 0
	buf := make([]byte, 600)
	for {
		_ = c.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
		if _, err := c.Read(buf); err != nil {
			break
		}
		got++
	}
	if got > 10 || got == 0 {
		t.Fatalf("%d answers to 50 queries at a rate of 5", got)
	}
	r.logHas(t, "jr2.custodian action=refuse via=dns reason=rate")
}

// ---- 3. TLS with no termination, and HTTP by Host ----

func TestTunneledTLSReachesTheRealHostAndItsCertificate(t *testing.T) {
	r := newRig(t, nil)
	only := x509.NewCertPool()
	only.AppendCertsFromPEM(r.ca.pem) // the upstream's CA alone: the Sandbox's CA is not used
	for _, name := range []string{"tunnel.test", "x.wild.test", "deep.x.wild.test"} {
		c, err := tls.Dial("tcp", r.srv.Addr("tls"), &tls.Config{ServerName: name, RootCAs: only})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		_, _ = io.WriteString(c, "GET /t HTTP/1.1\r\nHost: "+name+"\r\nConnection: close\r\n\r\n")
		b, _ := io.ReadAll(c)
		_ = c.Close()
		if !strings.Contains(string(b), "200 OK") {
			t.Fatalf("%s: %q", name, b)
		}
		r.logHas(t, "action=tunnel target="+name+" port=443")
	}
}

func TestTLSRefusals(t *testing.T) {
	r := newRig(t, nil)
	before := len(r.up.got())
	for _, name := range []string{"evil.test", "wild.test", "model.test.evil", "raw.test"} {
		_, err := tls.Dial("tcp", r.srv.Addr("tls"), &tls.Config{ServerName: name, InsecureSkipVerify: true})
		if err == nil || !strings.Contains(err.Error(), "unrecognized name") {
			t.Fatalf("%s: %v, want the alert unrecognized_name", name, err)
		}
		r.logHas(t, "action=refuse target="+name+" port=443 reason=not-listed")
	}
	// No name.
	if _, err := tls.Dial("tcp", r.srv.Addr("tls"), &tls.Config{InsecureSkipVerify: true}); err == nil {
		t.Fatal("a ClientHello with no name passed")
	}
	// Bytes that are not TLS: a line of text, and no fallback.
	if got := r.raw(r.srv.Addr("tls"), []byte("SSH-2.0-x\r\n"), 2*time.Second); !strings.Contains(got, "port 443 carries TLS only") {
		t.Fatalf("plain bytes on 443: %q", got)
	}
	r.logHas(t, "action=refuse port=443 reason=not-tls")
	// Plain HTTP on 443 carries no name that TLS checked: closed too, for a Tunneled host also
	// (ADR-0084: a connection on a port of TLS hosts that does not start with TLS is closed).
	for _, host := range []string{"tunnel.test", "x.wild.test", "plain.test"} {
		req := "GET /x HTTP/1.1\r\nHost: " + host + "\r\nConnection: close\r\n\r\n"
		if got := r.raw(r.srv.Addr("tls"), []byte(req), 2*time.Second); !strings.HasPrefix(got, "jr2 custodian: port 443 carries TLS only") {
			t.Fatalf("plain HTTP on 443 for %s: %q", host, got)
		}
	}
	if strings.Contains(r.log.String(), "action=tunnel") {
		t.Fatalf("plain HTTP on 443 was carried:\n%s", r.log.String())
	}
	// A ClientHello larger than the bound, and one that stops: closed, with no answer.
	big := append([]byte{0x16, 0x03, 0x01, 0xff, 0xff}, make([]byte, MaxHelloBytes+100)...)
	if got := r.raw(r.srv.Addr("tls"), big, 3*time.Second); got != "" {
		t.Fatalf("a large hello got %q", got)
	}
	start := time.Now()
	if got := r.raw(r.srv.Addr("tls"), []byte{0x16, 0x03}, 5*time.Second); got != "" || time.Since(start) > 4*time.Second {
		t.Fatalf("a stalled hello: %q after %s", got, time.Since(start))
	}
	r.logHas(t, "reason=hello")
	if n := len(r.up.got()); n != before {
		t.Fatalf("the upstream got %d requests", n-before)
	}
}

func TestPlainHTTPByHostOnEachRequest(t *testing.T) {
	r := newRig(t, nil)
	c, err := net.Dial("tcp", r.srv.Addr("http"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	br := bufio.NewReader(c)
	send := func(host string) *http.Response {
		_, _ = io.WriteString(c, "GET /p?q=1 HTTP/1.1\r\nHost: "+host+"\r\n\r\n")
		res, err := http.ReadResponse(br, nil)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.ReadAll(res.Body)
		return res
	}
	if res := send("plain.test"); res.StatusCode != 200 {
		t.Fatalf("plain.test: %d", res.StatusCode)
	}
	if got := r.up.last(t); got.Host != "plain.test" || got.Path != "/p" || got.Query != "q=1" {
		t.Fatalf("upstream saw %+v", got)
	}
	n := len(r.up.got())
	// A second request on the same connection, for a name that is not on the list.
	if res := send("evil.test"); res.StatusCode != 403 {
		t.Fatalf("evil.test on a kept connection: %d", res.StatusCode)
	}
	if len(r.up.got()) != n {
		t.Fatal("a refused Host reached an upstream")
	}
	cl := r.client(false)
	for host, want := range map[string]int{"plain.test:8080": 403, "api.test": 403, "x.wild.test": 200, "evil.test": 403} {
		if code, _, _ := r.do(cl, "GET", "http://plain.test/", map[string]string{"Host": host}); code != want {
			t.Fatalf("Host %s: %d, want %d", host, code, want)
		}
	}
	r.logHas(t, "action=refuse target=api.test port=80 reason=intercept")
	if got := r.raw(r.srv.Addr("http"), []byte("\x16\x03\x01junk"), 2*time.Second); !strings.Contains(got, "port 80 carries HTTP only") {
		t.Fatalf("TLS bytes on 80: %q", got)
	}
}

func TestRawPortCarriesItsOneHost(t *testing.T) {
	r := newRig(t, nil)
	addr := r.srv.Addr("port:2222")
	// A server that speaks first: the client sends nothing, and after the wait it hears the host.
	c, _ := net.Dial("tcp", addr)
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	start := time.Now()
	line, err := bufio.NewReader(c).ReadString('\n')
	_ = c.Close()
	if err != nil || line != "SSH-2.0-raw\r\n" || time.Since(start) < 250*time.Millisecond {
		t.Fatalf("server speaks first: %q %v after %s", line, err, time.Since(start))
	}
	// A client that speaks first: its bytes reach the host.
	got := r.raw(addr, []byte("SSH-2.0-client\r\n"), time.Second)
	if !strings.Contains(got, "SSH-2.0-raw") || !strings.Contains(got, "SSH-2.0-client") {
		t.Fatalf("client speaks first: %q", got)
	}
	// A text protocol whose first word is uppercase and is followed by a space does not speak HTTP: a Redis inline
	// command, IRC's first line. Its bytes reach the port's raw host (ADR-0084).
	for _, first := range []string{"SET k v\r\n", "CAP LS 302\r\n", "OPTIONS rtsp://x/ RTSP/1.0\r\n"} {
		if got := r.raw(addr, []byte(first), time.Second); !strings.Contains(got, "SSH-2.0-raw") || !strings.Contains(got, first) {
			t.Fatalf("%q: %q, want the raw host", first, got)
		}
	}
	// HTTP on that port is HTTP's: `proxy` answers it (Go's server answers `OPTIONS *`; it refuses the others, whose
	// name has no entry on 2222).
	for _, first := range []string{"GET / HTTP/1.1\r\nHost: tunnel.test:2222\r\n\r\n", "OPTIONS * HTTP/1.1\r\nHost: tunnel.test:2222\r\n\r\n",
		"GET http://tunnel.test:2222/ HTTP/1.1\r\nHost: tunnel.test:2222\r\n\r\n"} {
		if got := r.raw(addr, []byte(first), time.Second); !strings.HasPrefix(got, "HTTP/1.1 ") || strings.Contains(got, "SSH-2.0-raw") {
			t.Fatalf("%q: %q, want an HTTP answer of `proxy`", first, got)
		}
	}
	// TLS on that port goes by its name.
	only := x509.NewCertPool()
	only.AppendCertsFromPEM(r.ca.pem)
	tc, err := tls.Dial("tcp", addr, &tls.Config{ServerName: "tls2222.test", RootCAs: only})
	if err != nil {
		t.Fatalf("tls2222.test: %v", err)
	}
	_ = tc.Close()
	if _, err := tls.Dial("tcp", addr, &tls.Config{ServerName: "tunnel.test", InsecureSkipVerify: true}); err == nil {
		t.Fatal("tunnel.test passed on port 2222, which no entry gives it")
	}
}

// ---- 4. An Intercepted host ----

func TestSwap(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	code, _, _ := r.do(c, "GET", "https://api.test/v1/x?q=secretquery", map[string]string{"x-api-key": "jr2-held-API_KEY2", "Authorization": "Bearer jr2-held-API_KEY"})
	if code != 200 {
		t.Fatalf("status %d", code)
	}
	got := r.up.last(t)
	if got.Header.Get("x-api-key") != "sk-real-2" || got.Header.Get("Authorization") != "Bearer sk-real-1" {
		t.Fatalf("the upstream got %v", got.Header)
	}
	if got.Header.Get("X-Forwarded-For") != "" || got.Header.Get("Via") != "" {
		t.Fatalf("proxy added a header: %v", got.Header)
	}
	r.logHas(t, "action=intercept target=api.test", "secret=API_KEY", "status=200")
	// The Stand-in alone in authorization.
	r.do(c, "GET", "https://api.test/", map[string]string{"Authorization": "jr2-held-API_KEY"})
	if v := r.up.last(t).Header.Get("Authorization"); v != "sk-real-1" {
		t.Fatalf("authorization %q", v)
	}
	// A foreign credential beside a swap is removed.
	r.do(c, "GET", "https://api.test/", map[string]string{"Authorization": "Bearer jr2-held-API_KEY", "x-goog-api-key": "mine", "Proxy-Authorization": "x"})
	if h := r.up.last(t).Header; h.Get("x-goog-api-key") != "" || h.Get("Proxy-Authorization") != "" {
		t.Fatalf("a foreign credential left: %v", h)
	}
	// HTTP/2 too.
	c2 := r.client(true)
	if code, _, _ := r.do(c2, "GET", "https://api.test/h2", map[string]string{"x-api-key": "jr2-held-API_KEY2"}); code != 200 || r.up.last(t).Header.Get("x-api-key") != "sk-real-2" {
		t.Fatalf("h2: %d", code)
	}
}

func TestInterceptRefusals(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	n := len(r.up.got())
	type tc struct {
		method, url string
		hdr         map[string]string
		code        int
		body        string
	}
	cases := []tc{
		{"GET", "https://api.test/", nil, 403, "needs the stand-in of API_KEY, API_KEY2, BAD_KEY in authorization, x-api-key, x-goog-api-key, api-key, x-bad-key"},
		{"GET", "https://api.test/", map[string]string{"Authorization": "Bearer mine"}, 403, "needs the stand-in"},
		{"GET", "https://api.test/", map[string]string{"x-api-key": "jr2-held-MODEL_KEY"}, 403, "needs the stand-in"},
		{"TRACE", "https://api.test/", map[string]string{"x-api-key": "jr2-held-API_KEY2"}, 405, "takes GET"},
		{"PROPFIND", "https://api.test/", map[string]string{"x-api-key": "jr2-held-API_KEY2"}, 405, "takes GET"},
		{"GET", "https://api.test/", map[string]string{"x-api-key": "jr2-held-API_KEY2", "x_api_key": "y"}, 400, "header name with _"},
		{"GET", "https://api.test/", map[string]string{"x-api-key": "jr2-held-API_KEY2", "Host": "git.test"}, 421, "Host does not name api.test"},
		{"GET", "https://api.test/a%2E%2E/b", map[string]string{"x-api-key": "jr2-held-API_KEY2"}, 400, "encoded"},
		{"GET", "https://api.test/a%5Cb", map[string]string{"x-api-key": "jr2-held-API_KEY2"}, 400, "encoded"},
		{"GET", "https://api.test/", map[string]string{"x-api-key": "jr2-held-API_KEY2", "Upgrade": "websocket", "Connection": "upgrade"}, 501, "no protocol upgrade"},
		{"GET", "https://api.test/", map[string]string{"x-bad-key": "jr2-held-BAD_KEY"}, 503, "the value of BAD_KEY is missing"},
		{"GET", "https://paths.test/secret", map[string]string{"Authorization": "Bearer jr2-held-PATH_KEY"}, 403, "may not be sent to this path"},
		{"GET", "https://paths.test/allowed/../secret", map[string]string{"Authorization": "Bearer jr2-held-PATH_KEY"}, 403, "may not be sent"},
		{"GET", "https://paths.test/allowed/..;/secret", map[string]string{"Authorization": "Bearer jr2-held-PATH_KEY"}, 403, "may not be sent"},
		{"GET", "https://paths.test/allowedx", map[string]string{"Authorization": "Bearer jr2-held-PATH_KEY"}, 403, "may not be sent"},
		{"GET", "https://git.test/", nil, 401, "needs a credential"},
		{"GET", "https://git.test/", map[string]string{"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte("u:other"))}, 403, "needs the stand-in of GIT_TOKEN"},
	}
	for _, k := range cases {
		code, body, hdr := r.do(c, k.method, k.url, k.hdr)
		if code != k.code || !strings.Contains(body, k.body) || !strings.HasPrefix(body, "jr2 custodian: ") {
			t.Errorf("%s %s %v: %d %q, want %d %q", k.method, k.url, k.hdr, code, body, k.code, k.body)
		}
		if k.code == 401 && hdr.Get("WWW-Authenticate") != `Basic realm="jr2"` {
			t.Errorf("401 with WWW-Authenticate %q", hdr.Get("WWW-Authenticate"))
		}
	}
	if got := r.up.got(); len(got) != n {
		t.Fatalf("a refused request reached the upstream: %+v", got[n:])
	}
	// A credential header sent twice (raw HTTP/1.1, since a client merges nothing).
	conn, err := tls.Dial("tcp", r.srv.Addr("tls"), &tls.Config{ServerName: "api.test", RootCAs: r.sandbox, NextProtos: []string{"http/1.1"}})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(conn, "GET / HTTP/1.1\r\nHost: api.test\r\nx-api-key: jr2-held-API_KEY2\r\nx-api-key: jr2-held-API_KEY2\r\n\r\n")
	res, err := http.ReadResponse(bufio.NewReader(conn), nil)
	_ = conn.Close()
	if err != nil || res.StatusCode != 400 {
		t.Fatalf("a doubled header: %v %v", res, err)
	}
}

func TestPathIsNormalAndAllowed(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	for raw, want := range map[string]string{
		"/allowed/x":            "/allowed/x",
		"/allowed/a/../b":       "/allowed/b",
		"/x/../allowed/./y":     "/allowed/y",
		"/allowed/a;p=1/..;q/c": "/allowed/c",
		"/allowed/%41":          "/allowed/A",
	} {
		code, body, _ := r.do(c, "GET", "https://paths.test"+raw, map[string]string{"Authorization": "Bearer jr2-held-PATH_KEY"})
		if code != 200 {
			t.Fatalf("%s: %d %s", raw, code, body)
		}
		if got := r.up.last(t); got.Path != want || got.Header.Get("Authorization") != "Bearer pk-real" {
			t.Fatalf("%s: upstream path %q, header %q", raw, got.Path, got.Header.Get("Authorization"))
		}
	}
}

// The upstream reads the path that `proxy` judged: `proxy` sends the normal path, decoded once, encoded again, so an
// upstream that decodes it once reads what `paths` matched. A `%` that the client encoded stays a `%`; a double-encoded
// `.`, `/` or `\` is refused where jr2 judges the path (ADR-0059).
func TestTheUpstreamReadsThePathThatWasJudged(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	for raw, want := range map[string]string{
		"/allowed/%2541": "/allowed/%41",
		"/allowed/a;b/c": "/allowed/a;b/c",
		"/allowed//../x": "/allowed/x",
	} {
		code, body, _ := r.do(c, "GET", "https://paths.test"+raw, map[string]string{"Authorization": "Bearer jr2-held-PATH_KEY"})
		if code != 200 {
			t.Fatalf("%s: %d %s", raw, code, body)
		}
		if got := r.up.last(t); got.Path != want {
			t.Fatalf("%s: the upstream read %q, want %q", raw, got.Path, want)
		}
	}
	// A segment with `;` is not the segment before it: `/allowed;x/` is not under `/allowed/`.
	if code, _, _ := r.do(c, "GET", "https://paths.test/allowed;x/y", map[string]string{"Authorization": "Bearer jr2-held-PATH_KEY"}); code != 403 {
		t.Fatalf("/allowed;x/y: %d, want 403", code)
	}
}

func TestBackslashIsReadAsSlash(t *testing.T) {
	r := newRig(t, nil)
	conn, err := tls.Dial("tcp", r.srv.Addr("tls"), &tls.Config{ServerName: "paths.test", RootCAs: r.sandbox, NextProtos: []string{"http/1.1"}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	send := func(path string) int {
		_, _ = io.WriteString(conn, "GET "+path+" HTTP/1.1\r\nHost: paths.test\r\nAuthorization: Bearer jr2-held-PATH_KEY\r\n\r\n")
		res, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.ReadAll(res.Body)
		return res.StatusCode
	}
	if code := send(`/allowed\sub`); code != 200 || r.up.last(t).Path != "/allowed/sub" {
		t.Fatalf("a backslash: %d %q", code, r.up.last(t).Path)
	}
	if code := send(`/allowed\..\secret`); code != 403 {
		t.Fatalf("a backslash out of paths: %d", code)
	}
}

func TestBasicSwapAndOpenHosts(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	pair := func(u, p string) string { return "Basic " + base64.StdEncoding.EncodeToString([]byte(u+":"+p)) }
	if code, _, _ := r.do(c, "GET", "https://git.test/info/refs", map[string]string{"Authorization": pair("x-access-token", "jr2-held-GIT_TOKEN")}); code != 200 {
		t.Fatalf("basic: %d", code)
	}
	if v := r.up.last(t).Header.Get("Authorization"); v != pair("x-access-token", "ghp-real") {
		t.Fatalf("the upstream got %q", v)
	}
	// A pair that the host handed back (its password is the value) is carried as it is.
	if code, _, _ := r.do(c, "GET", "https://git.test/lfs", map[string]string{"Authorization": pair("u", "ghp-real")}); code != 200 || r.up.last(t).Header.Get("Authorization") != pair("u", "ghp-real") {
		t.Fatalf("handed-back pair: %d", code)
	}
	// ... and toward another host it is no swap: 403.
	if code, _, _ := r.do(c, "GET", "https://api.test/", map[string]string{"Authorization": pair("u", "ghp-real")}); code != 403 {
		t.Fatalf("a handed-back pair to another host: %d", code)
	}
	// A bound host that an entry also names: no Stand-in is carried, with no credential.
	if code, _, _ := r.do(c, "GET", "https://bound-open.test/", map[string]string{"Authorization": "Bearer mine", "x-api-key": "mine"}); code != 200 {
		t.Fatalf("bound-open: %d", code)
	}
	if h := r.up.last(t).Header; h.Get("Authorization") != "" || h.Get("x-api-key") != "" {
		t.Fatalf("bound-open carried a credential: %v", h)
	}
	if r.do(c, "GET", "https://bound-open.test/", map[string]string{"Authorization": "Bearer jr2-held-BOUND_OPEN"}); r.up.last(t).Header.Get("Authorization") != "Bearer bo-real" {
		t.Fatal("bound-open did not swap")
	}
	// An `intercept: true` host with no secret: every credential header removed.
	if code, _, _ := r.do(c, "GET", "https://open.test/", map[string]string{"Authorization": "Bearer mine", "Api-Key": "k"}); code != 200 {
		t.Fatalf("open: %d", code)
	}
	if h := r.up.last(t).Header; h.Get("Authorization") != "" || h.Get("Api-Key") != "" {
		t.Fatalf("open carried a credential: %v", h)
	}
	// A model key's Stand-in sent from the Sandbox to a Tunneled host arrives as it left.
	if code, _, _ := r.do(c, "GET", "https://model.test/", map[string]string{"x-api-key": "jr2-held-MODEL_KEY"}); code != 200 || r.up.last(t).Header.Get("x-api-key") != "jr2-held-MODEL_KEY" {
		t.Fatalf("a model key on the Sandbox's port: %d %q", code, r.up.last(t).Header.Get("x-api-key"))
	}
}

func TestValueIsReadAgainAndABadValueIsNeverSpent(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	file := filepath.Join(r.dir, "API_KEY2")
	set := func(v string) {
		_ = os.WriteFile(file+".new", []byte(v), 0o600)
		_ = os.Rename(file+".new", file)
		time.Sleep(20 * time.Millisecond)
	}
	set("sk-new\n")
	if r.do(c, "GET", "https://api.test/", map[string]string{"x-api-key": "jr2-held-API_KEY2"}); r.up.last(t).Header.Get("x-api-key") != "sk-new" {
		t.Fatal("the new value was not read")
	}
	n := len(r.up.got())
	for _, bad := range []string{"", "\n", "a\x01b", "tab\there"} {
		set(bad)
		code, body, _ := r.do(c, "GET", "https://api.test/", map[string]string{"x-api-key": "jr2-held-API_KEY2"})
		if code != 503 || !strings.Contains(body, "API_KEY2") || strings.Contains(body, "sk-") {
			t.Fatalf("bad value %q: %d %q", bad, code, body)
		}
	}
	if len(r.up.got()) != n {
		t.Fatal("a request with a bad value left proxy")
	}
	set("sk-back")
	if r.do(c, "GET", "https://api.test/", map[string]string{"x-api-key": "jr2-held-API_KEY2"}); r.up.last(t).Header.Get("x-api-key") != "sk-back" {
		t.Fatal("the good value did not come back")
	}
}

func TestAnswersPassBackAndAltSvcIsRemoved(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	n := len(r.up.got())
	code, _, hdr := r.do(c, "GET", "https://open.test/redirect", nil)
	if code != 302 || hdr.Get("Location") != "https://elsewhere.test/" || len(r.up.got()) != n+1 {
		t.Fatalf("302: %d %v, %d requests", code, hdr, len(r.up.got())-n)
	}
	if _, _, hdr := r.do(c, "GET", "https://open.test/altsvc", nil); hdr.Get("Alt-Svc") != "" {
		t.Fatalf("Alt-Svc passed: %q", hdr.Get("Alt-Svc"))
	}
}

func TestSSEStreamsAndAnAbortEndsTheUpstream(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	res, err := c.Get("https://open.test/sse")
	if err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(res.Body)
	for i := range 3 {
		r.up.sse <- struct{}{}
		done := make(chan string, 1)
		go func() {
			line, _ := br.ReadString('\n')
			_, _ = br.ReadString('\n')
			done <- line
		}()
		select {
		case line := <-done:
			if line != "data: "+itoa(i)+"\n" {
				t.Fatalf("event %d: %q", i, line)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("event %d did not arrive before the next write", i)
		}
	}
	_ = res.Body.Close()

	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "GET", "https://open.test/abort", nil)
	res, err = c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	br = bufio.NewReader(res.Body)
	for range 2 {
		_, _ = br.ReadString('\n')
		_, _ = br.ReadString('\n')
	}
	cancel()
	_ = res.Body.Close()
	select {
	case <-r.up.gone:
	case <-time.After(time.Second):
		t.Fatal("the upstream did not see the abort within 1 s")
	}
}

func TestUpstreamFailuresHaveTheTwoTexts(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	for url, want := range map[string]string{
		"https://nobody.test/":    "nobody.test could not be reached: the connect was refused",
		"https://untrusted.test/": "untrusted.test could not be reached: the Custodian does not trust the certificate of the host",
		"https://old.test/":       "old.test could not be reached: the host may not accept TLS 1.2 or later",
		"https://closer.test/":    "closer.test did not answer; the request may have reached it",
	} {
		code, body, _ := r.do(c, "GET", url, nil)
		if code != 502 || !strings.Contains(body, want) {
			t.Errorf("%s: %d %q, want %q", url, code, body, want)
		}
	}
}

// ---- 5. The dial guard in each dial of `proxy` ----

func TestGuardInEachDialPath(t *testing.T) {
	r := newRig(t, nil)
	// A `*.` name that resolves to a guarded address: TLS gets an alert, HTTP gets 403.
	for _, name := range []string{"meta.wild.test", "lan.wild.test", "cluster.wild.test", "loop.wild.test"} {
		_, err := tls.Dial("tcp", r.srv.Addr("tls"), &tls.Config{ServerName: name, InsecureSkipVerify: true})
		if err == nil || !strings.Contains(err.Error(), "access denied") {
			t.Fatalf("TLS %s: %v", name, err)
		}
		r.logHas(t, "action=refuse target="+name+" port=443 reason=guard")
		code, body, _ := r.do(r.client(false), "GET", "http://"+name+"/", nil)
		if code != 403 || !strings.Contains(body, "dial guard") {
			t.Fatalf("HTTP %s: %d %q", name, code, body)
		}
	}
}

// The dial guard judges a connection when it is dialed. A pooled connection keeps that verdict, so
// a call of one trust must never reuse a connection that a call of another trust dialed: the
// Harness's calls, the Sandbox's calls to an exact name, and the Sandbox's calls through a `*.`
// entry or `["*"]` each have their own pool (ADR-0059: a `*.` entry and `["*"]` never reach a
// private address).
func TestPooledConnectionsKeepTheirTrust(t *testing.T) {
	r := newRig(t, func(cfg map[string]any, o *Options) {
		cfg["targets"] = append(cfg["targets"].([]map[string]any), map[string]any{"id": "pool", "url": "http://pool.wild.test/"})
	})
	h := "http://" + r.srv.Addr("harness")
	harness := func(path string) seen {
		t.Helper()
		res, err := http.Get(h + path)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("harness %s: %d", path, res.StatusCode)
		}
		return r.up.last(t)
	}
	sandbox := func(url string) seen {
		t.Helper()
		if code, body, _ := r.do(r.client(false), "GET", url, nil); code != 200 {
			t.Fatalf("sandbox %s: %d %q", url, code, body)
		}
		return r.up.last(t)
	}
	// The Harness first, then the Sandbox through `*.wild.test`, to the same name and port.
	a := harness("/pool/a")
	b := sandbox("http://pool.wild.test/b")
	if a.Remote == b.Remote {
		t.Fatalf("a Sandbox call through *.wild.test reused the Harness's connection %s", a.Remote)
	}
	// The Sandbox's exact name first, then the Harness's target on the same name and port.
	c := sandbox("http://plain.test/c")
	d := harness("/local/d")
	if c.Remote == d.Remote {
		t.Fatalf("a Harness call reused the Sandbox's connection %s", c.Remote)
	}
}

// The same claim on a real private address, when the host has one: the Harness reaches it, and a
// Sandbox call through a `*.` entry after it is still refused by the dial guard (ADR-0059).
func TestAWildcardNeverReachesAPrivateAddressThatTheHarnessReached(t *testing.T) {
	var priv netip.Addr
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if pn, ok := a.(*net.IPNet); ok {
			if ip, ok := netip.AddrFromSlice(pn.IP); ok && ip.Unmap().Is4() && ip.IsPrivate() {
				priv = ip.Unmap()
				break
			}
		}
	}
	if !priv.IsValid() {
		t.Skip("the host has no private IPv4 address")
	}
	l, err := net.Listen("tcp", netip.AddrPortFrom(priv, 0).String())
	if err != nil {
		t.Skip(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "private")
	})}
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { _ = srv.Close() })
	r := newRig(t, func(cfg map[string]any, o *Options) {
		cfg["targets"] = append(cfg["targets"].([]map[string]any), map[string]any{"id": "lan", "url": "http://priv.wild.test/"})
		prevL, prevP := o.Lookup, o.UpstreamPort
		// The upstream listens on an address of the test's host, which the guard reads as the pod's
		// own address and always refuses: here it reads none.
		o.GuardOwn = func() ([]netip.Addr, error) { return nil, nil }
		o.Lookup = func(ctx context.Context, h string) ([]netip.Addr, error) {
			if h == "priv.wild.test" {
				return []netip.Addr{priv}, nil
			}
			return prevL(ctx, h)
		}
		o.UpstreamPort = func(h string, p int) int {
			if h == "priv.wild.test" {
				return port(l)
			}
			return prevP(h, p)
		}
	})
	res, err := http.Get("http://" + r.srv.Addr("harness") + "/lan/a")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != 200 || string(b) != "private" {
		t.Fatalf("the Harness's exact target: %d %q", res.StatusCode, b)
	}
	if code, body, _ := r.do(r.client(false), "GET", "http://priv.wild.test/b", nil); code != 403 || !strings.Contains(body, "dial guard") {
		t.Fatalf("a Sandbox call through *.wild.test after the Harness's call: %d %q", code, body)
	}
}

// ---- 6. The CA, /keys, /healthz, the log and the limits ----

func TestCAConstraintsAndLeaves(t *testing.T) {
	names := []string{"api.test", "a.b.test", "b.test"}
	ca, key, err := newCA(names, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode(ca.CertPEM)
	caCert, _ := x509.ParseCertificate(block.Bytes)
	if !caCert.PermittedDNSDomainsCritical || !caCert.IsCA || caCert.MaxPathLen != 0 || !caCert.MaxPathLenZero {
		t.Fatal("the CA is not constrained")
	}
	pool := x509.NewCertPool()
	pool.AddCert(caCert)
	verify := func(name string) error {
		leaf, err := issue(caCert, key, name, time.Now())
		if err != nil {
			return err
		}
		c, _ := x509.ParseCertificate(leaf.Certificate[0])
		_, err = c.Verify(x509.VerifyOptions{Roots: pool, DNSName: name})
		return err
	}
	for _, ok := range []string{"api.test", "b.test", "a.b.test", "c.b.test"} {
		if err := verify(ok); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	for _, bad := range []string{"evil.test", "x.api.test", "test", "apiXtest"} {
		if err := verify(bad); err == nil {
			t.Errorf("the CA vouches for %s", bad)
		}
	}
	// An empty list permits no name of the world.
	empty, _ := constraints(nil)
	if len(empty) != 1 || empty[0] != placeholderName {
		t.Fatalf("empty constraints: %v", empty)
	}
	// Each leaf names one host and verifies under the CA's own pool.
	for _, n := range names {
		leaf := ca.Leaf(n)
		c, _ := x509.ParseCertificate(leaf.Certificate[0])
		if len(c.DNSNames) != 1 || c.DNSNames[0] != n || len(c.IPAddresses) != 0 {
			t.Fatalf("leaf of %s: %v %v", n, c.DNSNames, c.IPAddresses)
		}
	}
	// A restart keeps the CA; a new name cannot get a leaf.
	dir := t.TempDir()
	a, err := OpenCA(dir, names)
	if err != nil {
		t.Fatal(err)
	}
	b, err := OpenCA(dir, names)
	if err != nil || string(a.CertPEM) != string(b.CertPEM) {
		t.Fatalf("restart: %v", err)
	}
	if _, err := OpenCA(dir, append(names, "new.test")); err == nil || !strings.Contains(err.Error(), "needs a new Custodian") {
		t.Fatalf("a new name: %v", err)
	}
	// The folder holds the CA's certificate and the leaves, never the CA's key.
	entries, _ := os.ReadDir(dir)
	keys := 0
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".key") {
			keys++
		}
	}
	if keys != len(names) {
		t.Fatalf("%d keys in the folder, want one for each leaf", keys)
	}
}

func TestKeysAndHealth(t *testing.T) {
	r := newRig(t, nil)
	res, err := http.Get("http://" + r.srv.Addr("keys") + "/keys")
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]string
	_ = json.NewDecoder(res.Body).Decode(&got)
	_ = res.Body.Close()
	if got["ca"] != string(r.srv.CA().CertPEM) || len(got) != 1 {
		t.Fatalf("/keys: %v", got)
	}
	res, err = http.Get("http://" + r.srv.Addr("health") + "/healthz")
	if err != nil || res.StatusCode != 204 {
		t.Fatalf("/healthz: %v %v", res, err)
	}
	r.logHas(t, "jr2.custodian action=ready secrets=API_KEY,API_KEY2,BAD_KEY,BOUND_OPEN,GIT_TOKEN,MODEL_KEY,PATH_KEY hosts=")
	r.logHas(t, "jr2.custodian action=refuse secret=BAD_KEY reason=value error=")
}

func TestConnectionLimitFillsOnlyItsOwnProxy(t *testing.T) {
	r := newRig(t, func(_ map[string]any, o *Options) { o.MaxConns = 3; o.HelloTimeout = 5 * time.Second })
	held := make([]net.Conn, 0, 3)
	for range 3 {
		c, _ := net.Dial("tcp", r.srv.Addr("tls"))
		held = append(held, c)
	}
	time.Sleep(100 * time.Millisecond)
	if got := r.raw(r.srv.Addr("http"), []byte("GET / HTTP/1.1\r\nHost: plain.test\r\n\r\n"), time.Second); got != "" {
		t.Fatalf("a connection past the limit got %q", got)
	}
	r.logHas(t, "action=refuse port=80 reason=limit")
	// The resolver and the Harness's listener still serve.
	if a := udpAsk(t, r.srv.Addr("dns"), query("tunnel.test", typeA)); ancount(a) != 1 {
		t.Fatal("the resolver stopped")
	}
	for _, c := range held {
		_ = c.Close()
	}
	time.Sleep(100 * time.Millisecond)
	if code, _, _ := r.do(r.client(false), "GET", "http://plain.test/", nil); code != 200 {
		t.Fatalf("after the close: %d", code)
	}
}

func TestLogHoldsNoValueAndIsBounded(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	r.do(c, "GET", "https://api.test/secret/path?token=q1", map[string]string{"x-api-key": "jr2-held-API_KEY2", "Authorization": "Bearer jr2-held-API_KEY"})
	r.do(c, "GET", "https://git.test/p?x=1", map[string]string{"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte("u:jr2-held-GIT_TOKEN"))})
	r.do(c, "POST", "https://api.test/", map[string]string{"Authorization": "Bearer mine-own-token"})
	r.do(r.client(false), "GET", "https://model.test/m", map[string]string{"x-api-key": "jr2-held-MODEL_KEY"})
	out := r.log.String()
	for _, bad := range []string{"sk-real", "ghp-real", "jr2-held-", "mine-own-token", "/secret/path", "token=q1", "x=1"} {
		if strings.Contains(out, bad) {
			t.Fatalf("the log holds %q:\n%s", bad, out)
		}
	}
	// A burst of refusals: at most 20 lines in a second, then a count.
	lg := NewLog(&lockedBuf{})
	buf := lg.w.(*lockedBuf)
	now := time.Unix(1000, 0)
	lg.now = func() time.Time { return now }
	for range 50 {
		lg.Refuse("action", "refuse", "reason", "x")
	}
	now = now.Add(1100 * time.Millisecond)
	lg.Flush()
	lines := strings.Count(buf.String(), "\n")
	if lines != 21 || !strings.HasSuffix(buf.String(), "jr2.custodian action=refuse dropped=30\n") {
		t.Fatalf("%d lines:\n%s", lines, buf.String())
	}
	// Each value goes through the log form's quote and escape (ADR-0087): a name from a Sandbox
	// adds no pair and no line.
	lg = NewLog(&lockedBuf{})
	buf = lg.w.(*lockedBuf)
	lg.Refuse("action", "refuse", "target", "a\nb c=d\x00\xff", "port", "443", "reason", "not-listed")
	if got, want := buf.String(), `jr2.custodian action=refuse target="a\nb c=d\u0000\ufffd" port=443 reason=not-listed`+"\n"; got != want {
		t.Fatalf("escape:\n got %q\nwant %q", got, want)
	}
}

// ---- 7. The Harness's listener ----

func TestHarnessListenerNamesTargetsById(t *testing.T) {
	r := newRig(t, nil)
	h := "http://" + r.srv.Addr("harness")
	do := func(method, path string, hdr map[string]string) (int, string) {
		req, _ := http.NewRequest(method, h+path, strings.NewReader(`{"m":1}`))
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		return res.StatusCode, string(b)
	}
	if code, body := do("POST", "/model/messages?beta=1", map[string]string{"x-api-key": "jr2-held-MODEL_KEY", "Authorization": "Bearer other"}); code != 200 {
		t.Fatalf("model: %d %s", code, body)
	}
	got := r.up.last(t)
	if got.Host != "model.test" || got.Path != "/v1/messages" || got.Query != "beta=1" || got.Header.Get("x-api-key") != "mk-real" || got.Header.Get("Authorization") != "" {
		t.Fatalf("upstream saw %+v", got)
	}
	// A secret that the Sandbox's ports swap is not this target's: no swap, so 403.
	if code, _ := do("POST", "/model/messages", map[string]string{"x-api-key": "jr2-held-API_KEY2"}); code != 403 {
		t.Fatalf("another secret's Stand-in: %d", code)
	}
	if code, _ := do("GET", "/nope/x", nil); code != 404 {
		t.Fatalf("an unknown id: %d", code)
	}
	if code, _ := do("GET", "/model/a%2f..", map[string]string{"x-api-key": "jr2-held-MODEL_KEY"}); code != 400 {
		t.Fatalf("an encoded path: %d", code)
	}
	if code, _ := do("GET", "/model/../../x", map[string]string{"x-api-key": "jr2-held-MODEL_KEY"}); code != 200 || r.up.last(t).Path != "/v1/x" {
		t.Fatalf("dot segments leave the base: %q", r.up.last(t).Path)
	}
	// A target with no key, over plain HTTP: carried with no credential.
	if code, _ := do("GET", "/local/p", map[string]string{"Authorization": "Bearer x"}); code != 200 {
		t.Fatalf("local: %d", code)
	}
	if got := r.up.last(t); got.Path != "/base/p" || got.Header.Get("Authorization") != "" {
		t.Fatalf("local saw %+v", got)
	}
	// `/<id>` alone is the target's URL as written, with no slash added: an MCP server's endpoint.
	if code, _ := do("POST", "/local", nil); code != 200 || r.up.last(t).Path != "/base" {
		t.Fatalf("the id alone: %d %q", code, r.up.last(t).Path)
	}
	if code, _ := do("POST", "/local?x=1", nil); code != 200 || r.up.last(t).Path != "/base" || r.up.last(t).Query != "x=1" {
		t.Fatalf("the id alone, with a query: %d %+v", code, r.up.last(t))
	}
	// A `/` in the query is the query's: the id and the path end at the first `?`.
	if code, _ := do("POST", "/local?next=/a/b", nil); code != 200 || r.up.last(t).Path != "/base" ||
		r.up.last(t).Query != "next=/a/b" {
		t.Fatalf("the id alone, with a / in the query: %d %+v", code, r.up.last(t))
	}
	if code, _ := do("POST", "/local/p?next=/a/b", nil); code != 200 || r.up.last(t).Path != "/base/p" ||
		r.up.last(t).Query != "next=/a/b" {
		t.Fatalf("a path, with a / in the query: %d %+v", code, r.up.last(t))
	}
	if code, _ := do("POST", "/local/", nil); code != 200 || r.up.last(t).Path != "/base/" {
		t.Fatalf("the id and a slash: %d %q", code, r.up.last(t).Path)
	}
}

// A secret's `paths` are paths of the upstream, so the Harness's listener checks the path that the
// upstream gets: the target's base, then the path after the id (ADR-0059: a path outside the
// secret's paths gives 403).
func TestHarnessPathsAreCheckedWithTheTargetsBase(t *testing.T) {
	r := newRig(t, func(cfg map[string]any, _ *Options) {
		for _, s := range cfg["secrets"].([]map[string]any) {
			if s["name"] == "MODEL_KEY" {
				s["paths"] = []string{"/v1/messages"}
			}
		}
	})
	do := func(path string) (int, string) {
		req, _ := http.NewRequest("POST", "http://"+r.srv.Addr("harness")+path, strings.NewReader("{}"))
		req.Header.Set("x-api-key", "jr2-held-MODEL_KEY")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		return res.StatusCode, string(b)
	}
	if code, body := do("/model/messages"); code != 200 {
		t.Fatalf("/model/messages (upstream /v1/messages): %d %q", code, body)
	}
	if got := r.up.last(t); got.Path != "/v1/messages" || got.Header.Get("x-api-key") != "mk-real" {
		t.Fatalf("upstream saw %+v", got)
	}
	n := len(r.up.got())
	if code, body := do("/model/v1/messages"); code != 403 || !strings.Contains(body, "MODEL_KEY may not be sent to this path") {
		t.Fatalf("/model/v1/messages (upstream /v1/v1/messages): %d %q", code, body)
	}
	if len(r.up.got()) != n {
		t.Fatal("a request outside the secret's paths reached the upstream")
	}
}

func TestInstanceRoleHasNoSandboxSide(t *testing.T) {
	data := []byte(`{"role":"instance","listen":{"health":"127.0.0.1:0","harness":"127.0.0.1:0"}}`)
	rules, err := Parse(data)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(rules, Options{Stdout: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	if srv.CA() != nil || srv.Addr("dns") != "" || srv.Addr("tls") != "" || srv.Addr("harness") == "" {
		t.Fatal("the Instance Custodian has a side of the Sandbox")
	}
}

func TestHTTP2AuthorityMustBeTheTLSName(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(true)
	n := len(r.up.got())
	req, _ := http.NewRequest("GET", "https://api.test/", nil)
	req.Host = "git.test"
	req.Header.Set("x-api-key", "jr2-held-API_KEY2")
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != 421 || res.ProtoMajor != 2 || len(r.up.got()) != n {
		t.Fatalf("h2 :authority git.test on api.test: %d %s", res.StatusCode, res.Proto)
	}
}

func TestStalledHandshakeOfAnInterceptedHostIsClosed(t *testing.T) {
	r := newRig(t, func(_ map[string]any, o *Options) { o.HelloTimeout = 500 * time.Millisecond })
	c, err := net.Dial("tcp", r.srv.Addr("tls"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	// A real ClientHello for api.test, and then nothing: the handshake waits for the client's
	// Finished, which never comes.
	tc := tls.Client(&stopAfterHello{Conn: c}, &tls.Config{ServerName: "api.test", RootCAs: r.sandbox, MaxVersion: tls.VersionTLS12})
	go func() { _ = tc.Handshake() }()
	r.logHas(t, "action=refuse target=api.test port=443 reason=handshake")
}

// stopAfterHello writes the first write (the ClientHello) and drops each later one.
type stopAfterHello struct {
	net.Conn
	n int
}

func (s *stopAfterHello) Write(p []byte) (int, error) {
	s.n++
	if s.n > 1 {
		return len(p), nil
	}
	return s.Conn.Write(p)
}

func TestAClientThatDoesNotTrustTheCAFailsClosed(t *testing.T) {
	r := newRig(t, nil)
	n := len(r.up.got())
	only := x509.NewCertPool()
	only.AppendCertsFromPEM(r.ca.pem)
	if _, err := tls.Dial("tcp", r.srv.Addr("tls"), &tls.Config{ServerName: "api.test", RootCAs: only}); err == nil {
		t.Fatal("a client with the system's roots alone trusted the leaf of an Intercepted host")
	}
	if len(r.up.got()) != n {
		t.Fatal("the upstream got a request")
	}
}

// A target of the config whose name gives an address of the pod's own interfaces is refused by the
// dial guard, also for the Harness's exact target: such a dial reaches each listener of the pod
// (ADR-0059).
func TestAnExactTargetNeverReachesThePodsOwnAddress(t *testing.T) {
	own := netip.MustParseAddr("192.0.2.7")
	r := newRig(t, func(cfg map[string]any, o *Options) {
		cfg["targets"] = append(cfg["targets"].([]map[string]any), map[string]any{"id": "self", "url": "http://self.test/"})
		prevL := o.Lookup
		o.GuardOwn = func() ([]netip.Addr, error) { return []netip.Addr{own}, nil }
		o.Lookup = func(ctx context.Context, h string) ([]netip.Addr, error) {
			if h == "self.test" {
				return []netip.Addr{own}, nil
			}
			return prevL(ctx, h)
		}
	})
	res, err := http.Get("http://" + r.srv.Addr("harness") + "/self/a")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != 403 || !strings.Contains(string(b), "dial guard") {
		t.Fatalf("the Harness's exact target at the pod's own address: %d %q", res.StatusCode, b)
	}
}

// The swap changes only the forms of ADR-0059: the Stand-in alone, a scheme of TokenSchemes and the
// Stand-in, and, for a secret that states `basic`, a Basic pair whose password is the Stand-in. Another form is no
// swap: toward a bound host the request gets 403 and never leaves `proxy`; toward a bound host that
// an entry also names, the header is removed. So the upstream gets neither the Stand-in nor the
// value in such a form.
func TestSwapChangesOnlyTheFormsThatTheSecretStates(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	pair := func(u, p string) string { return "Basic " + base64.StdEncoding.EncodeToString([]byte(u+":"+p)) }
	n := len(r.up.got())
	for _, hdr := range []map[string]string{
		{"Authorization": "BogusScheme jr2-held-API_KEY"},
		{"Authorization": "Negotiate jr2-held-API_KEY"},
		{"Authorization": "token  jr2-held-API_KEY"},
		{"x-api-key": "Bearer2 jr2-held-API_KEY2"},
		// API_KEY does not state basic.
		{"Authorization": pair("u", "jr2-held-API_KEY")},
		{"Authorization": "Basic jr2-held-API_KEY"},
		// GIT_TOKEN states basic: the pair alone, not the scheme and a bare Stand-in.
		{"Authorization": "Basic jr2-held-GIT_TOKEN"},
	} {
		url := "https://api.test/"
		if strings.Contains(hdr["Authorization"], "GIT_TOKEN") {
			url = "https://git.test/"
		}
		if code, body, _ := r.do(c, "GET", url, hdr); code != 403 || !strings.Contains(body, "needs the stand-in") {
			t.Errorf("%v: %d %q, want 403", hdr, code, body)
		}
	}
	if got := r.up.got(); len(got) != n {
		t.Fatalf("a form that is not a swap reached the upstream: %+v", got[n:])
	}
	// Toward a bound host that an entry also names, the request goes on with the header removed.
	for _, v := range []string{"BogusScheme jr2-held-BOUND_OPEN", pair("u", "jr2-held-BOUND_OPEN")} {
		if code, _, _ := r.do(c, "GET", "https://bound-open.test/", map[string]string{"Authorization": v}); code != 200 {
			t.Fatalf("%q: %d", v, code)
		}
		if got := r.up.last(t).Header.Get("Authorization"); got != "" {
			t.Fatalf("%q: the upstream got %q", v, got)
		}
	}
	// The forms that the secret states are swapped; the scheme's case is kept.
	for v, want := range map[string]string{"bearer jr2-held-API_KEY": "bearer sk-real-1", "BEARER jr2-held-API_KEY": "BEARER sk-real-1",
		"token jr2-held-API_KEY": "token sk-real-1", "SSWS jr2-held-API_KEY": "SSWS sk-real-1"} {
		if code, _, _ := r.do(c, "GET", "https://api.test/", map[string]string{"Authorization": v}); code != 200 || r.up.last(t).Header.Get("Authorization") != want {
			t.Fatalf("%q: %d %q", v, code, r.up.last(t).Header.Get("Authorization"))
		}
	}
}
