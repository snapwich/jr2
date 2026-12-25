package memguard

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// The guard against a REAL cgroup limit of the kernel (ADR-0061). It skips unless
// JR2_MEMGUARD_REAL=1, and then it must run in a cgroup v2 of its own with a memory.max, for
// example a scope of the user's systemd:
//
//	go test -c -o /tmp/memguard.test ./internal/memguard
//	systemd-run --user --scope -p MemoryMax=256M -p MemorySwapMax=0 -p OOMPolicy=continue \
//	  env JR2_MEMGUARD_REAL=1 /tmp/memguard.test -test.run 'TestReal' -test.v
//
// OOMPolicy=continue: systemd's default stops the whole scope after a kernel kill in it, which would
// end the test of the kernel's kill (TestRealKernelKill) with no word.
//
// A hog child grows by 4 MiB every 2 ms. The guard, in the test process, reads the real
// memory.max and memory.stat, kills the hog before the kernel does, and spares the test process.

func TestRealCgroupLimit(t *testing.T) {
	if os.Getenv("JR2_MEMGUARD_HOG") == "1" {
		hog()
		return
	}
	if os.Getenv("JR2_MEMGUARD_REAL") != "1" {
		t.Skip("set JR2_MEMGUARD_REAL=1 and run in a cgroup with a memory.max (see the comment)")
	}
	raw, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		t.Fatal(err)
	}
	path := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(string(raw)), "0::"))
	cg := Cgroup{Root: filepath.Join("/sys/fs/cgroup", path)}
	limit, ok := cg.Limit()
	if !ok {
		t.Fatalf("no memory.max in %s: run the test in a cgroup with a limit", cg.Root)
	}
	before := cg.Events()
	var mu sync.Mutex
	var kills []Kill
	var added time.Duration
	g := New(cg, Effects{
		Agents: func() []int { return Alive(AgentPids(cg.Procs(), os.Getpid())) },
		Stop:   StopPids,
		Top: func(pids []int) []Process {
			// Stop is before Top: the added time is from the list to the kill, less the report.
			start := time.Now()
			top := Top("/proc", pids)
			added = time.Since(start)
			return top
		},
		Kill:     KillPids,
		ClearShm: func() {},
		Report: func(k Kill) <-chan struct{} {
			mu.Lock()
			kills = append(kills, k)
			mu.Unlock()
			return nil
		},
		Log: func(line string) { t.Log(line) },
	}, nil)
	stop := make(chan struct{})
	defer close(stop)
	go g.Run(stop)
	cmd := exec.Command(os.Args[0], "-test.run", "^TestRealCgroupLimit$")
	cmd.Env = append(os.Environ(), "JR2_MEMGUARD_HOG=1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()
	ws, _ := cmd.ProcessState.Sys().(syscall.WaitStatus)
	if !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
		t.Fatalf("the hog ended %v, want a SIGKILL", cmd.ProcessState)
	}
	time.Sleep(100 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(kills) == 0 || kills[0].Peak < uint64(float64(limit)*Threshold) || kills[0].Limit != limit {
		t.Fatalf("kills %+v, limit %d", kills, limit)
	}
	after := cg.Events()
	t.Logf("limit %s, peak %s, oom_kill %d -> %d, oom %d -> %d, top %v (read in %v)", FormatBytes(limit),
		FormatBytes(kills[0].Peak), before.OomKill, after.OomKill, before.Oom, after.Oom, kills[0].Top, added)
	if len(kills[0].Top) != 1 || kills[0].Top[0].Bytes < kills[0].Peak/2 {
		t.Fatalf("top %v: the hog, with most of the peak", kills[0].Top)
	}
	if after.OomKill != before.OomKill {
		t.Fatalf("the kernel killed first: oom_kill %d -> %d", before.OomKill, after.OomKill)
	}
}

// hogHeld keeps what hog makes, so that no collection frees it.
var hogHeld [][]byte

// hog grows by 4 MiB every 2 ms, each page written, until it is killed.
func hog() {
	for {
		b := make([]byte, 4<<20)
		for i := 0; i < len(b); i += 4096 {
			b[i] = 1
		}
		hogHeld = append(hogHeld, b)
		time.Sleep(2 * time.Millisecond)
	}
}

