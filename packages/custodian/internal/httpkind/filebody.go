package httpkind

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"sync"

	"github.com/snapwich/jr2/packages/custodian/internal/beneath"
	"github.com/snapwich/jr2/packages/custodian/internal/guestwire"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// DefaultMaxFileBody is the bound on a file body that the Effector reads from its Sandbox: the
// bound of a Handoff (ADR-0080), 1 GiB. The file bodies that one Effector holds at one time share
// the same number of bytes.
const DefaultMaxFileBody = 1 << 30

func (r *Runner) maxFileBody() int64 {
	if r.MaxFileBody > 0 {
		return r.MaxFileBody
	}
	return DefaultMaxFileBody
}

// heldFile is a file body whole, in the Effector's scratch, before a byte of it is sent (ADR-0067).
// The file has no name there: it goes with its descriptor.
type heldFile struct {
	*os.File
	size   int64
	sha256 string
	free   func()
}

// drop ends the held file, and gives its bytes back to the bound.
func (h *heldFile) drop() {
	_ = h.Close()
	h.free()
}

// nameOf is the file's path in a reason. The path can come from the input, so it is bounded.
func nameOf(ref *wire.FileRef) string { return guestwire.Words(ref.Path, 300) }

// holdFile reads the whole file from the Sandbox into the Effector's scratch, makes its sha256 from
// the bytes that it holds, and compares it with the expected one when the definition names one
// (ADR-0067). So the bytes that are sent are the bytes that were compared, whatever the Sandbox does
// with its file. Each error is `refused`, with nothing sent.
func (r *Runner) holdFile(ctx context.Context, ref *wire.FileRef) (*heldFile, error) {
	if ref.SHA256 != nil && !wire.IsSHA256(*ref.SHA256) {
		return nil, errors.New("the expected sha256 of the file body is not 64 lowercase hex characters")
	}
	name := nameOf(ref)
	src, size, err := r.openFromSandbox(ctx, ref)
	if err != nil {
		return nil, err
	}
	defer func() { _ = src.Close() }()
	free, err := r.held.take(ctx, size, r.maxFileBody())
	if err != nil {
		return nil, fmt.Errorf("the Effector holds other file bodies, and had no room for the file %s in time", name)
	}
	f, err := r.scratchFile()
	if err != nil {
		free()
		return nil, fmt.Errorf("the Effector could not hold the file: %s", cause(err))
	}
	h := &heldFile{File: f, size: size, free: free}
	sum := sha256.New()
	if _, err = io.Copy(io.MultiWriter(f, sum), src); err == nil {
		_, err = f.Seek(0, io.SeekStart)
	}
	if err != nil {
		h.drop()
		return nil, fmt.Errorf("the file %s could not be read whole: %s", name, guestwire.Words(cause(err), 300))
	}
	h.sha256 = hex.EncodeToString(sum.Sum(nil))
	if ref.SHA256 != nil && h.sha256 != *ref.SHA256 {
		h.drop()
		return nil, fmt.Errorf("the file %s has the sha256 %s, and the expected one is %s", name, h.sha256, *ref.SHA256)
	}
	return h, nil
}

// scratchFile makes a file in the scratch, and takes its name away: nothing is left there when the
// Effector ends.
func (r *Runner) scratchFile() (*os.File, error) {
	if r.Scratch != "" {
		if err := os.MkdirAll(r.Scratch, 0o700); err != nil {
			return nil, err
		}
	}
	f, err := os.CreateTemp(r.Scratch, "body-")
	if err != nil {
		return nil, err
	}
	if err := os.Remove(f.Name()); err != nil {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}

// cause is an error without the path of the Effector's own file, which says nothing to an author.
func cause(err error) string {
	var pe *fs.PathError
	if errors.As(err, &pe) {
		return pe.Err.Error()
	}
	return why(err)
}

// room counts the bytes of the file bodies that the Effector holds, so that their sum stays in the
// scratch that the pushes also use (ADR-0060). The zero room is empty.
type room struct {
	mu    sync.Mutex
	used  int64
	freed chan struct{}
}

// take waits until n bytes are free below most, or ctx ends, and answers how to give them back.
func (h *room) take(ctx context.Context, n, most int64) (func(), error) {
	for {
		h.mu.Lock()
		if h.used+n <= most {
			h.used += n
			h.mu.Unlock()
			return func() { h.give(n) }, nil
		}
		if h.freed == nil {
			h.freed = make(chan struct{})
		}
		freed := h.freed
		h.mu.Unlock()
		select {
		case <-freed:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (h *room) give(n int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.used -= n
	if h.freed != nil {
		close(h.freed)
		h.freed = nil
	}
}

// openFromSandbox opens the file by the safe stream read of the Sandbox's guest agent (ADR-0076):
// openat2 beneath the Worktree, with no link at any part, no `..`, no other mount; a regular file,
// with one link, of at most MaxFileBody bytes. The guest agent's answer is the Sandbox's word: the
// bytes that come are counted against the size that it said, and a stream that ends early, sends
// more, or never ends is an error.
func (r *Runner) openFromSandbox(ctx context.Context, ref *wire.FileRef) (io.ReadCloser, int64, error) {
	if r.Sandbox == nil {
		// The Effector refuses a file body before it starts (kinds.Runner.Missing).
		return nil, 0, errors.New("a file body, which runs in the Effector of a Sandbox's Custodian")
	}
	name := nameOf(ref)
	if err := beneath.Clean(ref.Path); err != nil {
		return nil, 0, fmt.Errorf("the file %s was refused: %w", name, err)
	}
	limit := r.maxFileBody()
	conn, err := r.Sandbox(ctx)
	if err != nil {
		return nil, 0, fmt.Errorf("the file could not be read: %s", guestwire.Words(err.Error(), 300))
	}
	s, err := conn.OpenStream(ctx, guestwire.In(r.SandboxRoot, ref.Worktree), ref.Path, limit)
	if err != nil {
		var ge *guestwire.Error
		switch {
		case guestwire.Is(err, "ETOOLARGE"):
			return nil, 0, fmt.Errorf("the file %s is larger than %d bytes, the bound of a file body", name, limit)
		case guestwire.Is(err, "ENOTREG"), guestwire.Is(err, "EISDIR"):
			return nil, 0, fmt.Errorf("the file %s is not a regular file", name)
		case guestwire.Is(err, "ENOENT"):
			return nil, 0, fmt.Errorf("the file %s does not exist in the Worktree", name)
		case errors.As(err, &ge):
			return nil, 0, fmt.Errorf("the file %s was refused: %s (a link at any part, `..`, an absolute "+
				"path, another mount)", name, ge.Error())
		}
		return nil, 0, fmt.Errorf("the file could not be read: %s", guestwire.Words(err.Error(), 300))
	}
	if s.Links != 1 {
		_ = s.Close()
		return nil, 0, fmt.Errorf("the file %s has more than one link", name)
	}
	return &exactly{s: s, left: s.Size}, s.Size, nil
}

// exactly reads a stream that must hold n bytes: fewer or more is an error, never a short body.
type exactly struct {
	s    *guestwire.Stream
	left int64
}

func (e *exactly) Read(p []byte) (int, error) {
	n, err := e.s.Read(p)
	e.left -= int64(n)
	if e.left < 0 {
		return 0, errors.New("the Sandbox's file grew while it was read")
	}
	if errors.Is(err, io.EOF) && e.left > 0 {
		return n, errors.New("the Sandbox's file ended before the size it said")
	}
	return n, err
}

func (e *exactly) Close() error { return e.s.Close() }
