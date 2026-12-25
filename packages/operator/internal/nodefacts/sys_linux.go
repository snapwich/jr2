//go:build linux

/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"fmt"
	"syscall"
)

// netlinkSockDiag is NETLINK_SOCK_DIAG (linux/netlink.h).
const netlinkSockDiag = 4

func statKVM(path string) (string, string) {
	var st syscall.Stat_t
	if err := syscall.Stat(path, &st); err != nil {
		return classifyKVM(false, 0, 0, err)
	}
	rdev := st.Rdev
	major := uint32((rdev>>8)&0xfff | (rdev>>32)&^0xfff)
	minor := uint32(rdev&0xff | (rdev>>12)&^0xff)
	return classifyKVM(st.Mode&syscall.S_IFMT == syscall.S_IFCHR, major, minor, nil)
}

// shmSize is the size of the file system at `path` (the node's /dev/shm).
func shmSize(path string) (uint64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, fmt.Errorf("cannot read the size of /dev/shm: %w", err)
	}
	if st.Blocks == 0 {
		return 0, fmt.Errorf("/dev/shm on the node has no size")
	}
	return st.Blocks * uint64(st.Bsize), nil
}

func vsockListeners() ([]Listener, error) {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, netlinkSockDiag)
	if err != nil {
		return nil, fmt.Errorf("cannot open a sock_diag socket: %w", err)
	}
	defer func() { _ = syscall.Close(fd) }()
	if err := syscall.Sendto(fd, dumpRequest(1), 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		return nil, fmt.Errorf("cannot ask the kernel for the vsock sockets: %w", err)
	}
	var out []Listener
	buf := make([]byte, 1<<16)
	for {
		n, _, err := syscall.Recvfrom(fd, buf, 0)
		if err != nil {
			return nil, fmt.Errorf("cannot read the list of vsock sockets: %w", err)
		}
		ls, done, err := parseDump(buf[:n])
		if err != nil {
			return nil, err
		}
		out = append(out, ls...)
		if done {
			return sortListeners(out), nil
		}
	}
}
