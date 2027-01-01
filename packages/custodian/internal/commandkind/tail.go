package commandkind

import (
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// StopGrace is how long a stopped command's group has, after SIGTERM, before SIGKILL.
const StopGrace = 5 * time.Second

// output is what the Effector keeps of a command's output: a tail of each of its two streams.
type output struct {
	stdout, stderr *tailBuffer
	// whole says that the start has `maxOutput`: exit code 0 gives the whole stdout.
	whole bool
}

func newOutput(spec *wire.CommandPodSpec, s *scrub.Scrubber) *output {
	o := &output{stdout: newTailBuffer(spec.Tail, s.Stream()), stderr: newTailBuffer(spec.Tail, s.Stream())}
	if spec.MaxOutput != nil {
		o.whole, o.stdout.headLimit = true, *spec.MaxOutput
	}
	return o
}

// write takes one part of a stream.
func (o *output) write(stream guestpb.OutputStream, data []byte) {
	if stream == guestpb.OutputStream_OUTPUT_STREAM_STDERR {
		o.stderr.write(data)
	} else {
		o.stdout.write(data)
	}
}

// result is the output of a command that ran, with how it ended.
func (o *output) result(code *int, signal string) *wire.CommandPodOutput {
	r := &wire.CommandPodOutput{Code: code, Signal: signal, Stdout: new(o.stdout.tail()), Stderr: new(o.stderr.tail())}
	if o.whole && signal == "" && code != nil && *code == 0 {
		text, cut := o.stdout.head()
		r.Stdout, r.Cut = &text, &cut
	}
	return r
}

// tailBuffer keeps the end of one stream, bounded, and with a headLimit its start too. The stream is scrubbed
// before it is bounded. The connection's reader writes it, and the command's end reads it: it takes a lock.
type tailBuffer struct {
	mu sync.Mutex
	// n is how many characters the tail has, and limit how many bytes can hold them.
	n, limit int
	buf      []byte
	// start is the first headLimit bytes of the stream, and over says that the stream has more.
	start     []byte
	headLimit int
	over      bool
	scrub     *scrub.Stream
}

func (t *tailBuffer) write(p []byte) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.keep(t.scrub.Write(p))
}

// newTailBuffer keeps the bytes of the last n characters of a stream: at most 4 bytes each in
// UTF-8. The wire bounds n (wire.MaxCommandTail), so the product cannot overflow. n = 0 is the
// author's choice to keep no tail (ADR-0068); a bound out of range is a defect, and keeps nothing,
// never all (ADR-0067).
func newTailBuffer(n int, s *scrub.Stream) *tailBuffer {
	if n < 0 || n > wire.MaxCommandTail {
		n = 0
	}
	return &tailBuffer{n: n, limit: 4 * n, scrub: s}
}

func (t *tailBuffer) keep(p []byte) {
	if t.headLimit > 0 {
		most := min(len(p), t.headLimit-len(t.start))
		t.start = append(t.start, p[:most]...)
		t.over = t.over || most < len(p)
	}
	if t.limit <= 0 {
		return
	}
	t.buf = append(t.buf, p...)
	if over := len(t.buf) - t.limit; over > 0 {
		t.buf = t.buf[over:]
	}
}

// tail is the last n characters of the stream, as valid UTF-8: what the scrubber held back is
// scrubbed and kept first.
func (t *tailBuffer) tail() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.keep(t.scrub.Flush())
	s := strings.ToValidUTF8(string(t.buf), string(utf8.RuneError))
	if r := []rune(s); len(r) > t.n {
		s = string(r[len(r)-t.n:])
	}
	return s
}

// head is the start of the stream, as valid UTF-8. cut says that it is not the whole stream: the stream is longer, or
// it has bytes that are not UTF-8, which the text cannot hold.
func (t *tailBuffer) head() (text string, cut bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.keep(t.scrub.Flush())
	return strings.ToValidUTF8(string(t.start), string(utf8.RuneError)), t.over || !utf8.Valid(t.start)
}
