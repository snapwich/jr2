package guest

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"io"
	"maps"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/snapwich/jr2/effector/internal/guestprobe"
	"github.com/snapwich/jr2/effector/internal/spawner"
)

// The claims (ADR-0058, ADR-0084), on loopback: the guest agent dials, proves nothing, accepts only
// the pinned key, says its hello and then serves the spawner's frames; a peer with another key gets
// no byte of the guest agent's own; a connection that ends is dialed again, and a process that was
// running then is still running after.

func init() {
	MinBackoff = 10 * time.Millisecond
	MaxBackoff = 50 * time.Millisecond
}

// harnessKey is a test Harness's key pair and a self-signed certificate for it.
func harnessKey(t *testing.T) (ed25519.PublicKey, tls.Certificate) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "a name the guest agent does not read"},
		// A date long past: the guest agent reads no date.
		NotBefore: time.Unix(0, 0),
		NotAfter:  time.Unix(1, 0),
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, priv)
	if err != nil {
		t.Fatal(err)
	}
	return pub, tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}
}

// listen is a test Harness's listener for the guest agent.
func listen(t *testing.T, cert tls.Certificate) net.Listener {
	t.Helper()
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS13,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	return ln
}

// start runs the guest agent until the test ends.
func start(t *testing.T, addr string, key ed25519.PublicKey) *syncBuffer {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	stderr := &syncBuffer{}
	done := make(chan struct{})
	go func() {
		defer close(done)
		Run(ctx, Config{Harness: addr, Key: key, HarnessValue: "pod-value-1"}, spawner.Options{}, stderr)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return stderr
}

type syncBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// peer is the Harness's side of one connection.
type peer struct {
	t    *testing.T
	conn net.Conn
	r    *bufio.Reader
}

func accept(t *testing.T, ln net.Listener) *peer {
	t.Helper()
	type res struct {
		c   net.Conn
		err error
	}
	ch := make(chan res, 1)
	go func() {
		c, err := ln.Accept()
		ch <- res{c, err}
	}()
	select {
	case r := <-ch:
		if r.err != nil {
			t.Fatal(r.err)
		}
		_ = r.c.SetDeadline(time.Now().Add(20 * time.Second))
		return &peer{t: t, conn: r.c, r: bufio.NewReader(r.c)}
	case <-time.After(10 * time.Second):
		t.Fatal("the guest agent did not dial")
		return nil
	}
}

func (p *peer) line() map[string]any {
	p.t.Helper()
	b, err := p.r.ReadBytes('\n')
	if err != nil {
		p.t.Fatalf("read a frame: %v", err)
	}
	var f map[string]any
	if err := json.Unmarshal(b, &f); err != nil {
		p.t.Fatalf("not JSON: %q", b)
	}
	return f
}

func (p *peer) send(f map[string]any) {
	p.t.Helper()
	b, _ := json.Marshal(f)
	if _, err := p.conn.Write(append(b, '\n')); err != nil {
		p.t.Fatalf("send: %v", err)
	}
}

// call sends f and reads frames until the last one of its id (`exit`, `ok` or `error`).
func (p *peer) call(f map[string]any) []map[string]any {
	p.t.Helper()
	p.send(f)
	var got []map[string]any
	for {
		fr := p.line()
		if fr["id"] != f["id"] {
			p.t.Fatalf("a frame of another id: %v", fr)
		}
		got = append(got, fr)
		switch fr["op"] {
		case "exit", "ok", "error":
			return got
		}
		if fr["op"] == "started" && f["wantStarted"] == true {
			return got
		}
	}
}

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func TestTheGuestAgentSaysItsHelloAndServesEachOp(t *testing.T) {
	key, cert := harnessKey(t)
	ln := listen(t, cert)
	start(t, ln.Addr().String(), key)
	p := accept(t, ln)
	if hello := p.line(); hello["op"] != "hello" || hello["value"] != "pod-value-1" || len(hello) != 2 {
		t.Fatalf("hello: %v", hello)
	}
	if st := p.conn.(*tls.Conn).ConnectionState(); st.Version != tls.VersionTLS13 || len(st.PeerCertificates) != 0 {
		t.Fatalf("TLS %x with %d client certificates; want TLS 1.3 and none", st.Version, len(st.PeerCertificates))
	}

	frames := p.call(map[string]any{"op": "spawn", "id": "s1", "argv": []string{"sh", "-c", "echo hi; exit 3"},
		"env": map[string]string{"PATH": os.Getenv("PATH")}, "cwd": "/"})
	if frames[0]["op"] != "started" {
		t.Fatalf("spawn: %v", frames)
	}
	var outB strings.Builder
	for _, f := range frames {
		if f["op"] == "out" {
			b, _ := base64.StdEncoding.DecodeString(f["data"].(string))
			outB.Write(b)
		}
	}
	out := outB.String()
	last := frames[len(frames)-1]
	if out != "hi\n" || last["op"] != "exit" || last["code"] != float64(3) {
		t.Fatalf("spawn: out %q, last %v", out, last)
	}

	dir := t.TempDir()
	file := filepath.Join(dir, "sub", "f.txt")
	if f := p.call(map[string]any{"op": "write", "id": "w", "path": file, "data": b64("body")}); f[0]["op"] != "ok" {
		t.Fatalf("write: %v", f)
	}
	if f := p.call(map[string]any{"op": "read", "id": "r", "path": file}); f[0]["data"] != b64("body") {
		t.Fatalf("read: %v", f)
	}
	if f := p.call(map[string]any{"op": "stat", "id": "st", "path": file}); f[0]["kind"] != "file" || f[0]["size"] != float64(4) {
		t.Fatalf("stat: %v", f)
	}
	if f := p.call(map[string]any{"op": "readdir", "id": "d", "path": filepath.Join(dir, "sub")}); f[0]["op"] != "ok" ||
		len(f[0]["names"].([]any)) != 1 {
		t.Fatalf("readdir: %v", f)
	}
	if f := p.call(map[string]any{"op": "unlink", "id": "u", "path": file}); f[0]["op"] != "ok" {
		t.Fatalf("unlink: %v", f)
	}
	if f := p.call(map[string]any{"op": "read", "id": "r2", "path": file}); f[0]["op"] != "error" || f[0]["code"] != "ENOENT" {
		t.Fatalf("read after unlink: %v", f)
	}
}

func TestAPeerWithAnotherKeyGetsNoHelloAndNoFrame(t *testing.T) {
	pinned, _ := harnessKey(t)
	_, other := harnessKey(t)
	ln := listen(t, other)
	stderr := start(t, ln.Addr().String(), pinned)
	for range 2 {
		// The handshake ends at the guest agent, so the read gets an error and no byte of data.
		p := accept(t, ln)
		_ = p.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		n, err := p.conn.Read(make([]byte, 1))
		if n != 0 || err == nil {
			t.Fatalf("read %d bytes, err %v: the guest agent sent data to a peer with another key", n, err)
		}
		_ = p.conn.Close()
	}
	// It dialed again: it does not exit because the peer was refused.
	if !strings.Contains(stderr.String(), "jr2.guest action=redial addr=") ||
		!strings.Contains(stderr.String(), "does not carry the Harness's Ed25519 key") {
		t.Fatalf("stderr: %q", stderr.String())
	}
}

func TestAConnectionThatEndsIsDialedAgainAndItsProcessesRunOn(t *testing.T) {
	key, cert := harnessKey(t)
	ln := listen(t, cert)
	start(t, ln.Addr().String(), key)

	p := accept(t, ln)
	p.line() // hello
	f := p.call(map[string]any{"op": "spawn", "id": "long", "argv": []string{"sleep", "30"},
		"env": map[string]string{"PATH": os.Getenv("PATH")}, "cwd": "/", "wantStarted": true})
	if f[0]["op"] != "started" {
		t.Fatalf("spawn: %v", f)
	}
	pid := int(f[0]["pid"].(float64))
	defer func() { _ = syscall.Kill(-pid, syscall.SIGKILL) }()
	_ = p.conn.Close()

	// A frame that breaks the contract ends that connection too: dialed again.
	p2 := accept(t, ln)
	if hello := p2.line(); hello["op"] != "hello" {
		t.Fatalf("hello: %v", hello)
	}
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("the process of the first connection does not run: %v", err)
	}
	if _, err := io.WriteString(p2.conn, "not json\n"); err != nil {
		t.Fatal(err)
	}
	p3 := accept(t, ln)
	if hello := p3.line(); hello["op"] != "hello" {
		t.Fatalf("hello: %v", hello)
	}
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("the process of the first connection does not run: %v", err)
	}
	// The new connection serves.
	if f := p3.call(map[string]any{"op": "stat", "id": "x", "path": "/"}); f[0]["kind"] != "directory" {
		t.Fatalf("stat: %v", f)
	}
}

