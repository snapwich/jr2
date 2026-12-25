// Package guestframe is the frame of the guest protocol, and the one check of a message
// (proto/jr2/guest/v1/guest.proto, ADR-0088). The guest agent and the Effector use it, and
// packages/harness/src/guest/guest-frame.ts is the same in TypeScript: the cases of proto/jr2/guest/v1/testdata, and
// the cases that each language makes from the definition, hold the two equal.
//
// It holds no state. A reader does these steps for each frame, in this order (Reader.Read does the first three):
//
//  1. read LengthBytes bytes, and give them to Reader.Length;
//  2. read at most StartBytes bytes of the message, and give them to Reader.Start: the kind, the call, and
//     whether a message of this length may be of this kind;
//  3. read the rest;
//  4. give the whole message to Decode.
//
// The order of the frames, and how one value goes with another, are the reader's own to check: the comments of
// the definition state them.
package guestframe

import (
	"encoding/binary"
	"errors"
	"io"
	"math"
	"strings"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"

	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// LengthBytes is the size of the length before each message.
const LengthBytes = 4

// StartBytes is how many bytes of a message show its shape, its kind and its call, at the most.
const StartBytes = 16

// The bounds of a message (guest.proto).
const (
	maxHello    = 256
	maxFile     = 64 << 20
	maxNames    = 26 << 20
	maxAnswer   = 4 << 20
	maxEvent    = 4 << 10
	maxEffector = 256 << 10
)

// Class is why a frame is refused.
type Class string

// The classes. Each but WrongValue is a wrong shape.
const (
	// WrongLength: a length of 0, or above the bound of the reader or of the kind.
	WrongLength Class = "length"
	// WrongFrame: not `call` and then one field that reaches the end; or a call of 0 on a frame that needs one, or
	// another number on a frame that has none.
	WrongFrame Class = "frame"
	// WrongBytes: not the bytes of the message: cut, a field of another type, a number that its type does not
	// hold, or text that is not UTF-8.
	WrongBytes Class = "bytes"
	// Unknown: a field that the definition does not name.
	Unknown Class = "unknown"
	// Twice: a field, a member of a `oneof` or a key of a map that is there two times.
	Twice Class = "twice"
	// Absent: a field that is not there, or a `oneof` that is not set.
	Absent Class = "absent"
	// WrongEnum: an enum value that is 0 or has no name.
	WrongEnum Class = "enum"
	// NoLimit: the definition states no limit for a field that needs one. A fault of the definition.
	NoLimit Class = "no-limit"
	// WrongValue: a value outside the limit of its field.
	WrongValue Class = "value"
)

// Refusal is why a frame is refused. It holds nothing of the frame: a path is of names of the definition alone,
// so it can go into a log line.
type Refusal struct {
	Class Class
	// Paths names the field: `spawn.cwd`; `spawn.env` for a value of a map and `spawn.env.key` for a key. "" is
	// the whole message. A wrong shape has one path. WrongValue has the path of each wrong value, once.
	Paths []string
}

func (r *Refusal) Error() string {
	where := strings.Join(r.Paths, ", ")
	if where == "" {
		where = "the message"
	}
	return "a frame of the guest protocol is refused: " + string(r.Class) + ": " + where
}

// Within says whether each path of the refusal is path, or beneath it: whether the reader has a good message
// when it drops that field.
func (r *Refusal) Within(path string) bool {
	for _, p := range r.Paths {
		if p != path && !strings.HasPrefix(p, path+".") {
			return false
		}
	}
	return true
}

func refuse(class Class, path string) *Refusal { return &Refusal{Class: class, Paths: []string{path}} }

// Reader is one end of a connection as the reader of its frames: the message that it reads, and its bounds.
type Reader struct {
	desc protoreflect.MessageDescriptor
	// largest is the largest bound of any kind.
	largest int
	// answer is the bound of a kind that has no bound of its own.
	answer int
}

// The three readers.
var (
	AtGuest    = Reader{desc: (*guestpb.ToGuest)(nil).ProtoReflect().Descriptor(), largest: maxFile, answer: maxFile}
	AtHarness  = Reader{desc: (*guestpb.FromGuest)(nil).ProtoReflect().Descriptor(), largest: maxFile, answer: maxAnswer}
	AtEffector = Reader{desc: (*guestpb.FromGuest)(nil).ProtoReflect().Descriptor(), largest: maxEffector,
		answer: maxEffector}
)

// The kinds that this package names. A kind is the name of a field of the `oneof` in the definition.
const (
	KindHello         = "hello"
	KindReadResult    = "read_result"
	KindReaddirResult = "readdir_result"
	KindMemoryKill    = "memory_kill"
	KindMemoryPeak    = "memory_peak"
)

// Bound is the largest message of kind that r takes.
func (r Reader) Bound(kind string) int {
	if r.desc != AtGuest.desc {
		switch kind {
		case KindHello:
			return maxHello
		case KindReadResult:
			return r.largest
		case KindReaddirResult:
			return min(maxNames, r.largest)
		case KindMemoryKill, KindMemoryPeak:
			return maxEvent
		}
	}
	return r.answer
}

// Start is what the first bytes of a message say.
type Start struct {
	Call uint32
	Kind string
}

// Length gives the length of the message that follows prefix, which is LengthBytes bytes.
func (r Reader) Length(prefix [LengthBytes]byte) (int, *Refusal) {
	n := binary.BigEndian.Uint32(prefix[:])
	if n == 0 || uint64(n) > uint64(r.largest) {
		return 0, refuse(WrongLength, "")
	}
	return int(n), nil
}

// Start reads the start of a message of length bytes: its first StartBytes bytes, or all of a shorter one. It
// refuses a message that is not in the one shape, and one that is above the bound of its kind.
func (r Reader) Start(length int, start []byte) (Start, *Refusal) {
	bad := refuse(WrongFrame, "")
	if len(start) == 0 || start[0] != 1<<3|wireVarint {
		return Start{}, bad
	}
	at := 1
	call, n := varint(start[at:])
	if n == 0 || call > math.MaxUint32 {
		return Start{}, bad
	}
	at += n
	tag, n := varint(start[at:])
	if n == 0 || tag > math.MaxUint32 {
		return Start{}, bad
	}
	at += n
	f := r.desc.Fields().ByNumber(protoreflect.FieldNumber(tag >> 3))
	if f == nil {
		return Start{}, refuse(Unknown, "")
	}
	size, n := varint(start[at:])
	if f.ContainingOneof() == nil || tag&7 != wireBytes || n == 0 || size != uint64(length-at-n) {
		return Start{}, bad
	}
	kind := string(f.Name())
	if length > r.Bound(kind) {
		return Start{}, refuse(WrongLength, kind)
	}
	event := r.desc != AtGuest.desc && (kind == KindHello || kind == KindMemoryKill || kind == KindMemoryPeak)
	if (call == 0) != event {
		return Start{}, bad
	}
	return Start{Call: uint32(call), Kind: kind}, nil
}

// readStep is the most memory that Read takes for bytes that have not come yet.
const readStep = 1 << 20

// Read reads one frame from in, and gives its start and its whole message, which is not checked yet. The error is
// a *Refusal for a wrong length or a wrong start, io.EOF when in ended before a frame, io.ErrUnexpectedEOF when it
// ended inside one, or the error of in.
func (r Reader) Read(in io.Reader) (Start, []byte, error) {
	var prefix [LengthBytes]byte
	if _, err := io.ReadFull(in, prefix[:]); err != nil {
		return Start{}, nil, err
	}
	length, refusal := r.Length(prefix)
	if refusal != nil {
		return Start{}, nil, refusal
	}
	message, err := readMore(in, nil, min(length, StartBytes))
	if err != nil {
		return Start{}, nil, err
	}
	start, refusal := r.Start(length, message)
	if refusal != nil {
		return Start{}, nil, refusal
	}
	// The memory follows the bytes that came, so a frame that only says that it is large takes little.
	for len(message) < length {
		if message, err = readMore(in, message, min(length-len(message), max(len(message), readStep))); err != nil {
			return Start{}, nil, err
		}
	}
	return start, message, nil
}

// readMore reads n bytes more of a message after b.
func readMore(in io.Reader, b []byte, n int) ([]byte, error) {
	b = append(b, make([]byte, n)...)
	if _, err := io.ReadFull(in, b[len(b)-n:]); err != nil {
		if errors.Is(err, io.EOF) {
			err = io.ErrUnexpectedEOF
		}
		return nil, err
	}
	return b, nil
}

// Encode gives the frame of m, with its length before it, for the reader r. It refuses a message that r would
// refuse at its start: one with no `call` or no kind, or one above its bound. It does not check the values: a
// writer that wants that gives the message to Check.
func (r Reader) Encode(m proto.Message) ([]byte, error) {
	size := proto.Size(m)
	if size == 0 || size > r.largest {
		return nil, refuse(WrongLength, "")
	}
	frame := make([]byte, LengthBytes, LengthBytes+size)
	frame, err := proto.MarshalOptions{}.MarshalAppend(frame, m)
	if err != nil {
		return nil, err
	}
	message := frame[LengthBytes:]
	binary.BigEndian.PutUint32(frame, uint32(len(message)))
	if _, refusal := r.Start(len(message), message[:min(len(message), StartBytes)]); refusal != nil {
		return nil, refusal
	}
	return frame, nil
}

// Decode checks message and decodes it into into, whose type says which message it is.
//
// Nil: into is the message. A refusal with the class WrongValue: into is the message too, with its wrong values, when
// the message is no larger than an event may be (4 KiB). So a reader can keep a MemoryKill and drop its list, as the
// definition says (Refusal.Within). A larger one is not decoded, because a decoder makes an object of each item of a
// list that is too long: then into is empty. The guest agent answers a wrong value with EINVAL, and takes the call from
// Start. Each other refusal: nothing is decoded, into is empty, and the connection ends. So into never holds the
// message of the frame before.
func Decode(message []byte, into proto.Message) *Refusal {
	refusal := Check(into.ProtoReflect().Descriptor(), message)
	if refusal != nil && (refusal.Class != WrongValue || len(message) > maxEvent) {
		proto.Reset(into)
		return refusal
	}
	if err := proto.Unmarshal(message, into); err != nil {
		// The check takes no bytes that the decoder refuses (FuzzDecode).
		proto.Reset(into)
		return refuse(WrongBytes, "")
	}
	return refusal
}
