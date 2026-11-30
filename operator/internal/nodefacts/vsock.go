/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"cmp"
	"encoding/binary"
	"fmt"
	"slices"
)

// The sock_diag request and answer for AF_VSOCK (linux/vm_sockets_diag.h, linux/sock_diag.h, linux/netlink.h).
const (
	afVsock          = 40
	sockDiagByFamily = 20
	nlmFRequest      = 0x1
	nlmFDump         = 0x300
	nlmsgError       = 0x2
	nlmsgDone        = 0x3
	nlmsgHdrLen      = 16
	// TCP_LISTEN: the state of a listening vsock socket. A datagram vsock socket never listens, and the
	// request does not ask for one: only the VMCI transport of VMware carries datagrams. The transports
	// of a Kata node (vhost and virtio), of Hyper-V (WSL2) and the loopback carry none, so a guest
	// cannot send one, and on such a node socket(AF_VSOCK, SOCK_DGRAM) fails with ENODEV.
	stateListen = 10
	// The size of `struct vsock_diag_msg`.
	diagMsgLen = 32
)

// dumpRequest is the netlink message that asks for each listening vsock socket of the namespace.
func dumpRequest(seq uint32) []byte {
	b := make([]byte, nlmsgHdrLen+24)
	ne := binary.NativeEndian
	ne.PutUint32(b[0:], uint32(len(b)))
	ne.PutUint16(b[4:], sockDiagByFamily)
	ne.PutUint16(b[6:], nlmFRequest|nlmFDump)
	ne.PutUint32(b[8:], seq)
	// struct vsock_diag_req: family, protocol, pad, states, ino, show, cookie[2].
	r := b[nlmsgHdrLen:]
	r[0] = afVsock
	ne.PutUint32(r[4:], 1<<stateListen)
	ne.PutUint32(r[16:], 0xffffffff)
	ne.PutUint32(r[20:], 0xffffffff)
	return b
}

func socketType(t uint8) string {
	switch t {
	case 1:
		return "stream"
	case 2:
		return "dgram"
	case 5:
		return "seqpacket"
	}
	return fmt.Sprintf("type-%d", t)
}

// parseDump reads one buffer of the answer: the listeners in it, and whether the dump is done. An error message of
// the kernel is an error.
func parseDump(buf []byte) ([]Listener, bool, error) {
	ne := binary.NativeEndian
	var out []Listener
	for len(buf) >= nlmsgHdrLen {
		n := int(ne.Uint32(buf[0:]))
		if n < nlmsgHdrLen || n > len(buf) {
			return nil, false, fmt.Errorf("a netlink message of %d bytes in a buffer of %d", n, len(buf))
		}
		typ := ne.Uint16(buf[4:])
		data := buf[nlmsgHdrLen:n]
		switch typ {
		case nlmsgDone:
			// Its payload is the dump's result: a negative errno is a list that the kernel cut short.
			if len(data) >= 4 {
				if errno := -int32(ne.Uint32(data[0:])); errno > 0 {
					return nil, false, errnoError(errno)
				}
			}
			return out, true, nil
		case nlmsgError:
			if len(data) < 4 {
				return nil, false, fmt.Errorf("a short netlink error")
			}
			if errno := -int32(ne.Uint32(data[0:])); errno != 0 {
				return nil, false, errnoError(errno)
			}
		case sockDiagByFamily:
			if len(data) < diagMsgLen {
				return nil, false, fmt.Errorf("a short vsock_diag_msg of %d bytes", len(data))
			}
			if data[0] == afVsock && data[2] == stateListen {
				out = append(out, Listener{
					CID:  ne.Uint32(data[4:]),
					Port: ne.Uint32(data[8:]),
					Type: socketType(data[1]),
				})
			}
		}
		// Each message is aligned to 4 bytes.
		next := min((n+3)&^3, len(buf))
		buf = buf[next:]
	}
	return out, false, nil
}

// sortListeners orders the listeners by port, then CID, then type, with no two the same.
func sortListeners(ls []Listener) []Listener {
	slices.SortFunc(ls, func(a, b Listener) int {
		if c := cmp.Compare(a.Port, b.Port); c != 0 {
			return c
		}
		if c := cmp.Compare(a.CID, b.CID); c != 0 {
			return c
		}
		return cmp.Compare(a.Type, b.Type)
	})
	out := ls[:0]
	for i, l := range ls {
		if i > 0 && l == ls[i-1] {
			continue
		}
		out = append(out, l)
	}
	return out
}

// errnoError names the two answers that a person can act on.
func errnoError(errno int32) error {
	switch errno {
	case 2: // ENOENT
		return fmt.Errorf("the node's kernel lists no vsock socket (ENOENT): it has no vsock, or no module vsock_diag")
	case 95: // EOPNOTSUPP
		return fmt.Errorf("the node's kernel does not list vsock sockets (EOPNOTSUPP)")
	}
	return fmt.Errorf("the kernel refused the list of vsock sockets (errno %d)", errno)
}
