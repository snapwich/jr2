/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// VsockListenPrefix starts the output line of `/manager vsock-listen`. `jr2 up` and `jr2 cluster init`
// match it (`packages/cli/src/converge/kata-install.ts`); the two change together.
const VsockListenPrefix = "jr2.vsock-listen "

// VsockDialPrefix starts the output line of `/manager vsock-dial`. `jr2 up` and `jr2 cluster init`
// match it (`packages/cli/src/converge/kata-install.ts`); the two change together.
const VsockDialPrefix = "jr2.vsock-dial "

// VsockControlPrefix starts the output line of `/manager vsock-control`. `jr2 up` and `jr2 cluster init`
// match it (`packages/cli/src/converge/kata-install.ts`); the two change together.
const VsockControlPrefix = "jr2.vsock-control "

// The outcomes of `/manager vsock-dial`. A refusal is not the proof of isolation by itself: a host
// that isolates its guests and a port with no listener give the same errno (ECONNRESET, seen on
// Linux 6.6 with QEMU). The trial counts a refusal only with the control of the listener after the
// dial (ADR-0085).
const (
	// DialRefused: the guest's connect got an answer that refused it, or the guest has no AF_VSOCK.
	DialRefused = "refused"
	// DialConnected: the guest reached the host's listener.
	DialConnected = "connected"
	// DialError: any other failure, a connect that got no answer in its bound among them. It is no
	// result: a loaded host also gives no answer.
	DialError = "error"
)

// controlReadTimeout bounds the wait of the listener for the token of one control connection, and
// the wait of the control for the answer: both ends are on the node's loopback, so an answer takes
// far less, and a stranger on the node's loopback that sends nothing cannot hold the listener.
const controlReadTimeout = 2 * time.Second

// maxControlLine bounds the line that the listener reads from a control connection: the token is
// 32 hex characters.
const maxControlLine = 256

// maxPeers bounds the guest addresses that the listener keeps: one is enough to judge the trial.
const maxPeers = 16

// VsockListenResult is what `/manager vsock-listen` reports: the bound ephemeral vsock port and the
// TCP port of its control on the node's loopback, or that the node's kernel has no AF_VSOCK
// (noVsock), or an error. The final line also says whether a control came (controlled), and how many
// vsock connections the listener accepted, with their CIDs.
type VsockListenResult struct {
	Port       uint32   `json:"port,omitempty"`
	Control    int      `json:"control,omitempty"`
	NoVsock    bool     `json:"noVsock,omitempty"`
	Controlled bool     `json:"controlled,omitempty"`
	Accepted   int      `json:"accepted,omitempty"`
	Peers      []uint32 `json:"peers,omitempty"`
	Why        string   `json:"why,omitempty"`
	Error      string   `json:"error,omitempty"`
}

// VsockDialResult is what `/manager vsock-dial` reports from inside a Kata guest (ADR-0085): its
// kernel release, its seccomp mode (must be "0" so a refusal comes from VMM/host isolation and not
// guest seccomp), and the outcome of dialing CID 2 on the listener's port (DialRefused,
// DialConnected or DialError).
type VsockDialResult struct {
	Kernel  string `json:"kernel"`
	Seccomp string `json:"seccomp"`
	Outcome string `json:"outcome"`
	Matched bool   `json:"matched,omitempty"`
	Why     string `json:"why,omitempty"`
}

// VsockControlResult is what the listener answers to the control from the node's network after the
// guest's dial: its vsock port, whether its vsock socket still listens, and the vsock connections
// that it accepted since it started, with their CIDs. `/manager vsock-control` reports it, or the
// error of the control.
type VsockControlResult struct {
	Port      uint32   `json:"port,omitempty"`
	Listening bool     `json:"listening"`
	Accepted  int      `json:"accepted"`
	Peers     []uint32 `json:"peers,omitempty"`
	Error     string   `json:"error,omitempty"`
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

// VsockControlLine formats a VsockControlResult line.
func VsockControlLine(r VsockControlResult) string {
	b, _ := json.Marshal(r)
	return VsockControlPrefix + string(b)
}

// VsockListenMain runs `/manager vsock-listen [--token <hex>] [--timeout <dur>] [--result <file>]`.
// It serves until the control with the token comes, or until the timeout.
func VsockListenMain(args []string) int {
	fs := flag.NewFlagSet("vsock-listen", flag.ContinueOnError)
	token := fs.String("token", "", "per-trial token written to each accepted connection and asked of the control")
	timeout := fs.Duration("timeout", 540*time.Second, "maximum time to serve before exiting")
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
	// Normal exit after serving (control, timeout or signal): write the final line to the result file only
	// (stdout already has the line of the ports).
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
		r.Outcome = DialError
		r.Why = "--port is required"
		return write(VsockDialLine(r), *result, os.Stdout)
	}
	outcome, matched, why := runVsockDial(uint32(*cid), uint32(*port), *token, *timeout)
	r.Outcome = outcome
	r.Matched = matched
	r.Why = why
	return write(VsockDialLine(r), *result, os.Stdout)
}

