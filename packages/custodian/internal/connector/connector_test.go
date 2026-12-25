package connector

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/dialguard"
)

// lookup answers each name of the test: git and other.example.com are loopback, inner.example.com is a
// private address.
func lookup(_ context.Context, host string) ([]netip.Addr, error) {
	switch host {
	case "inner.example.com":
		return []netip.Addr{netip.MustParseAddr("10.255.255.1")}, nil
	case "git.example.com", "other.example.com":
		return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
}

func start(t *testing.T, exact func(string) bool) *Connector {
	t.Helper()
	c, err := Start(Options{
		// The test's upstream listens on loopback, which the guard always refuses.
		Guard:  &dialguard.Guard{TestExempt: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}},
		Lookup: lookup,
		Exact:  exact,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

func onlyGit(host string) bool { return host == "git.example.com" }

// raw sends a request's head to the connector and answers the status line of its answer.
func raw(t *testing.T, c *Connector, head string) string {
	t.Helper()
	conn, err := net.Dial("tcp", strings.TrimPrefix(c.URL(), "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := io.WriteString(conn, head); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		t.Fatalf("no answer: %v", err)
	}
	return strings.TrimSpace(line)
}

// A client that uses the connector as its proxy reaches an upstream over CONNECT (https) and in
// absolute form (http), by a name that only the connector's lookup knows.
func TestAClientReachesItsTargetThroughTheConnector(t *testing.T) {
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "plain "+r.Host)
	}))
	t.Cleanup(plain.Close)
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "tls")
	}))
	t.Cleanup(tlsSrv.Close)
	c := start(t, onlyGit)
	proxy, _ := url.Parse(c.URL())
	client := tlsSrv.Client()
	client.Transport.(*http.Transport).Proxy = http.ProxyURL(proxy)
	for target, want := range map[string]string{
		"http://git.example.com:" + port(plain.URL) + "/x":  "plain git.example.com:" + port(plain.URL),
		"https://git.example.com:" + port(tlsSrv.URL) + "/": "tls",
	} {
		res, err := client.Get(target)
		if err != nil {
			t.Fatalf("%s: %v", target, err)
		}
		body, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if string(body) != want {
			t.Fatalf("%s: %q, want %q", target, body, want)
		}
	}
	if r := c.Refused(); len(r) != 0 {
		t.Fatalf("refused %v", r)
	}
}

func port(raw string) string {
	u, _ := url.Parse(raw)
	return u.Port()
}

