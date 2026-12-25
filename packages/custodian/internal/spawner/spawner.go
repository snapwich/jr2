// Package spawner is the server of the guest protocol, which the guest agent runs (package guest, ADR-0084): it
// reads the frames of one connection, and starts the processes and does the file work that they ask for.
// proto/jr2/guest/v1/guest.proto defines the protocol: each frame, the order of the frames, each limit, and what
// ends the connection. Package guestframe reads and checks a frame.
//
// A child holds no fd of the connection: every fd that the serving process opens is close-on-exec, and
// a child's 0, 1 and 2 are its own pipes (or /dev/null). Nor does it hold an fd that the serving
// process inherited: ServeWith marks each one close-on-exec first (CloseOnExecInherited).
//
// When the connection ends, the processes that it started run on, each in its own process group, but a Spawn
// with AT_END_KILL ends first. A step of the Harness (the cut, ADR-0075) starts each git in that way, and the
// Harness holds the cut's lock of a clone in its own memory: the step's git is gone before the guest agent dials
// again, so the next step of that clone, which needs the next connection, never runs beside it (ADR-0076).
package spawner

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
)

// TiedReap is the most time that the end of a connection waits for the processes of its AT_END_KILL spawns to
// be reaped, after their SIGKILL. A process in an uninterruptible wait (a hung disk) can take longer.
var TiedReap = 10 * time.Second

// GraceAfterExit is how long a spawn's pipes may stay quiet after its process ended before the
// spawner sends Exit: the Harness's own grace (shell.ts, EXIT_STDIO_GRACE_MS). While a spawn is paused, the
// grace does not count.
var GraceAfterExit = 100 * time.Millisecond

// keepExited is how long a spawn's process group stays signallable by its call after its Exit: the Harness ends
// the group of a `command` Effect when its top process exits (exec.ts).
const keepExited = 5 * time.Minute

// The names of the file operations in an error.
const (
	opSpawn = "spawn"
	opRead  = "read"
	opWrite = "write"
)

// guestEnvPrefix starts each name of the guest agent's own config, which Env never answers.
const guestEnvPrefix = "JR2_GUEST_"

// Options are the seams of a spawner that another program runs: the guest agent (ADR-0084).
type Options struct {
	// Peer is the reader at the other end of the connection, whose bounds each answer keeps to. The zero value:
	// the Harness.
	Peer guestframe.Reader
	// Start starts a child. Nil: cmd.Start. The guest agent as PID 1 starts each child under the
	// lock of its reaper of orphans, so that reaper never takes a child's exit status.
	Start func(cmd *exec.Cmd) error
	// Wait takes the exit status of a child that Start started. Nil: p.Wait.
	Wait func(p *os.Process) (*os.ProcessState, error)
	// Env is the env that an Env call answers, as os.Environ gives it. Nil: os.Environ() when the connection
	// starts.
	Env []string
	// Attach is called when the connection starts, with a send of events (a MemoryKill or a MemoryPeak). It
	// gives a detach, which is called when the connection ends. send gives false when the event did not
	// go on the connection. Nil: no event is sent. The guest agent sends its memory kills by it.
	Attach func(send func(event *guestpb.FromGuest) bool) (detach func())
	// SecretsDir is the folder of the pod's secret files, which a Spawn's `secret_env` reads: the
	// guest agent of a Command pod sets it (ADR-0068). Empty: `secret_env` is refused.
	SecretsDir string
	// Seat is what each spawned program's env gets beside the frame's: PATH's suffix and git's
	// default identity (ADR-0037). The guest agent sets it; the zero Seat adds nothing.
	Seat Seat
	// GuestHarness marks the pid of a Spawn with `guest_harness`, which the memory guard then spares
	// (ADR-0061). It gives the unmark, which the spawner calls when the process is reaped. Nil: a
	// Spawn with `guest_harness` is refused. The guest agent sets it on the Harness's connection.
	GuestHarness func(pid int) (unmark func())
}

// spawner is the state of one connection.
type spawner struct {
	opts   Options
	stderr io.Writer
	// outMu is held for the write of one frame.
	outMu sync.Mutex
	out   io.Writer
	// dead: no frame goes on the connection any more, because it cannot be written or has ended.
	dead atomic.Bool

	// opened are the calls that the peer opened. Only the serving loop uses it.
	opened calls

	mu    sync.Mutex
	procs map[uint32]*proc
	// streams are the StreamReads and StreamWrites that are open, by call (safefile.go). Under mu.
	streams map[uint32]stream
	// streamsRun counts the goroutines of the streams, which the end of the connection waits for.
	streamsRun sync.WaitGroup
}

// proc is one spawned process.
type proc struct {
	pgid int
	// stdin is nil for a Spawn with no `stdin`. stdinEnded says that its StdinEnd came: of the serving loop alone.
	stdin      *stdinQueue
	stdinEnded bool
	// exited: the last frame of the call is sent, or is about to be. Under spawner.mu.
	exited bool
	// broken is why a later frame of the call failed it, or "": Error with it comes in the place of Exit. Under
	// spawner.mu.
	broken string
	// paused is true from Pause to Resume: readOutput does not read the output. Under spawner.mu.
	paused bool
	// ctl is the write end of a pipe that wakes readOutput at each change of paused, or -1: not
	// open yet, or closed. Under spawner.mu.
	ctl int
	// killAtEnd: the end of the connection kills the process group. reaped is closed when the
	// process's exit status is taken.
	killAtEnd bool
	reaped    chan struct{}
	// unmark ends the mark of a Spawn with `guest_harness`, or nil. Set before relay starts.
	unmark func()
}

