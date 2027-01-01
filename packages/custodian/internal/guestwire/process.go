package guestwire

import (
	"context"
	"fmt"
	"io"
	"sync"
	"sync/atomic"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// Spawn is one process that a call runs in the guest agent's pod.
type Spawn struct {
	Argv []string
	Env  map[string]string
	// SecretEnv names variables whose values the guest agent of a Command pod reads from the pod's
	// secret files (ADR-0068): never a value on the wire.
	SecretEnv map[string]*guestpb.SecretRef
	// Cwd is the folder that the process starts in. With CwdNoLink no part of its path is a link: the guest agent
	// opens it so, and refuses a link that a program of the pod put there after the caller judged the path.
	Cwd       string
	CwdNoLink bool
	// Stdin is written to the process's stdin, which then ends. Nil: its stdin is /dev/null.
	Stdin []byte
	// Stdout takes the output, at most MaxStdout bytes: more ends the process (ErrTooLarge).
	Stdout    io.Writer
	MaxStdout int64
	// StderrTail is how many of the last bytes of stderr are kept. Default 4096.
	StderrTail int
}

// request is the Spawn frame of s. Each process of the Effector ends with the connection, so nothing that the
// Effector started runs on where it cannot be read.
func (s Spawn) request() *guestpb.ToGuest {
	spawn := &guestpb.Spawn{
		Argv: s.Argv, Env: s.Env, Folder: &guestpb.Spawn_Cwd{Cwd: s.Cwd}, Stdin: new(s.Stdin != nil),
		AtEnd: new(guestpb.AtEnd_AT_END_KILL), Oom: &guestpb.Spawn_OomInherit{OomInherit: &guestpb.Inherit{}},
		GuestHarness: new(false), SecretEnv: s.SecretEnv,
	}
	if s.CwdNoLink {
		spawn.Folder = &guestpb.Spawn_CwdNoLink{CwdNoLink: s.Cwd}
	}
	return &guestpb.ToGuest{Frame: &guestpb.ToGuest_Spawn{Spawn: spawn}}
}

// Exit is how a spawned process ended: its code, or the signal that ended it. A code of -1 with no signal: the guest
// agent does not know.
type Exit struct {
	Code   int
	Signal string
	Stderr string
}

func exitOf(e *guestpb.Exit) Exit {
	switch end := e.GetEnd().(type) {
	case *guestpb.Exit_Code:
		return Exit{Code: int(end.Code)}
	case *guestpb.Exit_Signal:
		return Exit{Code: -1, Signal: end.Signal}
	}
	return Exit{Code: -1}
}

// ErrTooLarge is the error of a call whose answer passed its bound.
type ErrTooLarge struct{ Max int64 }

func (e *ErrTooLarge) Error() string {
	return fmt.Sprintf("the guest agent sent more than %d bytes", e.Max)
}

// Process is one process that the Effector started in the guest agent's pod and follows as it runs.
type Process struct {
	c      *Conn
	number uint32

	// out gets the output. started is of the connection's reader alone.
	out     func(stream guestpb.OutputStream, data []byte)
	started bool
	// begun gets one value: nil, or why the process did not start.
	begun chan error
	// givenUp says that the caller wants no more output.
	givenUp atomic.Bool

	done chan struct{}
	once sync.Once
	exit Exit
	err  error
}

func (p *Process) take(m *guestpb.FromGuest) (bool, error) {
	switch f := m.GetFrame().(type) {
	case *guestpb.FromGuest_Error:
		failure, err := refused(f.Error, false)
		if err != nil {
			return false, err
		}
		p.finish(Exit{}, failure)
		return true, nil
	case *guestpb.FromGuest_Started:
		if p.started {
			return false, outOfOrder(secondStart)
		}
		p.started = true
		p.begin(nil)
		return false, nil
	case *guestpb.FromGuest_Output:
		if !p.started {
			return false, outOfOrder(notStarted)
		}
		if !p.givenUp.Load() {
			p.out(f.Output.GetStream(), f.Output.GetData())
		}
		return false, nil
	case *guestpb.FromGuest_Exit:
		if !p.started {
			return false, outOfOrder(notStarted)
		}
		p.finish(exitOf(f.Exit), nil)
		return true, nil
	}
	return false, outOfOrder(notAnAnswer)
}

func (p *Process) end(err error) { p.finish(Exit{}, err) }

func (p *Process) begin(err error) {
	select {
	case p.begun <- err:
	default:
	}
}

func (p *Process) finish(e Exit, err error) {
	p.once.Do(func() {
		p.exit, p.err = e, err
		p.begin(err)
		close(p.done)
	})
}

// Start starts s, waits until it started, and gives it s.Stdin. out gets each part of its output as it comes, on the
// connection's reader: a slow out holds the guest agent's sends (and so the process's writes), and
// it must not call the Conn. s.Stdout and MaxStdout are not used. When ctx ends before the
// start is answered, the process group gets SIGKILL. An error that is not the guest agent's own (*Error) says
// nothing of whether the process started.
func (c *Conn) Start(ctx context.Context, s Spawn, out func(stream guestpb.OutputStream, data []byte)) (*Process,
	error) {
	p, err := c.start(ctx, s, out)
	if err == nil && s.Stdin != nil {
		// The process runs. A stdin that could not be given is of a ctx or of a connection that ended, which the caller
		// sees next.
		_ = p.giveStdin(ctx, s.Stdin)
	}
	return p, err
}

func (c *Conn) start(ctx context.Context, s Spawn, out func(stream guestpb.OutputStream, data []byte)) (*Process,
	error) {
	p, err := c.askSpawn(s, out)
	if err != nil {
		return nil, err
	}
	select {
	case err := <-p.begun:
		if err != nil {
			return nil, err
		}
		return p, nil
	case <-ctx.Done():
		p.kill()
		return nil, context.Cause(ctx)
	}
}

// askSpawn sends the request of a process.
func (c *Conn) askSpawn(s Spawn, out func(stream guestpb.OutputStream, data []byte)) (*Process, error) {
	p := &Process{c: c, out: out, begun: make(chan error, 1), done: make(chan struct{})}
	var err error
	p.number, err = c.open(s.request(), p)
	return p, err
}

// kill gives the process up and ends its group.
func (p *Process) kill() {
	p.Close()
	p.Signal("SIGKILL")
}

// Signal sends sig to the process group. A group that has ended takes nothing.
func (p *Process) Signal(sig string) {
	_ = p.c.send(p.number, &guestpb.ToGuest{Frame: &guestpb.ToGuest_Signal{Signal: &guestpb.Signal{Name: &sig}}})
}

// Done is closed when the process's exit came, or its connection ended (Result says which).
func (p *Process) Done() <-chan struct{} { return p.done }

// Result is how the process ended, once Done is closed: its exit, or ErrClosed when the connection
// ended first, or the guest agent's Error in the place of the exit.
func (p *Process) Result() (Exit, error) {
	select {
	case <-p.done:
		return p.exit, p.err
	default:
		return Exit{}, nil
	}
}

// Close gives the process up: the output that comes after it is dropped. It sends no signal.
func (p *Process) Close() { p.givenUp.Store(true) }

// maxStdin is the most bytes of one Stdin frame.
var maxStdin = int(guestframe.LimitOf(&guestpb.Stdin{}, "data").GetMaxBytes())

// giveStdin writes all of the process's stdin and ends it. It stops between two pieces when ctx ended, so a guest
// agent that reads slowly holds the caller for the time of one write.
func (p *Process) giveStdin(ctx context.Context, in []byte) error {
	for len(in) > 0 {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		n := min(len(in), maxStdin)
		if err := p.c.send(p.number, &guestpb.ToGuest{Frame: &guestpb.ToGuest_Stdin{
			Stdin: &guestpb.Stdin{Data: in[:n]}}}); err != nil {
			return err
		}
		in = in[n:]
	}
	return p.c.send(p.number, &guestpb.ToGuest{Frame: &guestpb.ToGuest_StdinEnd{StdinEnd: &guestpb.StdinEnd{}}})
}

// output is what Run keeps of a process's output.
type output struct {
	mu        sync.Mutex
	to        io.Writer
	got, most int64
	tail      []byte
	tailMax   int
	// failed is why the output is refused, and over is closed then.
	failed error
	over   chan struct{}
}

func (o *output) take(stream guestpb.OutputStream, data []byte) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if stream == guestpb.OutputStream_OUTPUT_STREAM_STDERR {
		o.tail = append(o.tail, data...)
		if len(o.tail) > o.tailMax {
			o.tail = append([]byte(nil), o.tail[len(o.tail)-o.tailMax:]...)
		}
		return
	}
	if o.failed != nil {
		return
	}
	o.got += int64(len(data))
	if o.got > o.most {
		o.failed = &ErrTooLarge{Max: o.most}
	} else if o.to != nil {
		_, o.failed = o.to.Write(data)
	}
	if o.failed != nil {
		close(o.over)
	}
}

// Run runs one process to its end. The process ends with the connection. When ctx ends,
// or the output passes its bound, or Stdout fails, the process group gets SIGKILL and Run returns.
func (c *Conn) Run(ctx context.Context, s Spawn) (Exit, error) {
	out := &output{to: s.Stdout, most: s.MaxStdout, tailMax: s.StderrTail, over: make(chan struct{})}
	if out.tailMax <= 0 {
		out.tailMax = 4096
	}
	p, err := c.start(ctx, s, out.take)
	if err != nil {
		return Exit{}, err
	}
	if s.Stdin != nil {
		if err := p.giveStdin(ctx, s.Stdin); err != nil {
			p.kill()
			return Exit{}, err
		}
	}
	select {
	case <-p.done:
	case <-out.over:
	case <-ctx.Done():
		p.kill()
		return Exit{}, context.Cause(ctx)
	}
	out.mu.Lock()
	failed, tail := out.failed, string(out.tail)
	// The lock is free before the kill goes: a guest agent that sends output reads no frame until the output is taken.
	out.mu.Unlock()
	if failed != nil {
		p.kill()
		return Exit{}, failed
	}
	exit, err := p.Result()
	exit.Stderr = tail
	return exit, err
}
