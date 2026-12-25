package reaper

import (
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"
)

// Orphans reaps the processes that become this process's children when their parents end: the
// work of PID 1 in a pod's first container, which the guest agent is (ADR-0084). It never takes
// the exit status of a child that this process started itself: each such child is started by
// Start, which holds the lock that each scan holds, and stays owned until Wait has its status. So
// a child that ends at once is owned before a scan can see it, and os/exec gets its status.
type Orphans struct {
	mu    sync.Mutex
	self  int
	proc  string
	owned map[int]bool
}

// NewOrphans is the reaper of orphans of this process. Run starts it.
func NewOrphans() *Orphans {
	return &Orphans{self: os.Getpid(), proc: "/proc", owned: map[int]bool{}}
}

// Start starts cmd, owned until Wait.
func (o *Orphans) Start(cmd *exec.Cmd) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	if err := cmd.Start(); err != nil {
		return err
	}
	o.owned[cmd.Process.Pid] = true
	return nil
}

// Wait takes the exit status of a process that Start started, and then owns it no more.
func (o *Orphans) Wait(p *os.Process) (*os.ProcessState, error) {
	state, err := p.Wait()
	o.mu.Lock()
	delete(o.owned, p.Pid)
	o.mu.Unlock()
	return state, err
}

// Run reaps at each SIGCHLD, and once a second in case a signal was merged with another, until
// stop is closed.
func (o *Orphans) Run(stop <-chan struct{}) {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGCHLD)
	defer signal.Stop(ch)
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		o.Reap()
		select {
		case <-stop:
			return
		case <-ch:
		case <-tick.C:
		}
	}
}

// Reap takes the exit status of each child that has ended and that Start did not start, and gives
// the pids it reaped.
func (o *Orphans) Reap() []int {
	o.mu.Lock()
	defer o.mu.Unlock()
	entries, err := os.ReadDir(o.proc)
	if err != nil {
		return nil
	}
	var reaped []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || o.owned[pid] {
			continue
		}
		state, ppid, _, ok := statFields(filepath.Join(o.proc, e.Name(), "stat"))
		if !ok || ppid != o.self || state != "Z" {
			continue
		}
		var ws syscall.WaitStatus
		for {
			got, err := syscall.Wait4(pid, &ws, syscall.WNOHANG, nil)
			if errors.Is(err, syscall.EINTR) {
				continue
			}
			if got == pid {
				reaped = append(reaped, pid)
			}
			break
		}
	}
	return reaped
}
