//go:build linux

/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"encoding/binary"
	"errors"
	"fmt"
	"runtime"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

const defaultACLName = "system.posix_acl_default"

func setDefaultACL(path string, acl []byte) error {
	return unix.Setxattr(path, defaultACLName, acl, 0)
}

func getDefaultACL(path string) ([]byte, error) {
	buf := make([]byte, 1024)
	n, err := unix.Getxattr(path, defaultACLName, buf)
	if errors.Is(err, unix.ENODATA) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return buf[:n], nil
}

// personality is personality(2). The value is of one thread, so the thread of the calls of one read is
// one: the lock is never undone, and the process ends after the read.
func personality(persona uint32) (uint32, error) {
	runtime.LockOSThread()
	was, _, errno := syscall.RawSyscall(unix.SYS_PERSONALITY, uintptr(persona), 0, 0)
	if errno != 0 {
		return 0, errno
	}
	return uint32(was), nil
}

var filters = packetFilters{nfTables: askNFTables, ipTables: askIPTables}

// nfGenMsgLen is the length of struct nfgenmsg (linux/netfilter/nfnetlink.h).
const nfGenMsgLen = 4

// askNFTables asks nf_tables for the generation of its rules (NFT_MSG_GETGEN), which changes nothing.
func askNFTables() error {
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_RAW|unix.SOCK_CLOEXEC, unix.NETLINK_NETFILTER)
	if err != nil {
		return err
	}
	defer func() { _ = unix.Close(fd) }()
	if err := unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &unix.Timeval{Sec: 5}); err != nil {
		return err
	}
	ask := make([]byte, unix.NLMSG_HDRLEN+nfGenMsgLen)
	binary.NativeEndian.PutUint32(ask[0:], uint32(len(ask)))
	binary.NativeEndian.PutUint16(ask[4:], unix.NFNL_SUBSYS_NFTABLES<<8|unix.NFT_MSG_GETGEN)
	binary.NativeEndian.PutUint16(ask[6:], unix.NLM_F_REQUEST)
	if err := unix.Sendto(fd, ask, 0, &unix.SockaddrNetlink{Family: unix.AF_NETLINK}); err != nil {
		return err
	}
	buf := make([]byte, 4096)
	n, _, err := unix.Recvfrom(fd, buf, 0)
	if err != nil {
		return err
	}
	return nftAnswer(buf[:n])
}

// nftAnswer reads the first message of the answer: the generation, or an error.
func nftAnswer(b []byte) error {
	if len(b) < unix.NLMSG_HDRLEN {
		return errors.New("the answer is too short")
	}
	switch kind := binary.NativeEndian.Uint16(b[4:]); kind {
	case unix.NFNL_SUBSYS_NFTABLES<<8 | unix.NFT_MSG_NEWGEN:
		return nil
	case unix.NLMSG_ERROR:
		if len(b) >= unix.NLMSG_HDRLEN+4 {
			if code := int32(binary.NativeEndian.Uint32(b[unix.NLMSG_HDRLEN:])); code < 0 {
				return syscall.Errno(-code)
			}
		}
		return errors.New("an error with no code")
	default:
		return fmt.Errorf("an answer of the type %#x", kind)
	}
}

// The question of ip_tables for one table (struct ipt_getinfo, linux/netfilter_ipv4/ip_tables.h).
const (
	iptSoGetInfo  = 64
	iptGetInfoLen = 84
)

// askIPTables asks ip_tables for its table `nat`, which Docker's network needs. It changes no rule.
func askIPTables() error {
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_RAW|unix.SOCK_CLOEXEC, unix.IPPROTO_RAW)
	if err != nil {
		return err
	}
	defer func() { _ = unix.Close(fd) }()
	info := make([]byte, iptGetInfoLen)
	copy(info, "nat")
	size := uint32(len(info))
	_, _, errno := unix.Syscall6(unix.SYS_GETSOCKOPT, uintptr(fd), unix.SOL_IP, iptSoGetInfo,
		uintptr(unsafe.Pointer(&info[0])), uintptr(unsafe.Pointer(&size)), 0)
	if errno != 0 {
		return errno
	}
	return nil
}

var overlay = overlayMounts{
	mount:   func(target, options string) error { return unix.Mount("overlay", target, "overlay", 0, options) },
	unmount: func(target string) error { return unix.Unmount(target, 0) },
}
