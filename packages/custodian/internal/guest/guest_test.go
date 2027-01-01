package guest

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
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

	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/guestprobe"
	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
)

// The claims (ADR-0058, ADR-0084), on loopback: the guest agent dials, proves nothing, accepts only
// the pinned key, says its hello and then serves the peer's calls; a peer with another key gets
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

// peer is the Harness's side of one connection. Its Peer wants the Hello first.
type peer struct {
	*frametest.Peer
	conn net.Conn
}

func accept(t *testing.T, ln net.Listener) *peer {
	t.Helper()
	return peerAt(t, guestframe.AtHarness, acceptConn(t, ln))
}

func peerAt(t *testing.T, at guestframe.Reader, conn net.Conn) *peer {
	return &peer{Peer: frametest.NewPeer(t, at, conn, conn, false), conn: conn}
}

func acceptConn(t *testing.T, ln net.Listener) net.Conn {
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
		return r.c
	case <-time.After(10 * time.Second):
		t.Fatal("the guest agent did not dial")
		return nil
	}
}

// hello reads the Hello, and gives its value.
func (p *peer) hello() string { return p.Next(0).GetHello().GetValue() }

func TestTheGuestAgentSaysItsHelloAndServesEachKindOfCall(t *testing.T) {
	key, cert := harnessKey(t)
	ln := listen(t, cert)
	start(t, ln.Addr().String(), key)
	p := accept(t, ln)
	if hello := p.hello(); hello != "pod-value-1" {
		t.Fatalf("hello: %v", hello)
	}
	if st := p.conn.(*tls.Conn).ConnectionState(); st.Version != tls.VersionTLS13 || len(st.PeerCertificates) != 0 {
		t.Fatalf("TLS %x with %d client certificates; want TLS 1.3 and none", st.Version, len(st.PeerCertificates))
	}

	r := p.Run(frametest.Spawn("sh", "-c", "echo hi; exit 3"))
	if r.Stdout != "hi\n" || r.Exit.GetCode() != 3 {
		t.Fatalf("spawn: %+v", r)
	}

	dir := t.TempDir()
	file := filepath.Join(dir, "sub", "f.txt")
	read := &guestpb.Read{Path: &file, Max: new(uint64(100))}
	if m := p.Ask(&guestpb.Write{Path: &file, Data: []byte("body")}); m.GetDone() == nil {
		t.Fatalf("write: %v", m)
	}
	if m := p.Ask(read); string(m.GetReadResult().GetData()) != "body" {
		t.Fatalf("read: %v", m)
	}
	if st := p.Ask(&guestpb.Stat{Path: &file}).GetStatResult(); st.GetKind() != guestpb.StatKind_STAT_KIND_FILE || st.GetSize() != 4 {
		t.Fatalf("stat: %v", st)
	}
	m := p.Ask(&guestpb.Readdir{Path: new(filepath.Join(dir, "sub")), Max: new(uint32(10))})
	if len(m.GetReaddirResult().GetNames()) != 1 {
		t.Fatalf("readdir: %v", m)
	}
	if m := p.Ask(&guestpb.Unlink{Path: &file}); m.GetDone() == nil {
		t.Fatalf("unlink: %v", m)
	}
	frametest.WantError(t, "read after unlink", p.Ask(read), "ENOENT", "")
}

func TestAPeerWithAnotherKeyGetsNoHelloAndNoFrame(t *testing.T) {
	pinned, _ := harnessKey(t)
	_, other := harnessKey(t)
	ln := listen(t, other)
	stderr := start(t, ln.Addr().String(), pinned)
	for range 2 {
		// The handshake ends at the guest agent, so the read gets an error and no byte of data.
		conn := acceptConn(t, ln)
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		n, err := conn.Read(make([]byte, 1))
		if n != 0 || err == nil {
			t.Fatalf("read %d bytes, err %v: the guest agent sent data to a peer with another key", n, err)
		}
		_ = conn.Close()
	}
	// It dialed again: it does not exit because the peer was refused.
	if !strings.Contains(stderr.String(), "jr2.guest action=redial addr=") ||
		!strings.Contains(stderr.String(), "does not carry the Harness's Ed25519 key") {
		t.Fatalf("stderr: %q", stderr.String())
	}
}

