// Package guestwire is the Effector's side of a guest agent's connection (ADR-0068, ADR-0084): the
// listener on 7444 where a guest agent dials the Effector of its Custodian, and a client of the guest protocol
// (proto/jr2/guest/v1/guest.proto, ADR-0088) on that connection.
//
// The Effector reads its Sandbox only as data: it mounts nothing of the Sandbox, and it asks the
// guest agent, on a connection that the guest agent opened and on which the Effector proved its
// key, for the few things that a push and a file body need. EVERYTHING THAT A CONNECTION SENDS IS
// DATA OF THE SANDBOX (or of a Command pod). So, as the Harness's listener does
// (packages/harness/src/guest/guest-listener.ts):
//
//   - the TLS handshake and the hello together have HelloTimeout (5 s), and the listener refuses a first frame whose
//     length is above the bound of a Hello before it reads the frame;
//   - at most MaxPendingPerSource connections of one source address are in that stage at one time,
//     and at most MaxPending of all sources: one more is closed at once. Each pod has its own
//     address behind the Fence (ADR-0084), so a Sandbox or a Command pod that holds connections
//     open fills only its own places, and the hello of another pod still comes in;
//   - the first frame is a Hello, and its value must be one that the
//     Effector expects (Expect): the Sandbox's, or a Command pod's. Each compare is of SHA-256
//     digests, in constant time;
//   - a connection that fails in any way is closed, and is told nothing;
//   - one connection is live for each value: a new good connection replaces the live one, which is
//     closed, and its open calls fail.
//
// After the hello the client (Conn) checks each frame: its bounds and its values by the definition (package
// guestframe), and its order by the calls that the client opened. A wrong frame ends the connection, and each open
// call fails. A caller can give a call up: the client then drops the frames of the call until its last one, by the
// same rules. Nothing that a guest agent sends can make the Effector panic, hold
// more than a bounded part of a stream in memory, or wait with no end: every call has its context.
package guestwire

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"sync"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
)

// The bounds of a connection before its hello was good.
var (
	// HelloTimeout is the time for the TLS handshake and the hello together.
	HelloTimeout = 5 * time.Second
	// MaxPendingPerSource is how many connections of one source address may be in the handshake or
	// the hello at one time.
	MaxPendingPerSource = 4
	// MaxPending is how many connections of all sources may be in the handshake or the hello at one
	// time: a bound on the listener's goroutines. It is far above what the Sandbox and the Command
	// pods of one Workspace, of which the operator makes at most 8 at one time (ADR-0001), can fill with their own places.
	MaxPending = 64
)

// Listener takes the connections of guest agents.
type Listener struct {
	tls *tls.Config
	log func(string)

	pending chan struct{}

	mu        sync.Mutex
	perSource map[string]int
	values    map[[32]byte]bool
	live      map[[32]byte]*Conn
	changed   chan struct{}
	closed    bool
}

// NewListener is a listener whose TLS is conf (identity.GuestTLS). log gets one line in the log
// form (package logline) for each connection that it refuses or replaces, and for each that
// a wrong frame ends, in words that hold none of the connection's bytes; nil says nothing.
func NewListener(conf *tls.Config, log func(string)) *Listener {
	if log == nil {
		log = func(string) {}
	}
	return &Listener{tls: conf, log: log, pending: make(chan struct{}, MaxPending),
		perSource: map[string]int{}, values: map[[32]byte]bool{}, live: map[[32]byte]*Conn{}, changed: make(chan struct{})}
}

func digest(value string) [32]byte { return sha256.Sum256([]byte(value)) }

// ErrValueInUse is the error of Expect for a value that the listener expects already.
var ErrValueInUse = errors.New("the value is one that the Effector expects already: the Sandbox's, " +
	"or a command's in flight")

// Expect makes value one that a hello may give: the Sandbox's value at the start, and a Command
// pod's while its command runs (ADR-0068). A value that is expected already is refused with
// ErrValueInUse, and nothing changes: one value names one pod, so a command whose value is the
// Sandbox's or another command's could otherwise take that pod as its own, and its Forget would
// cut that pod off. So each Forget removes only the value that its own Expect added.
func (l *Listener) Expect(value string) error {
	d := digest(value)
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.values[d] {
		return ErrValueInUse
	}
	l.values[d] = true
	return nil
}

// Forget makes value one that no hello may give again, and closes its live connection. Call it
// only for a value whose Expect gave nil.
func (l *Listener) Forget(value string) {
	d := digest(value)
	l.mu.Lock()
	delete(l.values, d)
	c := l.live[d]
	delete(l.live, d)
	l.mu.Unlock()
	if c != nil {
		c.Close()
	}
}

// Serve accepts connections on ln until ln is closed. It returns the error of Accept.
func (l *Listener) Serve(ln net.Listener) error {
	for {
		raw, err := ln.Accept()
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				continue
			}
			return err
		}
		source := sourceOf(raw)
		if !l.takeSource(source) {
			l.refused("per-address", "too many of its address in the handshake")
			_ = raw.Close()
			continue
		}
		select {
		case l.pending <- struct{}{}:
			go l.accept(raw, source)
		default:
			l.giveSource(source)
			l.refused("pending", "too many in the handshake")
			_ = raw.Close()
		}
	}
}

