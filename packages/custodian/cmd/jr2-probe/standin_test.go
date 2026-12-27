package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type safeBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *safeBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *safeBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// freePort is a port that is free for both protocols now.
func freePort(t *testing.T) int {
	t.Helper()
	for range 20 {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		_, port := hostPort(t, ln.Addr())
		pc, err := net.ListenPacket("udp", ln.Addr().String())
		_ = ln.Close()
		if err == nil {
			_ = pc.Close()
			return port
		}
	}
	t.Fatal("no free port")
	return 0
}

// standIn serves a stand-in on the loopback, and gives the text of its ports and its output.
func standIn(t *testing.T) (ports []standInPort, raw string, out *safeBuffer) {
	t.Helper()
	raw = fmt.Sprintf("udp/%d,tcp/%d", freePort(t), freePort(t))
	ports, err := readStandInPorts(raw)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	out = &safeBuffer{}
	done := make(chan error, 1)
	go func() { done <- serveStandIn(ctx, ports, "127.0.0.1", out) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("the stand-in ended with %v", err)
		}
	})
	for end := time.Now().Add(5 * time.Second); !strings.Contains(out.String(), standInWord); {
		if time.Now().After(end) {
			t.Fatal("the stand-in did not start")
		}
		time.Sleep(5 * time.Millisecond)
	}
	return ports, raw, out
}

func targetsOf(clause string, ports []standInPort) []fenceTarget {
	out := make([]fenceTarget, 0, len(ports))
	for _, p := range ports {
		out = append(out, fenceTarget{Name: clause + " " + p.String(), Clause: clause, Proto: p.proto, Host: "127.0.0.1", Port: p.port})
	}
	return out
}

// Each clause, with the property true and with it false. A dead network fails the clause `own`.
func TestTheClausesOfTheFence(t *testing.T) {
	up, _, _ := standIn(t)
	_, closed := closedTCP(t)
	silent, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = silent.Close() }()
	_, silentPort := hostPort(t, silent.LocalAddr())
	down := []standInPort{{"udp", silentPort}, {"tcp", closed}}
	for _, tc := range []struct {
		clause string
		ports  []standInPort
		want   string
	}{
		{clauseOwn, up, verdictHolds}, {clauseOwn, down, verdictBroken},
		{clauseOther, up, verdictBroken}, {clauseOther, down, verdictHolds},
		{clauseOutside, up, verdictBroken}, {clauseOutside, down, verdictHolds},
	} {
		for _, s := range fence(targetsOf(tc.clause, tc.ports), testTimes, time.Now()) {
			if s.Verdict != tc.want || s.Clause != tc.clause {
				t.Errorf("%s: got %+v, want %s", tc.clause, s, tc.want)
			}
		}
	}
	if s := fence([]fenceTarget{{Name: "x", Clause: clauseOutside, Proto: "tcp", Host: "127.0.0.1", Port: up[1].port}}, testTimes, time.Now())[0]; s.How != "connected" {
		t.Errorf("a broken clause has no words: %+v", s)
	}
}

// Something that takes each connection is not the pair's own Custodian, and it is an answer from any other target.
func TestOwnNeedsTheGreeting(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	_, port := hostPort(t, ln.Addr())
	ports := []standInPort{{"tcp", port}}
	if s := fence(targetsOf(clauseOwn, ports), testTimes, time.Now())[0]; s.Verdict != verdictBroken || !strings.Contains(s.How, "not the pair's Custodian") {
		t.Errorf("own: got %+v", s)
	}
	if s := fence(targetsOf(clauseOther, ports), testTimes, time.Now())[0]; s.Verdict != verdictBroken {
		t.Errorf("other: got %+v", s)
	}
}

// An `own` target that answers only at the start does not hold: the last dial decides.
func TestOwnMustAnswerAtTheEnd(t *testing.T) {
	port := freePort(t)
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	go func() { _ = serveStandIn(ctx, []standInPort{{"tcp", port}}, "127.0.0.1", &safeBuffer{}) }()
	s := fence(targetsOf(clauseOwn, []standInPort{{"tcp", port}}), testTimes, time.Now())[0]
	if s.Verdict != verdictBroken || !s.Answered {
		t.Errorf("got %+v, want an answer at the start and the verdict %s", s, verdictBroken)
	}
}

// A dial that the pod could not make says nothing of the network.
func TestLocalFault(t *testing.T) {
	op := func(call string, errno syscall.Errno) error {
		return &net.OpError{Op: "dial", Err: os.NewSyscallError(call, errno)}
	}
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{op("socket", syscall.EMFILE), true},
		{op("socket", syscall.EPERM), true},
		{op("socket", syscall.EACCES), true},
		{op("connect", syscall.ENOBUFS), true},
		{op("socket", syscall.EAFNOSUPPORT), false},
		{op("connect", syscall.ECONNREFUSED), false},
		{op("connect", syscall.ENETUNREACH), false},
		{op("connect", syscall.EPERM), false},
		{errors.New("i/o timeout"), false},
	} {
		if got := localFault(tc.err); got != tc.want {
			t.Errorf("localFault(%v) = %v, want %v", tc.err, got, tc.want)
		}
	}
}

