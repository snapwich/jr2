package guestwire

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

// The names of the spawner's frames that this side writes or reads more than once (package
// spawner).
const (
	opError   = "error"
	opSignal  = "signal"
	keySignal = "signal"
	keyData   = "data"
	keyPath   = "path"
	keyRoot   = "root"
)

// MaxFrame is the longest frame that the Effector reads from a guest agent. The largest frame of
// the calls it makes is a part of a stream or of a spawn's output, at most 64 KiB of bytes (about
// 88 KiB in base64): a longer frame ends the connection.
const MaxFrame = 256 << 10

// WriteTimeout bounds each write of a frame: a guest agent that does not read cannot hold a call.
var WriteTimeout = 30 * time.Second

// ErrClosed is the error of a call whose connection ended.
var ErrClosed = errors.New("the guest agent's connection ended")

// Error is an `error` frame of the guest agent: its code and its words. The words are the
// Sandbox's: Message is bounded and holds no control character.
type Error struct{ Code, Message string }

func (e *Error) Error() string {
	if e.Message == "" {
		return e.Code
	}
	return e.Code + ": " + e.Message
}

// Is says whether err is a guest agent's error with code.
func Is(err error, code string) bool {
	var ge *Error
	return errors.As(err, &ge) && ge.Code == code
}

// Words makes text from a guest agent safe to put in an outcome: at most n runes, with no control
// character. The scrubber runs on it after, as on all output.
func Words(s string, n int) string {
	var b strings.Builder
	count := 0
	for _, r := range s {
		if count >= n {
			b.WriteString("...")
			break
		}
		if unicode.IsControl(r) || r == unicode.ReplacementChar {
			r = ' '
		}
		b.WriteRune(r)
		count++
	}
	return b.String()
}

// frame is one frame from the guest agent. Only the fields of the calls that the Effector makes
// are read; a field of another type makes the frame malformed, which ends the connection.
type frame struct {
	ID      *string           `json:"id"`
	Op      string            `json:"op"`
	Stream  string            `json:"stream"`
	Data    string            `json:"data"`
	Code    json.RawMessage   `json:"code"`
	Signal  *string           `json:"signal"`
	Message string            `json:"message"`
	Size    int64             `json:"size"`
	Links   int64             `json:"links"`
	Bytes   int64             `json:"bytes"`
	Env     map[string]string `json:"env"`
	More    bool              `json:"more"`
}

// Conn is a client of the spawner's frames on one guest agent's connection.
type Conn struct {
	c net.Conn
	r *bufio.Reader

	wmu sync.Mutex

	mu   sync.Mutex
	ops  map[string]func(*frame)
	next uint64

	done     chan struct{}
	doneOnce sync.Once
}

func newConn(c net.Conn, r *bufio.Reader) *Conn {
	conn := &Conn{c: c, r: r, ops: map[string]func(*frame){}, done: make(chan struct{})}
	go conn.read()
	return conn
}

// NewConn is a client on c, for a test: c is a guest agent's connection after its hello.
func NewConn(c net.Conn) *Conn { return newConn(c, bufio.NewReaderSize(c, MaxFrame)) }

// Done is closed when the connection ended.
func (c *Conn) Done() <-chan struct{} { return c.done }

// IsDone says whether the connection ended.
func (c *Conn) IsDone() bool { return c.isDone() }

func (c *Conn) isDone() bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

// Close ends the connection. Each open call fails with ErrClosed.
func (c *Conn) Close() {
	c.doneOnce.Do(func() {
		_ = c.c.Close()
		close(c.done)
	})
}

// read reads frames until the connection ends, and gives each one to the call of its id. A frame
// with no id (an event: a memory kill goes to the Harness, not here) or the id of no open call is
// dropped. A frame that is too long, or is not JSON of the frame's shape, ends the connection.
func (c *Conn) read() {
	defer c.Close()
	for {
		line, err := readFrame(c.r)
		if err != nil {
			return
		}
		if len(line) == 0 {
			continue
		}
		var f frame
		if err := json.Unmarshal(line, &f); err != nil {
			return
		}
		if f.ID == nil {
			continue
		}
		c.mu.Lock()
		h := c.ops[*f.ID]
		c.mu.Unlock()
		if h != nil {
			h(&f)
		}
	}
}