// VsockControlMain runs `/manager vsock-control --port <tcp port> --token <hex> [--result <file>]` on the
// node's network: it connects to the listener's control on the node's loopback, sends the token, and
// writes the listener's answer. It exits 0 whatever it observed so the caller judges the result line.
func VsockControlMain(args []string) int {
	fs := flag.NewFlagSet("vsock-control", flag.ContinueOnError)
	port := fs.Int("port", 0, "the TCP port of the listener's control on the node's loopback")
	token := fs.String("token", "", "the per-trial token of the listener")
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *port <= 0 || *port > 65535 {
		return write(VsockControlLine(VsockControlResult{Error: "--port is required"}), *result, os.Stdout)
	}
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(*port))
	return write(VsockControlLine(askControl(addr, *token)), *result, os.Stdout)
}

// askControl connects to the listener's control at addr, sends the token, and reads its answer.
func askControl(addr, token string) VsockControlResult {
	conn, err := net.DialTimeout("tcp", addr, controlReadTimeout)
	if err != nil {
		return VsockControlResult{Error: fmt.Sprintf("connect to the listener's control at %s failed: %v", addr, err)}
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(controlReadTimeout))
	if _, err := fmt.Fprintln(conn, token); err != nil {
		return VsockControlResult{Error: fmt.Sprintf("send to the listener's control failed: %v", err)}
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		return VsockControlResult{Error: fmt.Sprintf("the listener's control did not answer: %v", err)}
	}
	var r VsockControlResult
	if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &r); err != nil {
		return VsockControlResult{Error: fmt.Sprintf("the listener's control answered no result: %v", err)}
	}
	return r
}

// acceptLog counts the vsock connections that the listener accepted, with their CIDs.
type acceptLog struct {
	mu       sync.Mutex
	accepted int
	peers    []uint32
}

func (a *acceptLog) add(cid uint32) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.accepted++
	if len(a.peers) < maxPeers {
		a.peers = append(a.peers, cid)
	}
}

func (a *acceptLog) read() (int, []uint32) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.accepted, append([]uint32(nil), a.peers...)
}

// serveControl answers each control connection of l. A connection that sends the token gets the answer
// of report(), and then serveControl sends on done and returns: the trial has its control, and the
// listener ends. A connection that sends another line, or nothing in its bound, is closed with no
// answer. It returns when l is closed.
func serveControl(l net.Listener, token string, report func() VsockControlResult, done chan<- VsockControlResult) {
	for {
		conn, err := l.Accept()
		if err != nil {
			return
		}
		_ = conn.SetDeadline(time.Now().Add(controlReadTimeout))
		line, err := bufio.NewReader(io.LimitReader(conn, maxControlLine)).ReadString('\n')
		if err != nil || token == "" || strings.TrimSpace(line) != token {
			_ = conn.Close()
			continue
		}
		r := report()
		b, _ := json.Marshal(r)
		_, _ = conn.Write(append(b, '\n'))
		_ = conn.Close()
		done <- r
		return
	}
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

// classifyDialErrno sorts the errno of a guest's connect. A refusal is an answer of the guest's vsock
// stack or of the host. ETIMEDOUT is no answer, and no answer proves nothing: a loaded host gives it
// too. EPIPE is no errno of connect. Each other errno is an error.
func classifyDialErrno(err syscall.Errno) (outcome string) {
	switch err {
	case syscall.ECONNREFUSED, syscall.ECONNRESET, syscall.ENODEV,
		syscall.ENETUNREACH, syscall.EHOSTUNREACH,
		syscall.EAFNOSUPPORT, syscall.EPROTONOSUPPORT:
		return DialRefused
	default:
		return DialError
	}
}

func isNoVsockErrno(err syscall.Errno) bool {
	return err == syscall.EAFNOSUPPORT || err == syscall.ENODEV || err == syscall.EPROTONOSUPPORT
}