// A target that the config does not name exactly reaches no private address: the guard refuses
// the dial, and the answer and Refused name the guard's reason. The name that the config names
// exactly reaches it.
func TestTheGuardJudgesEachDialOfTheConnector(t *testing.T) {
	c := start(t, onlyGit)
	line := raw(t, c, "CONNECT inner.example.com:443 HTTP/1.1\r\nHost: inner.example.com:443\r\n\r\n")
	if !strings.HasPrefix(line, "HTTP/1.1 403 ") || !strings.Contains(line, "the dial guard refuses 10.255.255.1 (private)") {
		t.Fatalf("got %q", line)
	}
	if r := c.Refused(); len(r) != 1 || !strings.Contains(r[0], "10.255.255.1 (private) for inner.example.com:443") {
		t.Fatalf("refused %v", r)
	}
	line = raw(t, c, "GET http://inner.example.com/x HTTP/1.1\r\nHost: inner.example.com\r\n\r\n")
	if !strings.HasPrefix(line, "HTTP/1.1 403 ") {
		t.Fatalf("got %q", line)
	}
	// Named exactly, the private address passes the guard (the test's network has no such host, so
	// the connect itself fails, or ends at the dial's bound).
	exact := start(t, func(h string) bool { return h == "inner.example.com" })
	exact.opts.Guard.Timeout = 200 * time.Millisecond
	line = raw(t, exact, "CONNECT inner.example.com:443 HTTP/1.1\r\nHost: inner.example.com:443\r\n\r\n")
	if strings.Contains(line, "dial guard") {
		t.Fatalf("an exact name was refused: %q", line)
	}
	// Loopback is always refused, also for an exact name, without the test's exemption.
	loop, err := Start(Options{Lookup: lookup, Exact: func(string) bool { return true }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(loop.Close)
	line = raw(t, loop, "CONNECT git.example.com:443 HTTP/1.1\r\nHost: git.example.com:443\r\n\r\n")
	if !strings.Contains(line, "the dial guard refuses 127.0.0.1 (loopback)") {
		t.Fatalf("got %q", line)
	}
}

// A request that is not a CONNECT and not an http request in absolute form is refused, and dials
// nothing: a request in origin form, and one in absolute form for https.
func TestAPlainRequestToTheConnectorIsRefused(t *testing.T) {
	c := start(t, onlyGit)
	for _, head := range []string{
		"GET /info/lfs/objects/abc HTTP/1.1\r\nHost: git.example.com\r\n\r\n",
		"PUT /up/abc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n",
		"GET https://git.example.com/x HTTP/1.1\r\nHost: git.example.com\r\n\r\n",
	} {
		if line := raw(t, c, head); !strings.HasPrefix(line, "HTTP/1.1 405 ") {
			t.Fatalf("%q: got %q", head, line)
		}
	}
	if r := c.Refused(); len(r) != 0 {
		t.Fatalf("refused %v", r)
	}
}

// A name that no lookup answers is refused with the lookup's words.
func TestALookupThatFailsIsNamed(t *testing.T) {
	c := start(t, onlyGit)
	line := raw(t, c, "CONNECT nowhere.example.com:443 HTTP/1.1\r\nHost: nowhere.example.com:443\r\n\r\n")
	if !strings.HasPrefix(line, "HTTP/1.1 502 ") || !strings.Contains(line, "the lookup of nowhere.example.com failed") {
		t.Fatalf("got %q", line)
	}
}

// Log gets one log line for each refused dial, with the refusal's words as its error.
func TestARefusalIsALogLine(t *testing.T) {
	var lines []string
	c, err := Start(Options{Lookup: lookup, Log: func(line string) { lines = append(lines, line) }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	_ = raw(t, c, "CONNECT inner.example.com:443 HTTP/1.1\r\nHost: inner.example.com:443\r\n\r\n")
	c.Close()
	want := `jr2.connector action=refuse error="dial tcp 10.255.255.1:443: the dial guard refuses 10.255.255.1 (private) for inner.example.com:443"`
	if len(lines) != 1 || lines[0] != want {
		t.Fatalf("lines %q, want %q", lines, want)
	}
}

// Close ends a dial in flight at once: it does not wait for the dial's own bound of 30 seconds.
func TestCloseEndsADialInFlight(t *testing.T) {
	dialing := make(chan struct{})
	c, err := Start(Options{Lookup: func(ctx context.Context, _ string) ([]netip.Addr, error) {
		close(dialing)
		<-ctx.Done()
		return nil, ctx.Err()
	}})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.Dial("tcp", strings.TrimPrefix(c.URL(), "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := io.WriteString(conn, "CONNECT slow.example.com:443 HTTP/1.1\r\nHost: slow.example.com:443\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-dialing:
	case <-time.After(10 * time.Second):
		t.Fatal("the connector did not dial")
	}
	done := make(chan struct{})
	go func() { c.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Close waited for the dial in flight")
	}
}

// The head of a request that the connector reads is bounded: a larger one gets 431, and the
// connector reads no more of it.
func TestTheHeadOfARequestIsBounded(t *testing.T) {
	c := start(t, onlyGit)
	head := "CONNECT git.example.com:443 HTTP/1.1\r\nHost: git.example.com:443\r\nX-Big: " +
		strings.Repeat("a", maxHead) + "\r\n\r\n"
	conn, err := net.Dial("tcp", strings.TrimPrefix(c.URL(), "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	go func() { _, _ = io.WriteString(conn, head) }()
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil || !strings.HasPrefix(line, "HTTP/1.1 431 ") {
		t.Fatalf("the answer: %q %v", line, err)
	}
	// A head under the bound passes.
	if got := raw(t, c, "CONNECT nowhere.invalid:443 HTTP/1.1\r\nX-Big: "+strings.Repeat("a", maxHead/2)+"\r\n\r\n"); strings.Contains(got, "431") {
		t.Fatalf("a head under the bound: %q", got)
	}
}
