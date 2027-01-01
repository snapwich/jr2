package syscallfilter

import (
	"syscall"
	"testing"
)

// The tests of this file run the program of the filter with no kernel, so they show the program of each architecture on
// each machine, and no setting of the machine can stand in for a clause of the filter.

// call is what the kernel gives a filter to read (struct seccomp_data).
type call struct {
	number, arch uint32
	args         [6]uint64
}

// answer runs the program for one call, as the kernel does. It knows the instructions that the filter uses.
func (p program) answer(t *testing.T, c call) uint32 {
	t.Helper()
	var loaded uint32
	for at := 0; at < len(p); at++ {
		var yes bool
		switch in := p[at]; in.Code {
		case bpfLoad:
			loaded = c.word(t, in.K)
			continue
		case bpfReturn:
			return in.K
		case bpfEqual:
			yes = loaded == in.K
		case bpfAtLeast:
			yes = loaded >= in.K
		case bpfHasBits:
			yes = loaded&in.K != 0
		default:
			t.Fatalf("the instruction %d has the code %#x, which this test does not know", at, in.Code)
		}
		if yes {
			at += int(p[at].Jt)
		} else {
			at += int(p[at].Jf)
		}
	}
	t.Fatalf("the program ended with no answer for %+v", c)
	return 0
}

// word gives 4 bytes of the call at an offset, on a little-endian machine.
func (c call) word(t *testing.T, offset uint32) uint32 {
	t.Helper()
	switch {
	case offset == 0:
		return c.number
	case offset == 4:
		return c.arch
	case offset >= 16 && offset < 64 && offset%4 == 0:
		return uint32(c.args[(offset-16)/8] >> (8 * (offset % 8)))
	}
	t.Fatalf("a load at the offset %d", offset)
	return 0
}

// numbers are the ones of the kernel's tables (syscall_64.tbl of x86, and asm-generic/unistd.h for arm64), and of
// linux/audit.h. They are written here a second time, so that a wrong number in the filter fails.
type numbers struct{ arch, socket, socketpair, unshare, clone uint32 }

var kernelNumbers = map[string]struct {
	on abi
	is numbers
}{
	"amd64": {amd64, numbers{arch: 0xc000003e, socket: 41, socketpair: 53, unshare: 272, clone: 56}},
	"arm64": {arm64, numbers{arch: 0xc00000b7, socket: 198, socketpair: 199, unshare: 97, clone: 220}},
}

// want tells what ADR-0089 says of a call.
func (n numbers) want(c call) uint32 {
	refused := func(e syscall.Errno) uint32 { return 0x00050000 | uint32(e) }
	const allowed = 0x7fff0000
	first, third := uint32(c.args[0]), uint32(c.args[2])
	switch {
	case c.arch != n.arch, c.number >= 0x40000000:
		return refused(syscall.EPERM)
	case c.number >= 425 && c.number <= 427, c.number == 435:
		return refused(syscall.ENOSYS)
	case c.number == n.unshare, c.number == n.clone:
		if first&0x10000000 != 0 {
			return refused(syscall.EPERM)
		}
	case c.number == n.socket, c.number == n.socketpair:
		if first != 1 && first != 2 && first != 10 && (first != 16 || third != 0) {
			return refused(syscall.EACCES)
		}
	}
	return allowed
}

func TestTheProgramOfEachArchitectureAnswersEachCall(t *testing.T) {
	arches := []uint32{0xc000003e, 0xc00000b7, 0x40000003 /* i386 */, 0x40000028 /* arm */, 0, 0xffffffff}
	calls := make([]uint32, 0, 1801)
	calls = append(calls, 0xffffffff)
	for nr := range uint32(600) {
		calls = append(calls, nr, nr|0x40000000, nr|0x80000000)
	}
	// Each family, and each flag alone and with the one of a user namespace, also with bits in the high half.
	firsts := make([]uint64, 0, 728)
	for family := range uint64(300) {
		firsts = append(firsts, family, family|1<<32)
	}
	for bit := range 64 {
		firsts = append(firsts, 1<<bit, 1<<bit|0x10000000)
	}
	thirds := []uint64{0, 1, 4, 16, 1 << 32, 4 << 32, 0xffffffff}

	for name, one := range kernelNumbers {
		t.Run(name, func(t *testing.T) {
			p := filter(one.on)
			wrong := 0
			try := func(c call) {
				if got, want := p.answer(t, c), one.is.want(c); got != want {
					if wrong++; wrong <= 10 {
						t.Errorf("%+v: got %#x, want %#x", c, got, want)
					}
				}
			}
			for _, arch := range arches {
				for _, nr := range calls {
					try(call{number: nr, arch: arch})
				}
			}
			for _, nr := range []uint32{one.is.socket, one.is.socketpair, one.is.unshare, one.is.clone} {
				for _, first := range firsts {
					for _, third := range thirds {
						try(call{nr, one.is.arch, [6]uint64{first, 7, third}})
					}
				}
			}
			if wrong > 10 {
				t.Errorf("%d calls in all got a wrong answer", wrong)
			}
		})
	}
}

// The program that runs here is the one of this architecture.
func TestTheNativeNumbersAreTheOnesOfThisArchitecture(t *testing.T) {
	want := [4]uint32{syscall.SYS_SOCKET, syscall.SYS_SOCKETPAIR, syscall.SYS_UNSHARE, syscall.SYS_CLONE}
	if got := [4]uint32{native.socket, native.socketpair, native.unshare, native.clone}; got != want {
		t.Errorf("got %v, want %v", got, want)
	}
}
