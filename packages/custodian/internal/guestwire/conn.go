package guestwire

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
)

// WriteTimeout bounds each write of a frame: a guest agent that does not read cannot hold a call.
var WriteTimeout = 30 * time.Second

// ErrClosed is the error of a call whose connection ended. When a wrong frame ended it, the error of the call says
// also what was wrong, in words that hold nothing of the frame.
var ErrClosed = errors.New("the guest agent's connection ended")

// Error is an Error frame of the guest agent: its code and its words. The words are the
// Sandbox's: Message is bounded and holds no control character.
type Error struct{ Code, Message string }

func (e *Error) Error() string {
	if e.Message == "" {
		return e.Code
	}
	return e.Code + ": " + e.Message
}

// codeInvalid is the code of a request with a wrong value, which is not sent.
const codeInvalid = "EINVAL"

func errorOf(e *guestpb.Error) error {
	return &Error{Code: e.GetCode(), Message: Words(e.GetMessage(), 300)}
}

// Is says whether err is a guest agent's error with code.
func Is(err error, code string) bool {
	var ge *Error
	return errors.As(err, &ge) && ge.Code == code
}

// Words makes text from a guest agent safe to put in an outcome: at most n runes, with no control
// character. The scrubber runs on it after, as on all output.
func Words(s string, n int) string {
	var b strings.Builder
	count := 0
	for _, r := range s {
		if count >= n {
			b.WriteString("...")
			break
		}
		if unicode.IsControl(r) || r == unicode.ReplacementChar {
			r = ' '
		}
		b.WriteRune(r)
		count++
	}
	return b.String()
}

// call is one open call: it holds the order of the frames that may answer it, and what they gave.
type call interface {
	// take takes the next frame of the call. last says that it is the last one. An error says that the frame may not
	// come now: the connection ends. take has the same rules after the caller gave the call up, and then it drops
	// what the frame holds.
	take(m *guestpb.FromGuest) (last bool, err error)
	// end says that no frame comes any more, because of err. It is called at most once, and maybe after the last frame.
	end(err error)
}

// errOrder is a good frame that may not come now.
var errOrder = errors.New("a frame of the guest agent is out of order")

func outOfOrder(why string) error { return fmt.Errorf("%w: %s", errOrder, why) }

// refused gives the error of an Error frame. hasMax says that the request has a `max` whose excess is ETOOLARGE
// (guest.proto, Error): for each other request that code is no answer, and err says so.
func refused(e *guestpb.Error, hasMax bool) (failure, err error) {
	if e.GetCode() == "ETOOLARGE" && !hasMax {
		return nil, outOfOrder("it is ETOOLARGE for a request with no max")
	}
	return errorOf(e), nil
}

// The words of outOfOrder that more than one call uses.
const (
	notAnAnswer = "it is not an answer to its request"
	notStarted  = "it came before the first answer of its call"
	secondStart = "it is a second first answer of its call"
)

// Conn is a client of the guest protocol on one guest agent's connection, after its Hello.
type Conn struct {
	c   net.Conn
	log func(string)

	// wmu holds the order of the frames to the guest agent. last is the number of the last call that was opened.
	wmu  sync.Mutex
	last uint32

	mu sync.Mutex
	// calls are the calls that wait for their last frame. Nil once the connection ended, and why says why.
	calls map[uint32]call
	why   error

	done chan struct{}
}

// NewConn is a client on c, which is a guest agent's connection after its Hello. log gets one line in the log form
// (package logline) when a wrong frame ends the connection.
func NewConn(c net.Conn, log func(string)) *Conn {
	conn := newConn(c, log)
	go conn.read()
	return conn
}

func newConn(c net.Conn, log func(string)) *Conn {
	return &Conn{c: c, log: log, calls: map[uint32]call{}, done: make(chan struct{})}
}

// Done is closed when the connection ended.
func (c *Conn) Done() <-chan struct{} { return c.done }

// IsDone says whether the connection ended.
func (c *Conn) IsDone() bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

// Close ends the connection. Each open call fails with ErrClosed.
func (c *Conn) Close() { c.closeFor(ErrClosed) }

func (c *Conn) closeFor(why error) {
	c.mu.Lock()
	open := c.calls
	if open == nil {
		c.mu.Unlock()
		return
	}
	c.calls, c.why = nil, why
	c.mu.Unlock()
	if wrongFrame(why) {
		c.log(logline.Line("effector", "action", "channel-broken", "listener", "guest-agent", "reason", "frame", "error", why,
			"msg", "a wrong frame of a guest agent ended its connection, and its open calls fail (ADR-0088)"))
	}
	close(c.done)
	for _, k := range open {
		k.end(why)
	}
	// Last, because the close of a TLS connection writes an alert, and waits 5 seconds for a peer that does not read.
	_ = c.c.Close()
}

// read takes frames until the connection ends, or until a wrong one ends it.
func (c *Conn) read() {
	for {
		err := c.take(c.c)
		if err == nil {
			continue
		}
		why := ErrClosed
		if wrongFrame(err) {
			why = fmt.Errorf("%w: %w", ErrClosed, err)
		}
		c.closeFor(why)
		return
	}
}

// wrongFrame says whether err is of a frame that the guest protocol refuses, or that may not come now.
func wrongFrame(err error) bool {
	var refusal *guestframe.Refusal
	return errors.As(err, &refusal) || errors.Is(err, errOrder)
}

