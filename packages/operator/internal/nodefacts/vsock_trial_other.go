//go:build !linux

/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"context"
	"errors"
	"time"
)

func runVsockListen(context.Context, string, time.Duration, func(VsockListenResult)) VsockListenResult {
	return VsockListenResult{Error: "the vsock trial runs on Linux only"}
}

func runVsockDial(uint32, uint32, string, time.Duration) (string, bool, string) {
	return DialError, false, "the vsock trial runs on Linux only"
}

func askForModule() error { return errors.New("the vsock trial runs on Linux only") }