func TestTheConfigIsCheckedAtStart(t *testing.T) {
	key := base64.StdEncoding.EncodeToString(make([]byte, 32))
	good := map[string]string{
		EnvHarness:       "harness.example:7443",
		EnvKey:           key,
		EnvHarnessValue:  "abc-123",
		EnvEffector:      "effector.example:7444",
		EnvEffectorKey:   key,
		EnvEffectorValue: "def-456",
	}
	c, err := ConfigFromEnv(func(k string) string { return good[k] })
	if err != nil {
		t.Fatalf("a good config: %v", err)
	}
	if c.HarnessValue != "abc-123" || c.EffectorValue != "def-456" {
		t.Fatalf("each listener's value: %+v", c)
	}
	for name, change := range map[string][2]string{
		"no harness":                    {EnvHarness, ""},
		"a harness no port":             {EnvHarness, "harness.example"},
		"no key":                        {EnvKey, ""},
		"a key not base64":              {EnvKey, "!!"},
		"a short key":                   {EnvKey, base64.StdEncoding.EncodeToString(make([]byte, 31))},
		"no Harness value":              {EnvHarnessValue, ""},
		"a value with a quote":          {EnvHarnessValue, `a"b`},
		"a value too long":              {EnvHarnessValue, strings.Repeat("a", 201)},
		"no Effector value":             {EnvEffectorValue, ""},
		"an Effector value with space":  {EnvEffectorValue, "a b"},
		"the same value for both peers": {EnvEffectorValue, "abc-123"},
	} {
		env := maps.Clone(good)
		env[change[0]] = change[1]
		_, err := ConfigFromEnv(func(k string) string { return env[k] })
		if err == nil || strings.Contains(err.Error(), "\n") {
			t.Errorf("%s: err %v; want one line", name, err)
		}
	}
	if len(Hello(strings.Repeat("a", 200))) > 256 {
		t.Fatal("the longest hello is longer than the Harness reads")
	}
}

