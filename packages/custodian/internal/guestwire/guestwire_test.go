package guestwire

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"errors"
	"io"
	"math"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/identity"
	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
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
	cert, err := identity.Certificate(priv)
	if err != nil {
		t.Fatal(err)
	}
	log := &lines{}
	l := NewListener(identity.GuestTLS(cert), log.add)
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

// hello is the frame of a Hello with value.
func hello(value string) []byte { return guest.Hello(value) }

// ADR-0084: a first frame that is too long, is no Hello, is not whole, or is late is refused; the listener tells it
// nothing, and reads no more of it than a Hello's bytes.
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
	good := hello("v")
	for name, first := range map[string][]byte{
		"JSON":                       []byte(`{"op":"hello","value":"v"}` + "\n"),
		"a length above the bound":   {0, 0, 1, 1},
		"a value that is too long":   hello(strings.Repeat("a", 201)),
		"another frame":              {0, 0, 0, 6, 0x08, 0x01, 0x2a, 0x02, 0x08, 0x02},
		"a field that has no name":   {0, 0, 0, 9, 0x08, 0x00, 0x12, 0x05, 0x0a, 0x01, 'v', 0x10, 0x01},
		"a frame that is cut":        good[:len(good)-1],
		"a length alone":             good[:4],
		"a Hello with a call number": {0, 0, 0, 7, 0x08, 0x01, 0x12, 0x03, 0x0a, 0x01, 'v'},
	} {
		c := dial()
		_, _ = c.Write(first)
		_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
		var late net.Error
		if n, err := c.Read(make([]byte, 1)); n != 0 || err == nil || errors.As(err, &late) && late.Timeout() {
			t.Fatalf("%s: the connection was kept: %v", name, err)
		}
	}
	if _, err := r.l.Peer(short(t, 200*time.Millisecond), "v"); err == nil {
		t.Fatal("a bad hello became the peer")
	}
	// The same connection with a good Hello is the peer.
	if _, err := dial().Write(good); err != nil {
		t.Fatal(err)
	}
	if _, err := r.l.Peer(short(t, 5*time.Second), "v"); err != nil {
		t.Fatal(err)
	}
}