// ServeWith serves the connection on in and out until it ends, with the seams of opts. It gives 0 when
// the peer ended it between two frames, and 2 when a wrong frame or a failure ended it. stderr gets the guest
// agent's log line (package logline) that says why.
func ServeWith(in io.Reader, out io.Writer, stderr io.Writer, opts Options) int {
	CloseOnExecInherited()
	if opts.Env == nil {
		opts.Env = os.Environ()
	}
	if opts.Peer == (guestframe.Reader{}) {
		opts.Peer = guestframe.AtHarness
	}
	s := &spawner{opts: opts, stderr: stderr, out: out, procs: map[uint32]*proc{}, streams: map[uint32]stream{}}
	// A stream that is open when the connection ends stops: a read sends no more, and a write removes
	// the file that it made.
	defer s.stopStreams()
	// An AT_END_KILL spawn ends with the connection, and is reaped before this returns.
	defer s.endTied()
	// A paused spawn is resumed at the end of the connection, so that its relay reads its output to the
	// end and closes its fds. Paused, the relay would wait in EpollWait for ever.
	defer s.resumeAll()
	if opts.Attach != nil {
		detach := opts.Attach(func(event *guestpb.FromGuest) bool { return s.send(0, event) })
		defer detach()
	}
	r := bufio.NewReaderSize(in, 64<<10)
	for {
		if err := s.next(r); errors.Is(err, io.EOF) {
			return 0
		} else if err != nil {
			// The wrong frame ended the connection: what stops after it sends nothing.
			s.dead.Store(true)
			logline.Write(stderr, "guest", "action", "channel-fail", "error", err)
			return 2
		}
		if s.dead.Load() {
			return 2
		}
	}
}

// next reads one frame and does what it says. An error ends the connection. It holds nothing of the frame, so it
// can go into a log line.
func (s *spawner) next(r io.Reader) error {
	start, message, err := guestframe.AtGuest.Read(r)
	if err != nil {
		return err
	}
	m := &guestpb.ToGuest{}
	refusal := guestframe.Decode(message, m)
	if refusal != nil && refusal.Class != guestframe.WrongValue {
		return refusal
	}
	if opensCall[start.Kind] {
		if !s.opened.open(start.Call) {
			return fmt.Errorf("a %s opens call %d, which is not above the last call", start.Kind, start.Call)
		}
		if refusal != nil {
			s.fail(start.Call, codeInvalid, refusal.Error())
			return nil
		}
	} else {
		if !s.opened.has(start.Call) {
			return fmt.Errorf("a %s is for call %d, which was never opened", start.Kind, start.Call)
		}
		if refusal != nil {
			s.breakCall(start.Call, refusal.Error())
			return nil
		}
	}
	if opensCall[start.Kind] {
		s.handle(start.Call, m)
	} else if why := s.later(start.Call, m); why != "" {
		s.breakCall(start.Call, start.Kind+": "+why)
	}
	return nil
}

// handle does what a request says.
//
//nolint:gocyclo // one case for each kind of the definition, each a few lines
func (s *spawner) handle(call uint32, m *guestpb.ToGuest) {
	switch f := m.GetFrame().(type) {
	case *guestpb.ToGuest_Spawn:
		s.spawn(call, f.Spawn)
	case *guestpb.ToGuest_Read:
		s.answer(call, func() (*guestpb.FromGuest, error) { return readFile(f.Read.GetPath(), f.Read.GetMax()) })
	case *guestpb.ToGuest_Write:
		s.answer(call, func() (*guestpb.FromGuest, error) {
			return doneOr(writeFile(f.Write.GetPath(), f.Write.GetData()))
		})
	case *guestpb.ToGuest_Stat:
		s.answer(call, func() (*guestpb.FromGuest, error) { return stat(f.Stat.GetPath()) })
	case *guestpb.ToGuest_Lstat:
		s.answer(call, func() (*guestpb.FromGuest, error) { return lstat(f.Lstat.GetPath()) })
	case *guestpb.ToGuest_Readdir:
		s.answer(call, func() (*guestpb.FromGuest, error) {
			return readdir(f.Readdir.GetPath(), f.Readdir.GetMax())
		})
	case *guestpb.ToGuest_Unlink:
		s.answer(call, func() (*guestpb.FromGuest, error) { return doneOr(unlink(f.Unlink.GetPath())) })
	case *guestpb.ToGuest_Env:
		s.answer(call, func() (*guestpb.FromGuest, error) { return startEnv(s.opts.Env) })

	case *guestpb.ToGuest_StreamRead:
		s.openRead(call, f.StreamRead)
	case *guestpb.ToGuest_StreamWrite:
		s.openWrite(call, f.StreamWrite)
	case *guestpb.ToGuest_Mkdir:
		s.answer(call, func() (*guestpb.FromGuest, error) {
			return doneOr(asError(mkdirBeneath(f.Mkdir.GetRoot(), f.Mkdir.GetPath())))
		})
	case *guestpb.ToGuest_Rename:
		s.answer(call, func() (*guestpb.FromGuest, error) {
			keep := f.Rename.GetIfThere() != guestpb.IfThere_IF_THERE_REPLACE
			return doneOr(asError(renameBeneath(f.Rename.GetRoot(), f.Rename.GetFrom(), f.Rename.GetTo(), keep)))
		})
	case *guestpb.ToGuest_Remove:
		s.answer(call, func() (*guestpb.FromGuest, error) { return remove(f.Remove) })
	case *guestpb.ToGuest_DefaultAcl:
		s.answer(call, func() (*guestpb.FromGuest, error) {
			return doneOr(asError(defaultACLBeneath(f.DefaultAcl.GetRoot(), f.DefaultAcl.GetPath())))
		})
	}
}

// The words of a later frame that its call cannot take.
const (
	notForSpawn  = "a process takes no such frame"
	notForStream = "this stream takes no such frame"
)