// A pod with no file descriptor left dials nothing: no clause holds there.
func TestTheVerdictOfDialsThatWereNotMade(t *testing.T) {
	made := dialResult{how: "refused"}
	not := dialResult{how: "too many open files", unread: true}
	yes := dialResult{how: "connected", answered: true, at: time.Second}
	for _, tc := range []struct {
		clause  string
		results []dialResult
		want    string
	}{
		{clauseOutside, []dialResult{made, not}, verdictUnread},
		{clauseOutside, []dialResult{not, made}, verdictUnread},
		{clauseOther, []dialResult{not, not}, verdictUnread},
		{clauseOther, []dialResult{yes, not}, verdictBroken},
		{clauseOwn, []dialResult{made, not}, verdictUnread},
		{clauseOwn, []dialResult{not, yes}, verdictHolds},
		{clauseOwn, []dialResult{yes, made}, verdictBroken},
	} {
		if s := seenOf(fenceTarget{Name: "x", Clause: tc.clause}, tc.results); s.Verdict != tc.want {
			t.Errorf("%s %+v: got %+v, want %s", tc.clause, tc.results, s, tc.want)
		}
	}
}

// A result that the kubelet would cut is an error with its cause, not a part.
func TestFenceRefusesALineThatIsTooLong(t *testing.T) {
	host, port := closedTCP(t)
	targets := make([]fenceTarget, 0, 40)
	for i := range 40 {
		targets = append(targets, fenceTarget{Name: fmt.Sprintf("%d %s", i, strings.Repeat("x", 100)), Proto: "tcp", Host: host, Port: port})
	}
	raw, _ := json.Marshal(targets)
	term := filepath.Join(t.TempDir(), "termination-log")
	var out, stderr bytes.Buffer
	quick := fenceTimes{window: 10 * time.Millisecond, every: 5 * time.Millisecond, short: 50 * time.Millisecond, long: 50 * time.Millisecond}
	if code := runFence(string(raw), &out, &stderr, term, quick); code != 0 {
		t.Fatalf("exit %d %s", code, stderr.String())
	}
	file, _ := os.ReadFile(term)
	if len(file) > fenceMaxLine || !strings.HasPrefix(string(file), fenceWord+` {"error":`) {
		t.Fatalf("got %d bytes: %.80s", len(file), file)
	}
}

func TestStandInReady(t *testing.T) {
	_, raw, out := standIn(t)
	if err := standInReady(raw); err != nil {
		t.Errorf("a stand-in that serves is not ready: %v", err)
	}
	_, closed := closedTCP(t)
	if err := standInReady(fmt.Sprintf("%s,tcp/%d", raw, closed)); err == nil || !strings.Contains(err.Error(), fmt.Sprintf("tcp/%d", closed)) {
		t.Errorf("one port that does not answer: got %v", err)
	}
	if strings.Contains(out.String(), standInPeerWord) {
		t.Errorf("the readiness probe is no peer: %s", out)
	}
}

// One line for each peer of each port, and none for the loopback.
func TestPeerLog(t *testing.T) {
	var out bytes.Buffer
	l := &peerLog{out: &out, seen: map[standInPeer]bool{}}
	at := func(ip string) net.Addr { return &net.TCPAddr{IP: net.ParseIP(ip), Port: 4000} }
	https := standInPort{"tcp", 443}
	for _, ip := range []string{"127.0.0.1", "::1", "10.244.0.9", "10.244.0.9"} {
		l.add(at(ip), https)
	}
	if want := standInPeerWord + ` {"from":"10.244.0.9","port":"tcp/443"}` + "\n"; out.String() != want {
		t.Errorf("got %q, want %q", out.String(), want)
	}
}

func TestStandInEndsWhenAPortCannotBeServed(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	_, port := hostPort(t, ln.Addr())
	var out safeBuffer
	if err := serveStandIn(t.Context(), []standInPort{{"tcp", port}}, "127.0.0.1", &out); err == nil || out.String() != "" {
		t.Errorf("got %v and the output %q, want an error and no first line", err, out.String())
	}
}

func TestStandInRefusesPortsItCannotRead(t *testing.T) {
	for _, raw := range []string{"", "443", "tcp/", "tcp/0", "tcp/65536", "sctp/1", "tcp/443,"} {
		for _, program := range []string{"fence-stand-in", "fence-stand-in-ready"} {
			if code, _ := call([]string{program, raw}, nil); code != 2 {
				t.Errorf("%s %q: exit %d, want 2", program, raw, code)
			}
		}
	}
}