// take reads one frame from in and gives it to its call. An error ends the connection: a *guestframe.Refusal or
// errOrder for a wrong frame, else the error of in. No event and no second Hello has a call, so take refuses them:
// a memory kill goes to the Harness, not here.
func (c *Conn) take(in io.Reader) error {
	start, message, err := guestframe.AtEffector.Read(in)
	if err != nil {
		return err
	}
	m := &guestpb.FromGuest{}
	if refusal := guestframe.Decode(message, m); refusal != nil {
		return refusal
	}
	c.mu.Lock()
	k := c.calls[start.Call]
	c.mu.Unlock()
	if k == nil {
		return outOfOrder(start.Kind + ": its call is not open")
	}
	last, err := k.take(m)
	if err != nil {
		return fmt.Errorf("%w (%s)", err, start.Kind)
	}
	if last {
		c.mu.Lock()
		delete(c.calls, start.Call)
		c.mu.Unlock()
	}
	return nil
}

// open sends request as a new call, whose frames go to k until the last one. The number is given and the frame is
// written under one lock, because the guest agent ends the connection when a number is not larger than the one before.
func (c *Conn) open(request *guestpb.ToGuest, k call) (uint32, error) {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if c.last == math.MaxUint32 {
		// No number is used twice. The guest agent dials again.
		c.Close()
		return 0, ErrClosed
	}
	n := c.last + 1
	frame, err := encode(n, request)
	if err != nil {
		return 0, err
	}
	c.mu.Lock()
	if c.calls == nil {
		c.mu.Unlock()
		return 0, c.why
	}
	c.calls[n] = k
	c.mu.Unlock()
	c.last = n
	return n, c.write(frame)
}

// send sends a later frame of call n.
func (c *Conn) send(n uint32, m *guestpb.ToGuest) error {
	frame, err := encode(n, m)
	if err != nil {
		return err
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()
	return c.write(frame)
}

// encode gives the frame of m for call n. A message that the guest agent would refuse is not sent: a wrong value is
// EINVAL, as the guest agent answers it, and a wrong shape, which would end the connection and each other call on
// it, is an error of this call alone.
func encode(n uint32, m *guestpb.ToGuest) ([]byte, error) {
	m.Call = &n
	frame, err := guestframe.AtGuest.Encode(m)
	if err != nil {
		return nil, fmt.Errorf("a request to the guest agent was not sent: %w", err)
	}
	refusal := guestframe.Check(m.ProtoReflect().Descriptor(), frame[guestframe.LengthBytes:])
	switch {
	case refusal == nil:
		return frame, nil
	case refusal.Class == guestframe.WrongValue:
		return nil, &Error{Code: codeInvalid, Message: "the request was not sent: " + refusal.Error()}
	}
	return nil, fmt.Errorf("a request to the guest agent was not sent: %w", refusal)
}

// write writes one frame, under wmu. A write that fails ends the connection.
func (c *Conn) write(frame []byte) error {
	_ = c.c.SetWriteDeadline(time.Now().Add(WriteTimeout))
	if _, err := c.c.Write(frame); err != nil {
		// The guest agent does not read, so the close writes nothing more to it.
		if t, ok := c.c.(*tls.Conn); ok {
			_ = t.NetConn().Close()
		}
		c.Close()
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.why
	}
	return nil
}

// flow is what each call has whose caller waits for its answers: a lock, and a wake of each wait when a frame came.
type flow struct {
	mu      sync.Mutex
	changed chan struct{}
	// ended says that the call has no more frames, and err is why.
	ended bool
	err   error
}

func newFlow() flow { return flow{changed: make(chan struct{})} }

// wake wakes each wait. Under mu.
func (f *flow) wake() {
	close(f.changed)
	f.changed = make(chan struct{})
}

// finish ends the call for its caller, once. Under mu.
func (f *flow) finish(err error) {
	if f.ended {
		return
	}
	f.ended, f.err = true, err
	f.wake()
}

func (f *flow) end(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.finish(err)
}

// wait waits until ready, which runs under mu, says true. It gives the error of the call when it ended before that,
// or of ctx.
func (f *flow) wait(ctx context.Context, ready func() bool) error {
	for {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		f.mu.Lock()
		if ready() {
			f.mu.Unlock()
			return nil
		}
		ended, err, changed := f.ended, f.err, f.changed
		f.mu.Unlock()
		if ended {
			return err
		}
		select {
		case <-changed:
		case <-ctx.Done():
		}
	}
}

// question is a call with one answer.
type question struct {
	flow
	// isAnswer says whether a frame that is no Error answers the request.
	isAnswer func(*guestpb.FromGuest) bool
	answer   *guestpb.FromGuest
}

func (q *question) take(m *guestpb.FromGuest) (bool, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	switch {
	case m.GetError() != nil:
		// The Effector asks no question whose answer has a `max`.
		failure, err := refused(m.GetError(), false)
		if err != nil {
			return false, err
		}
		q.finish(failure)
	case q.isAnswer(m):
		q.answer = m
		q.finish(nil)
	default:
		return false, outOfOrder(notAnAnswer)
	}
	return true, nil
}

// ask sends request as a new call and waits for its one answer.
func (c *Conn) ask(ctx context.Context, request *guestpb.ToGuest, isAnswer func(*guestpb.FromGuest) bool) (
	*guestpb.FromGuest, error) {
	q := &question{flow: newFlow(), isAnswer: isAnswer}
	if _, err := c.open(request, q); err != nil {
		return nil, err
	}
	err := q.wait(ctx, func() bool { return q.answer != nil })
	if err != nil {
		return nil, err
	}
	return q.answer, nil
}