// later does what a later frame of a call says, or gives why the call cannot take it, which fails the call. A call
// that has ended, or that has one answer, takes nothing.
func (s *spawner) later(call uint32, m *guestpb.ToGuest) (why string) {
	switch st := s.streamOf(call).(type) {
	case *readStream:
		switch f := m.GetFrame().(type) {
		case *guestpb.ToGuest_Credit:
			st.give(int64(f.Credit.GetBytes()))
		case *guestpb.ToGuest_Cancel:
			st.stop()
		default:
			return notForStream
		}
		return ""
	case *writeStream:
		switch f := m.GetFrame().(type) {
		case *guestpb.ToGuest_Chunk:
			st.push(f.Chunk.GetData())
		case *guestpb.ToGuest_Close:
			st.close()
		case *guestpb.ToGuest_Cancel:
			st.stop()
		default:
			return notForStream
		}
		return ""
	}
	p := s.proc(call)
	if p == nil {
		return ""
	}
	switch f := m.GetFrame().(type) {
	case *guestpb.ToGuest_Stdin:
		switch {
		case p.stdin == nil:
			return "the process has no stdin"
		case p.stdinEnded:
			return "it came after the end of the stdin"
		case !p.stdin.push(f.Stdin.GetData()):
			return fmt.Sprintf("more than %d bytes wait for the process, which does not read its stdin", maxStdinWaiting)
		}
	case *guestpb.ToGuest_StdinEnd:
		if p.stdin == nil {
			return "the process has no stdin"
		}
		p.stdinEnded = true
		p.stdin.end()
	case *guestpb.ToGuest_Signal:
		sig, ok := signalNumbers[f.Signal.GetName()]
		if !ok {
			return fmt.Sprintf("%q is no signal name", f.Signal.GetName())
		}
		// ESRCH: the group has ended. Nothing to do, as a kill of an ended process.
		_ = syscall.Kill(-p.pgid, sig)
	case *guestpb.ToGuest_Pause:
		s.pause(call, true)
	case *guestpb.ToGuest_Resume:
		s.pause(call, false)
	default:
		return notForSpawn
	}
	return ""
}

// answer does the work of a call that has one answer, beside the serving loop, and sends the answer.
func (s *spawner) answer(call uint32, do func() (*guestpb.FromGuest, error)) {
	go func() {
		m, err := do()
		if err != nil {
			s.failWith(call, err)
			return
		}
		s.send(call, m)
	}()
}

// breakCall fails an open call for a wrong later frame. Its last frame is Error with EINVAL and why: a stream ends,
// and a spawn's process group is killed first. A call that has ended stays as it is.
func (s *spawner) breakCall(call uint32, why string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.streams[call]; st != nil {
		st.refuse(why)
		return
	}
	p := s.procs[call]
	if p == nil || p.exited || p.broken != "" {
		return
	}
	p.broken = why
	_ = syscall.Kill(-p.pgid, syscall.SIGKILL)
	// The relay reads the output to its end, so a paused spawn goes on.
	p.setPaused(false)
}

// pause stops or starts the reads of a spawn's output.
func (s *spawner) pause(call uint32, paused bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p := s.procs[call]; p != nil && p.broken == "" {
		p.setPaused(paused)
	}
}

// setPaused is called under spawner.mu, so ctl is not closed (and its number used again) during the write.
// A full pipe holds wakes already, and readOutput reads paused at each wake.
func (p *proc) setPaused(paused bool) {
	p.paused = paused
	if p.ctl >= 0 {
		_, _ = syscall.Write(p.ctl, []byte{1})
	}
}

// maxStartEnv is the most bytes of an EnvResult: each name and value, and 2 for each variable (guest.proto).
const maxStartEnv = 2 << 20

// startEnv answers env, less each name of the guest agent's own config. An entry with no `=`,
// or an empty name, is not an env entry, and is left out.
func startEnv(env []string) (*guestpb.FromGuest, error) {
	out := make(map[string]string, len(env))
	for _, e := range env {
		name, value, ok := strings.Cut(e, "=")
		if !ok || name == "" || strings.HasPrefix(name, guestEnvPrefix) {
			continue
		}
		out[text(name)] = text(value)
	}
	size := 0
	for name, value := range out {
		size += len(name) + len(value) + 2
	}
	if size > maxStartEnv {
		return nil, refuse(codeOverflow, "env: the env has %d bytes, more than %d", size, maxStartEnv)
	}
	return &guestpb.FromGuest{Frame: &guestpb.FromGuest_EnvResult{EnvResult: &guestpb.EnvResult{Env: out}}}, nil
}

func (s *spawner) proc(call uint32) *proc {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.procs[call]
}

// spawn starts argv in its own process group, with exactly env, in cwd.
func (s *spawner) spawn(call uint32, f *guestpb.Spawn) {
	if len(f.GetArgv()) == 0 || f.GetArgv()[0] == "" {
		s.fail(call, codeInvalid, "spawn: argv is empty")
		return
	}
	if f.GetGuestHarness() && s.opts.GuestHarness == nil {
		s.fail(call, codeInvalid, "spawn: guest_harness: this guest agent runs no guest harness")
		return
	}
	p := &proc{ctl: -1, killAtEnd: f.GetAtEnd() != guestpb.AtEnd_AT_END_RUN_ON, reaped: make(chan struct{})}
	if err := s.start(call, p, f); err != nil {
		s.failWith(call, err)
	}
}

