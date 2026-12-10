package guestwire

// The calls that the Effector makes in a Command pod (ADR-0068), beside Run and OpenStream: a
// process that it follows as it runs (Start), a new file that it writes in parts (CreateFile), and
// the safe `mkdir` and `remove`. Each answer is the pod's word, read with the bounds of Conn.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
)

// SecretRef is one variable of a spawn's `secretEnv` (package spawner): the value of the pod's
// secret file Secret, or with Path its path.
type SecretRef struct {
	Secret string `json:"secret"`
	Path   bool   `json:"path,omitempty"`
}

// spawnFrame is the `spawn` frame of s. Each spawn of the Effector is `tied`: it ends with the
// connection, so nothing that the Effector started runs on where it cannot be read.
func spawnFrame(id string, s Spawn) map[string]any {
	spawn := map[string]any{"op": "spawn", "id": id, "argv": s.Argv, "env": s.Env, "cwd": s.Cwd,
		"stdin": s.Stdin != nil, "tied": true}
	if s.Env == nil {
		spawn["env"] = map[string]string{}
	}
	if len(s.SecretEnv) > 0 {
		spawn["secretEnv"] = s.SecretEnv
	}
	return spawn
}

// call sends op with a new id and waits for its one answer, `ok` or `error`.
func (c *Conn) call(ctx context.Context, op map[string]any) (*frame, error) {
	got := make(chan *frame, 1)
	id, closeOp := c.open(func(f *frame) {
		select {
		case got <- f:
		default:
		}
	})
	defer closeOp()
	op["id"] = id
	if err := c.send(op); err != nil {
		return nil, err
	}
	select {
	case f := <-got:
		switch f.Op {
		case "ok":
			return f, nil
		case opError:
			return nil, errorOf(f)
		}
		return nil, fmt.Errorf("the guest agent answered %q", Words(f.Op, 32))
	case <-c.done:
		return nil, ErrClosed
	case <-ctx.Done():
		return nil, context.Cause(ctx)
	}
}

// Mkdir makes rel beneath root, and each missing folder above it (the safe `mkdir`).
func (c *Conn) Mkdir(ctx context.Context, root, rel string) error {
	_, err := c.call(ctx, map[string]any{"op": "mkdir", keyRoot: root, keyPath: rel})
	return err
}

// removeBatch is how many names one `remove` takes: each call ends in a short time.
const removeBatch = 4096

// Remove removes rel beneath root, with all it holds (the safe `remove`), in calls of a bounded
// size until no name is left or ctx ends. A name that is not there is no error.
func (c *Conn) Remove(ctx context.Context, root, rel string) error {
	for {
		f, err := c.call(ctx, map[string]any{"op": "remove", keyRoot: root, keyPath: rel, "max": removeBatch})
		if Is(err, "ENOENT") {
			return nil
		}
		if err != nil {
			return err
		}
		if !f.More {
			return nil
		}
	}
}

// Process is one process that the Effector started in the guest agent's pod and follows as it runs.
type Process struct {
	c       *Conn
	id      string
	closeOp func()

	done chan struct{}
	once sync.Once
	mu   sync.Mutex
	exit Exit
	err  error
}

// Start starts s and waits until it started. out gets each part of its output as it comes, on the
// connection's reader: a slow out holds the guest agent's sends (and so the process's writes), and
// it must not call the Conn. s.Stdin, Stdout and MaxStdout are not used. When ctx ends before the
// start is answered, the process group gets SIGKILL.
func (c *Conn) Start(ctx context.Context, s Spawn, out func(stream string, data []byte)) (*Process, error) {
	p := &Process{c: c, done: make(chan struct{})}
	started := make(chan error, 1)
	var startOnce sync.Once
	markStarted := func(err error) { startOnce.Do(func() { started <- err }) }
	p.id, p.closeOp = c.open(func(f *frame) {
		switch f.Op {
		case "started":
			markStarted(nil)
		case opError:
			err := errorOf(f)
			markStarted(err)
			p.finish(Exit{}, err)
		case "out":
			data, err := base64.StdEncoding.DecodeString(f.Data)
			if err != nil {
				p.finish(Exit{}, errors.New("the guest agent sent output that is not base64"))
				p.Signal("SIGKILL")
				return
			}
			if !p.ended() && (f.Stream == "stdout" || f.Stream == "stderr") {
				out(f.Stream, data)
			}
		case "exit":
			var e Exit
			if string(f.Code) == "null" || len(f.Code) == 0 {
				e.Code = -1
			} else if err := json.Unmarshal(f.Code, &e.Code); err != nil {
				e.Code = -1
			}
			if f.Signal != nil {
				e.Signal = Words(*f.Signal, 16)
			}
			markStarted(nil)
			p.finish(e, nil)
		}
	})
	go func() {
		select {
		case <-c.done:
			p.finish(Exit{}, ErrClosed)
			markStarted(ErrClosed)
		case <-p.done:
		}
	}()
	if err := c.send(spawnFrame(p.id, s)); err != nil {
		p.finish(Exit{}, err)
		p.closeOp()
		return nil, err
	}
	select {
	case err := <-started:
		if err != nil {
			p.closeOp()
			return nil, err
		}
	case <-ctx.Done():
		p.Signal("SIGKILL")
		p.finish(Exit{}, context.Cause(ctx))
		p.closeOp()
		return nil, context.Cause(ctx)
	}
	return p, nil
}

func (p *Process) finish(e Exit, err error) {
	p.once.Do(func() {
		p.mu.Lock()
		p.exit, p.err = e, err
		p.mu.Unlock()
		close(p.done)
	})
}

func (p *Process) ended() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

