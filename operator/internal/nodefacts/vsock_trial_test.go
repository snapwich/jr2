/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"syscall"
	"testing"
)

func TestVsockListenLine(t *testing.T) {
	got := VsockListenLine(VsockListenResult{Port: 41234})
	want := `jr2.vsock-listen {"port":41234}`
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
		Outcome: "isolated",
		Why:     "connect refused",
	})
	want := `jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"isolated","why":"connect refused"}`
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func TestClassifyDialErrno(t *testing.T) {
	for _, err := range []syscall.Errno{
		syscall.ECONNREFUSED,
		syscall.ENODEV,
		syscall.ETIMEDOUT,
		syscall.ENETUNREACH,
		syscall.EHOSTUNREACH,
		syscall.ECONNRESET,
		syscall.EPIPE,
		syscall.EAFNOSUPPORT,
	} {
		if got := classifyDialErrno(err); got != "isolated" {
			t.Errorf("classifyDialErrno(%v) = %q, want isolated", err, got)
		}
	}
	for _, err := range []syscall.Errno{syscall.EPERM, syscall.EACCES, syscall.EINVAL} {
		if got := classifyDialErrno(err); got != "error" {
			t.Errorf("classifyDialErrno(%v) = %q, want error", err, got)
		}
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