// ADR-0084: a first frame whose length is above the bound of a Hello is refused at its length: the listener does not
// wait for bytes, and holds none.
func TestALongFirstFrameIsRefusedAtItsLength(t *testing.T) {
	in := bytes.NewReader(append([]byte{0, 0, 1, 1}, make([]byte, 257)...))
	if _, ok := readHello(in); ok || in.Len() != 257 {
		t.Fatalf("%d bytes were read after the length", 257-in.Len())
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

// played is a client whose guest agent the test plays.
func played(t *testing.T) (*Conn, *frametest.Agent) {
	t.Helper()
	a, b := net.Pipe()
	conn, agent := NewConn(a, func(string) {}), frametest.NewAgent(b)
	t.Cleanup(conn.Close)
	t.Cleanup(agent.Close)
	return conn, agent
}

// real is a client of a real guest agent.
func real(t *testing.T) *Conn {
	t.Helper()
	a, b := net.Pipe()
	conn := NewConn(a, func(string) {})
	served := make(chan struct{})
	go func() {
		defer close(served)
		spawner.ServeWith(b, b, io.Discard, spawner.Options{Peer: guestframe.AtEffector})
	}()
	t.Cleanup(func() { conn.Close(); <-served })
	return conn
}

func ended(t *testing.T, conn *Conn, what string) {
	t.Helper()
	select {
	case <-conn.Done():
	case <-time.After(5 * time.Second):
		t.Fatalf("%s did not end the connection", what)
	}
}

// answer reads the client's next frame, and sends each body as an answer to it. Then it drops what comes.
func answer(a *frametest.Agent, bodies ...proto.Message) {
	m, err := a.Next()
	if err != nil {
		return
	}
	go func() { _ = a.Drop() }()
	for _, body := range bodies {
		a.Answer(m.GetCall(), body)
	}
}

// hostile is a call that ends the connection with words of the Sandbox.
type hostile struct{ words string }

func (h hostile) take(*guestpb.FromGuest) (bool, error) { return false, outOfOrder(h.words) }
func (h hostile) end(error)                             {}

// ADR-0088: a wrong frame ends the connection with one line of the log, which says why. A connection that ends in
// another way writes none.
func TestAWrongFrameThatEndsAConnectionIsLogged(t *testing.T) {
	const head = "jr2.effector action=channel-broken listener=guest-agent reason=frame error="
	for _, c := range []struct {
		name string
		do   func(conn *Conn, agent *frametest.Agent)
		want string
	}{
		{"a length above the bound", func(_ *Conn, a *frametest.Agent) { a.Raw([]byte{0, 4, 0, 1}) },
			`"the guest agent's connection ended: a frame of the guest protocol is refused: length: the message" msg=`},
		{"a frame of no open call", func(_ *Conn, a *frametest.Agent) { a.Answer(7, &guestpb.Done{}) },
			`"the guest agent's connection ended: a frame of the guest agent is out of order: done: its call is not open" msg=`},
		{"words of the Sandbox", func(conn *Conn, a *frametest.Agent) {
			conn.mu.Lock()
			conn.calls[7] = hostile{"x\njr2.effector action=settle" + strings.Repeat("a", 1000)}
			conn.mu.Unlock()
			a.Answer(7, &guestpb.Done{})
		}, `out of order: x\njr2.effector action=settleaaa`},
		{"the agent goes", func(_ *Conn, a *frametest.Agent) { a.Close() }, ""},
		{"the Effector ends it", func(conn *Conn, _ *frametest.Agent) { conn.Close() }, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			a, b := net.Pipe()
			log := &lines{}
			conn, agent := NewConn(a, log.add), frametest.NewAgent(b)
			t.Cleanup(conn.Close)
			t.Cleanup(agent.Close)
			go c.do(conn, agent)
			ended(t, conn, c.name)
			conn.Close()
			got := log.all()
			if c.want == "" {
				if got != "" {
					t.Fatalf("log: %s", got)
				}
				return
			}
			if !strings.HasPrefix(got, head) || !strings.Contains(got, c.want) || strings.Contains(got, "\n") {
				t.Fatalf("log: %s", got)
			}
			if long := strings.Contains(c.want, "aaa"); long != strings.Contains(got, " cut=error ") || len(got) > 700 {
				t.Fatalf("log of %d bytes: %s", len(got), got)
			}
		})
	}
	// The listener gives its log to each connection.
	r := newRig(t, "v")
	c, err := tls.Dial("tcp", r.addr, &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS13}) //nolint:gosec // a test
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if _, err := c.Write(append(hello("v"), 0, 0, 0, 0)); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 500 && !strings.Contains(r.log.all(), head); i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if n := strings.Count(r.log.all(), head); n != 1 {
		t.Fatalf("%d lines: %s", n, r.log.all())
	}
}

func opened(size uint64) *guestpb.ReadOpened {
	return &guestpb.ReadOpened{Size: &size, Links: new(uint64(1))}
}

