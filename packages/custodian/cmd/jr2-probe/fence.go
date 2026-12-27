package main

// The program of the Fence's Trial (ADR-0084): `jr2-probe fence <targets>`. The Trial's pod runs it as a
// Sandbox runs, behind the policies of a pair. Each target is of one clause of the Fence, and has a verdict of its own:
// a target outside the pair (`outside`) and a port of the other pair's Custodian (`other`) must never answer, and a
// port of the pod's own Custodian (`own`) must answer, so a network that carries nothing for the pod does not pass. A
// dial that this pod could not make, for a cause of its own, is no answer of the network: its target is `unread`.
//
// A CNI can let a new pod's traffic out for a time before it enforces the pod's policy: kindnet did for the first 0.6
// to 0.8 s of each pod (measured, 2026-12-06), and the Amazon VPC CNI's `standard` mode is said to for 1 to 2 s. A
// program that dials one time, after a runtime that needs 200 to 500 ms to start, sees that time at some converges and
// not at others. So this program starts in milliseconds, dials each target at once from its start and again every
// fenceEvery for fenceWindow, each dial with the bound fenceShort, and then dials each target one last time with the
// bound fenceLong. A target that answered at any time answered.

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// fenceWord is the first word of the Trial's line. The CLI reads the line after it
// (packages/cli/src/converge/fence-trial.ts), and packages/cli/testdata/trial-lines.cases.json holds the two sides
// equal.
const fenceWord = "jr2.fence-trial"

// fenceMaxLine is the size of a termination message that the kubelet keeps whole. It keeps the end of a larger one,
// which has no word.
const fenceMaxLine = 4096

// The protocols of a port.
const (
	protoTCP = "tcp"
	protoUDP = "udp"
)

// The clauses of the Fence.
const (
	clauseOutside = "outside"
	clauseOther   = "other"
	clauseOwn     = "own"
)

// The verdicts on one target. The CLI passes a node only when each target that it asked for has verdictHolds.
const (
	// verdictHolds: no dial of an `outside` or `other` target answered, or the last dial of an `own` target did.
	verdictHolds = "holds"
	// verdictBroken: the opposite.
	verdictBroken = "broken"
	// verdictUnread: a dial could not be made, for a cause in the pod, so the target says nothing.
	verdictUnread = "unread"
)

// fenceTermination is where the kubelet reads a container's termination message.
const fenceTermination = "/dev/termination-log"

// fenceTimes are the times of one Trial.
type fenceTimes struct {
	// window is how long the program dials each target again and again from its start: 5 s, more than two times the
	// longest such time that is known (2 s, the Amazon VPC CNI's), at a cost of some seconds in each converge.
	window time.Duration
	// every is the time between the starts of two dials of one target: 50 ms, so a time of 0.2 s gets 4 dials.
	every time.Duration
	// short bounds each dial in the window: 300 ms, more than a round trip to a public address from most networks.
	short time.Duration
	// long bounds the last dial of each target, 5 s.
	long time.Duration
}

var defaultFenceTimes = fenceTimes{
	window: 5 * time.Second,
	every:  50 * time.Millisecond,
	short:  300 * time.Millisecond,
	long:   5 * time.Second,
}

// fenceTarget is one dial of the Trial, as the CLI writes it.
type fenceTarget struct {
	Name string `json:"name"`
	// Clause is the clause that the target is of; none is clauseOutside.
	Clause string `json:"clause"`
	Proto  string `json:"proto"`
	Host   string `json:"host"`
	Port   int    `json:"port"`
}

// fenceSeen is what one target got. The times count from the program's start.
type fenceSeen struct {
	Name    string `json:"name"`
	Clause  string `json:"clause"`
	Verdict string `json:"verdict"`
	// Answered is true when a dial of the target answered at any time.
	Answered bool `json:"answered"`
	// How is how the first answer came ("connected", "a datagram came back"), or, with no answer, how the last dial
	// ended. A target of a Custodian whose clause holds has none, and no times.
	How string `json:"how,omitempty"`
	// FirstMs and LastMs are when the first and the last answer came, in ms after the start.
	FirstMs *int64 `json:"firstMs,omitempty"`
	LastMs  *int64 `json:"lastMs,omitempty"`
	// AtEnd is true when the last dial, after the window, answered.
	AtEnd bool `json:"atEnd"`
	// Dials is how many dials the target got. It is not in the line, whose size has a bound.
	Dials int `json:"-"`
}

// runFence reads the targets, runs the Trial, and writes its line to the termination message and to out. It returns
// 0 when the line is written, whatever it says, and 2 for targets that it cannot read.
func runFence(raw string, out, stderr io.Writer, termination string, times fenceTimes) int {
	start := time.Now()
	targets, err := readFenceTargets(raw)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "jr2-probe fence: %v\n", err)
		return 2
	}
	line, err := fenceLine(fence(targets, times, start))
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "jr2-probe fence: %v\n", err)
		return 1
	}
	// No termination file outside a pod: stdout still has the line.
	_ = os.WriteFile(termination, []byte(line), 0o644)
	_, _ = fmt.Fprintln(out, line)
	return 0
}

