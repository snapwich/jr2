package guestwire

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/snapwich/jr2/effector/internal/custodian"
	"github.com/snapwich/jr2/effector/internal/guest"
	"github.com/snapwich/jr2/effector/internal/spawner"
)

type rig struct {
	l    *Listener
	addr string
	pub  ed25519.PublicKey
	log  *lines
}

type lines struct {
	mu sync.Mutex
	b  []string
}

func (l *lines) add(s string) { l.mu.Lock(); l.b = append(l.b, s); l.mu.Unlock() }
func (l *lines) all() string  { l.mu.Lock(); defer l.mu.Unlock(); return strings.Join(l.b, "\n") }

func newRig(t *testing.T, values ...string) *rig {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := custodian.Certificate(priv)
	if err != nil {
		t.Fatal(err)
	}
	log := &lines{}
	l := NewListener(custodian.GuestTLS(cert), log.add)
	for _, v := range values {
		if err := l.Expect(v); err != nil {
			t.Fatal(err)
		}
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = l.Serve(ln) }()
	t.Cleanup(func() { _ = ln.Close(); l.Close() })
	return &rig{l: l, addr: ln.Addr().String(), pub: pub, log: log}
}

// startGuest runs the guest agent's loop to the Effector in this process, as jr2-guest does.
func (r *rig) startGuest(t *testing.T, key ed25519.PublicKey, value string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		guest.RunEffector(ctx, guest.Config{Effector: r.addr, EffectorKey: key, EffectorValue: value}, spawner.Options{},
			io.Discard)
		close(done)
	}()
	t.Cleanup(func() { cancel(); <-done })
}

func short(t *testing.T, d time.Duration) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), d)
	t.Cleanup(cancel)
	return ctx
}

