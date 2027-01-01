package syscallfilter

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"unsafe"
)

// The env and the words by which the test binary is a process of a test.
const (
	// partsVar names the calls that a filter of the test refuses in the process, before it makes each call.
	partsVar = "JR2_TEST_FILTER"
	// ownVar makes the process put the filter of this package on itself, and then try what the filter tells apart.
	ownVar    = "JR2_TEST_OWN_FILTER"
	childWord = "child"
)

func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == childWord {
		os.Exit(RunChild(os.Args[2], os.Stdout))
	}
	if refused, ok := os.LookupEnv(partsVar); ok {
		_ = os.Unsetenv(partsVar)
		if err := put(refuseAlone(strings.Split(refused, ","))); err != nil {
			panic(err)
		}
		_ = json.NewEncoder(os.Stdout).Encode(Calls("/proc/self/exe", childWord))
		os.Exit(0)
	}
	if _, ok := os.LookupEnv(ownVar); ok {
		_ = json.NewEncoder(os.Stdout).Encode(underOwnFilter())
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// put puts a filter of the test on each thread of this process.
func put(f program) error {
	prog := syscall.SockFprog{Len: uint16(len(f)), Filter: &f[0]}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if _, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, prSetNoNewPrivs, 1, 0); errno != 0 {
		return errno
	}
	if _, _, errno := syscall.Syscall(sysSeccomp, setModeFilter, flagEachThread, uintptr(unsafe.Pointer(&prog))); errno != 0 {
		return errno
	}
	return nil
}

// refuseAlone refuses the named calls and no other one, as the profile of a container runtime could.
func refuseAlone(names []string) program {
	var p program
	refuse := func(call string, answer syscall.Errno, body func(refuse func())) {
		if slices.Contains(names, call) {
			body(func() { p.refuse(answer) })
		}
	}
	number := func(nr uint32, body func()) {
		p.load(dataNumber)
		p.when(bpfEqual, nr, body)
	}
	p.load(dataArch)
	p.when(bpfEqual, native.arch, func() {
		for call, family := range map[string]uint32{CallVsock: afVsock, CallUnlisted: familyUnlisted} {
			refuse(call, filterAnswer, func(refuse func()) {
				number(syscall.SYS_SOCKET, func() { p.argument(0); p.when(bpfEqual, family, refuse) })
			})
		}
		for call, nr := range map[string]uint32{CallUnshare: syscall.SYS_UNSHARE, CallClone: syscall.SYS_CLONE} {
			refuse(call, syscall.EPERM, func(refuse func()) {
				number(nr, func() { p.argument(0); p.when(bpfHasBits, syscall.CLONE_NEWUSER, refuse) })
			})
		}
		refuse(CallX32, syscall.EPERM, func(refuse func()) { number(x32Bit+syscall.SYS_SOCKET, refuse) })
		refuse(CallIOUring, syscall.ENOSYS, func(refuse func()) { number(sysIOUringSetup, refuse) })
		refuse(CallClone3, syscall.ENOSYS, func(refuse func()) { number(sysClone3, refuse) })
		p.allow()
	})
	p.load(dataNumber)
	refuse(CallSocketcall32, syscall.EPERM, func(refuse func()) { p.when(bpfEqual, 102, refuse) })
	refuse(CallSocket32, syscall.EPERM, func(refuse func()) { p.when(bpfEqual, 359, refuse) })
	p.allow()
	return p
}

// output runs the test binary with one more variable, and reads what it prints.
func output(t *testing.T, variable string, into any) {
	t.Helper()
	cmd := exec.Command("/proc/self/exe")
	cmd.Env = append(os.Environ(), variable)
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(out, into); err != nil {
		t.Fatalf("%s: %v", out, err)
	}
}

func callsUnder(t *testing.T, refused ...string) map[string]string {
	t.Helper()
	var calls []Call
	output(t, partsVar+"="+strings.Join(refused, ","), &calls)
	got := map[string]string{}
	for _, c := range calls {
		got[c.Call] = c.Result
	}
	return got
}