// blind is a real cgroup whose usage the guard never sees near the limit: the kernel then kills
// first, and the guard reads the kernel's count in the real memory.events.
type blind struct{ Cgroup }

func (blind) Usage() (uint64, bool) { return 0, true }

// TestRealKernelKill: the same scope as TestRealCgroupLimit. The guard reads usage as 0, so the
// kernel kills the hog at the limit; the guard reports one kernel kill of one process, at the limit.
// It needs a scope whose memory.oom.group is 0 and whose OOMPolicy is `continue`, or the kernel or
// systemd ends the test process too.
func TestRealKernelKill(t *testing.T) {
	if os.Getenv("JR2_MEMGUARD_HOG") == "1" {
		hog()
		return
	}
	if os.Getenv("JR2_MEMGUARD_REAL") != "1" {
		t.Skip("set JR2_MEMGUARD_REAL=1 and run in a cgroup with a memory.max (see TestRealCgroupLimit)")
	}
	raw, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		t.Fatal(err)
	}
	cg := Cgroup{Root: filepath.Join("/sys/fs/cgroup", strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(string(raw)), "0::")))}
	if group, _ := os.ReadFile(filepath.Join(cg.Root, "memory.oom.group")); strings.TrimSpace(string(group)) != "0" {
		t.Skipf("memory.oom.group is %q: a kernel kill would end the test too", strings.TrimSpace(string(group)))
	}
	var mu sync.Mutex
	var kills []Kill
	g := New(blind{cg}, Effects{
		Agents:   func() []int { return nil },
		Kill:     KillPids,
		ClearShm: func() {},
		Report: func(k Kill) <-chan struct{} {
			mu.Lock()
			kills = append(kills, k)
			mu.Unlock()
			return nil
		},
		Log: func(line string) { t.Log(line) },
	}, nil)
	stop := make(chan struct{})
	defer close(stop)
	go g.Run(stop)
	time.Sleep(50 * time.Millisecond) // the first read of the count is the base
	cmd := exec.Command(os.Args[0], "-test.run", "^TestRealKernelKill$")
	cmd.Env = append(os.Environ(), "JR2_MEMGUARD_HOG=1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()
	ws, _ := cmd.ProcessState.Sys().(syscall.WaitStatus)
	if !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
		t.Fatalf("the hog ended %v, want the kernel's SIGKILL", cmd.ProcessState)
	}
	time.Sleep(Fold + 200*time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(kills) != 1 || kills[0].Processes != 1 || kills[0].Peak != 0 || kills[0].Cause != CauseLimit {
		t.Fatalf("kills %+v, want one kernel kill of one process, at the limit", kills)
	}
}

// TestTheAddedTimeOfTheKillPath measures what the top processes add to a kill of the guard
// (ADR-0087): the SIGSTOP of each process and the read of their status in the real /proc, for 5
// processes and for MaxRead. It needs no cgroup, so it runs in the unit gate. It fails when the
// median time, SIGSTOP and read together, is more than 1 ms past ReadBudget, and logs the times:
//
//	go test ./internal/memguard -run TestTheAddedTimeOfTheKillPath -v
func TestTheAddedTimeOfTheKillPath(t *testing.T) {
	children := make([]int, 0, MaxRead)
	for range MaxRead {
		cmd := exec.Command("sleep", "60")
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
		children = append(children, cmd.Process.Pid)
	}
	for _, n := range []int{5, MaxRead} {
		pids := children[:n]
		times := make([]time.Duration, 0, 50)
		for range 50 {
			start := time.Now()
			StopPids(pids)
			top := Top("/proc", pids)
			times = append(times, time.Since(start))
			if len(top) == 0 || len(top) > MaxTop {
				t.Fatalf("%d processes: top %v", n, top)
			}
		}
		slices.Sort(times)
		median, worst := times[len(times)/2], times[len(times)-1]
		t.Logf("SIGSTOP and the read of %d processes: median %v, worst %v of 50", n, median, worst)
		if median > ReadBudget+time.Millisecond {
			t.Fatalf("%d processes: median %v, past the budget of %v", n, median, ReadBudget)
		}
	}
}
