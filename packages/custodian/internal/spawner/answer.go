package spawner

// The answers of the guest agent (guest.proto): each is made to fit its limits, checked as the peer checks it, and
// sent. A value of the Sandbox, such as the name of a file, never ends the connection.

import (
	"errors"
	"slices"
	"unicode/utf8"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
)

// The limits that the spawner makes its answers fit, as the definition states them.
var (
	maxFile    = uint64(guestframe.LimitOf(&guestpb.ReadResult{}, "data").GetMaxBytes())
	maxOutput  = int(guestframe.LimitOf(&guestpb.Output{}, "data").GetMaxBytes())
	streamPart = int64(guestframe.LimitOf(&guestpb.Part{}, "data").GetMaxBytes())
	maxName    = int(guestframe.LimitOf(&guestpb.ReaddirResult{}, "names").GetMaxBytes())
	maxMessage = int(guestframe.LimitOf(&guestpb.Error{}, "message").GetMaxBytes())
)

// The codes that the spawner gives beside the errno of a failure.
const (
	// codeInvalid is a request with a wrong value.
	codeInvalid = "EINVAL"
	// codeOverflow is an answer that does not fit its limits, or the bound of the peer.
	codeOverflow = "EOVERFLOW"
	// codeTooLarge is a file or a folder that is larger than the `max` of its request: no errno has it, so the
	// Harness tells it from each failure of the system.
	codeTooLarge = "ETOOLARGE"
)

// opensCall says for each kind of a ToGuest whether it opens a call, or is a later frame of one.
var opensCall = map[string]bool{
	"spawn": true, "stdin": false, "stdin_end": false, "signal": false, "pause": false, "resume": false,
	"read": true, "write": true, "stat": true, "lstat": true, "readdir": true, "unlink": true, "env": true,
	"stream_read": true, "credit": false, "stream_write": true, "chunk": false, "close": false, "cancel": false,
	"mkdir": true, "rename": true, "remove": true, "default_acl": true, "fill_file": true,
}

// calls are the numbers of the calls that the peer opened, as spans of numbers that follow each other. A peer that
// skips no number has one span.
type calls struct{ spans []span }

type span struct{ first, last uint32 }

// open adds the call n, or says that n is not above the last one.
func (c *calls) open(n uint32) bool {
	if len(c.spans) > 0 {
		s := &c.spans[len(c.spans)-1]
		if n <= s.last {
			return false
		}
		if n == s.last+1 {
			s.last = n
			return true
		}
	}
	c.spans = append(c.spans, span{n, n})
	return true
}

// has says whether the peer opened the call n.
func (c *calls) has(n uint32) bool {
	_, found := slices.BinarySearchFunc(c.spans, n, func(s span, n uint32) int {
		switch {
		case s.last < n:
			return -1
		case s.first > n:
			return 1
		}
		return 0
	})
	return found
}

// send writes m as a frame of call, 0 for an event, and says whether it went on the connection. A connection that
// cannot be written ends the spawner at its next frame or at the end of its input: the peer is gone.
//
// The peer ends the connection on a frame that it refuses. So an answer that is outside its limits is Error in its
// place. Only a call's one answer can be so: each other frame holds nothing of that size.
func (s *spawner) send(call uint32, m *guestpb.FromGuest) bool {
	frame, err := s.encode(call, m)
	if err != nil && call == 0 {
		logline.Write(s.stderr, "guest", "action", "event-drop", "error", err)
		return true
	}
	if err != nil {
		frame, err = s.encode(call, errorFrame(codeOverflow, "the answer does not fit the guest protocol: "+err.Error()))
	}
	s.outMu.Lock()
	defer s.outMu.Unlock()
	if s.dead.Load() {
		return false
	}
	if err == nil {
		_, err = s.out.Write(frame)
	}
	if err != nil {
		s.dead.Store(true)
	}
	return err == nil
}

// encode gives the frame of m, when its peer takes it.
func (s *spawner) encode(call uint32, m *guestpb.FromGuest) ([]byte, error) {
	m.Call = &call
	frame, err := s.opts.Peer.Encode(m)
	if err != nil {
		return nil, err
	}
	if refusal := guestframe.Check(m.ProtoReflect().Descriptor(), frame[guestframe.LengthBytes:]); refusal != nil {
		return nil, refusal
	}
	return frame, nil
}

// sendOut sends one part of a process's stdout or stderr.
func (s *spawner) sendOut(call uint32, stream guestpb.OutputStream, b []byte) {
	s.send(call, &guestpb.FromGuest{Frame: &guestpb.FromGuest_Output{Output: &guestpb.Output{Stream: &stream, Data: b}}})
}

// fail sends the last frame of a call that failed.
func (s *spawner) fail(call uint32, code, message string) { s.send(call, errorFrame(code, message)) }

func errorFrame(code, message string) *guestpb.FromGuest {
	return &guestpb.FromGuest{Frame: &guestpb.FromGuest_Error{Error: &guestpb.Error{
		Code: &code, Message: new(cut(text(message), maxMessage)),
	}}}
}

// failWith is fail with the code and the words of err.
func (s *spawner) failWith(call uint32, err error) {
	var safe *safeError
	var notRegular *notRegularError
	switch {
	case errors.As(err, &safe):
		s.fail(call, safe.code, safe.msg)
	case errors.As(err, &notRegular):
		s.fail(call, codeNotRegular, err.Error())
	case errors.Is(err, errTooLarge):
		s.fail(call, codeTooLarge, err.Error())
	default:
		s.fail(call, errnoName(err), err.Error())
	}
}

// asError is e as an error, nil when e is nil.
func asError(e *safeError) error {
	if e == nil {
		return nil
	}
	return e
}

// doneOr is the answer Done, or err.
func doneOr(err error) (*guestpb.FromGuest, error) {
	if err != nil {
		return nil, err
	}
	return &guestpb.FromGuest{Frame: &guestpb.FromGuest_Done{Done: &guestpb.Done{}}}, nil
}

// text is s as UTF-8, with U+FFFD in the place of each wrong byte.
func text(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	return string([]rune(s))
}

// cut is s, which is UTF-8, cut to at most n bytes and never inside a character.
func cut(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}
