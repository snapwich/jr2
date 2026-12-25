package guestwire

import (
	"context"
	"errors"
	"io"
	"slices"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

const sessionsFile = "../../../../proto/jr2/guest/v1/testdata/sessions.json"

// Each shared session that the Effector can run (ADR-0088), with a guest agent that the test plays: the client sends
// what the session says, gives its caller what the answers say, and ends the connection where the session says so, and
// nowhere else.
func TestTheSharedSessions(t *testing.T) {
	sessions, err := frametest.ReadSessions(sessionsFile, "/r")
	if err != nil {
		t.Fatal(err)
	}
	ran := 0
	for _, s := range sessions {
		if !slices.Contains(s.Run, frametest.Effector) {
			continue
		}
		if s.Greeting {
			t.Errorf("%s: this runner starts after the Hello", s.Name)
			continue
		}
		ran++
		t.Run(s.Name, func(t *testing.T) { newSessionRun(t).run(s) })
	}
	if ran < 30 {
		t.Fatalf("%d sessions ran", ran)
	}
}

// caller is the caller of one call of a session. Each of its steps runs on one goroutine, in order, because a step
// waits for the guest agent.
type caller struct {
	steps chan func()
	done  chan struct{}

	process *Process
	stream  *Stream
	writer  *FileWriter
	output  []byte
	// err is the first error that the caller got.
	err error
}

func (c *caller) fail(err error) {
	if c.err == nil {
		c.err = err
	}
}

type sessionRun struct {
	t       *testing.T
	ctx     context.Context
	conn    *Conn
	agent   *frametest.Agent
	frames  chan *guestpb.ToGuest
	callers map[uint32]*caller
	// want is what the parts of each call held, and gaveUp the calls that the caller gave up.
	want   map[uint32][]byte
	gaveUp map[uint32]bool
}

func newSessionRun(t *testing.T) *sessionRun {
	conn, agent := played(t)
	r := &sessionRun{t: t, ctx: short(t, 10*time.Second), conn: conn, agent: agent, frames: make(chan *guestpb.ToGuest, 64),
		callers: map[uint32]*caller{}, want: map[uint32][]byte{}, gaveUp: map[uint32]bool{}}
	go func() {
		defer close(r.frames)
		for {
			m, err := agent.Next()
			if err != nil {
				return
			}
			r.frames <- m
		}
	}()
	return r
}

func (r *sessionRun) run(s frametest.Session) {
	for i, step := range s.Steps {
		switch {
		case step.GiveUp != 0:
			r.gaveUp[step.GiveUp] = true
			gone := make(chan struct{})
			r.do(step.GiveUp, func(c *caller) { c.process.Close(); close(gone) })
			<-gone
		case step.Ends == frametest.PeerEnd:
			ended(r.t, r.conn, "a wrong frame")
			for n, c := range r.callers {
				if r.finish(n); c.err != nil && !errors.Is(c.err, ErrClosed) {
					r.t.Errorf("call %d ended with %v", n, c.err)
				}
			}
			return
		case step.To != nil:
			want, err := step.ToGuest()
			if err != nil {
				r.t.Fatal(err)
			}
			r.send(want)
			got := r.frame()
			if w := want.GetStreamRead(); w != nil && got.GetStreamRead() != nil {
				// The first credit is the client's own matter.
				w.Window = got.GetStreamRead().Window
			}
			if !proto.Equal(got, want) {
				r.t.Fatalf("the client sent %v, want %v", got, want)
			}
		default:
			frame, err := step.Bytes()
			if err != nil {
				r.t.Fatal(err)
			}
			r.agent.Raw(frame)
			if step.Cut > 0 {
				r.agent.Close()
			}
			if good := i+1 == len(s.Steps) || s.Steps[i+1].Ends == ""; good && step.From != nil {
				m, err := step.FromGuest()
				if err != nil {
					r.t.Fatal(err)
				}
				r.answered(m)
			}
		}
	}
	// The connection is good: it serves another call, and the client sent nothing that the session does not have.
	served := make(chan error, 1)
	go func() { served <- r.conn.Mkdir(r.ctx, "/", "after") }()
	last := r.frame()
	if last.GetMkdir() == nil {
		r.t.Fatalf("the client sent %v after the session", last)
	}
	r.agent.Answer(last.GetCall(), &guestpb.Done{})
	if err := <-served; err != nil {
		r.t.Fatalf("the call after the session: %v", err)
	}
}

func (r *sessionRun) frame() *guestpb.ToGuest {
	r.t.Helper()
	select {
	case m, ok := <-r.frames:
		if !ok {
			r.t.Fatal("the connection ended, and the client had a frame to send")
		}
		return m
	case <-r.ctx.Done():
		r.t.Fatal("the client sent no frame")
	}
	return nil
}

func (r *sessionRun) do(n uint32, step func(*caller)) {
	c := r.callers[n]
	if c == nil {
		c = &caller{steps: make(chan func(), 64), done: make(chan struct{})}
		r.callers[n] = c
		go func() {
			defer close(c.done)
			for f := range c.steps {
				f()
			}
		}()
	}
	c.steps <- func() { step(c) }
}

// finish waits until the caller of call n took each of its steps.
func (r *sessionRun) finish(n uint32) *caller {
	c := r.callers[n]
	select {
	case <-c.done:
		return c
	default:
	}
	close(c.steps)
	select {
	case <-c.done:
	case <-r.ctx.Done():
		r.t.Fatalf("the caller of call %d still waits", n)
	}
	return c
}

// send makes the caller do what sends m.
func (r *sessionRun) send(m *guestpb.ToGuest) {
	n := m.GetCall()
	// A Signal after the Exit goes from here, because the caller of the call has ended.
	if s := m.GetSignal(); s != nil {
		select {
		case <-r.callers[n].done:
			go r.callers[n].process.Signal(s.GetName())
		default:
			r.do(n, func(c *caller) { c.process.Signal(s.GetName()) })
		}
		return
	}
	r.do(n, func(c *caller) {
		var err error
		switch f := frametest.Body(m).(type) {
		case *guestpb.Spawn:
			c.process, err = r.conn.Start(r.ctx, Spawn{Argv: f.GetArgv(), Env: f.GetEnv(), Cwd: f.GetCwd()},
				func(_ guestpb.OutputStream, data []byte) { c.output = append(c.output, data...) })
		case *guestpb.StreamRead:
			c.stream, err = r.conn.OpenStream(r.ctx, f.GetRoot(), f.GetPath(), int64(f.GetMax()))
			if err == nil {
				c.output, err = io.ReadAll(c.stream)
			}
		case *guestpb.StreamWrite:
			c.writer, err = r.conn.CreateFile(r.ctx, f.GetRoot(), f.GetPath(), f.GetMode())
		case *guestpb.Mkdir:
			err = r.conn.Mkdir(r.ctx, f.GetRoot(), f.GetPath())
		case *guestpb.Chunk:
			_, err = c.writer.Write(f.GetData())
		case *guestpb.Close:
			err = c.writer.Close()
		case *guestpb.Cancel:
			c.writer.Cancel()
			err = c.writer.wait(r.ctx, func() bool { return false })
		default:
			r.t.Errorf("the runner has no caller of a %T", f)
		}
		if err != nil {
			c.fail(err)
		}
	})
}

// answered takes a good frame, and checks at the last one of a call that its caller got what the frames said.
func (r *sessionRun) answered(m *guestpb.FromGuest) {
	n := m.GetCall()
	switch f := frametest.Body(m).(type) {
	case *guestpb.Output:
		if !r.gaveUp[n] {
			r.want[n] = append(r.want[n], f.GetData()...)
		}
	case *guestpb.Part:
		r.want[n] = append(r.want[n], f.GetData()...)
	case *guestpb.Error:
		if c := r.finish(n); !Is(c.err, f.GetCode()) {
			r.t.Fatalf("the caller got %v, want the code %s", c.err, f.GetCode())
		}
	case *guestpb.Exit:
		c := r.finish(n)
		<-c.process.Done()
		exit, err := c.process.Result()
		if err != nil || exit != exitOf(f) || string(c.output) != string(r.want[n]) {
			r.t.Fatalf("the caller got %+v and %q (%v), want %v and %q", exit, c.output, err, f, r.want[n])
		}
	case *guestpb.ReadEnd:
		c := r.finish(n)
		if c.err != nil || string(c.output) != string(r.want[n]) {
			r.t.Fatalf("the caller got %q (%v), want %q", c.output, c.err, r.want[n])
		}
	case *guestpb.WriteEnd:
		if c := r.finish(n); c.err != nil {
			r.t.Fatalf("the caller of a good write got %v", c.err)
		}
	}
}