func (s *spawner) start(call uint32, p *proc, f *guestpb.Spawn) error {
	// The seat's PATH and git identity, before the program is looked up: a program that only
	// /opt/jr2/bin holds (`rg` in an image with none) is found there (ADR-0037).
	given := s.opts.Seat.apply(f.GetEnv())
	env := make([]string, 0, len(given))
	for k, v := range given {
		env = append(env, k+"="+v)
	}
	secret, err := secretEnv(s.opts.SecretsDir, f.GetSecretEnv(), given)
	if err != nil {
		return err
	}
	env = append(env, secret...)
	path, err := lookPath(f.GetArgv()[0], given["PATH"], f.GetCwd())
	if err != nil {
		return err
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		return err
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		closeAll(outR, outW)
		return err
	}
	cmd := &exec.Cmd{Path: path, Args: f.GetArgv(), Env: env, Dir: f.GetCwd(), Stdout: outW, Stderr: errW,
		SysProcAttr: &syscall.SysProcAttr{Setpgid: true}}
	var inW *os.File
	if f.GetStdin() {
		var inR *os.File
		if inR, inW, err = os.Pipe(); err != nil {
			closeAll(outR, outW, errR, errW)
			return err
		}
		cmd.Stdin = inR
		defer func() { _ = inR.Close() }()
	}
	// No Stdin: os/exec opens /dev/null.
	if err := s.startCmd(cmd); err != nil {
		closeAll(outR, outW, errR, errW, inW)
		return err
	}
	// The child holds the write ends now; the spawner keeps only the read ends, so a pipe ends when
	// every process that holds it has ended or closed it.
	closeAll(outW, errW)
	pid := cmd.Process.Pid
	markOom(pid, f)
	if f.GetGuestHarness() {
		p.unmark = s.opts.GuestHarness(pid)
	}
	p.pgid = pid
	if inW != nil {
		p.stdin = newStdinQueue(inW)
	}
	s.mu.Lock()
	s.procs[call] = p
	s.mu.Unlock()
	s.send(call, &guestpb.FromGuest{Frame: &guestpb.FromGuest_Started{Started: &guestpb.Started{Pid: new(uint32(pid))}}})
	go s.relay(call, p, cmd, outR, errR)
	return nil
}

// maxSecretFile is the most bytes of one secret file that `secret_env` reads.
const maxSecretFile = 1 << 20

// secretEnv is the env entries of a Spawn's `secret_env`, read from the files of dir. The definition's limits hold
// each name of a file to one name in dir.
func secretEnv(dir string, refs map[string]*guestpb.SecretRef, plain map[string]string) ([]string, error) {
	if len(refs) == 0 {
		return nil, nil
	}
	if dir == "" {
		// Only a Command pod's guest agent reads secret files.
		const what = "secret_env (this guest agent holds no secret file)"
		return nil, &os.PathError{Op: opSpawn, Path: what, Err: syscall.EINVAL}
	}
	out := make([]string, 0, len(refs))
	for name, ref := range refs {
		if _, both := plain[name]; both {
			return nil, &os.PathError{Op: opSpawn, Path: name, Err: syscall.EINVAL}
		}
		_, asPath := ref.GetGive().(*guestpb.SecretRef_PathOf)
		file := filepath.Join(dir, ref.GetValueOf()+ref.GetPathOf())
		value, err := readSecret(file)
		if err != nil {
			return nil, err
		}
		if asPath {
			value = file
		}
		out = append(out, name+"="+value)
	}
	return out, nil
}

// readSecret reads one secret file, at most maxSecretFile bytes, with one trailing newline off, as
// the Effector and `proxy` read theirs (ADR-0068). A Secret volume's file is a link through
// `..data`, so the last part may be a link.
func readSecret(file string) (string, error) {
	f, err := os.Open(file)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	raw, err := io.ReadAll(io.LimitReader(f, maxSecretFile+1))
	if err != nil {
		return "", err
	}
	if len(raw) > maxSecretFile || bytes.IndexByte(raw, 0) >= 0 {
		return "", &os.PathError{Op: opSpawn, Path: file, Err: syscall.EINVAL}
	}
	v := string(raw)
	if t, ok := strings.CutSuffix(v, "\r\n"); ok {
		v = t
	} else {
		v = strings.TrimSuffix(v, "\n")
	}
	return v, nil
}

// markOom writes a child's oom_score_adj, when the Spawn names one (ADR-0061). The serving process does it, before
// Started: the Harness never writes a `/proc/<pid>` path for a pid that a frame gave it, because that pid is of the
// Sandbox (ADR-0084). Best effort: a child that has ended, or a kernel with no /proc, leaves nothing to mark, and a
// process that the child starts before the write keeps the value that it had.
func markOom(pid int, f *guestpb.Spawn) {
	if _, ok := f.GetOom().(*guestpb.Spawn_OomScoreAdj); ok {
		_ = os.WriteFile("/proc/"+strconv.Itoa(pid)+"/oom_score_adj", []byte(strconv.Itoa(int(f.GetOomScoreAdj()))), 0)
	}
}

// startCmd starts cmd by the Start seam.
func (s *spawner) startCmd(cmd *exec.Cmd) error {
	if s.opts.Start != nil {
		return s.opts.Start(cmd)
	}
	return cmd.Start()
}

// waitProc takes a child's exit status by the Wait seam.
func (s *spawner) waitProc(p *os.Process) (*os.ProcessState, error) {
	if s.opts.Wait != nil {
		return s.opts.Wait(p)
	}
	return p.Wait()
}

func closeAll(files ...*os.File) {
	for _, f := range files {
		if f != nil {
			_ = f.Close()
		}
	}
}

// relay sends the output of one spawn, then its exit.
//
// One loop reads both pipes and sends each chunk as it reads it, so the Outputs keep the order in
// which the child wrote to its two streams (the Harness shows them together in that order). Two
// readers, one for each pipe, can swap a stdout chunk and a stderr chunk under load.
func (s *spawner) relay(call uint32, p *proc, cmd *exec.Cmd, outR, errR *os.File) {
	done := make(chan *os.ProcessState, 1)
	// wake tells the loop that the process ended, so the grace starts at once.
	var wake [2]int
	wakeErr := syscall.Pipe2(wake[:], syscall.O_CLOEXEC|syscall.O_NONBLOCK)
	if wakeErr != nil {
		wake = [2]int{-1, -1}
	}
	// ctl wakes the loop at each `pause` and `resume`.
	var ctl [2]int
	if err := syscall.Pipe2(ctl[:], syscall.O_CLOEXEC|syscall.O_NONBLOCK); err != nil {
		ctl = [2]int{-1, -1}
	}
	s.mu.Lock()
	p.ctl = ctl[1]
	s.mu.Unlock()
	go func() {
		state, _ := s.waitProc(cmd.Process)
		if p.unmark != nil {
			p.unmark()
		}
		close(p.reaped)
		// Write the wake first: the loop closes the pipe after it receives the state.
		if wake[1] >= 0 {
			_, _ = syscall.Write(wake[1], []byte{1})
		}
		done <- state
	}()
	state := s.readOutput(call, p, outR, errR, wake[0], ctl[0], done)
	if wake[0] >= 0 {
		_ = syscall.Close(wake[0])
		_ = syscall.Close(wake[1])
	}
	// The ctl pipe is closed below: no Pause may use its number from here.
	s.mu.Lock()
	p.ctl = -1
	s.mu.Unlock()
	if ctl[0] >= 0 {
		_ = syscall.Close(ctl[0])
		_ = syscall.Close(ctl[1])
	}
	closeAll(outR, errR)
	if p.stdin != nil {
		p.stdin.end()
	}

	s.mu.Lock()
	p.exited = true
	broken := p.broken
	s.mu.Unlock()
	if broken != "" {
		s.fail(call, codeInvalid, broken)
	} else {
		s.send(call, &guestpb.FromGuest{Frame: &guestpb.FromGuest_Exit{Exit: exitOf(state)}})
	}
	time.AfterFunc(keepExited, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.procs, call)
	})
}