// ADR-0084: the guest agent gives each listener of its Custodian its own value: the Harness's to
// the Harness, the Effector's to the Effector. Neither peer sees the other's value.
func TestTheGuestAgentGivesEachListenerItsOwnValue(t *testing.T) {
	hKey, hCert := harnessKey(t)
	eKey, eCert := harnessKey(t)
	hLn, eLn := listen(t, hCert), listen(t, eCert)
	cfg, err := ConfigFromEnv(func(k string) string {
		return map[string]string{
			EnvHarness: hLn.Addr().String(), EnvKey: base64.StdEncoding.EncodeToString(hKey), EnvHarnessValue: "harness-value-1",
			EnvEffector: eLn.Addr().String(), EnvEffectorKey: base64.StdEncoding.EncodeToString(eKey),
			EnvEffectorValue: "effector-value-1",
		}[k]
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	var loops sync.WaitGroup
	loops.Go(func() { Run(ctx, cfg, spawner.Options{}, io.Discard) })
	loops.Go(func() { RunEffector(ctx, cfg, spawner.Options{}, io.Discard) })
	t.Cleanup(func() { cancel(); loops.Wait() })
	if h := accept(t, hLn).line(); h["op"] != "hello" || h["value"] != "harness-value-1" {
		t.Fatalf("the Harness's hello: %v", h)
	}
	if h := accept(t, eLn).line(); h["op"] != "hello" || h["value"] != "effector-value-1" {
		t.Fatalf("the Effector's hello: %v", h)
	}
}

// ADR-0063: the guest agent's answer to its probe is ready only while it holds each connection
// that its config names: after the hello, and not after the connection ends.
func TestHeldSaysReadyOnlyWhileEachConnectionIsHeld(t *testing.T) {
	key, cert := harnessKey(t)
	ln := listen(t, cert)
	held := NewHeld(Config{Harness: ln.Addr().String()})
	if s := held.State(); s != "waiting: the Harness's connection" {
		t.Fatalf("before a dial: %q", s)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		Run(ctx, Config{Harness: ln.Addr().String(), Key: key, HarnessValue: "pod-value-1"}, spawner.Options{}, io.Discard,
			&held.Harness)
	}()
	t.Cleanup(func() { cancel(); <-done })
	p := accept(t, ln)
	p.line() // hello
	waitFor(t, func() bool { return held.State() == guestprobe.Ready })
	_ = p.conn.Close()
	waitFor(t, func() bool { return held.State() != guestprobe.Ready })
	both := NewHeld(Config{Harness: "h:1", Effector: "e:2"})
	both.Harness.Store(true)
	if s := both.State(); s != "waiting: the Effector's connection" {
		t.Fatalf("a Sandbox with the Effector's connection away: %q", s)
	}
	if s := NewHeld(Config{Effector: "e:2"}).State(); s != "waiting: the Effector's connection" {
		t.Fatalf("a Command pod: %q", s)
	}
}

func waitFor(t *testing.T, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal("not within 10 s")
		}
		time.Sleep(10 * time.Millisecond)
	}
}