// Signal sends sig to the process group. A group that has ended takes nothing.
func (p *Process) Signal(sig string) {
	_ = p.c.send(map[string]any{"op": opSignal, "id": p.id, keySignal: sig})
}

// Done is closed when the process's exit came, or its connection ended (Result says which).
func (p *Process) Done() <-chan struct{} { return p.done }

// Result is how the process ended, once Done is closed: its exit, or ErrClosed when the connection
// ended first, or the error of a frame that broke it.
func (p *Process) Result() (Exit, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.exit, p.err
}

// Close stops the reads of the process's frames.
func (p *Process) Close() { p.closeOp() }

// The bounds of a file write: each `chunk` holds at most WriteChunk bytes, and at most WriteWindow
// bytes are sent that the guest agent did not say it wrote.
const (
	WriteChunk  = 64 << 10
	WriteWindow = 256 << 10
)

// FileWriter is one new file of the guest agent's pod, written in parts (the `stream-write` of
// package spawner). Close keeps the file; Cancel removes it.
type FileWriter struct {
	c       *Conn
	ctx     context.Context
	id      string
	closeOp func()

	mu      sync.Mutex
	sent    int64
	wrote   int64
	okBytes int64
	err     error
	ended   bool
	changed chan struct{}
}

// CreateFile makes rel beneath root as a new file of mode (the safe `stream-write`: no link on the
// way, and no name that is there), and waits until it is made. ctx bounds each later call.
func (c *Conn) CreateFile(ctx context.Context, root, rel string, mode int64) (*FileWriter, error) {
	w := &FileWriter{c: c, ctx: ctx, okBytes: -1, changed: make(chan struct{})}
	opened := make(chan error, 1)
	var openOnce sync.Once
	markOpened := func(err error) { openOnce.Do(func() { opened <- err }) }
	w.id, w.closeOp = c.open(func(f *frame) {
		w.mu.Lock()
		defer w.mu.Unlock()
		if w.ended {
			return
		}
		switch f.Op {
		case "opened":
			markOpened(nil)
		case "wrote":
			if f.Bytes < w.wrote || f.Bytes > w.sent {
				w.end(errors.New("the guest agent said it wrote bytes that it was not sent"))
				return
			}
			w.wrote = f.Bytes
			w.notify()
		case "ok":
			w.okBytes = f.Bytes
			w.end(nil)
		case opError:
			err := errorOf(f)
			markOpened(err)
			w.end(err)
		}
	})
	if err := c.send(map[string]any{"op": "stream-write", "id": w.id, keyRoot: root, keyPath: rel,
		"mode": mode}); err != nil {
		w.closeOp()
		return nil, err
	}
	select {
	case err := <-opened:
		if err != nil {
			w.closeOp()
			return nil, err
		}
	case <-c.done:
		w.closeOp()
		return nil, ErrClosed
	case <-ctx.Done():
		w.Cancel()
		return nil, context.Cause(ctx)
	}
	return w, nil
}

// notify wakes each wait. Under w.mu.
func (w *FileWriter) notify() {
	close(w.changed)
	w.changed = make(chan struct{})
}

// end ends the write with err (nil: the close was answered). Under w.mu.
func (w *FileWriter) end(err error) {
	if w.ended {
		return
	}
	w.ended = true
	w.err = err
	w.notify()
}

// wait waits until ready holds, the write ended, the connection ended or ctx ended.
func (w *FileWriter) wait(ready func() bool) error {
	for {
		w.mu.Lock()
		if w.ended {
			err := w.err
			w.mu.Unlock()
			if err == nil {
				err = errors.New("the guest agent ended the write before its close")
			}
			return err
		}
		if ready() {
			w.mu.Unlock()
			return nil
		}
		changed := w.changed
		w.mu.Unlock()
		select {
		case <-changed:
		case <-w.c.done:
			return ErrClosed
		case <-w.ctx.Done():
			return context.Cause(w.ctx)
		}
	}
}

// Write sends p as chunks, each when the guest agent wrote all but WriteWindow bytes of what came
// before it: the Effector holds no more than that of a file in flight.
func (w *FileWriter) Write(p []byte) (int, error) {
	done := 0
	for len(p) > 0 {
		n := min(len(p), WriteChunk)
		if err := w.wait(func() bool { return w.sent-w.wrote+int64(n) <= WriteWindow }); err != nil {
			return done, err
		}
		w.mu.Lock()
		w.sent += int64(n)
		w.mu.Unlock()
		if err := w.c.send(map[string]any{"op": "chunk", "id": w.id,
			keyData: base64.StdEncoding.EncodeToString(p[:n])}); err != nil {
			return done, err
		}
		done += n
		p = p[n:]
	}
	return done, nil
}

// Close ends the file and waits until the guest agent closed it with every byte sent.
func (w *FileWriter) Close() error {
	defer w.closeOp()
	if err := w.c.send(map[string]any{"op": "close", "id": w.id}); err != nil {
		return err
	}
	for {
		w.mu.Lock()
		ended, err, ok, sent := w.ended, w.err, w.okBytes, w.sent
		changed := w.changed
		w.mu.Unlock()
		if ended {
			if err != nil {
				return err
			}
			if ok != sent {
				return fmt.Errorf("the guest agent closed the file at %d bytes, and it was sent %d", ok, sent)
			}
			return nil
		}
		select {
		case <-changed:
		case <-w.c.done:
			return ErrClosed
		case <-w.ctx.Done():
			return context.Cause(w.ctx)
		}
	}
}

// Cancel ends a write that is not closed: the guest agent removes the file that it made.
func (w *FileWriter) Cancel() {
	w.mu.Lock()
	ended := w.ended
	w.mu.Unlock()
	if !ended {
		_ = w.c.send(map[string]any{"op": "cancel", "id": w.id})
	}
	w.closeOp()
}
