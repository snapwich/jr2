package guestwire

// The files of the guest agent's pod: a file that the Effector reads in parts (OpenStream), a new file that it
// writes in parts (CreateFile), a new file that the guest agent fills (FillFile), and Mkdir, Replace and Remove. Each
// is a safe file operation beneath a root (ADR-0076). Stat alone takes an absolute path and follows links. Each answer
// is the pod's word.

import (
	"context"
	"io"
	"os"

	"github.com/snapwich/jr2/packages/custodian/internal/beneath"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// Window is the credit that a stream read gives at its start and keeps given: the most bytes of a
// stream that wait in the Effector's memory.
const Window = 256 << 10

// creditStep is how many bytes the caller of a stream takes before the Effector gives their credit back. It is well
// below Window, so the guest agent never waits for credit while the caller waits for bytes.
const creditStep = 64 << 10

// pathError is why the guest agent would refuse rel, in words for a person: the refusal of the frame names only the
// field. Nil: it takes rel.
func pathError(rel string) error {
	if _, err := beneath.Parts(rel); err != nil {
		return &Error{Code: codeInvalid, Message: Words(err.Error(), 300)}
	}
	return nil
}

// Stream is one file of the guest agent's pod, read in parts with a credit window (StreamRead). Read gives its
// bytes; Close ends it.
type Stream struct {
	// Size and Links are what ReadOpened said: the Sandbox's word, which the caller checks.
	Size, Links int64

	c      *Conn
	ctx    context.Context
	number uint32

	flow
	opened  bool
	givenUp bool
	// left is how many bytes more the file may have, and got how many came.
	left, got int64
	// credit is what the guest agent may still send, and owed is what Read took and gave no credit for yet.
	credit, owed int64
	// held is what came and Read did not take: at most Window bytes, because of the credit.
	held []byte
}

func (s *Stream) take(m *guestpb.FromGuest) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch f := m.GetFrame().(type) {
	case *guestpb.FromGuest_Error:
		failure, err := refused(f.Error, true)
		if err != nil {
			return false, err
		}
		s.finish(failure)
		return true, nil
	case *guestpb.FromGuest_ReadOpened:
		size := int64(f.ReadOpened.GetSize())
		if s.opened {
			return false, outOfOrder(secondStart)
		}
		if size > s.left {
			return false, outOfOrder("its size is above the max of the request")
		}
		s.opened = true
		s.Size, s.Links = size, int64(f.ReadOpened.GetLinks())
		s.wake()
		return false, nil
	case *guestpb.FromGuest_Part:
		data := f.Part.GetData()
		n := int64(len(data))
		switch {
		case !s.opened:
			return false, outOfOrder(notStarted)
		case n > s.credit:
			return false, outOfOrder("it holds more than the credit that was given")
		case n > s.left:
			return false, outOfOrder("the parts hold more than the max of the request")
		}
		s.credit -= n
		s.left -= n
		s.got += n
		if !s.givenUp {
			s.held = append(s.held, data...)
			s.wake()
		}
		return false, nil
	case *guestpb.FromGuest_ReadEnd:
		if !s.opened {
			return false, outOfOrder(notStarted)
		}
		if int64(f.ReadEnd.GetTotal()) != s.got {
			return false, outOfOrder("its total is not what the parts held")
		}
		s.finish(io.EOF)
		return true, nil
	}
	return false, outOfOrder(notAnAnswer)
}

// OpenStream opens rel beneath root in the guest agent's pod, a regular file of at most most bytes,
// and waits for the first answer. ctx bounds the whole stream: a Read after it ended fails, so a stream
// that never ends holds no caller past it. The guest agent opens it with openat2 beneath root with no link, no `..`
// and no other mount (ADR-0076): a link at any part, a FIFO, a device or a folder is its error. A
// file that is larger than most is ETOOLARGE.
func (c *Conn) OpenStream(ctx context.Context, root, rel string, most int64) (*Stream, error) {
	s, err := c.askStream(ctx, root, rel, most)
	if err != nil {
		return nil, err
	}
	if err := s.wait(ctx, func() bool { return s.opened }); err != nil {
		_ = s.Close()
		return nil, err
	}
	return s, nil
}

