package mcpkind

import (
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"unsafe"

	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// One answer above largeAnswer is read at one time, and a small one waits for none (ADR-0068).
func TestOneLargeAnswerIsReadAtOneTime(t *testing.T) {
	one := make(lane, 1)
	large := strings.Repeat("a", 2*largeAnswer)
	first := &laneRead{lane: one}
	if n, err := io.Copy(io.Discard, first.reader(t.Context(), strings.NewReader(large))); err != nil || n != int64(len(large)) {
		t.Fatal(n, err)
	}
	small := &laneRead{lane: one}
	if _, err := io.Copy(io.Discard, small.reader(t.Context(), strings.NewReader("a"))); err != nil || small.held {
		t.Fatal(err)
	}
	over, cancel := context.WithCancel(t.Context())
	cancel()
	second := &laneRead{lane: one}
	if _, err := io.Copy(io.Discard, second.reader(over, strings.NewReader(large))); !errors.Is(err, context.Canceled) {
		t.Fatalf("the second large answer did not wait: %v", err)
	}
	second.release()
	read := make(chan error)
	third := &laneRead{lane: one}
	go func() {
		_, err := io.Copy(io.Discard, third.reader(t.Context(), strings.NewReader(large)))
		read <- err
	}()
	select {
	case <-read:
		t.Fatal("two large answers at one time")
	default:
	}
	first.release()
	if err := <-read; err != nil {
		t.Fatal(err)
	}
	third.release()
	if len(one) != 0 {
		t.Fatal("the lane is not free")
	}
}

// Many small messages of one stream are no large answer, and one large message of it is.
func TestTheSmallMessagesOfAStreamTakeNoLane(t *testing.T) {
	one := make(lane, 1)
	large := &laneRead{lane: one}
	progress := `data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"message":"` +
		strings.Repeat("a", 100<<10) + "\"}}\n\n"
	answer := `data: {"jsonrpc":"2.0","id":2,"result":{}}` + "\n\n"
	read := func(events string) {
		t.Helper()
		r := &streamRead{id: "2", passed: large.passed}
		if m, f := r.from(large.reader(t.Context(), strings.NewReader(events))); m == nil || f != nil {
			t.Fatalf("no answer: %+v", f)
		}
	}
	read(strings.Repeat(progress, 30) + answer)
	if large.held {
		t.Fatal("the small messages hold the lane")
	}
	read(strings.ReplaceAll(progress, "a", strings.Repeat("b", 4)) + strings.Replace(progress, "aaaa",
		strings.Repeat("c", 2*largeAnswer), 1) + answer)
	if !large.held {
		t.Fatal("a large message holds no lane")
	}
	large.release()
}

// A text that was cut does not keep the whole text in the memory: the Effector counts the part (ADR-0068).
func TestATextThatWasCutIsACopy(t *testing.T) {
	whole := strings.Repeat("a", 1<<20)
	m := wire.McpResult{Text: whole}
	bound(&m, scrub.New(nil), 10)
	if len(m.Text) != 10 || !m.Truncated || unsafe.StringData(m.Text) == unsafe.StringData(whole) {
		t.Fatalf("%d bytes of the whole", len(m.Text))
	}
}
