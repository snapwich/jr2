/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// VsockListenPrefix starts the output line of `/manager vsock-listen`. `jr2 up` and `jr2 cluster init`
// match it (`packages/cli/src/kata-install.ts`); the two change together.
const VsockListenPrefix = "jr2.vsock-listen "

// VsockDialPrefix starts the output line of `/manager vsock-dial`. `jr2 up` and `jr2 cluster init`
// match it (`packages/cli/src/kata-install.ts`); the two change together.
const VsockDialPrefix = "jr2.vsock-dial "

// VsockListenResult is what `/manager vsock-listen` reports: the bound ephemeral port, or that the
// node's kernel has no AF_VSOCK (noVsock), or an error.
type VsockListenResult struct {
	Port    uint32 `json:"port,omitempty"`
	NoVsock bool   `json:"noVsock,omitempty"`
	Why     string `json:"why,omitempty"`
	Error   string `json:"error,omitempty"`
}

// VsockDialResult is what `/manager vsock-dial` reports from inside a Kata guest (ADR-0085): its
// kernel release, its seccomp mode (must be "0" so a refusal comes from VMM/host isolation and not
// guest seccomp), and the outcome of dialing CID 2 on the listener's port ("isolated", "connected"
// or "error").
type VsockDialResult struct {
	Kernel  string `json:"kernel"`
	Seccomp string `json:"seccomp"`
	Outcome string `json:"outcome"`
	Matched bool   `json:"matched,omitempty"`
	Why     string `json:"why,omitempty"`
}

// VsockListenLine formats a VsockListenResult line.
func VsockListenLine(r VsockListenResult) string {
	b, _ := json.Marshal(r)
	return VsockListenPrefix + string(b)
}

// VsockDialLine formats a VsockDialResult line.
func VsockDialLine(r VsockDialResult) string {
	b, _ := json.Marshal(r)
	return VsockDialPrefix + string(b)
}

// VsockListenMain runs `/manager vsock-listen [--token <hex>] [--timeout <dur>] [--result <file>]`.
func VsockListenMain(args []string) int {
	fs := flag.NewFlagSet("vsock-listen", flag.ContinueOnError)
	token := fs.String("token", "", "per-trial token written to each accepted connection")
	timeout := fs.Duration("timeout", 180*time.Second, "maximum time to serve before exiting")
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	res := runVsockListen(ctx, *token, *timeout, func(r VsockListenResult) {
		_, _ = fmt.Fprintln(os.Stdout, VsockListenLine(r))
	})
	if res.Error != "" {
		_ = write(VsockListenLine(res), *result, os.Stdout)
		return 1
	}
	if res.NoVsock {
		return write(VsockListenLine(res), *result, os.Stdout)
	}
	// Normal exit after serving (timeout or signal): write final line to result file only
	// (stdout already emitted the listening port line).
	if err := os.WriteFile(*result, []byte(VsockListenLine(res)+"\n"), 0o644); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "vsock-listen: cannot write %s: %v\n", *result, err)
		return 1
	}
	return 0
}

// VsockDialMain runs `/manager vsock-dial --port <port> [--cid 2] [--token <hex>] [--timeout <dur>] [--result <file>]`.
// It exits 0 whatever the trial observed so the caller judges the structured termination message.
func VsockDialMain(args []string) int {
	fs := flag.NewFlagSet("vsock-dial", flag.ContinueOnError)
	port := fs.Uint("port", 0, "the host vsock port to dial")
	cid := fs.Uint("cid", 2, "the host vsock CID to dial (VMADDR_CID_HOST = 2)")
	token := fs.String("token", "", "expected per-trial token from the host listener")
	timeout := fs.Duration("timeout", 5*time.Second, "dial timeout")
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	r := VsockDialResult{}
	if b, err := os.ReadFile("/proc/sys/kernel/osrelease"); err == nil {
		r.Kernel = trimSpace(string(b))
	}
	if b, err := os.ReadFile("/proc/self/status"); err == nil {
		r.Seccomp = seccompMode(string(b))
	}
	if *port == 0 {
		r.Outcome = "error"
		r.Why = "--port is required"
		return write(VsockDialLine(r), *result, os.Stdout)
	}
	outcome, matched, why := runVsockDial(uint32(*cid), uint32(*port), *token, *timeout)
	r.Outcome = outcome
	r.Matched = matched
	r.Why = why
	return write(VsockDialLine(r), *result, os.Stdout)
}

func trimSpace(s string) string {
	for len(s) > 0 && (s[0] == ' ' || s[0] == '\t' || s[0] == '\r' || s[0] == '\n') {
		s = s[1:]
	}
	for len(s) > 0 && (s[len(s)-1] == ' ' || s[len(s)-1] == '\t' || s[len(s)-1] == '\r' || s[len(s)-1] == '\n') {
		s = s[:len(s)-1]
	}
	return s
}

func classifyDialErrno(err syscall.Errno) (outcome string) {
	switch err {
	case syscall.ECONNREFUSED, syscall.ENODEV, syscall.ETIMEDOUT,
		syscall.ENETUNREACH, syscall.EHOSTUNREACH, syscall.ECONNRESET,
		syscall.EPIPE, syscall.EAFNOSUPPORT, syscall.EPROTONOSUPPORT:
		return "isolated"
	default:
		return "error"
	}
}

func isNoVsockErrno(err syscall.Errno) bool {
	return err == syscall.EAFNOSUPPORT || err == syscall.ENODEV || err == syscall.EPROTONOSUPPORT
}
