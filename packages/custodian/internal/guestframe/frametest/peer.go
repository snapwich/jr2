package frametest

import (
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// Path is the PATH of Spawn.
const Path = "/usr/local/bin:/usr/bin:/bin"

// wait is how long a peer waits for a frame.
const wait = 20 * time.Second

// Peer is the other end of a guest agent's connection. Each frame that it reads is checked, its values and its order:
// a wrong one fails the test.
type Peer struct {
	t    testing.TB
	in   io.Writer
	mu   sync.Mutex
	ord  Order
	last uint32
	// frames are the frames that came. err is why they ended, once frames is closed: io.EOF is a good end.
	frames chan *guestpb.FromGuest
	err    error
	// held are frames that came while the test waited for another call.
	held []*guestpb.FromGuest
}

// NewPeer is a peer that writes on in and reads from out. greeted says that no Hello comes: the test serves the
// frames of package spawner alone.
func NewPeer(t testing.TB, at guestframe.Reader, in io.Writer, out io.Reader, greeted bool) *Peer {
	p := &Peer{t: t, in: in, ord: Order{At: at, Greeted: greeted}, frames: make(chan *guestpb.FromGuest, 1<<14)}
	go func() {
		defer close(p.frames)
		for {
			m, err := p.read(out)
			if err != nil {
				p.err = err
				return
			}
			if m != nil {
				p.frames <- m
			}
		}
	}()
	return p
}

// read reads a whole frame with no lock, and then takes it under the lock, so a Send never waits for a frame.
func (p *Peer) read(out io.Reader) (*guestpb.FromGuest, error) {
	_, message, err := p.ord.At.Read(out)
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.ord.take(message)
}

// Send writes m as it is: a test can send a frame that the guest agent refuses.
func (p *Peer) Send(m *guestpb.ToGuest) {
	p.t.Helper()
	frame, err := guestframe.AtGuest.Encode(m)
	if err != nil {
		p.t.Fatal(err)
	}
	p.mu.Lock()
	p.ord.Sent(m)
	p.last = max(p.last, m.GetCall())
	p.mu.Unlock()
	p.Raw(frame)
}

// Raw writes bytes.
func (p *Peer) Raw(b []byte) {
	p.t.Helper()
	if _, err := p.in.Write(b); err != nil {
		p.t.Fatalf("write to the guest agent: %v", err)
	}
}

// Open opens the next call with body, and gives its number.
func (p *Peer) Open(body proto.Message) uint32 {
	p.t.Helper()
	call := p.last + 1
	p.Send(ToGuest(call, body))
	return call
}

// Later sends a later frame of call.
func (p *Peer) Later(call uint32, body proto.Message) {
	p.t.Helper()
	p.Send(ToGuest(call, body))
}

// Ask opens a call and gives its first answer.
func (p *Peer) Ask(body proto.Message) *guestpb.FromGuest {
	p.t.Helper()
	return p.Next(p.Open(body))
}

// Try gives the next frame of call within d, or nil. 0 is an event or the Hello.
func (p *Peer) Try(call uint32, d time.Duration) *guestpb.FromGuest {
	p.t.Helper()
	for i, m := range p.held {
		if m.GetCall() == call {
			p.held = append(p.held[:i], p.held[i+1:]...)
			return m
		}
	}
	timeout := time.After(d)
	for {
		select {
		case m, ok := <-p.frames:
			if !ok {
				p.t.Fatalf("the connection ended while the test waited for call %d: %v", call, p.err)
			}
			if m.GetCall() == call {
				return m
			}
			p.held = append(p.held, m)
		case <-timeout:
			return nil
		}
	}
}

// Next gives the next frame of call.
func (p *Peer) Next(call uint32) *guestpb.FromGuest {
	p.t.Helper()
	m := p.Try(call, wait)
	if m == nil {
		p.t.Fatalf("no frame of call %d in %v", call, wait)
	}
	return m
}

// LastCall is the largest number of a call that the test used.
func (p *Peer) LastCall() uint32 { return p.last }

// Held is how many frames came for calls that the test did not ask for.
func (p *Peer) Held() int { return len(p.held) }

// Ended waits until the guest agent ended the connection, with each frame read and no wrong one.
func (p *Peer) Ended() {
	p.t.Helper()
	timeout := time.After(wait)
	for {
		select {
		case m, ok := <-p.frames:
			if ok {
				p.held = append(p.held, m)
				continue
			}
			var refusal *guestframe.Refusal
			if errors.As(p.err, &refusal) || errors.Is(p.err, errOrder) {
				p.t.Fatalf("a wrong frame: %v", p.err)
			}
			return
		case <-timeout:
			p.t.Fatalf("the guest agent did not end the connection in %v", wait)
		}
	}
}

// Spawn is a Spawn of argv with a PATH alone, in `/`, with no stdin, that runs on after the connection.
func Spawn(argv ...string) *guestpb.Spawn {
	return &guestpb.Spawn{Argv: argv, Env: map[string]string{"PATH": Path}, Folder: &guestpb.Spawn_Cwd{Cwd: "/"},
		Stdin: new(false), AtEnd: new(guestpb.AtEnd_AT_END_RUN_ON),
		Oom: &guestpb.Spawn_OomInherit{OomInherit: &guestpb.Inherit{}}, GuestHarness: new(false)}
}

// Ran is the whole answer of a Spawn: its pid and its output, and then its Exit or its Error.
type Ran struct {
	Pid            int
	Stdout, Stderr string
	Exit           *guestpb.Exit
	Error          *guestpb.Error
}

// Good says whether the process ended with the code 0.
func (r Ran) Good() bool {
	code, ok := r.Exit.GetEnd().(*guestpb.Exit_Code)
	return ok && code.Code == 0
}

// Collect reads the frames of a Spawn to the last one.
func (p *Peer) Collect(call uint32) Ran {
	p.t.Helper()
	var r Ran
	var out, errs strings.Builder
	for {
		switch f := Body(p.Next(call)).(type) {
		case *guestpb.Started:
			r.Pid = int(f.GetPid())
			continue
		case *guestpb.Output:
			if f.GetStream() == guestpb.OutputStream_OUTPUT_STREAM_STDOUT {
				out.Write(f.GetData())
			} else {
				errs.Write(f.GetData())
			}
			continue
		case *guestpb.Exit:
			r.Exit = f
		case *guestpb.Error:
			r.Error = f
		}
		r.Stdout, r.Stderr = out.String(), errs.String()
		return r
	}
}

// Run starts a Spawn and collects it.
func (p *Peer) Run(s *guestpb.Spawn) Ran {
	p.t.Helper()
	return p.Collect(p.Open(s))
}

// WantError fails the test when m is not an Error with code whose message has words.
func WantError(t testing.TB, what string, m *guestpb.FromGuest, code, words string) {
	t.Helper()
	e := m.GetError()
	if e == nil || e.GetCode() != code || e.GetMessage() == "" || !strings.Contains(e.GetMessage(), words) {
		t.Errorf("%s: want an Error %s with %q, got %v", what, code, words, m)
	}
}
