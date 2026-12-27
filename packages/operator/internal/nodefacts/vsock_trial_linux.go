//go:build linux

/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

func asErrno(err error) (syscall.Errno, bool) {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno, true
	}
	return 0, false
}

func runVsockListen(ctx context.Context, token string, timeout time.Duration, onReady func(VsockListenResult)) VsockListenResult {
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		if errno, ok := asErrno(err); ok && isNoVsockErrno(errno) {
			return VsockListenResult{NoVsock: true, Why: fmt.Sprintf("node kernel has no AF_VSOCK (%v)", errno)}
		}
		return VsockListenResult{Error: fmt.Sprintf("socket(AF_VSOCK) failed: %v", err)}
	}
	defer func() { _ = unix.Close(fd) }()

	if err := unix.Bind(fd, &unix.SockaddrVM{CID: unix.VMADDR_CID_ANY, Port: unix.VMADDR_PORT_ANY}); err != nil {
		if errno, ok := asErrno(err); ok && isNoVsockErrno(errno) {
			return VsockListenResult{NoVsock: true, Why: fmt.Sprintf("node kernel has no AF_VSOCK transport (%v)", errno)}
		}
		return VsockListenResult{Error: fmt.Sprintf("bind(AF_VSOCK) failed: %v", err)}
	}
	sa, err := unix.Getsockname(fd)
	if err != nil {
		return VsockListenResult{Error: fmt.Sprintf("getsockname(AF_VSOCK) failed: %v", err)}
	}
	vm, ok := sa.(*unix.SockaddrVM)
	if !ok || vm.Port == 0 {
		return VsockListenResult{Error: "getsockname(AF_VSOCK) returned no port"}
	}
	if err := unix.Listen(fd, 8); err != nil {
		return VsockListenResult{Error: fmt.Sprintf("listen(AF_VSOCK) failed: %v", err)}
	}
	if err := unix.SetNonblock(fd, true); err != nil {
		return VsockListenResult{Error: fmt.Sprintf("setnonblock(AF_VSOCK) failed: %v", err)}
	}
	// The control of the trial, on the node's loopback (the pod is on the node's network): after the guest's
	// dial, a pod on the node's network asks this process whether its vsock socket still listens and what it
	// accepted. A host-side vsock connect would need the module vsock_loopback, which jr2 does not load.
	control, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return VsockListenResult{Port: vm.Port, Error: fmt.Sprintf("listen(tcp 127.0.0.1) for the control failed: %v", err)}
	}
	defer func() { _ = control.Close() }()
	controlPort := control.Addr().(*net.TCPAddr).Port

	var log acceptLog
	report := func() VsockControlResult {
		accepted, peers := log.read()
		listening, _ := unix.GetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_ACCEPTCONN)
		return VsockControlResult{Port: vm.Port, Listening: listening == 1, Accepted: accepted, Peers: peers}
	}
	controlled := make(chan VsockControlResult, 1)
	go serveControl(control, token, report, controlled)

	ready := VsockListenResult{Port: vm.Port, Control: controlPort}
	if onReady != nil {
		onReady(ready)
	}

	final := func(c bool) VsockListenResult {
		accepted, peers := log.read()
		return VsockListenResult{Port: vm.Port, Control: controlPort, Controlled: c, Accepted: accepted, Peers: peers}
	}
	deadline := time.Now().Add(timeout)
	payload := []byte(token + "\n")
	for ctx.Err() == nil {
		select {
		case <-controlled:
			return final(true)
		default:
		}
		rem := time.Until(deadline)
		if rem <= 0 {
			break
		}
		waitMs := max(min(int(rem.Milliseconds()), 250), 1)
		pfds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
		n, err := unix.Poll(pfds, waitMs)
		if err != nil {
			if err == unix.EINTR {
				continue
			}
			r := final(false)
			r.Error = fmt.Sprintf("poll(AF_VSOCK) failed: %v", err)
			return r
		}
		if n == 0 || pfds[0].Revents&unix.POLLIN == 0 {
			continue
		}
		conn, peer, err := unix.Accept4(fd, unix.SOCK_CLOEXEC)
		if err != nil {
			continue
		}
		cid := uint32(unix.VMADDR_CID_ANY)
		if p, ok := peer.(*unix.SockaddrVM); ok {
			cid = p.CID
		}
		log.add(cid)
		_ = unix.SetsockoptTimeval(conn, unix.SOL_SOCKET, unix.SO_SNDTIMEO, &unix.Timeval{Sec: 2})
		_, _ = unix.Write(conn, payload)
		_ = unix.Close(conn)
	}
	return final(false)
}

func runVsockDial(cid, port uint32, token string, timeout time.Duration) (outcome string, matched bool, why string) {
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_NONBLOCK|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		if errno, ok := asErrno(err); ok && socketOutcome(errno) == DialNoVsock {
			return DialNoVsock, false, fmt.Sprintf("the kernel has no AF_VSOCK (%v)", errno)
		}
		return DialError, false, fmt.Sprintf("socket(AF_VSOCK) failed: %v", err)
	}
	defer func() { _ = unix.Close(fd) }()

	err = unix.Connect(fd, &unix.SockaddrVM{CID: cid, Port: port})
	if err == unix.EINPROGRESS {
		waitMs := max(int(timeout.Milliseconds()), 1)
		pfds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLOUT}}
		n, pollErr := unix.Poll(pfds, waitMs)
		if pollErr != nil {
			return DialError, false, fmt.Sprintf("poll on connect(AF_VSOCK) failed: %v", pollErr)
		}
		if n == 0 {
			// No answer in the bound is no result: a loaded host gives it too.
			return DialError, false, fmt.Sprintf("connect to host vsock cid %d port %d got no answer in %v", cid, port, timeout)
		}
		soErr, optErr := unix.GetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_ERROR)
		if optErr != nil {
			return DialError, false, fmt.Sprintf("getsockopt(SO_ERROR) failed: %v", optErr)
		}
		if soErr != 0 {
			err = syscall.Errno(soErr)
		} else {
			err = nil
		}
	}
	if err != nil {
		if errno, ok := asErrno(err); ok {
			switch classifyDialErrno(errno) {
			case DialRefused:
				return DialRefused, false, fmt.Sprintf("connect to host vsock cid %d port %d refused (%v)", cid, port, errno)
			case DialNoTransport:
				return DialNoTransport, false, fmt.Sprintf("the kernel has no AF_VSOCK transport to cid %d (%v)", cid, errno)
			}
			return DialError, false, fmt.Sprintf("connect to host vsock cid %d port %d failed (%v)", cid, port, errno)
		}
		return DialError, false, fmt.Sprintf("connect to host vsock cid %d port %d failed: %v", cid, port, err)
	}

	// Connected to host vsock listener; try reading the per-trial token.
	pfds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
	n, _ := unix.Poll(pfds, 2000)
	if n > 0 && pfds[0].Revents&unix.POLLIN != 0 {
		buf := make([]byte, 128)
		if r, rerr := unix.Read(fd, buf); rerr == nil && r > 0 {
			got := strings.TrimSpace(string(buf[:r]))
			if token != "" && got == token {
				return DialConnected, true, fmt.Sprintf("guest reached the host vsock listener on cid %d port %d", cid, port)
			}
		}
	}
	return DialConnected, false, fmt.Sprintf("guest connected to host vsock cid %d port %d", cid, port)
}

// askForModule is finit_module(2) with no file: it can load nothing.
func askForModule() error { return unix.FinitModule(-1, "", 0) }