// askStream sends the request of a stream.
func (c *Conn) askStream(ctx context.Context, root, rel string, most int64) (*Stream, error) {
	if err := pathError(rel); err != nil {
		return nil, err
	}
	s := &Stream{c: c, ctx: ctx, flow: newFlow(), left: most, credit: Window}
	var err error
	s.number, err = c.open(&guestpb.ToGuest{Frame: &guestpb.ToGuest_StreamRead{StreamRead: &guestpb.StreamRead{
		Root: &root, Path: &rel, Max: new(uint64(most)), Window: new(uint32(Window))}}}, s)
	return s, err
}

// Read gives the next bytes of the stream, and gives back credit for what it took.
func (s *Stream) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	// Bytes that came before the end are read first.
	if err := s.wait(s.ctx, func() bool { return len(s.held) > 0 }); err != nil {
		return 0, err
	}
	s.mu.Lock()
	n := copy(p, s.held)
	s.held = s.held[n:]
	s.owed += int64(n)
	give := uint32(0)
	if s.owed >= creditStep && !s.ended {
		give = uint32(s.owed)
		s.credit += s.owed
		s.owed = 0
	}
	s.mu.Unlock()
	if give > 0 {
		// A send that fails ended the connection, which the next Read says.
		_ = s.c.send(s.number, &guestpb.ToGuest{Frame: &guestpb.ToGuest_Credit{Credit: &guestpb.Credit{Bytes: &give}}})
	}
	return n, nil
}

// Close ends the stream: a stream that did not end is cancelled, and what still comes of it is dropped.
func (s *Stream) Close() error {
	s.mu.Lock()
	cancel := !s.ended
	s.givenUp, s.held = true, nil
	s.finish(ErrClosed)
	s.mu.Unlock()
	if cancel {
		s.c.cancel(s.number)
	}
	return nil
}

func (c *Conn) cancel(n uint32) {
	_ = c.send(n, &guestpb.ToGuest{Frame: &guestpb.ToGuest_Cancel{Cancel: &guestpb.Cancel{}}})
}

// The bounds of a file write: each Chunk holds at most WriteChunk bytes, and at most WriteWindow
// bytes, in at most maxChunks Chunks, are sent that the guest agent did not say it wrote. The guest agent refuses
// one Chunk more (guest.proto, Chunk), and a caller can write a few bytes at a time.
const (
	WriteChunk  = 64 << 10
	WriteWindow = 256 << 10
	maxChunks   = 64
)

// FileWriter is one new file of the guest agent's pod, written in parts (StreamWrite). Close keeps the file;
// Cancel removes it.
type FileWriter struct {
	c      *Conn
	ctx    context.Context
	number uint32

	flow
	opened bool
	// closing says that Close was sent, and closed that the guest agent answered it.
	closing, closed bool
	// wrote is how many bytes the guest agent wrote. chunks are the lengths of the Chunks that no Wrote answered, and
	// waiting is their sum.
	wrote, waiting int64
	chunks         []int64
}

func (w *FileWriter) take(m *guestpb.FromGuest) (bool, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	switch f := m.GetFrame().(type) {
	case *guestpb.FromGuest_Error:
		failure, err := refused(f.Error, false)
		if err != nil {
			return false, err
		}
		w.finish(failure)
		return true, nil
	case *guestpb.FromGuest_WriteOpened:
		if w.opened {
			return false, outOfOrder(secondStart)
		}
		w.opened = true
		w.wake()
		return false, nil
	case *guestpb.FromGuest_Wrote:
		if !w.opened || len(w.chunks) == 0 {
			return false, outOfOrder("no chunk waits for it")
		}
		w.wrote += w.chunks[0]
		w.waiting -= w.chunks[0]
		w.chunks = w.chunks[1:]
		if int64(f.Wrote.GetTotal()) != w.wrote {
			return false, outOfOrder("its total is not what the chunks held")
		}
		w.wake()
		return false, nil
	case *guestpb.FromGuest_WriteEnd:
		if !w.opened || !w.closing || len(w.chunks) > 0 {
			return false, outOfOrder("the write was not closed, or a chunk waits")
		}
		if int64(f.WriteEnd.GetTotal()) != w.wrote {
			return false, outOfOrder("its total is not what the chunks held")
		}
		w.closed = true
		w.finish(os.ErrClosed)
		return true, nil
	}
	return false, outOfOrder(notAnAnswer)
}