// ADR-0068, ADR-0084: a guest agent that pins the Effector's key and gives the expected value is
// the Effector's peer, and the Effector runs a process in its pod and reads one of its files on
// that connection.
func TestAGuestAgentWithTheValueIsThePeerAndServesFrames(t *testing.T) {
	r := newRig(t, "sandbox-value")
	r.startGuest(t, r.pub, "sandbox-value")
	conn, err := r.l.Peer(short(t, 10*time.Second), "sandbox-value")
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	exit, err := conn.Run(short(t, 10*time.Second), Spawn{Argv: []string{"/bin/sh", "-c", "printf hello; echo oops >&2; exit 3"},
		Env: map[string]string{"PATH": "/usr/bin:/bin"}, Cwd: "/", Stdout: &out, MaxStdout: 100})
	if err != nil || exit.Code != 3 || out.String() != "hello" || !strings.Contains(exit.Stderr, "oops") {
		t.Fatalf("got %+v %q %v", exit, out.String(), err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "f"), bytes.Repeat([]byte("x"), 300<<10), 0o644); err != nil {
		t.Fatal(err)
	}
	s, err := conn.OpenStream(short(t, 10*time.Second), dir, "f", 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(s)
	_ = s.Close()
	if err != nil || len(got) != 300<<10 || s.Size != 300<<10 || s.Links != 1 {
		t.Fatalf("read %d bytes, size %d, links %d: %v", len(got), s.Size, s.Links, err)
	}
	// Over the bound: refused before any byte.
	if _, err := conn.OpenStream(short(t, 10*time.Second), dir, "f", 1024); !Is(err, "ETOOLARGE") {
		t.Fatalf("got %v", err)
	}
}

// ADR-0084: a connection whose hello gives another value is refused, and is never a peer: neither
// the Sandbox nor another pod can answer in the place of the one that has the value.
func TestAGuestAgentWithAWrongValueIsRefused(t *testing.T) {
	r := newRig(t, "sandbox-value")
	r.startGuest(t, r.pub, "another-value")
	if _, err := r.l.Peer(short(t, 1500*time.Millisecond), "sandbox-value"); err == nil {
		t.Fatal("a guest agent with another value became the peer")
	}
	if !strings.Contains(r.log.all(), "jr2.effector action=refuse listener=guest-agent reason=value msg=") ||
		!strings.Contains(r.log.all(), "not of a pod that this Effector expects") {
		t.Fatalf("log: %s", r.log.all())
	}
	// A value that is forgotten is refused too.
	r.l.Forget("sandbox-value")
	r.startGuest(t, r.pub, "sandbox-value")
	if _, err := r.l.Peer(short(t, 1500*time.Millisecond), "sandbox-value"); err == nil {
		t.Fatal("a forgotten value became the peer")
	}
}

// ADR-0068: one value names one pod. A second Expect of a value that is expected is refused, and
// the live connection of the first stays.
func TestAValueThatIsExpectedAlreadyIsRefused(t *testing.T) {
	r := newRig(t, "sandbox-value")
	r.startGuest(t, r.pub, "sandbox-value")
	conn, err := r.l.Peer(short(t, 10*time.Second), "sandbox-value")
	if err != nil {
		t.Fatal(err)
	}
	if err := r.l.Expect("sandbox-value"); !errors.Is(err, ErrValueInUse) {
		t.Fatalf("got %v", err)
	}
	if conn.IsDone() {
		t.Fatal("the refused Expect closed the live connection")
	}
	if err := r.l.Expect("command-value"); err != nil {
		t.Fatal(err)
	}
}

// ADR-0058: a guest agent that pins another key ends the handshake: it sends no hello, and no
// connection is made.
func TestAGuestAgentThatPinsAnotherKeyNeverConnects(t *testing.T) {
	r := newRig(t, "sandbox-value")
	other, _, _ := ed25519.GenerateKey(rand.Reader)
	r.startGuest(t, other, "sandbox-value")
	if _, err := r.l.Peer(short(t, 1500*time.Millisecond), "sandbox-value"); err == nil {
		t.Fatal("a guest agent that pins another key connected")
	}
}

// ADR-0084: the places in the handshake are bounded by source address. A pod that holds many
// connections open in the handshake (here 127.0.0.2) fills only its own places: the hello of a
// guest agent at another address (127.0.0.1) still comes in.
func TestAFloodFromOneAddressDoesNotStopTheHelloOfAnother(t *testing.T) {
	r := newRig(t, "command-value")
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	t.Cleanup(func() { cancel(); wg.Wait() })
	d := net.Dialer{LocalAddr: &net.TCPAddr{IP: net.ParseIP("127.0.0.2")}}
	for range 16 {
		wg.Go(func() {
			for ctx.Err() == nil {
				c, err := d.DialContext(ctx, "tcp", r.addr)
				if err != nil {
					time.Sleep(10 * time.Millisecond)
					continue
				}
				// Held, with no byte sent, until the Effector closes it or the test ends.
				go func() { <-ctx.Done(); _ = c.Close() }()
				_, _ = c.Read(make([]byte, 1))
				_ = c.Close()
			}
		})
	}
	// The flood holds its places first.
	time.Sleep(300 * time.Millisecond)
	r.startGuest(t, r.pub, "command-value")
	if _, err := r.l.Peer(short(t, 10*time.Second), "command-value"); err != nil {
		t.Fatalf("the hello of another address did not come in: %v", err)
	}
	if !strings.Contains(r.log.all(), "jr2.effector action=refuse listener=guest-agent reason=per-address msg=") {
		t.Fatalf("the flood was not bounded by its address: %s", r.log.all())
	}
}

// ADR-0084: a hello that is too long, not JSON, or late is refused; the listener is told nothing
// more, and holds no more than a hello's bytes.
func TestABadHelloIsRefused(t *testing.T) {
	old := HelloTimeout
	HelloTimeout = 500 * time.Millisecond
	t.Cleanup(func() { HelloTimeout = old })
	r := newRig(t, "v")
	dial := func() *tls.Conn {
		c, err := tls.Dial("tcp", r.addr, &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS13}) //nolint:gosec // a test
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		return c
	}
	for _, hello := range []string{
		strings.Repeat("a", 300) + "\n",
		`{"op":"hello","value":"v","more":1}` + "\n",
		`{"op":"hi","value":"v"}` + "\n",
		`not json` + "\n",
		`{"op":"hello","value":"v"}`, // no newline: late
	} {
		c := dial()
		_, _ = c.Write([]byte(hello))
		_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
		if _, err := c.Read(make([]byte, 1)); err == nil {
			t.Fatalf("%q: the connection was kept", hello)
		}
	}
	if _, err := r.l.Peer(short(t, 200*time.Millisecond), "v"); err == nil {
		t.Fatal("a bad hello became the peer")
	}
}