// A guest agent that lies on the wire: a frame too long ends the connection; a
// process whose output passes the bound is killed; a stream that sends more than its credit ends the connection, and
// one that never ends fails within its context.
func TestALyingGuestAgentCannotHoldOrFloodTheEffector(t *testing.T) {
	conn, agent := played(t)
	go agent.Raw([]byte{0, 4, 0, 1})
	ended(t, conn, "a frame too long")

	// A real guest agent whose process writes forever.
	conn = real(t)
	_, err := conn.Run(short(t, 10*time.Second), Spawn{Argv: []string{"/bin/sh", "-c", "yes"},
		Env: map[string]string{"PATH": "/usr/bin:/bin"}, Cwd: "/", Stdout: io.Discard, MaxStdout: 1 << 20})
	var big *ErrTooLarge
	if err == nil || !errors.As(err, &big) {
		t.Fatalf("got %v", err)
	}
	// One that never ends and writes nothing: the context ends it.
	_, err = conn.Run(short(t, 500*time.Millisecond), Spawn{Argv: []string{"/bin/sleep", "60"},
		Env: map[string]string{"PATH": "/usr/bin:/bin"}, Cwd: "/", Stdout: io.Discard, MaxStdout: 10})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a process that never ends: %v", err)
	}
	// Both were given up, and their late frames ended nothing: the connection serves the next call.
	if _, err := conn.Env(short(t, 5*time.Second)); err != nil {
		t.Fatalf("the call after two that were given up: %v", err)
	}

	// A fake guest agent that sends past its credit.
	conn, agent = played(t)
	parts := append(make([]proto.Message, 0, 9), opened(10))
	for range 8 {
		parts = append(parts, &guestpb.Part{Data: make([]byte, 48<<10)})
	}
	go answer(agent, parts...)
	s, err := conn.OpenStream(short(t, 5*time.Second), "/", "x", 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	// Read nothing: the guest agent sends past the window, which the Effector refuses rather than hold.
	ended(t, conn, "a stream past its credit")
	if n, err := io.ReadAll(s); !errors.Is(err, ErrClosed) || !strings.Contains(err.Error(), "credit") ||
		len(n) > Window {
		t.Fatalf("a stream past its credit: %d bytes, %v", len(n), err)
	}

	// A fake guest agent whose stream never ends: the stream's context ends the read.
	conn, agent = played(t)
	go answer(agent, opened(10))
	s, err = conn.OpenStream(short(t, time.Second), "/", "x", 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadAll(s); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a stream that never ends: %v", err)
	}
}

