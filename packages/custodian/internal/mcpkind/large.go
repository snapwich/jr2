package mcpkind

import (
	"context"
	"io"
)

// largeAnswer is where an answer of a server becomes large. A server can give 16 MiB (maxAnswer) for a
// result of 64 KiB, and the read and the decode of it take some times its bytes.
const largeAnswer = 1 << 20

// lane is the place of the one large answer that a Runner reads at one time. So the large answers of
// many Effects take the memory of one (ADR-0068). An answer that waits for the lane waits in the
// connection to its server, within the timeout of its Effect.
type lane chan struct{}

// laneRead counts what one Effect read of one message of its server, and holds the lane from largeAnswer
// on until the end of the Effect: the buffer of a stream that had a large message keeps its size.
type laneRead struct {
	lane lane
	read int
	held bool
}

// passed says that the message was read and is not the answer. So many small messages of one stream take no
// lane.
func (l *laneRead) passed() {
	if !l.held {
		l.read = 0
	}
}

func (l *laneRead) release() {
	if l.held {
		<-l.lane
		l.held = false
	}
}

// reader reads body through the count.
func (l *laneRead) reader(ctx context.Context, body io.Reader) io.Reader {
	return readerFunc(func(p []byte) (int, error) {
		n, err := body.Read(p)
		l.read += n
		if l.read > largeAnswer && !l.held {
			select {
			case l.lane <- struct{}{}:
				l.held = true
			case <-ctx.Done():
				return n, ctx.Err()
			}
		}
		return n, err
	})
}

type readerFunc func(p []byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

// theLane is the lane of this process. An Effector has one Runner.
var theLane = make(lane, 1)