// sourceOf is the IP address of a connection's peer: the pod's own address, which it cannot set
// behind the Fence. The port is not part of it.
func sourceOf(c net.Conn) string {
	if a, ok := c.RemoteAddr().(*net.TCPAddr); ok {
		return a.IP.String()
	}
	host, _, err := net.SplitHostPort(c.RemoteAddr().String())
	if err != nil {
		return c.RemoteAddr().String()
	}
	return host
}

// takeSource takes a place of source in the handshake, or says that it has none free.
func (l *Listener) takeSource(source string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.perSource[source] >= MaxPendingPerSource {
		return false
	}
	l.perSource[source]++
	return true
}

func (l *Listener) giveSource(source string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.perSource[source]--; l.perSource[source] <= 0 {
		delete(l.perSource, source)
	}
}

// refused logs the refusal of a guest agent's connection: reason is a word of the code, and why says
// it to a person.
func (l *Listener) refused(reason, why string) {
	l.log(logline.Line("effector", "action", "refuse", "listener", "guest-agent", "reason", reason,
		"msg", "a guest agent's connection was refused: "+why+" (ADR-0084)"))
}

// Close closes every live connection, and refuses each later one.
func (l *Listener) Close() {
	l.mu.Lock()
	l.closed = true
	conns := make([]*Conn, 0, len(l.live))
	for d, c := range l.live {
		conns = append(conns, c)
		delete(l.live, d)
	}
	l.mu.Unlock()
	for _, c := range conns {
		c.Close()
	}
}

func (l *Listener) accept(raw net.Conn, source string) {
	pending := true
	release := func() {
		if pending {
			pending = false
			<-l.pending
			l.giveSource(source)
		}
	}
	defer release()
	refuse := func(reason, why string) {
		l.refused(reason, why)
		_ = raw.Close()
	}
	_ = raw.SetDeadline(time.Now().Add(HelloTimeout))
	conn := tls.Server(raw, l.tls)
	if err := conn.Handshake(); err != nil {
		refuse("tls", "a TLS error")
		return
	}
	value, ok := readHello(conn)
	if !ok {
		refuse("hello", "no good hello in time")
		return
	}
	d, ok := l.expected(value)
	if !ok {
		refuse("value", "a hello that is not of a pod that this Effector expects")
		return
	}
	_ = raw.SetDeadline(time.Time{})
	release()
	c := NewConn(conn, l.log)
	l.mu.Lock()
	if l.closed || !l.values[d] {
		l.mu.Unlock()
		c.Close()
		return
	}
	old := l.live[d]
	l.live[d] = c
	close(l.changed)
	l.changed = make(chan struct{})
	l.mu.Unlock()
	if old != nil {
		l.log(logline.Line("effector", "action", "replace", "listener", "guest-agent",
			"msg", "a new connection of a guest agent replaces the live one (ADR-0084)"))
		old.Close()
	}
	go func() {
		<-c.Done()
		l.mu.Lock()
		if l.live[d] == c {
			delete(l.live, d)
		}
		l.mu.Unlock()
	}()
}

// readHello reads the first frame, which must be a Hello, and gives its value.
func readHello(r io.Reader) (string, bool) {
	var prefix [guestframe.LengthBytes]byte
	if _, err := io.ReadFull(r, prefix[:]); err != nil {
		return "", false
	}
	length, refusal := guestframe.AtEffector.Length(prefix)
	if refusal != nil || length > guestframe.AtEffector.Bound(guestframe.KindHello) {
		return "", false
	}
	_, message, err := guestframe.AtEffector.Read(io.MultiReader(bytes.NewReader(prefix[:]), r))
	if err != nil {
		return "", false
	}
	m := &guestpb.FromGuest{}
	if refusal := guestframe.Decode(message, m); refusal != nil || m.GetHello() == nil {
		return "", false
	}
	return m.GetHello().GetValue(), true
}

// expected says whether value is one that the listener expects, and gives its digest.
func (l *Listener) expected(value string) ([32]byte, bool) {
	d := digest(value)
	l.mu.Lock()
	defer l.mu.Unlock()
	found := false
	for want := range l.values {
		if subtle.ConstantTimeCompare(want[:], d[:]) == 1 {
			found = true
		}
	}
	return d, found
}

// Peer is the live connection of the guest agent that gives value. It waits for one until ctx
// ends: the guest agent dials again by itself.
func (l *Listener) Peer(ctx context.Context, value string) (*Conn, error) {
	d := digest(value)
	for {
		l.mu.Lock()
		c := l.live[d]
		changed := l.changed
		closed := l.closed
		l.mu.Unlock()
		if closed {
			return nil, errors.New("the listener for guest agents is closed")
		}
		if c != nil && !c.IsDone() {
			return c, nil
		}
		select {
		case <-ctx.Done():
			return nil, errors.New("no guest agent is connected to the Effector: " + context.Cause(ctx).Error())
		case <-changed:
		case <-time.After(250 * time.Millisecond):
		}
	}
}