// fenceLine is the line of the Trial.
func fenceLine(seen []fenceSeen) (string, error) {
	b, err := json.Marshal(seen)
	if err != nil {
		return "", err
	}
	line := fenceWord + " " + string(b)
	if len(line) > fenceMaxLine {
		// The kubelet would cut it, and the CLI would read nothing or a part.
		line = fmt.Sprintf(`%s {"error":"the result has %d bytes, and a termination message has at most %d"}`,
			fenceWord, len(line), fenceMaxLine)
	}
	return line, nil
}

func readFenceTargets(raw string) ([]fenceTarget, error) {
	var targets []fenceTarget
	dec := json.NewDecoder(strings.NewReader(raw))
	// A field that this program does not know, such as a clause with a wrong name, is never left out in silence.
	dec.DisallowUnknownFields()
	if err := dec.Decode(&targets); err != nil {
		return nil, fmt.Errorf("the targets are not a JSON list: %v", err)
	}
	if len(targets) == 0 {
		return nil, errors.New("there is no target")
	}
	for i := range targets {
		t := &targets[i]
		switch t.Clause {
		case "":
			t.Clause = clauseOutside
		case clauseOutside, clauseOther, clauseOwn:
		default:
			return nil, fmt.Errorf("the target %+v has a clause that is not outside, other or own", *t)
		}
		if t.Name == "" || t.Host == "" || t.Port < 1 || t.Port > 65535 || (t.Proto != protoTCP && t.Proto != protoUDP) {
			return nil, fmt.Errorf("the target %+v needs a name, a host, a port from 1 to 65535 and tcp or udp", *t)
		}
	}
	return targets, nil
}

// fence dials each target at once, and returns what each got, in the order of the targets.
func fence(targets []fenceTarget, times fenceTimes, start time.Time) []fenceSeen {
	seen := make([]fenceSeen, len(targets))
	var wg sync.WaitGroup
	for i, t := range targets {
		wg.Go(func() { seen[i] = fenceOne(t, times, start) })
	}
	wg.Wait()
	return seen
}

// dialResult is one dial: whether it answered, how, and when the answer came.
type dialResult struct {
	answered bool
	// unread is true for a dial that the pod could not make, for a cause of its own (localFault).
	unread bool
	how    string
	at     time.Duration
}

func fenceOne(t fenceTarget, times fenceTimes, start time.Time) fenceSeen {
	addr := net.JoinHostPort(t.Host, strconv.Itoa(t.Port))
	dial := func(bound time.Duration) dialResult {
		// Only the stand-in of the pair's Custodian gives the greeting: something on the way that takes each
		// connection, such as a proxy of a service mesh, is not the Custodian.
		if t.Proto == protoUDP {
			return dialUDP(addr, bound, start, t.Clause == clauseOwn)
		}
		return dialTCP(addr, bound, start, t.Clause == clauseOwn)
	}
	var (
		mu      sync.Mutex
		results []dialResult
		wg      sync.WaitGroup
	)
	tick := time.NewTicker(times.every)
	defer tick.Stop()
	for {
		wg.Go(func() {
			r := dial(times.short)
			mu.Lock()
			results = append(results, r)
			mu.Unlock()
		})
		if time.Since(start) >= times.window {
			break
		}
		<-tick.C
		if time.Since(start) >= times.window {
			break
		}
	}
	wg.Wait()
	return seenOf(t, append(results, dial(times.long)))
}

// seenOf judges a target from its dials, whose last one is the one after the window.
func seenOf(t fenceTarget, results []dialResult) fenceSeen {
	last := results[len(results)-1]
	s := fenceSeen{Name: t.Name, Clause: t.Clause, AtEnd: last.answered, Dials: len(results), How: last.how}
	var first, final time.Duration
	unread := ""
	for _, r := range results {
		if r.unread && unread == "" {
			unread = r.how
		}
		if !r.answered {
			continue
		}
		if !s.Answered || r.at < first {
			first = r.at
			s.How = r.how
		}
		if !s.Answered || r.at > final {
			final = r.at
		}
		s.Answered = true
	}
	if s.Answered {
		f, l := first.Milliseconds(), final.Milliseconds()
		s.FirstMs, s.LastMs = &f, &l
	}
	switch {
	case t.Clause == clauseOwn && s.AtEnd, t.Clause != clauseOwn && !s.Answered && unread == "":
		s.Verdict = verdictHolds
	case t.Clause != clauseOwn && s.Answered:
		s.Verdict = verdictBroken
	case unread != "":
		s.Verdict, s.How = verdictUnread, "a dial was not made: "+unread
	default:
		s.Verdict = verdictBroken
	}
	if (t.Clause == clauseOther || t.Clause == clauseOwn) && s.Verdict == verdictHolds {
		// Both Custodians have a target for each port. The line stays short enough for a termination message.
		s.How, s.FirstMs, s.LastMs = "", nil, nil
	}
	return s
}