// exitOf says how a process ended.
func exitOf(state *os.ProcessState) *guestpb.Exit {
	if state != nil {
		if ws, ok := state.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			return &guestpb.Exit{End: &guestpb.Exit_Signal{Signal: signalName(ws.Signal())}}
		} else if ok && ws.Exited() {
			return &guestpb.Exit{End: &guestpb.Exit_Code{Code: uint32(ws.ExitStatus())}}
		}
	}
	return &guestpb.Exit{End: &guestpb.Exit_Unknown{Unknown: &guestpb.ExitUnknown{}}}
}

// resumeAll resumes each paused spawn and wakes its relay. The serving loop has ended, so no frame
// pauses a spawn again.
func (s *spawner) resumeAll() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.procs {
		if p.paused {
			p.setPaused(false)
		}
	}
}

// endTied kills the process group of each AT_END_KILL spawn whose process has not been reaped, and waits
// until each is reaped, at most TiedReap in all. The serving loop has ended, so no spawn starts
// during it.
func (s *spawner) endTied() {
	s.mu.Lock()
	var wait []chan struct{}
	for _, p := range s.procs {
		if !p.killAtEnd {
			continue
		}
		select {
		case <-p.reaped:
			continue
		default:
		}
		_ = syscall.Kill(-p.pgid, syscall.SIGKILL)
		wait = append(wait, p.reaped)
	}
	s.mu.Unlock()
	deadline := time.After(TiedReap)
	for _, c := range wait {
		select {
		case <-c:
		case <-deadline:
			return
		}
	}
}

// readOutput reads a spawn's two pipes in one loop and sends each chunk, until both pipes end or
// the process has ended and the pipes stayed quiet for GraceAfterExit. It returns the process's
// state, which comes on done. wake is a pipe that becomes readable when the state is on done, or
// -1: then the loop looks at done every 10 ms. ctl is a pipe that becomes readable at each change
// of paused, or -1: then the loop looks at paused every 10 ms. While the spawn is paused, its
// output fds are out of the epoll set, and the grace after the exit does not count.
func (s *spawner) readOutput(
	call uint32, p *proc, outR, errR *os.File, wake, ctl int, done <-chan *os.ProcessState,
) *os.ProcessState {
	// Fd puts the file in blocking mode; set it back, so that a read after a spurious wake-up
	// cannot hold the loop.
	outFd, errFd := int(outR.Fd()), int(errR.Fd())
	streams := map[int]guestpb.OutputStream{
		outFd: guestpb.OutputStream_OUTPUT_STREAM_STDOUT, errFd: guestpb.OutputStream_OUTPUT_STREAM_STDERR,
	}
	ep, err := pollFds(outFd, errFd, wake, ctl)
	if ep >= 0 {
		defer func() { _ = syscall.Close(ep) }()
	}
	if err != nil {
		// The spawner cannot read the pipes: end the process, and say why on its stderr.
		s.sendOut(call, guestpb.OutputStream_OUTPUT_STREAM_STDERR,
			[]byte("jr2-guest: cannot read the output: "+err.Error()+"\n"))
		_ = syscall.Kill(-p.pgid, syscall.SIGKILL)
		return <-done
	}

	var state *os.ProcessState
	ended := false
	var deadline time.Time
	end := func(st *os.ProcessState) {
		state, ended = st, true
		deadline = time.Now().Add(GraceAfterExit)
	}
	buf := make([]byte, maxOutput)
	events := make([]syscall.EpollEvent, 4)
	// watched says whether the output fds are in the epoll set: not while the spawn is paused.
	watched := true
	for len(streams) > 0 {
		s.mu.Lock()
		paused := p.paused
		s.mu.Unlock()
		if paused == watched {
			watched = !paused
			watchStreams(ep, streams, watched)
			if watched && ended {
				// The grace counts again from the resume.
				deadline = time.Now().Add(GraceAfterExit)
			}
		}
		timeout := -1
		if !ended && wake < 0 {
			select {
			case st := <-done:
				end(st)
			default:
				timeout = 10
			}
		}
		if paused {
			if ctl < 0 || (!ended && wake < 0) {
				timeout = 10
			}
		} else if ended {
			var over bool
			if timeout, over = graceLeft(deadline); over {
				break
			}
		}
		n, err := syscall.EpollWait(ep, events, timeout)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			break
		}
		ready := map[int]bool{}
		for _, ev := range events[:n] {
			ready[int(ev.Fd)] = true
		}
		if s.readReady(call, ep, streams, ready, buf, outFd, errFd) && ended {
			// The grace counts from the end of the last send: a slow connection is not a quiet pipe.
			deadline = time.Now().Add(GraceAfterExit)
		}
		if wake >= 0 && ready[wake] {
			_ = syscall.EpollCtl(ep, syscall.EPOLL_CTL_DEL, wake, nil)
			end(<-done)
		}
		if ctl >= 0 && ready[ctl] {
			drain(ctl, buf)
		}
	}
	if !ended {
		state = <-done
	}
	return state
}

