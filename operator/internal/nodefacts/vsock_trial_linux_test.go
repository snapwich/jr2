//go:build linux

/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"context"
	"net"
	"strconv"
	"testing"
	"time"
)

// The listener serves until its control comes, and the control says that its vsock socket still listens and
// that it accepted nothing (ADR-0085). It needs AF_VSOCK on the host of the test: it skips where there is none.
func TestVsockListenEndsAtItsControl(t *testing.T) {
	ready := make(chan VsockListenResult, 1)
	ended := make(chan VsockListenResult, 1)
	go func() {
		ended <- runVsockListen(context.Background(), "tok", 30*time.Second, func(r VsockListenResult) { ready <- r })
	}()
	var r VsockListenResult
	select {
	case r = <-ready:
	case r = <-ended:
		t.Skipf("no vsock listener on this host: %+v", r)
	case <-time.After(10 * time.Second):
		t.Fatal("the listener did not get ready")
	}
	if r.Port == 0 || r.Control == 0 {
		t.Fatalf("ready line %+v: want a vsock port and a control port", r)
	}
	got := askControl(net.JoinHostPort("127.0.0.1", strconv.Itoa(r.Control)), "tok")
	if got.Error != "" || !got.Listening || got.Accepted != 0 || got.Port != r.Port {
		t.Fatalf("control = %+v, want port %d, listening, nothing accepted", got, r.Port)
	}
	select {
	case f := <-ended:
		if !f.Controlled || f.Accepted != 0 {
			t.Fatalf("final line %+v: want controlled and nothing accepted", f)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the listener did not end at its control")
	}
}
