package wire

import (
	"context"
	"errors"
	"time"
)

// The stream of a program of a Command pod (ADR-0067, ADR-0068): what it writes, while it runs, for the run's feed.
//
//	GET /effects/<id>/stream?offset=<p>            that of a command
//	GET /scripts/<id>/calls/<n>/stream?offset=<p>  that of a program of a pinned Script
//
// The answer is a HEAD AND BYTES (script.go): a Stream, then the text, which is stdout and stderr in the order that
// they came, scrubbed. A position is a count of bytes of that text from its start. The answer comes when there is
// text at the position, when the stream ended, or after the hold of a poll. An answer with less than MuchStreamText
// comes at the earliest StreamGather after the ask, or at the end of the program. So a program that writes each line
// apart does not make an answer for each.
//
// A reader asks with `next` of the answer that it read, at once. That says that it has each byte before the position,
// and the Effector forgets them. A reader with no position gives none, and gets the text from the largest position that
// a reader gave. So an Orchestrator that started again goes on where the last one was, and a part whose answer was
// lost comes again whole.
//
// The Effector holds at most MaxStreamHeld bytes that no reader has. Above it the oldest go, and the next answer
// counts them in `dropped`: a reader that is slow or absent never holds the program, and the output of the outcome
// is the same.
//
// A command with `tail: 0` has no stream: its Effector keeps no byte of what the program writes, and gives none to a
// reader. The output of a program can hold a secret in a form that no scrub finds, and a stream would give it to each
// Caller that reads the feed.
//
// 404 is for an id or a number that the Effector does not hold, for what has no program (a push, a file call), and for
// a command with `tail: 0`, with a reason that says so. It is no error of the program.
// 400 is for a position that is not one of the stream.

const (
	// MaxStreamHeld is the most bytes of a program's stream that the Effector holds for its reader.
	MaxStreamHeld = 1 << 20
	// MaxStreamsEnded is the most bytes that it holds together of the streams of programs that ended. Above it the
	// streams that ended first lose theirs.
	MaxStreamsEnded = 16 << 20
	// MaxStreamPart is the most bytes of the text of one answer.
	MaxStreamPart = 128 << 10
	// MuchStreamText is the text that an answer does not wait to add to.
	MuchStreamText = 32 << 10
	// StreamGather is how long after its ask an answer with less text gathers more.
	StreamGather = 200 * time.Millisecond
)

// Stream is the head of an answer of a stream.
type Stream struct {
	// Next is the position after the text of this answer.
	Next int64 `json:"next"`
	// Dropped is how many bytes before that text are lost: the reader was too slow. It is absent for none.
	Dropped int64 `json:"dropped,omitempty"`
	// Ended says that the program ended and that the text of this answer is its last.
	Ended bool `json:"ended"`
}

// Validate is the rule that the reader holds an answer to.
func (s *Stream) Validate() error {
	if s.Next < 0 || s.Dropped < 0 || s.Dropped > s.Next {
		return errors.New("next is a position, and dropped is a part of the bytes before it")
	}
	return nil
}

// outputKey carries the hook that a program's output goes to.
type outputKey struct{}

// WithOutput gives ctx a hook that gets each part of the output of the program that runs with it, as it comes and not
// yet scrubbed. The hook must not keep the part, and must not wait.
func WithOutput(ctx context.Context, hook func(stderr bool, part []byte)) context.Context {
	return context.WithValue(ctx, outputKey{}, hook)
}

// OutputHook is the hook of ctx. It does nothing when ctx has none.
func OutputHook(ctx context.Context) func(stderr bool, part []byte) {
	if hook, ok := ctx.Value(outputKey{}).(func(bool, []byte)); ok {
		return hook
	}
	return func(bool, []byte) {}
}