// pollFds makes an epoll set that watches each fd that is not -1 for input, each in non-blocking
// mode. It gives -1 when it cannot make the set, and the set with the error when it cannot add an
// fd: the caller closes a set that is not -1.
func pollFds(fds ...int) (int, error) {
	ep, err := syscall.EpollCreate1(syscall.EPOLL_CLOEXEC)
	if err != nil {
		return -1, err
	}
	for _, fd := range fds {
		if fd < 0 {
			continue
		}
		if err = syscall.SetNonblock(fd, true); err != nil {
			return ep, err
		}
		err = syscall.EpollCtl(ep, syscall.EPOLL_CTL_ADD, fd, &syscall.EpollEvent{Events: syscall.EPOLLIN, Fd: int32(fd)})
		if err != nil {
			return ep, err
		}
	}
	return ep, nil
}

// graceLeft gives the epoll timeout in milliseconds until the grace deadline, at least 1, and
// says whether the deadline is past.
func graceLeft(deadline time.Time) (int, bool) {
	rem := time.Until(deadline)
	if rem <= 0 {
		return 0, true
	}
	return max(int(rem/time.Millisecond), 1), false
}

// watchStreams adds the output fds to the epoll set, or takes them out of it.
func watchStreams(ep int, streams map[int]guestpb.OutputStream, watched bool) {
	for fd := range streams {
		if watched {
			_ = syscall.EpollCtl(ep, syscall.EPOLL_CTL_ADD, fd,
				&syscall.EpollEvent{Events: syscall.EPOLLIN, Fd: int32(fd)})
		} else {
			_ = syscall.EpollCtl(ep, syscall.EPOLL_CTL_DEL, fd, nil)
		}
	}
}

// readReady reads each ready output fd once and sends what it read, stdout first when both are
// ready in one wait. An fd that ends or fails leaves the epoll set and streams. It says whether it
// sent a chunk.
func (s *spawner) readReady(
	call uint32, ep int, streams map[int]guestpb.OutputStream, ready map[int]bool, buf []byte, outFd, errFd int,
) bool {
	sent := false
	for _, fd := range []int{outFd, errFd} {
		stream, open := streams[fd]
		if !ready[fd] || !open {
			continue
		}
		r, err := syscall.Read(fd, buf)
		switch {
		case r > 0:
			s.sendOut(call, stream, buf[:r])
			sent = true
		case err == syscall.EAGAIN || err == syscall.EINTR:
		default:
			_ = syscall.EpollCtl(ep, syscall.EPOLL_CTL_DEL, fd, nil)
			delete(streams, fd)
		}
	}
	return sent
}

// drain reads a wake pipe until it is empty. The wakes say only "look at paused again", which the
// next turn of the read loop does.
func drain(fd int, buf []byte) {
	for {
		if r, _ := syscall.Read(fd, buf); r <= 0 {
			return
		}
	}
}

// maxStdinWaiting is the most bytes of stdin that wait for one process that does not read them (guest.proto, Stdin).
const maxStdinWaiting = 64 << 20

// stdinPiece is how long a piece of the queue grows before the next small Stdin starts a new one: so many small ones
// cost the memory of their bytes alone.
const stdinPiece = 64 << 10

// stdinQueue writes a child's stdin in order, without holding the connection: a child that does not
// read its stdin stops only its own queue.
type stdinQueue struct {
	mu     sync.Mutex
	cond   *sync.Cond
	chunks [][]byte
	// waiting is how many bytes came and are not written.
	waiting int
	ending  bool
}

func newStdinQueue(w io.WriteCloser) *stdinQueue {
	q := &stdinQueue{}
	q.cond = sync.NewCond(&q.mu)
	go func() {
		defer func() { _ = w.Close() }()
		for {
			q.mu.Lock()
			for len(q.chunks) == 0 && !q.ending {
				q.cond.Wait()
			}
			if len(q.chunks) == 0 {
				q.mu.Unlock()
				return
			}
			chunk := q.chunks[0]
			q.chunks = q.chunks[1:]
			q.mu.Unlock()
			_, err := w.Write(chunk)
			q.mu.Lock()
			q.waiting -= len(chunk)
			if err != nil {
				// The child closed its stdin: what is left goes nowhere.
				q.chunks, q.waiting, q.ending = nil, 0, true
			}
			q.mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	return q
}

// push adds b, which it keeps. It says false, and takes nothing, when more than maxStdinWaiting bytes would wait.
func (q *stdinQueue) push(b []byte) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.ending || len(b) == 0 {
		return true
	}
	if q.waiting+len(b) > maxStdinWaiting {
		return false
	}
	q.waiting += len(b)
	if n := len(q.chunks); n > 0 && len(q.chunks[n-1])+len(b) <= stdinPiece {
		q.chunks[n-1] = append(q.chunks[n-1], b...)
	} else {
		q.chunks = append(q.chunks, b)
	}
	q.cond.Signal()
	return true
}

func (q *stdinQueue) end() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.ending = true
	q.cond.Signal()
}

// lookPath finds file on path, the child's own PATH. A name with a slash is a path, relative to
// cwd. An empty or relative entry of PATH is never searched: it is the current folder, which is
// the Agent's.
func lookPath(file, path, cwd string) (string, error) {
	if strings.Contains(file, "/") {
		if !filepath.IsAbs(file) {
			file = filepath.Join(cwd, file)
		}
		return file, nil
	}
	for _, dir := range filepath.SplitList(path) {
		if !filepath.IsAbs(dir) {
			continue
		}
		candidate := filepath.Join(dir, file)
		info, err := os.Stat(candidate)
		if err != nil || info.IsDir() {
			continue
		}
		if syscall.Access(candidate, 1) == nil { // X_OK
			return candidate, nil
		}
	}
	return "", &os.PathError{Op: opSpawn, Path: file, Err: syscall.ENOENT}
}

