package commandkind

import (
	"bytes"
	"math/rand/v2"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
)

// ADR-0090: a stream keeps the first half and the last half of its bound, for each size of its parts, and it holds no
// more memory than the bound and the growth of its buffers.
func TestHalvesKeepTheTwoEndsOfAStream(t *testing.T) {
	random := rand.New(rand.NewPCG(1, 2))
	for most := 1; most <= 9; most++ {
		for size := range 40 {
			whole := make([]byte, size)
			for i := range whole {
				whole[i] = byte('0' + i)
			}
			h := newHalves(most, scrub.New(nil))
			for rest := whole; len(rest) > 0; {
				n := 1 + random.IntN(len(rest))
				h.write(rest[:n])
				rest = rest[n:]
			}
			want := whole
			if size > most {
				want = append(bytes.Clone(whole[:most/2]), whole[size-(most-most/2):]...)
			}
			parts, n, cut := h.take()
			if got := bytes.Join(parts, nil); !bytes.Equal(got, want) || n != len(want) || cut != (size > most) {
				t.Fatalf("%d of %d bytes: got %q %d %v, want %q", most, size, got, n, cut, want)
			}
		}
	}

	const most = 4 << 20
	h, part := newHalves(most, scrub.New(nil)), make([]byte, 32<<10)
	for range 1024 {
		h.write(part)
	}
	h.take()
	if held := cap(h.head) + cap(h.tail); held > most+most/4+64<<10 {
		t.Fatalf("a bound of %d bytes holds %d", most, held)
	}
}
