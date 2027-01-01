// Package syscallfilter holds the seccomp filter that jr2 puts on a query pod (ADR-0089), and the calls that show
// whether it holds. cmd/jr2-launch puts the filter on, and the Trial's program (cmd/jr2-probe) makes the calls.
//
// The filter closes the ways out of the pod that no NetworkPolicy sees, and the profile of the node's container runtime
// has no part in it. It is a filter on system calls and no more: the process still has the other calls of the node's
// kernel, so it is no hold against hostile code (ADR-0089).
package syscallfilter

import (
	"fmt"
	"runtime"
	"syscall"
	"unsafe"
)

// The families of socket(2) that the filter permits. Node and its libuv need a Unix socket for the stdio of a child
// process, and IPv4 and IPv6 for the port of the wire. The C library and Go's runtime read the addresses of the pod
// through netlink, by the protocol `route` alone, and the filter permits no other one: one of them reads the vsock
// sockets of the node's kernel (sock_diag).
const (
	familyUnix    = syscall.AF_UNIX
	familyIPv4    = syscall.AF_INET
	familyIPv6    = syscall.AF_INET6
	familyNetlink = syscall.AF_NETLINK
	netlinkRoute  = syscall.NETLINK_ROUTE
)

// Calls that the syscall package does not name. Each has one number on each architecture that jr2 has.
const (
	sysIOUringSetup    = 425
	sysIOUringEnter    = 426
	sysIOUringRegister = 427
	sysClone3          = 435
)

// abi is what the filter reads of the 64-bit ABI of one architecture. The two are values and not constants of a build,
// so a test on one architecture runs the program of each.
type abi struct {
	arch                               uint32 // seccomp_data.arch (linux/audit.h)
	socket, socketpair, unshare, clone uint32
}

var (
	amd64 = abi{arch: 0xc000003e, socket: 41, socketpair: 53, unshare: 272, clone: 56}
	arm64 = abi{arch: 0xc00000b7, socket: 198, socketpair: 199, unshare: 97, clone: 220}
)

// x32Bit marks a number of the x32 ABI, which the kernel reports as the native architecture on amd64. No number of a
// native ABI has it.
const x32Bit = 0x40000000

// The parts of a BPF program for seccomp (linux/bpf_common.h, linux/seccomp.h).
const (
	bpfLoad       = 0x20 // BPF_LD | BPF_W | BPF_ABS
	bpfEqual      = 0x15 // BPF_JMP | BPF_JEQ | BPF_K
	bpfAtLeast    = 0x35 // BPF_JMP | BPF_JGE | BPF_K
	bpfHasBits    = 0x45 // BPF_JMP | BPF_JSET | BPF_K
	bpfReturn     = 0x06 // BPF_RET | BPF_K
	retAllow      = 0x7fff0000
	retErrno      = 0x00050000
	dataNumber    = 0  // seccomp_data.nr
	dataArch      = 4  // seccomp_data.arch
	dataArguments = 16 // seccomp_data.args, 8 bytes each. The low half is first: each architecture is little-endian.
)

type program []syscall.SockFilter

func (p *program) add(code uint16, k uint32) { *p = append(*p, syscall.SockFilter{Code: code, K: k}) }
func (p *program) load(offset uint32)        { p.add(bpfLoad, offset) }
func (p *program) allow()                    { p.add(bpfReturn, retAllow) }
func (p *program) refuse(e syscall.Errno)    { p.add(bpfReturn, retErrno|uint32(e)) }

// when runs body when the loaded word passes test, and goes on after it when not.
func (p *program) when(test uint16, k uint32, body func()) {
	at := len(*p)
	p.add(test, k)
	body()
	(*p)[at].Jf = uint8(len(*p) - at - 1)
}

// argument loads the low half of an argument. The kernel reads a family, a protocol and the flag of a user namespace
// there.
func (p *program) argument(n uint32) { p.load(dataArguments + 8*n) }

// filterAnswer is what a socket of a family that the filter does not permit gets. The kernel answers EAFNOSUPPORT for
// an unknown family, and the profiles of the container runtimes answer EPERM. Of two filters that refuse one call, the
// kernel gives the answer of the one that came last. So this answer shows, under each profile, that this filter is
// there.
const filterAnswer = syscall.EACCES

// filter gives the program for one architecture. A refused call answers, and does not end the process, so that a
// library can go another way and the Trial can tell what it got.
//
// io_uring and clone3 get ENOSYS, the answer of a kernel that does not have them. A filter cannot read the flags of
// clone3, which are behind a pointer, so it refuses each clone3. A C library takes ENOSYS alone as the sign to make the
// thread or the process with clone(2), whose flags the filter reads. With EPERM no thread of Node would start.
func filter(on abi) program {
	var p program
	p.load(dataArch)
	p.when(bpfEqual, on.arch, func() {
		p.load(dataNumber)
		p.when(bpfAtLeast, x32Bit, func() { p.refuse(syscall.EPERM) })
		for _, nr := range []uint32{sysIOUringSetup, sysIOUringEnter, sysIOUringRegister, sysClone3} {
			p.when(bpfEqual, nr, func() { p.refuse(syscall.ENOSYS) })
		}
		for _, nr := range []uint32{on.unshare, on.clone} {
			p.when(bpfEqual, nr, func() {
				p.argument(0)
				p.when(bpfHasBits, syscall.CLONE_NEWUSER, func() { p.refuse(syscall.EPERM) })
				p.allow()
			})
		}
		for _, nr := range []uint32{on.socket, on.socketpair} {
			p.when(bpfEqual, nr, func() {
				p.argument(0)
				for _, family := range []uint32{familyUnix, familyIPv4, familyIPv6} {
					p.when(bpfEqual, family, p.allow)
				}
				p.when(bpfEqual, familyNetlink, func() {
					p.argument(2)
					p.when(bpfEqual, netlinkRoute, p.allow)
				})
				p.refuse(filterAnswer)
			})
		}
		p.allow()
	})
	// A call of another ABI, such as the 32-bit one: its numbers have another meaning.
	p.refuse(syscall.EPERM)
	return p
}

const (
	prSetNoNewPrivs = 38
	setModeFilter   = 1
	flagEachThread  = 1 // SECCOMP_FILTER_FLAG_TSYNC
)

// Install sets no_new_privs and puts the filter on each thread of this process. Each process that it starts, and the
// program that it becomes, has both, and none can take them off. On an error the caller must start nothing.
func Install() error {
	f := filter(native)
	prog := syscall.SockFprog{Len: uint16(len(f)), Filter: &f[0]}
	// The two calls are for one thread. The kernel then gives the filter, and its no_new_privs, to the others.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if _, _, errno := syscall.RawSyscall6(syscall.SYS_PRCTL, prSetNoNewPrivs, 1, 0, 0, 0, 0); errno != 0 {
		return fmt.Errorf("no_new_privs: %w", errno)
	}
	thread, _, errno := syscall.Syscall(sysSeccomp, setModeFilter, flagEachThread, uintptr(unsafe.Pointer(&prog)))
	runtime.KeepAlive(f)
	if errno != 0 {
		return fmt.Errorf("the seccomp filter: %w", errno)
	}
	if thread != 0 {
		// The call has no error then: it answers with the thread that could not take the filter.
		return fmt.Errorf("the seccomp filter: the thread %d cannot take it", thread)
	}
	// A kernel of another kind, such as one in user space, could take a filter and not apply it.
	if c := judgeAnswer(socket(familyUnlisted)); c.Result != Refused {
		return fmt.Errorf("the seccomp filter is not in force: %s", c.Why)
	}
	return nil
}
