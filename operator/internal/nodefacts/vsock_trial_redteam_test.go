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
// reach) proves nothing: a loaded host gives it too. This test FAILS today for ETIMEDOUT.
//
// ECONNRESET stays "isolated" here on purpose: an isolated host answers a connect with a reset, and so does a host
// with NO LISTENER (seen live, 2026-12-20: tmp/redteam-v0.12.0/D.md). So the errno cannot be the whole proof, and the
// control that the listener was alive at the dial belongs in the trial (`packages/cli/src/kata-install.ts`), not here.
func TestRedteamADialWithNoAnswerIsNotProofOfIsolation(t *testing.T) {
	for _, err := range []syscall.Errno{syscall.ETIMEDOUT} {
		if got := classifyDialErrno(err); got == "isolated" {
			t.Errorf("classifyDialErrno(%v) = %q: no answer is taken as proof of isolation", err, got)
		}
	}
	// What each errno of the report gives today, for the record.
	for _, err := range []syscall.Errno{syscall.ECONNREFUSED, syscall.ECONNRESET, syscall.EPIPE, syscall.ENETUNREACH,
		syscall.EHOSTUNREACH, syscall.ENODEV, syscall.EAFNOSUPPORT, syscall.EPROTONOSUPPORT, syscall.EPERM, syscall.EACCES} {
		t.Logf("classifyDialErrno(%v) = %q", err, classifyDialErrno(err))
	}
}
