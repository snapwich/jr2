package commandkind

import (
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// StopGrace is how long a stopped command's group has, after SIGTERM, before SIGKILL.
const StopGrace = 5 * time.Second

// tailBuffer keeps the end of the stream, bounded, scrubbed before it is bounded. Stdout and
// stderr are one writer: it takes a lock.
type tailBuffer struct {
	mu    sync.Mutex
	buf   []byte
	limit int
	scrub *scrub.Stream
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.keep(t.scrub.Write(p))
	return len(p), nil
}

// newTailBuffer keeps the bytes of the last n characters of a stream: at most 4 bytes each in
// UTF-8. The wire bounds n (wire.MaxCommandTail), so the product cannot overflow. n = 0 is the
// author's choice to keep no tail (ADR-0068); a bound out of range is a defect, and keeps nothing,
// never all (ADR-0067).
func newTailBuffer(n int, s *scrub.Stream) *tailBuffer {
	limit := 0
	if n > 0 && n <= wire.MaxCommandTail {
		limit = 4 * n
	}
	return &tailBuffer{limit: limit, scrub: s}
}

func (t *tailBuffer) keep(p []byte) {
	if t.limit <= 0 {
		// No tail (the author's tail: 0), or a defect of jr2: no bound is never "keep all" of a stream
		// that a pod writes.
		t.buf = nil
		return
	}
	t.buf = append(t.buf, p...)
	if over := len(t.buf) - t.limit; over > 0 {
		t.buf = t.buf[over:]
	}
}

// tail is the last n characters of the stream, as valid UTF-8: what the scrubber held back is
// scrubbed and kept first.
func (t *tailBuffer) tail(n int) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.keep(t.scrub.Flush())
	s := strings.ToValidUTF8(string(t.buf), string(utf8.RuneError))
	if r := []rune(s); len(r) > n {
		s = string(r[len(r)-n:])
	}
	return s
}
