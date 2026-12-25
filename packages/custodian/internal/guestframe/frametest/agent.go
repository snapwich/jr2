package frametest

import (
	"errors"
	"fmt"
	"io"
	"sync"

	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// Agent is a guest agent that a test plays: the other end of a client's connection. It checks each frame of the
// client as the guest agent does, and it answers what the test says, which can be a lie.
type Agent struct {
	conn io.ReadWriteCloser
	last uint32
	mu   sync.Mutex
}

// NewAgent is a guest agent on conn, after its Hello.
func NewAgent(conn io.ReadWriteCloser) *Agent { return &Agent{conn: conn} }

// Next reads the client's next frame. An error is the end of the connection, or a frame that the guest agent would
// refuse.
func (a *Agent) Next() (*guestpb.ToGuest, error) {
	start, message, err := guestframe.AtGuest.Read(a.conn)
	if err != nil {
		return nil, err
	}
	m := &guestpb.ToGuest{}
	if refusal := guestframe.Decode(message, m); refusal != nil {
		return nil, refusal
	}
	switch Body(m).(type) {
	case *guestpb.Stdin, *guestpb.StdinEnd, *guestpb.Signal, *guestpb.Pause, *guestpb.Resume, *guestpb.Credit,
		*guestpb.Chunk, *guestpb.Close, *guestpb.Cancel:
		if start.Call > a.last {
			return nil, fmt.Errorf("%w: a %s of call %d, which was never opened", errOrder, start.Kind, start.Call)
		}
	default:
		if start.Call <= a.last {
			return nil, fmt.Errorf("%w: call %d opens after call %d", errOrder, start.Call, a.last)
		}
		a.last = start.Call
	}
	return m, nil
}

// Drop reads and drops the client's frames until the connection ends. It gives nil, or the frame that was wrong.
func (a *Agent) Drop() error {
	for {
		if _, err := a.Next(); err != nil {
			var refusal *guestframe.Refusal
			if errors.As(err, &refusal) || errors.Is(err, errOrder) {
				return err
			}
			return nil
		}
	}
}

// Answer sends the frame of call with body, a message of the `oneof` of FromGuest. A write on a connection that
// ended does nothing.
func (a *Agent) Answer(call uint32, body proto.Message) {
	m := &guestpb.FromGuest{Call: &call}
	setBody(m, body)
	frame, err := guestframe.AtHarness.Encode(m)
	if err != nil {
		panic(err)
	}
	a.Raw(frame)
}

// Raw writes bytes.
func (a *Agent) Raw(b []byte) {
	a.mu.Lock()
	defer a.mu.Unlock()
	_, _ = a.conn.Write(b)
}

// Close ends the connection.
func (a *Agent) Close() { _ = a.conn.Close() }

// Stdout answers data as the stdout of a Spawn, in parts of a good size.
func (a *Agent) Stdout(call uint32, data []byte) {
	for len(data) > 0 {
		n := min(len(data), 64<<10)
		a.Answer(call, &guestpb.Output{Stream: new(guestpb.OutputStream_OUTPUT_STREAM_STDOUT), Data: data[:n]})
		data = data[n:]
	}
}

// ExitWith is an Exit with code.
func ExitWith(code uint32) *guestpb.Exit { return &guestpb.Exit{End: &guestpb.Exit_Code{Code: code}} }
