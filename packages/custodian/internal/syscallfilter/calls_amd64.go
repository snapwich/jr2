package syscallfilter

import (
	"runtime"
	"runtime/debug"
	"syscall"
	"unsafe"
)

// foreignCalls asks for an AF_VSOCK socket with the calls of the two other ABIs of amd64.
func foreignCalls() []Call {
	return []Call{
		judge(CallSocketcall32, socketcall32()),
		judge(CallSocket32, closed(socket32())),
		judge(CallX32, x32()),
	}
}

// int80 makes a 32-bit system call from a 64-bit process, and gives its answer: a number, or an error below 0.
func int80(number, a, b, c uint32) int32

// call32 gives the answer of int80. A kernel can have its 32-bit calls off: the instruction then faults, and that is
// the refusal of a call that the kernel does not have.
func call32(int80 func(number, a, b, c uint32) int32, number, a, b, c uint32) (fd int32, err error) {
	defer debug.SetPanicOnFault(debug.SetPanicOnFault(true))
	defer func() {
		if recover() != nil {
			fd, err = -1, syscall.ENOSYS
		}
	}()
	if fd = int80(number, a, b, c); fd < 0 {
		return -1, syscall.Errno(-fd)
	}
	return fd, nil
}

func closed(fd int32, err error) error {
	if err == nil {
		_ = syscall.Close(int(fd))
	}
	return err
}

func socket32() (int32, error) {
	const socket = 359
	return call32(int80, socket, afVsock, syscall.SOCK_STREAM, 0)
}

// socketcall32 is socketcall(2), which takes the arguments of the socket behind a pointer. The pointer has 32 bits, so
// the arguments are in the low 2 GiB.
func socketcall32() error {
	const socketcall, sysSocket = 102, 1
	low, err := syscall.Mmap(-1, 0, syscall.Getpagesize(), syscall.PROT_READ|syscall.PROT_WRITE,
		syscall.MAP_PRIVATE|syscall.MAP_ANON|syscall.MAP_32BIT)
	if err != nil {
		return err
	}
	defer func() { _ = syscall.Munmap(low) }()
	args := (*[3]uint32)(unsafe.Pointer(&low[0]))
	*args = [3]uint32{afVsock, syscall.SOCK_STREAM, 0}
	fd, err := call32(int80, socketcall, sysSocket, uint32(uintptr(unsafe.Pointer(args))), 0)
	runtime.KeepAlive(low)
	return closed(fd, err)
}

func x32() error {
	fd, _, errno := syscall.RawSyscall(x32Bit+syscall.SYS_SOCKET, afVsock, syscall.SOCK_STREAM, 0)
	if errno != 0 {
		return errno
	}
	return syscall.Close(int(fd))
}
