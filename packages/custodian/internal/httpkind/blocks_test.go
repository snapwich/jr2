package httpkind

import (
	"strings"
	"testing"
)

func TestABodyInBlocksIsTheSameText(t *testing.T) {
	for _, size := range []int{0, 1, 4096, 4097, blockSize, 3*blockSize + 5} {
		var b blocks
		whole := strings.Repeat("0123456789abcdef-", size/17+1)[:size]
		for rest := whole; rest != ""; {
			n := min(len(rest), 7001)
			b.add([]byte(rest[:n]))
			rest = rest[n:]
		}
		if b.size != size {
			t.Fatalf("%d bytes, not %d", b.size, size)
		}
		most := size - size/3
		if text, all := b.text(most); text != whole[:most] || !all {
			t.Fatalf("%d bytes: another text of %d bytes, %v", size, len(text), all)
		}
	}
	var b blocks
	b.add([]byte("a\xffb"))
	if text, all := b.text(5); text != "a\uFFFDb" || !all {
		t.Fatalf("got %q, %v", text, all)
	}
	// U+FFFD is 3 bytes, and the byte that it stands for is one: the text has no more than the bound, and no part of a
	// character.
	for most, want := range map[int]string{3: "a", 4: "a\uFFFD"} {
		b.add([]byte("a\xffb"))
		if text, all := b.text(most); text != want || all {
			t.Fatalf("at %d: got %q, %v", most, text, all)
		}
	}
	b.add([]byte(strings.Repeat("\x01", 9<<20)))
	if text, all := b.text(16 << 20); all || len(text) != maxEncodedBody/6 {
		t.Fatalf("got %d bytes, %v", len(text), all)
	}
}
