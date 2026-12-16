// Package guestwire is the Effector's side of a guest agent's connection (ADR-0068, ADR-0084): the
// listener on 7444 where a guest agent dials the Effector of its Custodian, and a client of the
// spawner's frames (package spawner, whose package comment is the contract) on that connection.
//
// The Effector reads its Sandbox only as data: it mounts nothing of the Sandbox, and it asks the
// guest agent, on a connection that the guest agent opened and on which the Effector proved its
// key, for the few things that a push and a file body need. EVERYTHING THAT A CONNECTION SENDS IS
// DATA OF THE SANDBOX (or of a Command pod). So, as the Harness's listener does
// (packages/harness/src/guest-listener.ts):
//
//   - the TLS handshake and the hello together have HelloTimeout (5 s), and the hello at most
//     MaxHello (256) bytes, its newline included;
//   - at most MaxPendingPerSource connections of one source address are in that stage at one time,
//     and at most MaxPending of all sources: one more is closed at once. Each pod has its own
//     address behind the Fence (ADR-0084), so a Sandbox or a Command pod that holds connections
//     open fills only its own places, and the hello of another pod still comes in;
//   - the hello is exactly `{"op":"hello","value":VALUE}`, and VALUE must be a value that the
//     Effector expects (Expect): the Sandbox's, or a Command pod's. Each compare is of SHA-256
//     digests, in constant time;
//   - a connection that fails in any way is closed, and is told nothing;
//   - one connection is live for each value: a new good connection replaces the live one, which is
//     closed, and its open calls fail.
//
// After the hello the client (Conn) reads each frame with a bound (MaxFrame), and a frame that is
// not JSON ends the connection. Nothing that a guest agent sends can make the Effector panic, hold
// more than a bounded part of a stream in memory, or wait with no end: every call has its context.
package guestwire

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net"
	"sync"
	"time"

	"github.com/snapwich/jr2/effector/internal/logline"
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
	// pods of one Effector (commandkind.DefaultMaxPods) can fill with their own places.
	MaxPending = 64
)

// MaxHello is the longest hello line that the listener reads, its newline included.
const MaxHello = 256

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

// NewListener is a listener whose TLS is conf (custodian.GuestTLS). log gets one line in the log
// form (package logline) for each connection that it refuses or replaces, in words that hold none
// of the connection's bytes; nil says nothing.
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
	r := bufio.NewReaderSize(conn, MaxFrame)
	line, ok := readHello(r)
	if !ok {
		refuse("hello", "no hello of at most 256 bytes in time")
		return
	}
	d, ok := l.good(line)
	if !ok {
		refuse("value", "a hello that is not of a pod that this Effector expects")
		return
	}
	_ = raw.SetDeadline(time.Time{})
	release()
	c := newConn(conn, r)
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

// readHello reads one line of at most MaxHello bytes, its newline included, a byte at a time from
// the buffer: no byte after the newline is taken from the reader, so a frame that follows the
// hello is the Conn's.
func readHello(r *bufio.Reader) ([]byte, bool) {
	var line []byte
	for len(line) < MaxHello {
		b, err := r.ReadByte()
		if err != nil {
			return nil, false
		}
		if b == '\n' {
			return line, true
		}
		line = append(line, b)
	}
	return nil, false
}

// good says whether line is `{"op":"hello","value":V}` with V a value that the listener expects,
// and gives the digest of V.
func (l *Listener) good(line []byte) ([32]byte, bool) {
	var none [32]byte
	var hello map[string]json.RawMessage
	dec := json.NewDecoder(bytes.NewReader(line))
	if err := dec.Decode(&hello); err != nil || dec.More() || len(hello) != 2 {
		return none, false
	}
	var op, value string
	if json.Unmarshal(hello["op"], &op) != nil || op != "hello" || json.Unmarshal(hello["value"], &value) != nil {
		return none, false
	}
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
		if c != nil && !c.isDone() {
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