func readFrame(r *bufio.Reader) ([]byte, error) {
	var buf []byte
	for {
		chunk, err := r.ReadSlice('\n')
		if len(buf)+len(chunk) > MaxFrame {
			return nil, fmt.Errorf("a frame is longer than %d bytes", MaxFrame)
		}
		buf = append(buf, chunk...)
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if err != nil {
			return nil, err
		}
		return buf[:len(buf)-1], nil
	}
}

// open gives a new id, whose frames go to h until the returned close is called.
func (c *Conn) open(h func(*frame)) (string, func()) {
	c.mu.Lock()
	c.next++
	id := "e" + strconv.FormatUint(c.next, 10)
	c.ops[id] = h
	c.mu.Unlock()
	return id, func() {
		c.mu.Lock()
		delete(c.ops, id)
		c.mu.Unlock()
	}
}

// send writes one frame. A write that fails ends the connection.
func (c *Conn) send(v map[string]any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if c.isDone() {
		return ErrClosed
	}
	_ = c.c.SetWriteDeadline(time.Now().Add(WriteTimeout))
	if _, err := c.c.Write(append(b, '\n')); err != nil {
		c.Close()
		return ErrClosed
	}
	return nil
}

func errorOf(f *frame) error {
	var code string
	if json.Unmarshal(f.Code, &code) != nil || code == "" {
		code = "EIO"
	}
	return &Error{Code: Words(code, 32), Message: Words(f.Message, 300)}
}

// Spawn is one process that a call runs in the guest agent's pod.
type Spawn struct {
	Argv []string
	Env  map[string]string
	// SecretEnv names variables whose values the guest agent of a Command pod reads from the pod's
	// secret files (the spawner's `secretEnv`, ADR-0068): never a value on the wire.
	SecretEnv map[string]SecretRef
	Cwd       string
	// Stdin is written to the process's stdin, which then ends. Nil: no stdin.
	Stdin []byte
	// Stdout takes the output, at most MaxStdout bytes: more ends the process (ErrTooLarge).
	Stdout    io.Writer
	MaxStdout int64
	// StderrTail is how many of the last bytes of stderr are kept. Default 4096.
	StderrTail int
}

// Exit is how a spawned process ended: its code, or the signal that ended it.
type Exit struct {
	Code   int
	Signal string
	Stderr string
}

// ErrTooLarge is the error of a call whose answer passed its bound.
type ErrTooLarge struct{ Max int64 }

func (e *ErrTooLarge) Error() string {
	return fmt.Sprintf("the guest agent sent more than %d bytes", e.Max)
}

