/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"syscall"
	"testing"
)

// Red team v0.12.0, H-10. Invariant (ADR-0085): a node is recorded as `vsockIsolated` only when the trial proved it.
//
// A connect that got NO answer in its bound (ETIMEDOUT, and the poll timeout of runVsockDial, which this table cannot
// reach) proves nothing: a loaded host gives it too. So it is an error, never a refusal.
//
// ECONNRESET stays a refusal here on purpose: an isolated host answers a connect with a reset, and so does a host
// with NO LISTENER (seen live, 2026-12-20: tmp/redteam-v0.12.0/D.md). So the errno is never the whole proof: the
// control that the listener was alive after the dial is in the trial (`packages/cli/src/converge/kata-install.ts`,
// `vsockIsolationOf`), and its test is there.
func TestRedteamADialWithNoAnswerIsNotProofOfIsolation(t *testing.T) {
	for _, err := range []syscall.Errno{syscall.ETIMEDOUT} {
		if got := classifyDialErrno(err); got != DialError {
			t.Errorf("classifyDialErrno(%v) = %q: no answer is taken as an answer", err, got)
		}
	}
	// What each errno of the report gives, for the record.
	for _, err := range []syscall.Errno{syscall.ECONNREFUSED, syscall.ECONNRESET, syscall.EPIPE, syscall.ENETUNREACH,
		syscall.EHOSTUNREACH, syscall.ENODEV, syscall.EAFNOSUPPORT, syscall.EPROTONOSUPPORT, syscall.EPERM, syscall.EACCES} {
		t.Logf("classifyDialErrno(%v) = %q", err, classifyDialErrno(err))
	}
}