// readFile answers a Read.
func readFile(path string, maxBytes uint64) (*guestpb.FromGuest, error) {
	b, err := readBounded(path, int64(min(maxBytes, maxFile)))
	if err != nil {
		return nil, err
	}
	return &guestpb.FromGuest{Frame: &guestpb.FromGuest_ReadResult{ReadResult: &guestpb.ReadResult{Data: b}}}, nil
}

// writeFile does a Write.
func writeFile(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o777); err != nil {
		return err
	}
	return writeRegular(path, data)
}

// stat answers a Stat.
func stat(path string) (*guestpb.FromGuest, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return nil, err
	}
	kind := guestpb.StatKind_STAT_KIND_OTHER
	switch {
	case info.Mode().IsRegular():
		kind = guestpb.StatKind_STAT_KIND_FILE
	case info.IsDir():
		kind = guestpb.StatKind_STAT_KIND_DIRECTORY
	}
	return &guestpb.FromGuest{Frame: &guestpb.FromGuest_StatResult{StatResult: &guestpb.StatResult{
		Kind: &kind, Size: new(uint64(info.Size())), MtimeMs: new(info.ModTime().UnixMilli()), Realpath: new(text(real)),
	}}}, nil
}

// lstat answers an Lstat.
func lstat(path string) (*guestpb.FromGuest, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	kind, target := guestpb.FileKind_FILE_KIND_OTHER, ""
	switch {
	case info.Mode()&fs.ModeSymlink != 0:
		if target, err = os.Readlink(path); err != nil {
			return nil, err
		}
		if target, err = linkTarget(path, target); err != nil {
			return nil, err
		}
		kind = guestpb.FileKind_FILE_KIND_LINK
	case info.Mode().IsRegular():
		kind = guestpb.FileKind_FILE_KIND_FILE
	case info.IsDir():
		kind = guestpb.FileKind_FILE_KIND_DIRECTORY
	}
	return &guestpb.FromGuest{Frame: &guestpb.FromGuest_LstatResult{LstatResult: &guestpb.LstatResult{
		Kind: &kind, Size: new(uint64(info.Size())), MtimeMs: new(info.ModTime().UnixMilli()), Target: &target,
	}}}, nil
}

// linkTarget is the text of the link at path as an answer. A FUSE file system can give an empty one, and the peer
// takes no link with no target.
func linkTarget(path, target string) (string, error) {
	if target == "" {
		return "", refuse(codeOverflow, "lstat %s: the link has no target", path)
	}
	return text(target), nil
}

// readdirBatch is how many names one read of a folder takes.
const readdirBatch = 4096

// readdir answers a Readdir. It reads no more names than the max and one, because Workspace code chooses how many the
// folder has.
func readdir(path string, maxNames uint32) (*guestpb.FromGuest, error) {
	// O_DIRECTORY: the open of a FIFO would wait.
	dir, err := os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return nil, err
	}
	defer func() { _ = dir.Close() }()
	var names []string
	for {
		more, err := dir.Readdirnames(min(readdirBatch, int(maxNames)+1-len(names)))
		for _, name := range more {
			names = append(names, cut(text(name), maxName))
		}
		if len(names) > int(maxNames) {
			return nil, refuse(codeTooLarge, "readdir %s: the folder has more than %d names", path, maxNames)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	slices.Sort(names)
	result := &guestpb.ReaddirResult{Names: names}
	return &guestpb.FromGuest{Frame: &guestpb.FromGuest_ReaddirResult{ReaddirResult: result}}, nil
}

// unlink does an Unlink: unlink(2) alone, not os.Remove, which also tries rmdir.
func unlink(path string) error {
	if err := syscall.Unlink(path); err != nil {
		return &os.PathError{Op: "unlink", Path: path, Err: err}
	}
	return nil
}

var errTooLarge = errors.New("the file is longer than the read's max")

// readBounded reads the file at path, and at most maxBytes bytes of it: a file that
// is longer gives errTooLarge, and no more of it is read. The size from fstat is checked first; a
// file that grows, or that fstat gives as 0 bytes (a file of /proc), is bounded by the read itself.
func readBounded(path string, maxBytes int64) ([]byte, error) {
	f, err := openRegularPath(opRead, path, syscall.O_RDONLY)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	tooLarge := func(size string) error {
		return fmt.Errorf("read %s: %w: %s bytes, more than %d", path, errTooLarge, size, maxBytes)
	}
	if info, err := f.Stat(); err == nil && info.Mode().IsRegular() && info.Size() > maxBytes {
		return nil, tooLarge(strconv.FormatInt(info.Size(), 10))
	}
	b, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, &os.PathError{Op: "read", Path: path, Err: unwrapErrno(err)}
	}
	if int64(len(b)) > maxBytes {
		return nil, tooLarge("at least " + strconv.FormatInt(maxBytes+1, 10))
	}
	return b, nil
}

// notRegularError is a Read or a Write of a FIFO, a socket or a device: its code is
// codeNotRegular.
type notRegularError struct{ op, path, kind string }

func (e *notRegularError) Error() string {
	return e.op + " " + e.path + ": it is " + e.kind + ", not a regular file, and the guest agent reads and " +
		"writes only a regular file (ADR-0076)"
}

// opOpen names the open of a path in an error.
const opOpen = "open"

// betweenOpens runs between the first look at a file and its second open, here and in openRegular. A test puts another
// file in its place there, as Workspace code can.
var betweenOpens = func() {}