// eachRefused gives the calls that the filter must refuse and that this architecture has.
func eachRefused() []string {
	calls := []string{CallVsock, CallUnlisted, CallIOUring, CallUnshare, CallClone, CallClone3}
	if runtime.GOARCH == "amd64" {
		calls = append(calls, CallSocketcall32, CallSocket32, CallX32)
	}
	return calls
}

// A profile that refuses one way and permits another one does not hold, and the calls show which one.
func TestEachCallTellsItsOwnRefusal(t *testing.T) {
	each := eachRefused()
	free := callsUnder(t)
	if len(free) != 10 || free[CallIPv4] != Allowed {
		t.Fatalf("the calls with no filter: %v", free)
	}
	var here []string
	for _, call := range each {
		if free[call] == Allowed {
			here = append(here, call)
		} else {
			t.Logf("this machine refuses %s with no filter, so the test cannot tell its refusal (%s)", call, free[call])
		}
	}
	if !slices.Contains(here, CallUnlisted) {
		t.Fatalf("a machine with no filter gave the answer of jr2's filter: %v", free)
	}
	for _, one := range here {
		got := callsUnder(t, slices.DeleteFunc(slices.Clone(each), func(c string) bool { return c == one })...)
		for _, call := range each {
			if want := map[bool]string{true: Allowed, false: Refused}[call == one]; got[call] != want {
				t.Errorf("a filter that permits %s alone: %s is %s, want %s", one, call, got[call], want)
			}
		}
	}
}

func TestJudge(t *testing.T) {
	for _, tc := range []struct {
		err    error
		result string
	}{
		{nil, Allowed},
		{syscall.EPERM, Refused},
		{syscall.EACCES, Refused},
		{os.NewSyscallError("clone3", syscall.ENOSYS), Refused},
		// The kernel has no vsock now, or its count of user namespaces is 0: each filter let the call pass.
		{syscall.EAFNOSUPPORT, Allowed},
		{syscall.ENOSPC, Allowed},
		{syscall.EINVAL, Unread},
		{syscall.EMFILE, Unread},
		{exec.ErrNotFound, Unread},
	} {
		got := judge("x", tc.err)
		if got.Result != tc.result {
			t.Errorf("%v: %s, want %s", tc.err, got.Result, tc.result)
		}
		if (got.Why == "") != (tc.err == nil || tc.result == Refused) {
			t.Errorf("%v: the cause is %q", tc.err, got.Why)
		}
	}
	// The answer of a container runtime's profile is not the one of jr2's filter.
	for err, want := range map[error]string{syscall.EACCES: Refused, syscall.EPERM: Allowed, syscall.EAFNOSUPPORT: Allowed} {
		if got := judgeAnswer(err); got.Result != want {
			t.Errorf("a socket of an unknown family with %v: %s, want %s", err, got.Result, want)
		}
	}
}

// ownFilter is what a process got under the filter of this package.
type ownFilter struct {
	Calls   []Call
	Raw     map[string]int
	Threads []int
}

func underOwnFilter() ownFilter {
	const threads = 8
	ready, installed := make(chan struct{}), make(chan struct{})
	answers := make(chan int)
	for range threads {
		go func() {
			runtime.LockOSThread()
			ready <- struct{}{}
			<-installed
			_, _, errno := syscall.RawSyscall(syscall.SYS_SOCKET, afVsock, syscall.SOCK_STREAM, 0)
			answers <- int(errno)
		}()
	}
	for range threads {
		<-ready
	}
	if err := Install(); err != nil {
		panic(err)
	}
	close(installed)
	got := ownFilter{Raw: map[string]int{}}
	for range threads {
		got.Threads = append(got.Threads, <-answers)
	}
	for name, call := range rawCalls {
		fd, _, errno := syscall.RawSyscall6(call.nr, call.args[0], call.args[1], call.args[2], call.args[3], 0, 0)
		if errno == 0 && call.nr == syscall.SYS_SOCKET {
			_ = syscall.Close(int(fd))
		}
		got.Raw[name] = int(errno)
	}
	got.Calls = Calls("/proc/self/exe", childWord)
	return got
}

