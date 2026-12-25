package spawner

import (
	"os"
	"strconv"
	"sync"
	"syscall"
)

// sysCloseRange is close_range(2): one number on amd64 and arm64.
const sysCloseRange = 436

// closeRangeCloexec is CLOSE_RANGE_CLOEXEC: mark each fd of the range close-on-exec, close none.
const closeRangeCloexec = 1 << 2

var inheritedOnce sync.Once

// CloseOnExecInherited marks each fd above 2 of this process close-on-exec, once per process. An
// fd that the serving process opens is close-on-exec already, but one that it inherited from its
// parent (for the guest agent, the container runtime) is not, and os/exec passes such an fd to
// each child as it is. So a spawned program would hold an fd that no spawn named. ServeWith calls
// it before its first spawn; the guest agent calls it at its start, before it starts any program.
// It closes nothing: an fd that this process uses stays open here.
func CloseOnExecInherited() {
	inheritedOnce.Do(closeOnExecInherited)
}

func closeOnExecInherited() {
	_, _, errno := syscall.Syscall(sysCloseRange, 3, ^uintptr(0), closeRangeCloexec)
	if errno == 0 {
		return
	}
	// A kernel before 5.11 has no close_range, or no CLOSE_RANGE_CLOEXEC: each fd that /proc names.
	dir, err := os.Open("/proc/self/fd")
	if err != nil {
		return
	}
	defer func() { _ = dir.Close() }()
	names, _ := dir.Readdirnames(-1)
	for _, name := range names {
		if fd, err := strconv.Atoi(name); err == nil && fd > 2 {
			syscall.CloseOnExec(fd)
		}
	}
}