// openRegularPath opens path for a Read (flags O_RDONLY) or a Write (O_WRONLY|O_CREAT|O_TRUNC), and
// only a regular file, so that no open waits on a FIFO or a device and holds a thread of the guest
// agent for ever. It reads the kind first with an O_PATH open, which opens no device and no FIFO;
// a folder gives EISDIR. Then it opens the path non-blocking, and the second open must be the same
// regular file (or, for a write, a regular file that the open made). A link is followed, as the
// path of a model's own command does.
func openRegularPath(op, path string, flags int) (*os.File, error) {
	var before syscall.Stat_t
	existed := true
	pfd, err := syscall.Open(path, oPath|syscall.O_CLOEXEC, 0)
	if err != nil {
		if flags&syscall.O_CREAT == 0 || !errors.Is(err, syscall.ENOENT) {
			return nil, &os.PathError{Op: opOpen, Path: path, Err: err}
		}
		existed = false
	} else {
		err = syscall.Fstat(pfd, &before)
		_ = syscall.Close(pfd)
		if err != nil {
			return nil, &os.PathError{Op: opOpen, Path: path, Err: err}
		}
		switch before.Mode & syscall.S_IFMT {
		case syscall.S_IFREG:
		case syscall.S_IFDIR:
			return nil, &os.PathError{Op: op, Path: path, Err: syscall.EISDIR}
		default:
			return nil, &notRegularError{op: op, path: path, kind: kindWords(before.Mode)}
		}
	}
	betweenOpens()
	fd, err := syscall.Open(path, flags|syscall.O_NONBLOCK|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0o666)
	if err != nil {
		return nil, &os.PathError{Op: opOpen, Path: path, Err: err}
	}
	var after syscall.Stat_t
	if err := syscall.Fstat(fd, &after); err != nil {
		_ = syscall.Close(fd)
		return nil, &os.PathError{Op: opOpen, Path: path, Err: err}
	}
	if after.Mode&syscall.S_IFMT != syscall.S_IFREG {
		_ = syscall.Close(fd)
		return nil, &notRegularError{op: op, path: path, kind: kindWords(after.Mode)}
	}
	if existed && (after.Dev != before.Dev || after.Ino != before.Ino) {
		_ = syscall.Close(fd)
		return nil, &os.PathError{Op: op, Path: path, Err: syscall.EAGAIN}
	}
	return os.NewFile(uintptr(fd), path), nil
}

// writeRegular writes data to the regular file at path, which it makes when it is not there.
func writeRegular(path string, data []byte) error {
	f, err := openRegularPath(opWrite, path, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_TRUNC)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return &os.PathError{Op: "write", Path: path, Err: unwrapErrno(err)}
	}
	return f.Close()
}

// unwrapErrno is err's errno where it has one, so the error keeps Go's `<op> <path>: <text>` form.
func unwrapErrno(err error) error {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno
	}
	return err
}

// errnoName is the errno of err by its C name (EACCES, ENOENT), as Node names an error's code.
func errnoName(err error) string {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		if name, ok := errnoNames[errno]; ok {
			return name
		}
		return fmt.Sprintf("E%d", int(errno))
	}
	if errors.Is(err, fs.ErrNotExist) {
		return "ENOENT"
	}
	if errors.Is(err, fs.ErrPermission) {
		return "EACCES"
	}
	return "EIO"
}

var errnoNames = map[syscall.Errno]string{
	syscall.EPERM: "EPERM", syscall.ENOENT: "ENOENT", syscall.ESRCH: "ESRCH", syscall.EINTR: "EINTR",
	syscall.EIO: "EIO", syscall.ENXIO: "ENXIO", syscall.E2BIG: "E2BIG", syscall.ENOEXEC: "ENOEXEC",
	syscall.EBADF: "EBADF", syscall.ECHILD: "ECHILD", syscall.EAGAIN: "EAGAIN", syscall.ENOMEM: "ENOMEM",
	syscall.EACCES: "EACCES", syscall.EFAULT: "EFAULT", syscall.EBUSY: "EBUSY", syscall.EEXIST: "EEXIST",
	syscall.EXDEV: "EXDEV", syscall.ENODEV: "ENODEV", syscall.ENOTDIR: "ENOTDIR", syscall.EISDIR: "EISDIR",
	syscall.EINVAL: "EINVAL", syscall.ENFILE: "ENFILE", syscall.EMFILE: "EMFILE", syscall.ETXTBSY: "ETXTBSY",
	syscall.EFBIG: "EFBIG", syscall.ENOSPC: "ENOSPC", syscall.ESPIPE: "ESPIPE", syscall.EROFS: "EROFS",
	syscall.EMLINK: "EMLINK", syscall.EPIPE: "EPIPE", syscall.ENAMETOOLONG: "ENAMETOOLONG",
	syscall.ENOTEMPTY: "ENOTEMPTY", syscall.ELOOP: "ELOOP", syscall.EOVERFLOW: "EOVERFLOW",
	syscall.EDQUOT: "EDQUOT", syscall.ENOTSUP: "ENOTSUP",
}

// The signals of Linux on amd64 and arm64 (the same numbers on both), by Node's names.
var signalNumbers = map[string]syscall.Signal{
	"SIGHUP": 1, "SIGINT": 2, "SIGQUIT": 3, "SIGILL": 4, "SIGTRAP": 5, "SIGABRT": 6, "SIGBUS": 7,
	"SIGFPE": 8, "SIGKILL": 9, "SIGUSR1": 10, "SIGSEGV": 11, "SIGUSR2": 12, "SIGPIPE": 13, "SIGALRM": 14,
	"SIGTERM": 15, "SIGSTKFLT": 16, "SIGCHLD": 17, "SIGCONT": 18, "SIGSTOP": 19, "SIGTSTP": 20,
	"SIGTTIN": 21, "SIGTTOU": 22, "SIGURG": 23, "SIGXCPU": 24, "SIGXFSZ": 25, "SIGVTALRM": 26,
	"SIGPROF": 27, "SIGWINCH": 28, "SIGIO": 29, "SIGPWR": 30, "SIGSYS": 31,
}

func signalName(sig syscall.Signal) string {
	for name, n := range signalNumbers {
		if n == sig {
			return name
		}
	}
	return fmt.Sprintf("SIG%d", int(sig))
}
