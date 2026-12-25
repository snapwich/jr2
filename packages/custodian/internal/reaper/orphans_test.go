package reaper

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// The test process stands for PID 1: a subreaper gets each orphan of its descendants as PID 1 does.
// The claims: each orphan is reaped, and each child that Start started gives its own exit status to
// Wait, never to the reaper of orphans, also when it ends at once (ADR-0084).
func TestOrphansAreReapedAndAStartedChildKeepsItsStatus(t *testing.T) {
	if err := SetSubreaper(); err != nil {
		t.Fatalf("subreaper: %v", err)
	}
	o := NewOrphans()
	stop := make(chan struct{})
	defer close(stop)
	go o.Run(stop)

	for i := range 200 {
		// The child leaves an orphan that ends soon, and ends at once with its own code.
		cmd := exec.Command("sh", "-c", "sleep 0.01 & exit 7")
		if err := o.Start(cmd); err != nil {
			t.Fatalf("start: %v", err)
		}
		state, err := o.Wait(cmd.Process)
		if err != nil {
			t.Fatalf("run %d: os/exec lost the status of its own child: %v", i, err)
		}
		if state.ExitCode() != 7 {
			t.Fatalf("run %d: exit %d, want 7", i, state.ExitCode())
		}
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		// Each orphan ends after 10 ms; then none is a child of this process any more.
		left := childrenOf("/proc", os.Getpid())
		if len(left) == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("orphans not reaped: %v", left)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// childrenOf is every process in proc whose parent is self, an exited one not yet reaped included.
func childrenOf(proc string, self int) []int {
	entries, err := os.ReadDir(proc)
	if err != nil {
		return nil
	}
	var out []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		if ppid, _, ok := stat(filepath.Join(proc, e.Name(), "stat")); ok && ppid == self {
			out = append(out, pid)
		}
	}
	return out
}