// CreateFile makes rel beneath root as a new file of mode (no link on the
// way, and no name that is there), and waits until it is made. ctx bounds each later call.
func (c *Conn) CreateFile(ctx context.Context, root, rel string, mode uint32) (*FileWriter, error) {
	w, err := c.askFile(ctx, root, rel, mode)
	if err != nil {
		return nil, err
	}
	if err := w.wait(ctx, func() bool { return w.opened }); err != nil {
		w.Cancel()
		return nil, err
	}
	return w, nil
}

// askFile sends the request of a file write.
func (c *Conn) askFile(ctx context.Context, root, rel string, mode uint32) (*FileWriter, error) {
	if err := pathError(rel); err != nil {
		return nil, err
	}
	w := &FileWriter{c: c, ctx: ctx, flow: newFlow()}
	var err error
	w.number, err = c.open(&guestpb.ToGuest{Frame: &guestpb.ToGuest_StreamWrite{StreamWrite: &guestpb.StreamWrite{
		Root: &root, Path: &rel, Mode: &mode}}}, w)
	return w, err
}

// Write sends p as chunks, each when the guest agent wrote all but WriteWindow bytes of what came
// before it: the Effector holds no more than that of a file in flight.
func (w *FileWriter) Write(p []byte) (int, error) {
	done := 0
	for len(p) > 0 {
		n := min(len(p), WriteChunk)
		// The chunk counts before it goes, because its Wrote can come before send returns.
		if err := w.wait(w.ctx, func() bool { return !w.ended && w.add(int64(n)) }); err != nil {
			return done, err
		}
		if err := w.c.send(w.number, &guestpb.ToGuest{Frame: &guestpb.ToGuest_Chunk{
			Chunk: &guestpb.Chunk{Data: p[:n]}}}); err != nil {
			return done, err
		}
		done += n
		p = p[n:]
	}
	return done, nil
}

// add counts one chunk of n bytes as sent, when the window has room for it. Under mu.
func (w *FileWriter) add(n int64) bool {
	if w.waiting+n > WriteWindow || len(w.chunks) >= maxChunks {
		return false
	}
	w.chunks = append(w.chunks, n)
	w.waiting += n
	return true
}

// Close ends the file and waits until the guest agent closed it with every byte sent.
func (w *FileWriter) Close() error {
	if err := w.sendClose(); err != nil {
		return err
	}
	return w.wait(w.ctx, func() bool { return w.closed })
}

func (w *FileWriter) sendClose() error {
	w.mu.Lock()
	w.closing = true
	w.mu.Unlock()
	return w.c.send(w.number, &guestpb.ToGuest{Frame: &guestpb.ToGuest_Close{Close: &guestpb.Close{}}})
}

// Cancel ends a write that is not closed: the guest agent removes the file that it made.
func (w *FileWriter) Cancel() {
	w.mu.Lock()
	ended := w.ended
	w.mu.Unlock()
	if !ended {
		w.c.cancel(w.number)
	}
}

func mkdirRequest(root, rel string) *guestpb.ToGuest {
	return &guestpb.ToGuest{Frame: &guestpb.ToGuest_Mkdir{Mkdir: &guestpb.Mkdir{Root: &root, Path: &rel}}}
}

func isDone(m *guestpb.FromGuest) bool { return m.GetDone() != nil }

// Mkdir makes rel beneath root, and each missing folder above it.
func (c *Conn) Mkdir(ctx context.Context, root, rel string) error {
	if err := pathError(rel); err != nil {
		return err
	}
	_, err := c.ask(ctx, mkdirRequest(root, rel), isDone)
	return err
}

func statRequest(name string) *guestpb.ToGuest {
	return &guestpb.ToGuest{Frame: &guestpb.ToGuest_Stat{Stat: &guestpb.Stat{Path: &name}}}
}

