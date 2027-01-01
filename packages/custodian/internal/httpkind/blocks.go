package httpkind

import (
	"strings"
	"sync"
	"unicode/utf8"
)

// blockSize is the size of one block of a body.
const blockSize = 256 << 10

// blocks is a body while it is read. A slice that grows takes more than two times its bytes at each
// growth, and the bound on the answers of an Effector counts a body one time (ADR-0068).
type blocks struct {
	list [][]byte
	size int
}

func (b *blocks) add(p []byte) {
	b.size += len(p)
	for len(p) > 0 {
		last := len(b.list) - 1
		if last < 0 || len(b.list[last]) == cap(b.list[last]) {
			// The first block is small: most answers are.
			size := blockSize
			if last < 0 {
				size = max(4<<10, min(len(p), blockSize))
			}
			b.list = append(b.list, make([]byte, 0, size))
			last++
		}
		n := min(len(p), cap(b.list[last])-len(b.list[last]))
		b.list[last] = append(b.list[last], p[:n]...)
		p = p[n:]
	}
}

// joining is held while one body becomes a text. For that time the body is there two times, so only one
// body at a time does it.
var joining sync.Mutex

// text is the first most bytes of the body as valid UTF-8, in at most most bytes, and its JSON is at most
// maxEncodedBody bytes. A byte that is not UTF-8 becomes 3 bytes, and the Effector counts the text with most
// before it comes. whole: neither bound cut the text. The blocks are gone after it.
func (b *blocks) text(most int) (text string, whole bool) {
	joining.Lock()
	defer joining.Unlock()
	var joined strings.Builder
	left := min(b.size, most)
	joined.Grow(left)
	for i, block := range b.list {
		n := min(len(block), left)
		joined.Write(block[:n])
		left -= n
		b.list[i] = nil
	}
	b.list = nil
	text = strings.ToValidUTF8(joined.String(), string(utf8.RuneError))
	n := min(len(text), most)
	for n < len(text) && !utf8.RuneStart(text[n]) {
		n--
	}
	n = fits(text[:n], maxEncodedBody)
	if n == len(text) {
		return text, true
	}
	// A part of a string keeps the whole in the memory.
	return strings.Clone(text[:n]), false
}
