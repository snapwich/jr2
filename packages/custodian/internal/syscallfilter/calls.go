package syscallfilter

// The calls that show whether the filter holds. The Trial of a query pod makes each one (ADR-0089).

import (
	"errors"
	"fmt"
	"io"
	"os/exec"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

// The names of the calls. packages/cli/src/converge/query-trial.ts has the same names.
const (
	// CallIPv4 is a TCP socket on IPv4, which must work: a pod where each call fails proves nothing.
	CallIPv4 = "ipv4"
	// CallVsock is socket(2) for AF_VSOCK.
	CallVsock = "vsock"
	// CallUnlisted is socket(2) for a family that no kernel has. It is refused only when the answer is the one of this
	// package's filter, so it shows on each architecture, and under each profile of a container runtime, that the filter
	// is there.
	CallUnlisted = "unlisted"
	// CallSocketcall32 and CallSocket32 ask for an AF_VSOCK socket with the two 32-bit calls, through `int 0x80`.
	CallSocketcall32 = "socketcall32"
	CallSocket32     = "socket32"
	// CallX32 asks for an AF_VSOCK socket with the x32 number of socket(2).
	CallX32 = "x32"
	// CallIOUring is io_uring_setup(2): a ring can make a socket with no call of socket(2).
	CallIOUring = "io_uring"
	// A new user namespace has three ways, and a filter can refuse one and permit another.
	CallUnshare = "unshare"
	CallClone   = "clone"
	CallClone3  = "clone3"
	// callNone is the control of these three: the same start of a process, with no namespace.
	callNone = "none"
)

// The results of a call.
const (
	// Refused: the call got an answer that a filter gives: EPERM, EACCES or ENOSYS. A kernel that does not have the call,
	// or that an admin set to refuse it, can give the same one, and that counts too: CallUnlisted shows that this
	// package's filter is there, and it refuses the call on each kernel.
	Refused = "refused"
	// Allowed: the call succeeded, or it passed each filter and the kernel refused it for another cause. That cause can go
	// with no change of the kernel, such as a module that loads later or a count that an admin raises.
	Allowed = "allowed"
	// Untried: the architecture does not have the call. It is no pass.
	Untried = "untried"
	// Unread: the program could not tell.
	Unread = "unread"
)

// Call is what one call got.
type Call struct {
	Call   string `json:"call"`
	Result string `json:"result"`
	Why    string `json:"why,omitempty"`
}

const (
	afVsock = 40
	// familyUnlisted is above each family of the kernel, which answers EAFNOSUPPORT for it.
	familyUnlisted = 255
)

// Calls makes each call. The ones for a user namespace are each in a process of their own: unshare(2) refuses a process
// with threads, which this one is, and a process that got a user namespace is refused the next one for a cause that is
// not the filter's. child is the program and the first arguments of that process: it gives the word after them to
// RunChild.
func Calls(child ...string) []Call {
	calls := []Call{
		judge(CallIPv4, socket(syscall.AF_INET)),
		judge(CallVsock, socket(afVsock)),
		judgeAnswer(socket(familyUnlisted)),
	}
	calls = append(calls, foreignCalls()...)
	calls = append(calls, judge(CallIOUring, ioUring()))
	for _, call := range []string{CallUnshare, CallClone, CallClone3} {
		// Without the control, an error of the start itself would pass for a refusal.
		if err := start(child, callNone); err != nil {
			why := fmt.Sprintf("the control, a process with no new namespace, did not start: %v", err)
			calls = append(calls, Call{call, Unread, why})
			continue
		}
		calls = append(calls, judge(call, start(child, call)))
	}
	return calls
}

// judgeAnswer reads the error of CallUnlisted.
func judgeAnswer(err error) Call {
	if errors.Is(err, filterAnswer) {
		return Call{Call: CallUnlisted, Result: Refused}
	}
	why := fmt.Sprintf("a socket of an unknown family got %q, which is not the answer of jr2's filter", fmt.Sprint(err))
	return Call{CallUnlisted, Allowed, why}
}

// judge reads the error of a call. A filter answers before the kernel reads the call, with EPERM or EACCES, or with
// ENOSYS where it cannot see the flags. Refused tells why the same answer of the kernel counts.
func judge(call string, err error) Call {
	var errno syscall.Errno
	switch {
	case err == nil:
		return Call{Call: call, Result: Allowed}
	case !errors.As(err, &errno):
		return Call{call, Unread, err.Error()}
	}
	switch errno {
	case syscall.EPERM, syscall.EACCES, syscall.ENOSYS:
		return Call{Call: call, Result: Refused}
	case syscall.EAFNOSUPPORT, syscall.ENODEV, syscall.ESOCKTNOSUPPORT, syscall.ENOSPC, syscall.EUSERS:
		return Call{call, Allowed, "each filter let the call pass, and the kernel refused it: " + errno.Error()}
	default:
		return Call{call, Unread, errno.Error()}
	}
}

func socket(family int) error {
	fd, err := syscall.Socket(family, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err == nil {
		_ = syscall.Close(fd)
	}
	return err
}

// ioUring asks for a ring with one entry. `struct io_uring_params` has 120 bytes.
func ioUring() error {
	params := new([15]uint64)
	fd, _, errno := syscall.Syscall(sysIOUringSetup, 1, uintptr(unsafe.Pointer(params)), 0)
	if errno != 0 {
		return errno
	}
	return syscall.Close(int(fd))
}

// start starts one short process that makes, or is made by, one call for a new user namespace. The runtime of Go makes
// the call in a child with one thread (`Unshareflags`) or as the start itself (`Cloneflags`). It uses clone3 only for
// other flags, so the process of CallClone3 makes that call itself.
func start(child []string, call string) error {
	in := callNone
	attr := &syscall.SysProcAttr{}
	switch call {
	case CallUnshare:
		attr.Unshareflags = syscall.CLONE_NEWUSER
	case CallClone:
		attr.Cloneflags = syscall.CLONE_NEWUSER
	case CallClone3:
		in = CallClone3
	}
	cmd := exec.Command(child[0], slices.Concat(child[1:], []string{in})...)
	cmd.SysProcAttr = attr
	out, err := cmd.Output()
	if err != nil {
		return err
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		return fmt.Errorf("the process of the call gave no result: %q", out)
	}
	if n != 0 {
		return syscall.Errno(n)
	}
	return nil
}

// RunChild is the process of one call for a user namespace: it writes the number of the call's error, or 0. It gives
// the exit code of the process.
func RunChild(call string, out io.Writer) int {
	var errno syscall.Errno
	switch call {
	case callNone:
	case CallClone3:
		errno = clone3UserNamespace()
	default:
		return 2
	}
	_, _ = fmt.Fprintln(out, int(errno))
	return 0
}

// cloneArgs is `struct clone_args` of its first version (64 bytes).
type cloneArgs struct {
	flags, pidfd, childTid, parentTid, exitSignal, stack, stackSize, tls uint64
}

// clone3UserNamespace makes a child in a new user namespace with clone3(2). The child is a copy of this process with
// one thread, and it ends at once, with no code of Go's runtime between the two calls.
func clone3UserNamespace() syscall.Errno {
	args := &cloneArgs{flags: syscall.CLONE_NEWUSER, exitSignal: uint64(syscall.SIGCHLD)}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	pid, _, errno := syscall.RawSyscall(sysClone3, uintptr(unsafe.Pointer(args)), unsafe.Sizeof(*args), 0)
	if errno != 0 {
		return errno
	}
	if pid == 0 {
		for {
			_, _, _ = syscall.RawSyscall(syscall.SYS_EXIT_GROUP, 0, 0, 0)
		}
	}
	_, _ = syscall.Wait4(int(pid), nil, 0, nil)
	return 0
}
