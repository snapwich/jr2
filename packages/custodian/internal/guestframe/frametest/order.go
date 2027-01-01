// Package frametest is a peer of the guest agent, for tests (ADR-0088). Order is the order rules of guest.proto as
// a peer checks them, Peer is one end of a connection that holds each frame to them, and Session is one recorded
// exchange of proto/jr2/guest/v1/testdata/sessions.json. No program links it.
package frametest

import (
	"errors"
	"fmt"
	"io"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// maxStartEnv is the most bytes of an EnvResult together (guest.proto).
const maxStartEnv = 2 << 20

// Order holds the calls of one connection, as the comments of guest.proto state their order.
type Order struct {
	// At is the peer: guestframe.AtHarness or guestframe.AtEffector.
	At guestframe.Reader
	// Greeted says that the Hello came.
	Greeted bool
	calls   map[uint32]*state
}

// state is one open call.
type state struct {
	request proto.Message
	// started: the first answer of a Spawn or of a stream came.
	started bool
	// credit is the bytes that a StreamRead may still send, and total the bytes that a stream moved.
	credit, total uint64
	// chunks are the lengths of the Chunks that no Wrote answered, and closed says that Close went.
	chunks []int
	closed bool
}

// Body is the message in the `oneof` of a frame, or nil.
func Body(frame proto.Message) proto.Message {
	r := frame.ProtoReflect()
	f := r.WhichOneof(r.Descriptor().Oneofs().ByName("frame"))
	if f == nil {
		return nil
	}
	return r.Get(f).Message().Interface()
}

// ToGuest is the frame of call with body, which is one of the messages of its `oneof`.
func ToGuest(call uint32, body proto.Message) *guestpb.ToGuest {
	m := &guestpb.ToGuest{Call: &call}
	setBody(m, body)
	return m
}

func setBody(frame, body proto.Message) {
	r := frame.ProtoReflect()
	fields := r.Descriptor().Fields()
	for i := range fields.Len() {
		if f := fields.Get(i); f.Message() != nil && f.Message().FullName() == body.ProtoReflect().Descriptor().FullName() {
			r.Set(f, protoreflect.ValueOfMessage(body.ProtoReflect()))
			return
		}
	}
	panic(fmt.Sprintf("%T is in no %T", body, frame))
}

// Sent takes a frame that goes to the guest agent.
func (o *Order) Sent(m *guestpb.ToGuest) {
	if o.calls == nil {
		o.calls = map[uint32]*state{}
	}
	c := o.calls[m.GetCall()]
	switch body := Body(m).(type) {
	case *guestpb.Stdin, *guestpb.StdinEnd, *guestpb.Signal, *guestpb.Pause, *guestpb.Resume, *guestpb.Cancel:
	case *guestpb.Credit:
		if c != nil {
			c.credit += uint64(body.GetBytes())
		}
	case *guestpb.Chunk:
		if c != nil {
			c.chunks = append(c.chunks, len(body.GetData()))
		}
	case *guestpb.Close:
		if c != nil {
			c.closed = true
		}
	default:
		s := &state{request: body}
		if r, ok := body.(*guestpb.StreamRead); ok {
			s.credit = uint64(r.GetWindow())
		}
		o.calls[m.GetCall()] = s
	}
}

// Open says whether call waits for its last frame.
func (o *Order) Open(call uint32) bool { return o.calls[call] != nil }

// Read reads the next frame from in and takes it. A nil message with no error is a frame that the peer drops. io.EOF:
// the connection ended between two frames. Each other error ends the connection.
func (o *Order) Read(in io.Reader) (*guestpb.FromGuest, error) {
	_, message, err := o.At.Read(in)
	if err != nil {
		return nil, err
	}
	return o.take(message)
}

// take checks one message that is read, and takes it.
func (o *Order) take(message []byte) (*guestpb.FromGuest, error) {
	m := &guestpb.FromGuest{}
	if refusal := guestframe.Decode(message, m); refusal != nil {
		// The two exceptions of the definition. An event comes to the Harness alone, so they are its own.
		switch {
		case o.At != guestframe.AtHarness:
			return nil, refusal
		case refusal.Class == guestframe.WrongValue && refusal.Within(guestframe.KindMemoryPeak):
			return nil, nil
		case refusal.Class == guestframe.WrongValue && refusal.Within("memory_kill.guard.top"):
			m.GetMemoryKill().GetGuard().Top = nil
		default:
			return nil, refusal
		}
	}
	return m, o.got(m)
}

// errOrder is a good message that may not come now.
var errOrder = errors.New("the frame is out of order")

func (o *Order) got(m *guestpb.FromGuest) error {
	body := Body(m)
	if _, hello := body.(*guestpb.Hello); hello == o.Greeted {
		return fmt.Errorf("%w: a %T, and the Hello came before it: %v", errOrder, body, o.Greeted)
	}
	switch body.(type) {
	case *guestpb.Hello:
		o.Greeted = true
		return nil
	case *guestpb.MemoryKill, *guestpb.MemoryPeak:
		if o.At == guestframe.AtEffector {
			return fmt.Errorf("%w: an event at the Effector", errOrder)
		}
		return nil
	}
	c := o.calls[m.GetCall()]
	if c == nil {
		return fmt.Errorf("%w: a %T for call %d, which is not open", errOrder, body, m.GetCall())
	}
	last, ok := c.answer(body)
	if !ok {
		return fmt.Errorf("%w: a %T for a %T", errOrder, body, c.request)
	}
	if last {
		delete(o.calls, m.GetCall())
	}
	return nil
}

// answer takes one frame of the call. It says whether the frame is the last one, and whether it may come now.
//
//nolint:gocyclo // one case for each kind of request
func (c *state) answer(body proto.Message) (last, ok bool) {
	if e, failed := body.(*guestpb.Error); failed {
		return true, e.GetCode() != "ETOOLARGE" || c.hasMax()
	}
	switch r := c.request.(type) {
	case *guestpb.Spawn:
		switch body.(type) {
		case *guestpb.Started:
			return false, c.start()
		case *guestpb.Output:
			return false, c.started
		case *guestpb.Exit:
			return true, c.started
		}
	case *guestpb.Write, *guestpb.Unlink, *guestpb.Mkdir, *guestpb.Rename, *guestpb.DefaultAcl,
		*guestpb.FillFile:
		_, ok = body.(*guestpb.Done)
	case *guestpb.Read:
		a, is := body.(*guestpb.ReadResult)
		ok = is && uint64(len(a.GetData())) <= r.GetMax()
	case *guestpb.Stat:
		_, ok = body.(*guestpb.StatResult)
	case *guestpb.Lstat:
		a, is := body.(*guestpb.LstatResult)
		ok = is && (a.GetTarget() != "") == (a.GetKind() == guestpb.FileKind_FILE_KIND_LINK)
	case *guestpb.Readdir:
		a, is := body.(*guestpb.ReaddirResult)
		ok = is && len(a.GetNames()) <= int(r.GetMax())
	case *guestpb.Env:
		a, is := body.(*guestpb.EnvResult)
		size := 0
		for name, value := range a.GetEnv() {
			size += len(name) + len(value) + 2
		}
		ok = is && size <= maxStartEnv
	case *guestpb.Remove:
		_, ok = body.(*guestpb.RemoveResult)
	case *guestpb.StreamRead:
		switch a := body.(type) {
		case *guestpb.ReadOpened:
			return false, c.start() && a.GetSize() <= r.GetMax()
		case *guestpb.Part:
			n := uint64(len(a.GetData()))
			if !c.started || n > c.credit || c.total+n > r.GetMax() {
				return false, false
			}
			c.credit -= n
			c.total += n
			return false, true
		case *guestpb.ReadEnd:
			return true, c.started && a.GetTotal() == c.total
		}
	case *guestpb.StreamWrite:
		switch a := body.(type) {
		case *guestpb.WriteOpened:
			return false, c.start()
		case *guestpb.Wrote:
			if !c.started || len(c.chunks) == 0 {
				return false, false
			}
			c.total += uint64(c.chunks[0])
			c.chunks = c.chunks[1:]
			return false, a.GetTotal() == c.total
		case *guestpb.WriteEnd:
			return true, c.started && c.closed && len(c.chunks) == 0 && a.GetTotal() == c.total
		}
	}
	return true, ok
}

// hasMax says whether the request has a `max` whose excess is ETOOLARGE.
func (c *state) hasMax() bool {
	switch c.request.(type) {
	case *guestpb.Read, *guestpb.Readdir, *guestpb.StreamRead:
		return true
	}
	return false
}

// start says whether this is the first answer of the call.
func (c *state) start() bool {
	first := !c.started
	c.started = true
	return first
}