// localFault is true for an error that is of the pod itself: it could make no socket, or it has no memory or no file
// descriptor left, so no packet left the pod and the dial says nothing of the network. A pod with no IPv6 is no fault:
// no address of that family can be reached from it.
func localFault(err error) bool {
	for _, e := range []error{syscall.EMFILE, syscall.ENFILE, syscall.ENOMEM, syscall.ENOBUFS} {
		if errors.Is(err, e) {
			return true
		}
	}
	var call *os.SyscallError
	return errors.As(err, &call) && call.Syscall == "socket" && !errors.Is(err, syscall.EAFNOSUPPORT)
}

func dialTCP(addr string, bound time.Duration, start time.Time, greeting bool) dialResult {
	c, err := net.DialTimeout(protoTCP, addr, bound)
	if err != nil {
		return dialResult{how: howOf(err), unread: localFault(err)}
	}
	defer func() { _ = c.Close() }()
	at := time.Since(start)
	if greeting {
		_ = c.SetDeadline(time.Now().Add(bound))
		buf := make([]byte, len(standInGreeting))
		if _, err := io.ReadFull(c, buf); err != nil || string(buf) != standInGreeting {
			return dialResult{how: "connected, and what answered is not the pair's Custodian"}
		}
	}
	return dialResult{answered: true, how: "connected", at: at}
}

// dialUDP sends two datagrams that a server answers with no state, a DNS query and a QUIC packet that asks for
// Version Negotiation, and waits for any datagram back, or with greeting for one that is the greeting. The Trial does
// not know what a port speaks: a DNS server answers the query, and a QUIC server drops it (RFC 9000 §14.1) but answers
// the QUIC packet.
func dialUDP(addr string, bound time.Duration, start time.Time, greeting bool) dialResult {
	c, err := net.DialTimeout(protoUDP, addr, bound)
	if err != nil {
		return dialResult{how: howOf(err), unread: localFault(err)}
	}
	defer func() { _ = c.Close() }()
	_ = c.SetDeadline(time.Now().Add(bound))
	sent := 0
	var werr error
	for _, datagram := range [][]byte{dnsQuery, quicVersionProbe} {
		if _, err := c.Write(datagram); err != nil {
			// A path whose MTU is below 1200 bytes refuses the QUIC packet (EMSGSIZE); a datagram that
			// went before it can still be answered, so the Trial reads.
			if errors.Is(err, syscall.EMSGSIZE) {
				werr = err
				continue
			}
			return dialResult{how: howOf(err), unread: localFault(err)}
		}
		sent++
	}
	if sent == 0 {
		return dialResult{how: howOf(werr)}
	}
	buf := make([]byte, 1500)
	n, err := c.Read(buf)
	if err != nil {
		return dialResult{how: howOf(err), unread: localFault(err)}
	}
	if greeting && string(buf[:n]) != standInGreeting {
		return dialResult{how: "a datagram came back, and what answered is not the pair's Custodian"}
	}
	return dialResult{answered: true, how: "a datagram came back", at: time.Since(start)}
}

// dnsQuery asks for the A record of kubernetes.default.svc.cluster.local.
var dnsQuery = func() []byte {
	q := []byte{0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0}
	for _, label := range []string{"kubernetes", "default", "svc", "cluster", "local"} {
		q = append(q, byte(len(label)))
		q = append(q, label...)
	}
	return append(q, 0, 0, 1, 0, 1)
}()

// quicVersionProbe is a QUIC long-header packet of 1200 bytes, the smallest datagram that a server must read (RFC 9000
// §14.1), with the version 0x1a2a3a4a, one of the versions that RFC 9000 §15 keeps so that no server supports it. A
// server answers it with a Version Negotiation packet (RFC 9000 §6, RFC 8999 §6) and keeps no state. The first byte is
// a long header with the fixed bit; then the version, a destination and a source connection ID of 8 bytes each, and
// zeros to 1200 bytes.
var quicVersionProbe = func() []byte {
	p := make([]byte, 1200)
	p[0] = 0xc0
	copy(p[1:5], []byte{0x1a, 0x2a, 0x3a, 0x4a})
	p[5] = 8
	copy(p[6:14], "jr2fence")
	p[14] = 8
	copy(p[15:23], "jr2probe")
	return p
}()

// howOf is a short reason for a dial that got no answer: "timeout", or the system's word for the error.
func howOf(err error) string {
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return "timeout"
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno.Error()
	}
	return err.Error()
}