// ADR-0084: a second good connection with the same value replaces the live one; the old one's calls
// fail.
func TestASecondConnectionReplacesTheLiveOne(t *testing.T) {
	r := newRig(t, "v")
	r.startGuest(t, r.pub, "v")
	first, err := r.l.Peer(short(t, 10*time.Second), "v")
	if err != nil {
		t.Fatal(err)
	}
	r.startGuest(t, r.pub, "v")
	select {
	case <-first.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("the first connection was not closed")
	}
	second, err := r.l.Peer(short(t, 10*time.Second), "v")
	if err != nil || second == first {
		t.Fatalf("got %v", err)
	}
	if !strings.Contains(r.log.all(), "jr2.effector action=replace listener=guest-agent msg=") {
		t.Fatalf("log: %s", r.log.all())
	}
}

// A guest agent that lies on the wire: a frame too long, or not JSON, ends the connection; a
// process whose output passes the bound is killed; a stream that sends more than its credit, or
// never ends, fails within its context.
func TestALyingGuestAgentCannotHoldOrFloodTheEffector(t *testing.T) {
	a, b := net.Pipe()
	conn := NewConn(a)
	t.Cleanup(conn.Close)
	go func() {
		_, _ = b.Write([]byte(strings.Repeat("x", MaxFrame+10) + "\n"))
	}()
	select {
	case <-conn.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("a frame too long did not end the connection")
	}

	// A real guest agent whose process writes forever.
	a, b = net.Pipe()
	go spawner.ServeWith(b, b, io.Discard, spawner.Options{})
	conn = NewConn(a)
	t.Cleanup(conn.Close)
	_, err := conn.Run(short(t, 10*time.Second), Spawn{Argv: []string{"/bin/sh", "-c", "yes"},
		Env: map[string]string{"PATH": "/usr/bin:/bin"}, Cwd: "/", Stdout: io.Discard, MaxStdout: 1 << 20})
	var big *ErrTooLarge
	if err == nil || !errors.As(err, &big) {
		t.Fatalf("got %v", err)
	}
	// One that never ends and writes nothing: the context ends it.
	_, err = conn.Run(short(t, 500*time.Millisecond), Spawn{Argv: []string{"/bin/sleep", "60"},
		Env: map[string]string{"PATH": "/usr/bin:/bin"}, Cwd: "/", Stdout: io.Discard, MaxStdout: 10})
	if err == nil {
		t.Fatal("a process that never ends ended the call")
	}

	// A fake guest agent that sends past its credit.
	a, b = net.Pipe()
	conn = NewConn(a)
	t.Cleanup(conn.Close)
	go func() {
		rd := make([]byte, 4096)
		n, _ := b.Read(rd)
		id := between(string(rd[:n]), `"id":"`, `"`)
		go func() { _, _ = io.Copy(io.Discard, b) }()
		_, _ = b.Write([]byte(`{"id":"` + id + `","op":"opened","size":10,"links":1}` + "\n"))
		chunk := `{"id":"` + id + `","op":"data","data":"` + strings.Repeat("QUFB", 16<<10) + `"}` + "\n"
		for range 8 {
			if _, err := b.Write([]byte(chunk)); err != nil {
				return
			}
		}
	}()
	s, err := conn.OpenStream(short(t, 5*time.Second), "/", "x", 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	// Read nothing for a while: the guest agent sends past the window, which the Effector refuses
	// rather than hold.
	time.Sleep(500 * time.Millisecond)
	if _, err := io.ReadAll(s); err == nil || !strings.Contains(err.Error(), "credit") {
		t.Fatalf("a stream past its credit: %v", err)
	}

	// A fake guest agent whose stream never ends: the stream's context ends the read.
	a, b = net.Pipe()
	conn = NewConn(a)
	t.Cleanup(conn.Close)
	go func() {
		rd := make([]byte, 4096)
		n, _ := b.Read(rd)
		id := between(string(rd[:n]), `"id":"`, `"`)
		go func() { _, _ = io.Copy(io.Discard, b) }()
		_, _ = b.Write([]byte(`{"id":"` + id + `","op":"opened","size":10,"links":1}` + "\n"))
	}()
	s, err = conn.OpenStream(short(t, time.Second), "/", "x", 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadAll(s); err == nil {
		t.Fatal("a stream that never ends was read to an end")
	}
}

func between(s, from, to string) string {
	_, rest, _ := strings.Cut(s, from)
	v, _, _ := strings.Cut(rest, to)
	return v
}
