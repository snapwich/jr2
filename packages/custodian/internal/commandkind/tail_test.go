package commandkind

import (
	"bytes"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// ADR-0067: the tail keeps the bytes of its last characters, at most 4 each, however much the
// stream writes; a bound out of range keeps nothing, never all.
func TestTheTailBufferIsBounded(t *testing.T) {
	sc := scrub.New(nil)
	tb := newTailBuffer(100, sc.Stream())
	chunk := bytes.Repeat([]byte("x"), 64<<10)
	for range 64 {
		_, _ = tb.Write(chunk)
	}
	if len(tb.buf) > 400 {
		t.Fatalf("the tail holds %d bytes", len(tb.buf))
	}
	for _, n := range []int{0, -1, wire.MaxCommandTail + 1, 1 << 61} {
		tb := newTailBuffer(n, sc.Stream())
		for range 64 {
			_, _ = tb.Write(chunk)
		}
		if len(tb.buf) != 0 {
			t.Fatalf("tail %d: the buffer holds %d bytes", n, len(tb.buf))
		}
	}
}