// Run runs one process to its end. The spawn is `tied`: it ends with the connection. When ctx ends,
// or the output passes its bound, or Stdout fails, the process group gets SIGKILL and Run returns.
//
//nolint:gocyclo // one case for each frame of a spawn, and its stdin, its stop and its end
func (c *Conn) Run(ctx context.Context, s Spawn) (Exit, error) {
	tailMax := s.StderrTail
	if tailMax <= 0 {
		tailMax = 4096
	}
	var (
		mu      sync.Mutex
		failed  error
		got     int64
		stderr  []byte
		exit    Exit
		started = make(chan error, 1)
		ended   = make(chan struct{})
		endOnce sync.Once
	)
	end := func() { endOnce.Do(func() { close(ended) }) }
	fail := func(err error) {
		if failed == nil {
			failed = err
		}
		end()
	}
	var startedOnce sync.Once
	markStarted := func(err error) { startedOnce.Do(func() { started <- err }) }
	id, closeOp := c.open(func(f *frame) {
		mu.Lock()
		defer mu.Unlock()
		switch f.Op {
		case "started":
			markStarted(nil)
		case opError:
			err := errorOf(f)
			markStarted(err)
			fail(err)
		case "out":
			data, err := base64.StdEncoding.DecodeString(f.Data)
			if err != nil {
				fail(errors.New("the guest agent sent output that is not base64"))
				return
			}
			if f.Stream == "stderr" {
				stderr = append(stderr, data...)
				if len(stderr) > tailMax {
					stderr = append([]byte(nil), stderr[len(stderr)-tailMax:]...)
				}
				return
			}
			if failed != nil {
				return
			}
			got += int64(len(data))
			if got > s.MaxStdout {
				fail(&ErrTooLarge{Max: s.MaxStdout})
				return
			}
			if s.Stdout != nil {
				if _, err := s.Stdout.Write(data); err != nil {
					fail(err)
				}
			}
		case "exit":
			var code int
			if string(f.Code) != "null" && json.Unmarshal(f.Code, &code) == nil {
				exit.Code = code
			} else {
				exit.Code = -1
			}
			if f.Signal != nil {
				exit.Signal = Words(*f.Signal, 16)
			}
			markStarted(nil)
			end()
		}
	})
	defer closeOp()
	kill := func() { _ = c.send(map[string]any{"op": opSignal, "id": id, keySignal: "SIGKILL"}) }
	spawn := spawnFrame(id, s)
	if err := c.send(spawn); err != nil {
		return Exit{}, err
	}
	select {
	case err := <-started:
		if err != nil {
			return Exit{}, err
		}
	case <-c.done:
		return Exit{}, ErrClosed
	case <-ctx.Done():
		kill()
		return Exit{}, context.Cause(ctx)
	}
	if s.Stdin != nil {
		for in := s.Stdin; ; {
			n := min(len(in), 48<<10)
			if n > 0 {
				frame := map[string]any{"op": "stdin", "id": id, keyData: base64.StdEncoding.EncodeToString(in[:n])}
				if err := c.send(frame); err != nil {
					return Exit{}, err
				}
			}
			in = in[n:]
			if len(in) == 0 {
				break
			}
		}
		if err := c.send(map[string]any{"op": "stdin-end", "id": id}); err != nil {
			return Exit{}, err
		}
	}
	select {
	case <-ended:
	case <-c.done:
		return Exit{}, ErrClosed
	case <-ctx.Done():
		kill()
		return Exit{}, context.Cause(ctx)
	}
	mu.Lock()
	defer mu.Unlock()
	if failed != nil {
		kill()
		return Exit{}, failed
	}
	exit.Stderr = string(stderr)
	return exit, nil
}

// Window is the credit that a stream read gives at its start and keeps given: the most bytes of a
// stream that wait in the Effector's memory.
const Window = 256 << 10

// streamPart is the most bytes that a guest agent sends in one `data` frame.
const streamPart = 64 << 10

// Stream is one file of the guest agent's pod, read in parts with a credit window (the
// `stream-read` of package spawner). Read gives its bytes; Close ends it.
type Stream struct {
	// Size and Links are what `opened` said: the Sandbox's word, which Read checks.
	Size, Links int64

	c       *Conn
	ctx     context.Context
	id      string
	closeOp func()
	max     int64

	parts chan []byte
	cur   []byte

	mu      sync.Mutex
	got     int64 // bytes the guest agent sent
	credit  int64 // bytes the Effector gave and the guest agent did not send yet
	err     error
	ended   bool
	endedCh chan struct{}
	once    sync.Once
}