// ADR-0058: the guest agent keeps no session, so each dial is a full handshake in which the peer
// proves its key, also toward a peer that gives a ticket (this test's listener gives one).
func TestTheGuestAgentResumesNoSession(t *testing.T) {
	key, cert := harnessKey(t)
	ln := listen(t, cert)
	start(t, ln.Addr().String(), key)
	for i := range 3 {
		p := accept(t, ln)
		p.hello()
		// An answer shows that the guest agent read what came before it, the ticket too.
		p.Ask(&guestpb.Stat{Path: new("/")})
		if p.conn.(*tls.Conn).ConnectionState().DidResume {
			t.Fatalf("connection %d resumed a session", i)
		}
		_ = p.conn.Close()
	}
}

func TestAConnectionThatEndsIsDialedAgainAndItsProcessesRunOn(t *testing.T) {
	key, cert := harnessKey(t)
	ln := listen(t, cert)
	start(t, ln.Addr().String(), key)

	p := accept(t, ln)
	p.hello()
	pid := int(p.Ask(frametest.Spawn("sleep", "30")).GetStarted().GetPid())
	if pid == 0 {
		t.Fatal("the spawn did not start")
	}
	defer func() { _ = syscall.Kill(-pid, syscall.SIGKILL) }()
	_ = p.conn.Close()

	// A frame that breaks the contract ends that connection too: dialed again.
	p2 := accept(t, ln)
	p2.hello()
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("the process of the first connection does not run: %v", err)
	}
	p2.Raw([]byte("not a frame\n"))
	p2.Ended()
	p3 := accept(t, ln)
	p3.hello()
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("the process of the first connection does not run: %v", err)
	}
	// The new connection serves, and its calls start at 1 again.
	if m := p3.Ask(&guestpb.Stat{Path: new("/")}); m.GetStatResult().GetKind() != guestpb.StatKind_STAT_KIND_DIRECTORY {
		t.Fatalf("stat: %v", m)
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
}

// Each value that the config takes makes a Hello that each peer reads, and the pattern holds a value to the limit of
// the definition.
func TestTheLongestHelloIsRead(t *testing.T) {
	limit := guestframe.LimitOf(&guestpb.Hello{}, "value")
	long := strings.Repeat("a", int(limit.GetMaxBytes()))
	if !valuePattern.MatchString(long) || valuePattern.MatchString(long+"a") {
		t.Errorf("the pattern and the limit of %d bytes differ", len(long))
	}
	for name, at := range map[string]guestframe.Reader{"harness": guestframe.AtHarness, "effector": guestframe.AtEffector} {
		start, message, err := at.Read(bytes.NewReader(Hello(long)))
		if err != nil || start != (guestframe.Start{Kind: guestframe.KindHello}) {
			t.Fatalf("%s: %v %v", name, start, err)
		}
		got := &guestpb.FromGuest{}
		if r := guestframe.Decode(message, got); r != nil || got.GetHello().GetValue() != long {
			t.Errorf("%s: %v", name, r)
		}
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
	harness, effector := accept(t, hLn), peerAt(t, guestframe.AtEffector, acceptConn(t, eLn))
	if h := harness.hello(); h != "harness-value-1" {
		t.Fatalf("the Harness's hello: %v", h)
	}
	if h := effector.hello(); h != "effector-value-1" {
		t.Fatalf("the Effector's hello: %v", h)
	}
	// Each connection keeps to the bound of its own peer: the Effector's is 256 KiB for each answer.
	file := filepath.Join(t.TempDir(), "f")
	if err := os.WriteFile(file, make([]byte, 256<<10), 0o600); err != nil {
		t.Fatal(err)
	}
	read := func() proto.Message { return &guestpb.Read{Path: &file, Max: new(uint64(1 << 20))} }
	if m := harness.Ask(read()); len(m.GetReadResult().GetData()) != 256<<10 {
		t.Fatalf("at the Harness: %v", m.GetError())
	}
	frametest.WantError(t, "at the Effector", effector.Ask(read()), "EOVERFLOW", "")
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
	p.hello()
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
