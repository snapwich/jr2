/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"net"
	"syscall"
	"testing"
	"time"
)

func TestVsockListenLine(t *testing.T) {
	got := VsockListenLine(VsockListenResult{Port: 41234, Control: 40001})
	want := `jr2.vsock-listen {"port":41234,"control":40001}`
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	noVsock := VsockListenLine(VsockListenResult{NoVsock: true, Why: "node kernel has no AF_VSOCK"})
	wantNo := `jr2.vsock-listen {"noVsock":true,"why":"node kernel has no AF_VSOCK"}`
	if noVsock != wantNo {
		t.Fatalf("got %q, want %q", noVsock, wantNo)
	}
}

func TestVsockDialLine(t *testing.T) {
	got := VsockDialLine(VsockDialResult{
		Kernel:  "6.18.56",
		Seccomp: "0",
		Outcome: DialRefused,
		Why:     "connect refused",
	})
	want := `jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"refused","why":"connect refused"}`
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

// A refusal is an answer; it is not the proof of isolation by itself (the trial adds the control of the
// listener, ADR-0085). No answer (ETIMEDOUT) and an errno that is not of connect (EPIPE) are no result.
func TestClassifyDialErrno(t *testing.T) {
	for _, err := range []syscall.Errno{
		syscall.ECONNREFUSED,
		syscall.ECONNRESET,
		syscall.ENODEV,
		syscall.ENETUNREACH,
		syscall.EHOSTUNREACH,
		syscall.EAFNOSUPPORT,
		syscall.EPROTONOSUPPORT,
	} {
		if got := classifyDialErrno(err); got != DialRefused {
			t.Errorf("classifyDialErrno(%v) = %q, want %q", err, got, DialRefused)
		}
	}
	for _, err := range []syscall.Errno{syscall.ETIMEDOUT, syscall.EPIPE, syscall.EPERM, syscall.EACCES, syscall.EINVAL} {
		if got := classifyDialErrno(err); got != DialError {
			t.Errorf("classifyDialErrno(%v) = %q, want %q", err, got, DialError)
		}
	}
}

// The control answers only the token, once, and then the listener ends (ADR-0085).
func TestServeControlAnswersTheTokenOnce(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skipf("no TCP loopback: %v", err)
	}
	defer func() { _ = l.Close() }()
	done := make(chan VsockControlResult, 1)
	report := func() VsockControlResult {
		return VsockControlResult{Port: 41234, Listening: true, Accepted: 1, Peers: []uint32{3}}
	}
	go serveControl(l, "tok", report, done)
	addr := l.Addr().String()

	if got := askControl(addr, "not-the-token"); got.Error == "" {
		t.Fatalf("a control with another token got an answer: %+v", got)
	}
	select {
	case r := <-done:
		t.Fatalf("a control with another token ended the listener: %+v", r)
	default:
	}
	got := askControl(addr, "tok")
	want := VsockControlResult{Port: 41234, Listening: true, Accepted: 1, Peers: []uint32{3}}
	if got.Error != "" || got.Port != want.Port || !got.Listening || got.Accepted != 1 || len(got.Peers) != 1 || got.Peers[0] != 3 {
		t.Fatalf("askControl = %+v, want %+v", got, want)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the control with the token did not end the listener")
	}
}

func TestVsockControlLine(t *testing.T) {
	got := VsockControlLine(VsockControlResult{Port: 41234, Listening: true})
	want := `jr2.vsock-control {"port":41234,"listening":true,"accepted":0}`
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func TestIsNoVsockErrno(t *testing.T) {
	for _, err := range []syscall.Errno{syscall.EAFNOSUPPORT, syscall.ENODEV, syscall.EPROTONOSUPPORT} {
		if !isNoVsockErrno(err) {
			t.Errorf("isNoVsockErrno(%v) = false, want true", err)
		}
	}
	if isNoVsockErrno(syscall.EPERM) {
		t.Errorf("isNoVsockErrno(EPERM) = true, want false")
	}
}
