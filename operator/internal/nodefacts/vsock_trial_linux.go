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

	ready := VsockListenResult{Port: vm.Port}
	if onReady != nil {
		onReady(ready)
	}

	deadline := time.Now().Add(timeout)
	payload := []byte(token + "\n")
	for ctx.Err() == nil {
		rem := time.Until(deadline)
		if rem <= 0 {
			break
		}
		waitMs := min(int(rem.Milliseconds()), 250)
		if waitMs < 1 {
			waitMs = 1
		}
		pfds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
		n, err := unix.Poll(pfds, waitMs)
		if err != nil {
			if err == unix.EINTR {
				continue
			}
			return VsockListenResult{Port: vm.Port, Error: fmt.Sprintf("poll(AF_VSOCK) failed: %v", err)}
		}
		if n == 0 || pfds[0].Revents&unix.POLLIN == 0 {
			continue
		}
		conn, _, err := unix.Accept4(fd, unix.SOCK_CLOEXEC)
		if err != nil {
			if err == unix.EAGAIN || err == unix.EWOULDBLOCK || err == unix.EINTR {
				continue
			}
			continue
		}
		_ = unix.SetsockoptTimeval(conn, unix.SOL_SOCKET, unix.SO_SNDTIMEO, &unix.Timeval{Sec: 2})
		_, _ = unix.Write(conn, payload)
		_ = unix.Close(conn)
	}
	return ready
}

func runVsockDial(cid, port uint32, token string, timeout time.Duration) (outcome string, matched bool, why string) {
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_NONBLOCK|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		if errno, ok := asErrno(err); ok && isNoVsockErrno(errno) {
			return "isolated", false, fmt.Sprintf("guest kernel has no AF_VSOCK (%v)", errno)
		}
		return "error", false, fmt.Sprintf("socket(AF_VSOCK) failed: %v", err)
	}
	defer func() { _ = unix.Close(fd) }()

	err = unix.Connect(fd, &unix.SockaddrVM{CID: cid, Port: port})
	if err == unix.EINPROGRESS {
		waitMs := int(timeout.Milliseconds())
		if waitMs < 1 {
			waitMs = 1
		}
		pfds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLOUT}}
		n, pollErr := unix.Poll(pfds, waitMs)
		if pollErr != nil {
			return "error", false, fmt.Sprintf("poll on connect(AF_VSOCK) failed: %v", pollErr)
		}
		if n == 0 {
			return "isolated", false, fmt.Sprintf("connect to host vsock cid %d port %d timed out", cid, port)
		}
		soErr, optErr := unix.GetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_ERROR)
		if optErr != nil {
			return "error", false, fmt.Sprintf("getsockopt(SO_ERROR) failed: %v", optErr)
		}
		if soErr != 0 {
			err = syscall.Errno(soErr)
		} else {
			err = nil
		}
	}
	if err != nil {
		if errno, ok := asErrno(err); ok {
			out := classifyDialErrno(errno)
			if out == "isolated" {
				return "isolated", false, fmt.Sprintf("connect to host vsock cid %d port %d blocked (%v)", cid, port, errno)
			}
			return "error", false, fmt.Sprintf("connect to host vsock cid %d port %d failed (%v)", cid, port, errno)
		}
		return "error", false, fmt.Sprintf("connect to host vsock cid %d port %d failed: %v", cid, port, err)
	}

	// Connected to host vsock listener; try reading the per-trial token.
	pfds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
	n, _ := unix.Poll(pfds, 2000)
	if n > 0 && pfds[0].Revents&unix.POLLIN != 0 {
		buf := make([]byte, 128)
		if r, rerr := unix.Read(fd, buf); rerr == nil && r > 0 {
			got := strings.TrimSpace(string(buf[:r]))
			if token != "" && got == token {
				return "connected", true, fmt.Sprintf("guest reached the host vsock listener on cid %d port %d", cid, port)
			}
		}
	}
	return "connected", false, fmt.Sprintf("guest connected to host vsock cid %d port %d", cid, port)
}