// guest.proto: at most 64 Chunks may wait to be written. A caller that writes a few bytes at a time, as the output of
// a git can come, sends no more than that ahead of a slow guest agent, and the file is whole.
func TestAFileOfManySmallWritesStaysInTheChunkBound(t *testing.T) {
	conn, agent := played(t)
	most := make(chan int, 1)
	const writes = 300
	go func() {
		waiting, high, total := 0, 0, uint64(0)
		var call uint32
		frames := make(chan *guestpb.ToGuest)
		go func() {
			defer close(frames)
			for {
				m, err := agent.Next()
				if err != nil {
					return
				}
				frames <- m
			}
		}()
		closing := false
		for {
			// The guest agent answers a Chunk only when no frame came for a while.
			select {
			case m, ok := <-frames:
				if !ok {
					return
				}
				call = m.GetCall()
				switch frametest.Body(m).(type) {
				case *guestpb.StreamWrite:
					agent.Answer(call, &guestpb.WriteOpened{})
				case *guestpb.Chunk:
					waiting++
					high = max(high, waiting)
				case *guestpb.Close:
					closing = true
				}
			case <-time.After(20 * time.Millisecond):
				for ; waiting > 0; waiting-- {
					total += 3
					agent.Answer(call, &guestpb.Wrote{Total: new(total)})
				}
				if closing {
					most <- high
					agent.Answer(call, &guestpb.WriteEnd{Total: &total})
					return
				}
			}
		}
	}()
	w, err := conn.CreateFile(short(t, 20*time.Second), "/", "x", 0o600)
	if err != nil {
		t.Fatal(err)
	}
	for range writes {
		if _, err := w.Write([]byte("abc")); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if high := <-most; high != maxChunks {
		t.Fatalf("%d chunks waited at one time, want %d", high, maxChunks)
	}
	if _, err := w.Write([]byte("x")); err == nil {
		t.Fatal("a write after the close was taken")
	}
}

// A long stdin goes in pieces of at most 1 MiB, and comes whole.
func TestALongStdinGoesInPieces(t *testing.T) {
	in := bytes.Repeat([]byte("0123456789abcdef"), (2<<20)/16+1)
	var out bytes.Buffer
	exit, err := real(t).Run(short(t, 20*time.Second), Spawn{Argv: []string{"cat"},
		Env: map[string]string{"PATH": "/usr/bin:/bin"}, Cwd: "/", Stdin: in, Stdout: &out, MaxStdout: 4 << 20})
	if err != nil || exit.Code != 0 || !bytes.Equal(out.Bytes(), in) {
		t.Fatalf("got %+v, %d bytes of %d: %v", exit, out.Len(), len(in), err)
	}
}

// slowWrites makes WriteTimeout short for one test.
func slowWrites(t *testing.T) {
	old := WriteTimeout
	WriteTimeout = 500 * time.Millisecond
	t.Cleanup(func() { WriteTimeout = old })
}

// A Run ends soon after its context, also while a guest agent reads each piece of its stdin just inside WriteTimeout.
func TestASlowReaderOfTheStdinDoesNotHoldARun(t *testing.T) {
	slowWrites(t)
	conn, agent := played(t)
	killed := make(chan bool, 1)
	go func() {
		m, err := agent.Next()
		if err != nil {
			return
		}
		agent.Answer(m.GetCall(), &guestpb.Started{Pid: new(uint32(2))})
		for {
			time.Sleep(350 * time.Millisecond)
			if m, err = agent.Next(); err != nil {
				return
			}
			if m.GetSignal() != nil {
				killed <- m.GetSignal().GetName() == "SIGKILL"
			}
		}
	}()
	at := time.Now()
	_, err := conn.Run(short(t, 200*time.Millisecond), Spawn{Argv: []string{"x"}, Cwd: "/",
		Stdin: make([]byte, 8<<20), MaxStdout: 10})
	if took := time.Since(at); !errors.Is(err, context.DeadlineExceeded) || took > 1500*time.Millisecond {
		t.Errorf("%v after %v", err, took)
	}
	if !<-killed {
		t.Error("the process was not killed")
	}
}

// A guest agent that reads nothing holds a call for WriteTimeout and no longer: the close of the TLS connection waits
// for no alert, and the other open calls end with it.
func TestAGuestAgentThatReadsNothingHoldsACallForOneWriteAlone(t *testing.T) {
	slowWrites(t)
	r := newRig(t, "v")
	c, err := tls.Dial("tcp", r.addr, &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS13}) //nolint:gosec // a test
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.NetConn().Close() }()
	_, _ = c.Write(hello("v"))
	conn, err := r.l.Peer(short(t, 5*time.Second), "v")
	if err != nil {
		t.Fatal(err)
	}
	agent := frametest.NewAgent(c)
	go func() {
		// It reads the two requests, and no byte more.
		for range 2 {
			if m, err := agent.Next(); err == nil && m.GetSpawn() != nil {
				agent.Answer(m.GetCall(), &guestpb.Started{Pid: new(uint32(2))})
			}
		}
	}()
	other := make(chan error, 1)
	go func() { other <- conn.Mkdir(short(t, 20*time.Second), "/r", "d") }()
	at := time.Now()
	_, err = conn.Run(short(t, 10*time.Second), Spawn{Argv: []string{"x"}, Cwd: "/", Stdin: make([]byte, 64<<20),
		MaxStdout: 10})
	if took := time.Since(at); !errors.Is(err, ErrClosed) || took > 3*time.Second {
		t.Errorf("the run: %v after %v", err, took)
	}
	if err := <-other; !errors.Is(err, ErrClosed) || time.Since(at) > 3*time.Second {
		t.Errorf("the other call: %v after %v", err, time.Since(at))
	}
}

// A connection whose guest agent does not read tells its open calls of its end before it writes the TLS alert.
func TestTheCallsEndBeforeTheConnectionIsClosed(t *testing.T) {
	a, b := net.Pipe()
	defer func() { _ = b.Close() }()
	held := &heldClose{Conn: a, free: make(chan struct{})}
	conn := NewConn(held, func(string) {})
	call := make(chan error, 1)
	go func() { call <- conn.Mkdir(short(t, 20*time.Second), "/r", "d") }()
	if _, _, err := guestframe.AtGuest.Read(b); err != nil {
		t.Fatal(err)
	}
	go conn.Close()
	select {
	case err := <-call:
		if !errors.Is(err, ErrClosed) {
			t.Error(err)
		}
	case <-time.After(3 * time.Second):
		t.Error("the call waits for the close of the socket")
	}
	close(held.free)
}