var pair [2]int32

type rawCall struct {
	nr   uintptr
	args [4]uintptr
	want syscall.Errno
}

func socketOf(family, kind, protocol uintptr, want syscall.Errno) rawCall {
	return rawCall{syscall.SYS_SOCKET, [4]uintptr{family, kind, protocol}, want}
}

func pairOf(family uintptr, want syscall.Errno) rawCall {
	return rawCall{syscall.SYS_SOCKETPAIR, [4]uintptr{family, syscall.SOCK_STREAM, 0, uintptr(unsafe.Pointer(&pair))}, want}
}

var rawCalls = map[string]rawCall{
	"unix":                       socketOf(syscall.AF_UNIX, syscall.SOCK_STREAM, 0, 0),
	"ipv4 udp":                   socketOf(syscall.AF_INET, syscall.SOCK_DGRAM, 0, 0),
	"ipv6":                       socketOf(syscall.AF_INET6, syscall.SOCK_STREAM, 0, 0),
	"netlink route":              socketOf(syscall.AF_NETLINK, syscall.SOCK_RAW, syscall.NETLINK_ROUTE, 0),
	"netlink sock_diag":          socketOf(syscall.AF_NETLINK, syscall.SOCK_RAW, 4, filterAnswer),
	"netlink netfilter":          socketOf(syscall.AF_NETLINK, syscall.SOCK_RAW, syscall.NETLINK_NETFILTER, filterAnswer),
	"packet":                     socketOf(syscall.AF_PACKET, syscall.SOCK_RAW, 0, filterAnswer),
	"alg":                        socketOf(38, syscall.SOCK_SEQPACKET, 0, filterAnswer),
	"vsock datagram":             socketOf(afVsock, syscall.SOCK_DGRAM, 0, filterAnswer),
	"vsock, with high bits":      socketOf(afVsock|1<<32, syscall.SOCK_STREAM, 0, filterAnswer),
	"pair of unix":               pairOf(syscall.AF_UNIX, 0),
	"pair of vsock":              pairOf(afVsock, filterAnswer),
	"io_uring_enter":             {sysIOUringEnter, [4]uintptr{}, syscall.ENOSYS},
	"io_uring_register":          {sysIOUringRegister, [4]uintptr{}, syscall.ENOSYS},
	"unshare, with another flag": {syscall.SYS_UNSHARE, [4]uintptr{syscall.CLONE_NEWUSER | syscall.CLONE_NEWNET}, syscall.EPERM},
	"unshare of nothing":         {syscall.SYS_UNSHARE, [4]uintptr{}, 0},
}

func TestTheFilterHoldsOnEachThreadAndPermitsNoMoreThanItsList(t *testing.T) {
	var got ownFilter
	output(t, ownVar+"=1", &got)
	for i, errno := range got.Threads {
		if syscall.Errno(errno) != filterAnswer {
			t.Errorf("the thread %d, which was there before the filter, got %v for a vsock socket", i, syscall.Errno(errno))
		}
	}
	for name, call := range rawCalls {
		if errno := syscall.Errno(got.Raw[name]); errno != call.want {
			t.Errorf("%s: got %v (%d), want %v", name, errno, errno, call.want)
		}
	}
	has := eachRefused()
	for _, c := range got.Calls {
		want := Refused
		if c.Call == CallIPv4 {
			want = Allowed
		} else if !slices.Contains(has, c.Call) {
			want = Untried
		}
		if c.Result != want {
			t.Errorf("%s: %s (%s), want %s", c.Call, c.Result, c.Why, want)
		}
	}
	if len(got.Calls) != 10 {
		t.Errorf("the calls: %+v", got.Calls)
	}
}

func TestTheCallsRefuseAnUnknownWord(t *testing.T) {
	if code := RunChild("x", os.Stderr); code != 2 {
		t.Errorf("exit %d", code)
	}
	if err := start([]string{"/nowhere"}, callNone); err == nil || errors.Is(err, syscall.EPERM) {
		t.Errorf("a program that is not there: %v", err)
	}
}