func isStat(m *guestpb.FromGuest) bool { return m.GetStatResult() != nil }

// Stat asks what the absolute path name is, with each link followed, and gives its kind and its path with each link
// resolved.
func (c *Conn) Stat(ctx context.Context, name string) (guestpb.StatKind, string, error) {
	m, err := c.ask(ctx, statRequest(name), isStat)
	if err != nil {
		return 0, "", err
	}
	return m.GetStatResult().GetKind(), m.GetStatResult().GetRealpath(), nil
}

func replaceRequest(root, from, to string) *guestpb.ToGuest {
	return &guestpb.ToGuest{Frame: &guestpb.ToGuest_Rename{Rename: &guestpb.Rename{
		Root: &root, From: &from, To: &to, IfThere: guestpb.IfThere_IF_THERE_REPLACE.Enum()}}}
}

// Replace moves from to to, both beneath root, in one step. A file or a link that is at to is replaced.
func (c *Conn) Replace(ctx context.Context, root, from, to string) error {
	for _, rel := range []string{from, to} {
		if err := pathError(rel); err != nil {
			return err
		}
	}
	_, err := c.ask(ctx, replaceRequest(root, from, to), isDone)
	return err
}

// FillPart is one part of the text of a FillFile: Text, or the value of the secret that Secret names.
type FillPart struct{ Text, Secret string }

func fillRequest(root, rel string, parts []FillPart) *guestpb.ToGuest {
	f := &guestpb.FillFile{Root: &root, Path: &rel, Parts: make([]*guestpb.FillPart, 0, len(parts))}
	for _, p := range parts {
		if p.Secret != "" {
			f.Parts = append(f.Parts, &guestpb.FillPart{Part: &guestpb.FillPart_Secret{Secret: p.Secret}})
		} else {
			f.Parts = append(f.Parts, &guestpb.FillPart{Part: &guestpb.FillPart_Text{Text: p.Text}})
		}
	}
	return &guestpb.ToGuest{Frame: &guestpb.ToGuest_FillFile{FillFile: f}}
}

// FillFile makes rel beneath root as a new file of parts, with the mode 0644, in a folder that is there. The guest
// agent of a Command pod reads each secret from the pod's own file: no value goes on the wire (ADR-0068).
func (c *Conn) FillFile(ctx context.Context, root, rel string, parts []FillPart) error {
	if err := pathError(rel); err != nil {
		return err
	}
	_, err := c.ask(ctx, fillRequest(root, rel, parts), isDone)
	return err
}

// removeBatch is how many names one Remove takes: each call ends in a short time.
const removeBatch = 4096

func removeRequest(root, rel string) *guestpb.ToGuest {
	return &guestpb.ToGuest{Frame: &guestpb.ToGuest_Remove{Remove: &guestpb.Remove{
		Root: &root, Path: &rel, Max: new(uint32(removeBatch))}}}
}

func isRemoved(m *guestpb.FromGuest) bool { return m.GetRemoveResult() != nil }

// Remove removes rel beneath root, with all it holds, in calls of a bounded
// size until no name is left or ctx ends. A name that is not there is no error.
func (c *Conn) Remove(ctx context.Context, root, rel string) error {
	if err := pathError(rel); err != nil {
		return err
	}
	for {
		m, err := c.ask(ctx, removeRequest(root, rel), isRemoved)
		if Is(err, "ENOENT") {
			return nil
		}
		if err != nil {
			return err
		}
		if m.GetRemoveResult().GetRemoved() == guestpb.Removed_REMOVED_ALL {
			return nil
		}
	}
}

func isEnv(m *guestpb.FromGuest) bool { return m.GetEnvResult() != nil }

// Env is the start env of the guest agent's pod, as data: the Effector reads PATH alone. The bound
// of a frame at the Effector is below the 2 MiB that an EnvResult may have together (guest.proto).
func (c *Conn) Env(ctx context.Context) (map[string]string, error) {
	m, err := c.ask(ctx, &guestpb.ToGuest{Frame: &guestpb.ToGuest_Env{Env: &guestpb.Env{}}}, isEnv)
	if err != nil {
		return nil, err
	}
	return m.GetEnvResult().GetEnv(), nil
}