// heldClose is a connection whose Close waits.
type heldClose struct {
	net.Conn
	free chan struct{}
}

func (h *heldClose) Close() error {
	<-h.free
	return h.Conn.Close()
}

// guest.proto: each new call has a larger number than the call before it on the connection. Calls that open at one
// time keep that order, which the guest agent checks (frametest.Agent.Next).
func TestCallsThatOpenAtOneTimeKeepTheOrderOfTheirNumbers(t *testing.T) {
	conn, agent := played(t)
	go func() {
		for {
			m, err := agent.Next()
			if err != nil {
				agent.Close()
				return
			}
			go agent.Answer(m.GetCall(), &guestpb.Done{})
		}
	}()
	var wg sync.WaitGroup
	for range 200 {
		wg.Go(func() {
			if err := conn.Mkdir(short(t, 10*time.Second), "/", "x"); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
}

// A request that the guest agent would refuse is not sent, so it fails alone: a wrong value is EINVAL, and text that
// is not UTF-8, which would end the connection, ends no other call. A call after the last number ends the connection:
// no number is used twice.
func TestARequestThatIsWrongFailsAloneAndIsNotSent(t *testing.T) {
	conn := real(t)
	ctx := short(t, 10*time.Second)
	_, open := conn.OpenStream(ctx, "/", "../x", 1)
	_, create := conn.CreateFile(ctx, "/", "../x", 0o600)
	for name, err := range map[string]error{
		"mkdir": conn.Mkdir(ctx, "/", "../x"), "remove": conn.Remove(ctx, "/", "../x"), "open": open, "create": create,
	} {
		// The words are for a person, so they say what is wrong with the path.
		if !Is(err, "EINVAL") || !strings.Contains(err.Error(), "could leave the root") {
			t.Fatalf("%s: a path that leaves the root: %v", name, err)
		}
	}
	if err := conn.Mkdir(ctx, "relative", "x"); !Is(err, "EINVAL") {
		t.Fatalf("a root that is not absolute: %v", err)
	}
	if err := conn.Mkdir(ctx, "/", "\xff"); err == nil || Is(err, "EINVAL") || errors.Is(err, ErrClosed) {
		t.Fatalf("a path that is not UTF-8: %v", err)
	}
	if _, err := conn.Env(ctx); err != nil {
		t.Fatalf("the call after them: %v", err)
	}
	conn.wmu.Lock()
	conn.last = math.MaxUint32
	conn.wmu.Unlock()
	if _, err := conn.Env(ctx); !errors.Is(err, ErrClosed) || !conn.IsDone() {
		t.Fatalf("a call after the last number: %v", err)
	}
}

// Remove sends the request again while names are left, each time with a max, and a name that is not there is gone.
func TestRemoveGoesOnUntilNoNameIsLeft(t *testing.T) {
	conn := real(t)
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "tree"), 0o755); err != nil {
		t.Fatal(err)
	}
	for i := range removeBatch + 10 {
		if err := os.WriteFile(filepath.Join(dir, "tree", strconv.Itoa(i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		if err := conn.Remove(short(t, 20*time.Second), dir, "tree"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "tree")); !os.IsNotExist(err) {
		t.Fatalf("the tree is there: %v", err)
	}
	if conn.last < 3 {
		t.Fatalf("%d requests", conn.last)
	}
}

// ExitUnknown is never a success.
func TestAnExitThatTheGuestAgentDoesNotKnowIsNoSuccess(t *testing.T) {
	conn, agent := played(t)
	go answer(agent, &guestpb.Started{Pid: new(uint32(7))},
		&guestpb.Exit{End: &guestpb.Exit_Unknown{Unknown: &guestpb.ExitUnknown{}}})
	exit, err := conn.Run(short(t, 5*time.Second), Spawn{Argv: []string{"x"}, Cwd: "/"})
	if err != nil || exit.Code != -1 || exit.Signal != "" {
		t.Fatalf("got %+v %v", exit, err)
	}
}