// OpenStream opens rel beneath root in the guest agent's pod, a regular file of at most max bytes,
// and waits for `opened`. ctx bounds the whole stream: a Read after it ended fails, so a stream
// that never ends holds no caller past it. The guest agent opens it with openat2 beneath root with no link, no `..`
// and no other mount (ADR-0076): a link at any part, a FIFO, a device or a folder is its error. A
// file that is larger than max is ETOOLARGE.
func (c *Conn) OpenStream(ctx context.Context, root, rel string, max int64) (*Stream, error) {
	s := &Stream{c: c, ctx: ctx, max: max, parts: make(chan []byte, Window/streamPart+2), credit: Window,
		endedCh: make(chan struct{})}
	opened := make(chan error, 1)
	var openOnce sync.Once
	markOpened := func(err error) { openOnce.Do(func() { opened <- err }) }
	s.id, s.closeOp = c.open(func(f *frame) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.ended {
			return
		}
		switch f.Op {
		case "opened":
			if f.Size < 0 || f.Links < 0 {
				s.finish(errors.New("the guest agent's `opened` names a negative size"))
				markOpened(s.err)
				return
			}
			s.Size, s.Links = f.Size, f.Links
			markOpened(nil)
		case "data":
			data, err := base64.StdEncoding.DecodeString(f.Data)
			if err != nil || len(data) > streamPart {
				s.finish(errors.New("the guest agent sent a part that is not base64 of at most 64 KiB"))
				return
			}
			if int64(len(data)) > s.credit {
				s.finish(errors.New("the guest agent sent more than the credit it was given"))
				return
			}
			s.credit -= int64(len(data))
			s.got += int64(len(data))
			if s.got > s.max {
				s.finish(&ErrTooLarge{Max: s.max})
				return
			}
			select {
			case s.parts <- data:
			default:
				s.finish(errors.New("the guest agent sent past its window"))
			}
		case "end":
			if f.Bytes != s.got {
				s.finish(fmt.Errorf("the guest agent's stream ended at %d bytes, and it sent %d", f.Bytes, s.got))
				return
			}
			s.finish(io.EOF)
			markOpened(nil)
		case opError:
			err := errorOf(f)
			s.finish(err)
			markOpened(err)
		}
	})
	if err := c.send(map[string]any{"op": "stream-read", "id": s.id, keyRoot: root, keyPath: rel, "max": max,
		"window": Window}); err != nil {
		s.closeOp()
		return nil, err
	}
	select {
	case err := <-opened:
		if err != nil {
			s.closeOp()
			return nil, err
		}
	case <-c.done:
		s.closeOp()
		return nil, ErrClosed
	case <-ctx.Done():
		_ = s.Close()
		return nil, context.Cause(ctx)
	}
	return s, nil
}

// finish ends the stream with err (io.EOF: its end). Under s.mu.
func (s *Stream) finish(err error) {
	if s.ended {
		return
	}
	s.ended = true
	s.err = err
	close(s.endedCh)
}

// Read gives the next bytes of the stream, and gives back credit for each part it took.
func (s *Stream) Read(p []byte) (int, error) {
	for len(s.cur) == 0 {
		select {
		case part := <-s.parts:
			s.cur = part
			s.mu.Lock()
			s.credit += int64(len(part))
			s.mu.Unlock()
			if err := s.c.send(map[string]any{"op": "credit", "id": s.id, "bytes": len(part)}); err != nil &&
				!s.isEnded() {
				return 0, err
			}
		case <-s.endedCh:
			// Parts that came before the end are read first.
			select {
			case part := <-s.parts:
				s.cur = part
				continue
			default:
			}
			s.mu.Lock()
			err := s.err
			s.mu.Unlock()
			return 0, err
		case <-s.c.done:
			select {
			case part := <-s.parts:
				s.cur = part
				continue
			default:
			}
			if s.isEnded() {
				continue
			}
			return 0, ErrClosed
		case <-s.ctx.Done():
			return 0, context.Cause(s.ctx)
		}
	}
	n := copy(p, s.cur)
	s.cur = s.cur[n:]
	return n, nil
}

func (s *Stream) isEnded() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ended
}

// Close ends the stream: a stream that did not end is cancelled.
func (s *Stream) Close() error {
	s.once.Do(func() {
		if !s.isEnded() {
			_ = s.c.send(map[string]any{"op": "cancel", "id": s.id})
		}
		s.mu.Lock()
		s.finish(ErrClosed)
		s.mu.Unlock()
		s.closeOp()
	})
	return nil
}

// Env is the start env of the guest agent's pod, as data (the spawner's `env`): the Effector reads
// PATH alone.
func (c *Conn) Env(ctx context.Context) (map[string]string, error) {
	got := make(chan *frame, 1)
	id, closeOp := c.open(func(f *frame) {
		select {
		case got <- f:
		default:
		}
	})
	defer closeOp()
	if err := c.send(map[string]any{"op": "env", "id": id}); err != nil {
		return nil, err
	}
	select {
	case f := <-got:
		if f.Op == opError {
			return nil, errorOf(f)
		}
		return f.Env, nil
	case <-c.done:
		return nil, ErrClosed
	case <-ctx.Done():
		return nil, context.Cause(ctx)
	}
}
