package memguard

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The memory guard (ADR-0061, layer 4): the decision against a scripted cgroup and a clock of the
// test; the reader against folders shaped like the cgroupfs (v2 and v1); the kill of real child
// processes, with the guest agent spared; and the clear of a shm folder. No cgroup limit of the
// kernel is set here: the kernel's own kill is not tested by these tests.

const (
	mi = uint64(1) << 20
	gi = uint64(1) << 30
)

// script is a cgroup whose reads come from lists, in order (the last value repeats). -1 is a
// read that fails.
type script struct {
	limit   int64
	usage   []int64
	oomKill []int64
	oom     []int64
	u, k, o int
}

func next(list []int64, i *int) int64 {
	if len(list) == 0 {
		return -1
	}
	v := list[min(*i, len(list)-1)]
	*i++
	return v
}

func (s *script) Limit() (uint64, bool) { return uint64(s.limit), s.limit > 0 }
func (s *script) Usage() (uint64, bool) {
	v := next(s.usage, &s.u)
	return uint64(v), v >= 0
}
func (s *script) Events() Events {
	return Events{OomKill: next(s.oomKill, &s.k), Oom: next(s.oom, &s.o)}
}

type rec struct {
	effects []string
	kills   []Kill
	at      time.Time
	agents  []int
	// spared are the spared pids; killed each list that Kill got; sleeps how many times it slept.
	spared []int
	killed [][]int
	sleeps int
	// reaped is whether a kill ends each process of agents at once.
	reaped bool
}

func rig(s *script) (*Guard, *rec) {
	r := &rec{at: time.Unix(1000, 0), agents: []int{42}}
	g := New(s, Effects{
		Agents: func() []int { return r.agents },
		Spared: func() []int { return r.spared },
		Sleep: func(d time.Duration) {
			r.sleeps++
			r.at = r.at.Add(d)
		},
		Kill: func(p []int) int {
			r.effects = append(r.effects, "kill")
			r.killed = append(r.killed, p)
			if r.reaped {
				r.agents = nil
			}
			return len(p)
		},
		ClearShm: func() { r.effects = append(r.effects, "clear-shm") },
		Report: func(k Kill) <-chan struct{} {
			r.effects = append(r.effects, "report")
			k.At = time.Time{}
			r.kills = append(r.kills, k)
			return nil
		},
		Log: func(line string) { r.effects = append(r.effects, "log: "+line) },
	}, func() time.Time { return r.at })
	return g, r
}

func (r *rec) step(d time.Duration) { r.at = r.at.Add(d) }

func TestBelowTheThresholdNothing(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(17 * gi / 10)}})
	g.Check()
	if len(r.effects) != 0 {
		t.Fatalf("effects: %v", r.effects)
	}
}

func TestNearTheLimitReportsThenKillsChecksAgainClearsShm(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(19 * gi / 10), int64(200 * mi)}})
	g.Check()
	want := []string{"report", "kill", "clear-shm"}
	if !reflect.DeepEqual(r.effects[:3], want) {
		t.Fatalf("effects %v, want %v first: the report goes before the kill, so the Harness reads it before the exits", r.effects, want)
	}
	if !strings.HasPrefix(r.effects[3], "log: jr2.guest action=memory-kill peak=1.9Gi limit=2Gi killed=agents msg=\"killed: memory limit: ") {
		t.Fatalf("log: %q", r.effects[3])
	}
	if !reflect.DeepEqual(r.kills, []Kill{{Peak: 19 * gi / 10, Limit: 2 * gi}}) {
		t.Fatalf("kills: %+v", r.kills)
	}
}

func TestStillNearTheLimitAfterTheKillIsKilledAgain(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(19 * gi / 10)}})
	g.Check()
	if !reflect.DeepEqual(r.effects[:4], []string{"report", "kill", "kill", "clear-shm"}) {
		t.Fatalf("effects: %v", r.effects)
	}
}

func TestNothingOfTheAgentsToKillClearsShmAndReportsNothing(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(19 * gi / 10)}})
	r.agents = nil
	g.Check()
	if !reflect.DeepEqual(r.effects, []string{"clear-shm"}) {
		t.Fatalf("effects: %v", r.effects)
	}
}

// The guard spares the own process of a guest harness (ADR-0086), unless the usage stays near the
// limit after each other process is gone: then the guest harness holds the memory, and the kernel
// would end the whole container next (ADR-0061).
func TestASparedProcessIsKilledWhenTheUsageStaysNearTheLimitAfterTheOthersAreGone(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(19 * gi / 10)}})
	r.spared, r.reaped = []int{7}, true
	g.Check()
	if !reflect.DeepEqual(r.effects[:5], []string{"report", "kill", "kill", "clear-shm", "kill"}) {
		t.Fatalf("effects: %v", r.effects)
	}
	if !reflect.DeepEqual(r.killed[0], []int{42}) || !reflect.DeepEqual(r.killed[2], []int{7}) {
		t.Fatalf("killed %v: the others first, the guest harness last", r.killed)
	}
	if !strings.Contains(r.effects[5], " killed=agents,guest-harness msg=\"killed: memory limit: killed the Agent's processes and its guest harness") {
		t.Fatalf("log: %q", r.effects[5])
	}
	if r.sleeps != 0 {
		t.Fatalf("slept %d times: each other process was gone, so there was nothing to wait for", r.sleeps)
	}
}

// A read right after the kill can still count the memory of a process that has not ended: the
// guard waits for the usage to fall, and spares the guest harness when it does.
func TestASparedProcessLivesWhenTheUsageFallsDuringTheWait(t *testing.T) {
	near := int64(19 * gi / 10)
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{near, near, near, near, near, int64(200 * mi)}})
	r.spared = []int{7}
	g.Check()
	if !reflect.DeepEqual(r.effects[:4], []string{"report", "kill", "kill", "clear-shm"}) {
		t.Fatalf("effects: %v", r.effects)
	}
	if !strings.Contains(r.effects[4], "killed the Agent's processes and cleared") {
		t.Fatalf("log: %q", r.effects[4])
	}
	for _, p := range r.killed {
		if slices.Contains(p, 7) {
			t.Fatalf("killed %v: the guest harness was killed and the usage fell", r.killed)
		}
	}
	if r.sleeps != 3 {
		t.Fatalf("slept %d times, want 3: a poll each PollEvery until the usage fell", r.sleeps)
	}
}

// The wait is bounded: a killed process that does not end does not hold the guard past SpareWait.
func TestTheWaitForTheFreedMemoryIsBounded(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(19 * gi / 10)}})
	r.spared = []int{7}
	start := r.at
	g.Check()
	if last := r.killed[len(r.killed)-1]; !reflect.DeepEqual(last, []int{7}) {
		t.Fatalf("killed %v: the guest harness was not killed after the wait", r.killed)
	}
	if waited := r.at.Sub(start); waited < SpareWait || waited > SpareWait+PollEvery {
		t.Fatalf("waited %v, want SpareWait (%v)", waited, SpareWait)
	}
}

// With no other process of the Agent, the guard clears shm and reads again. A guest harness that
// still holds the memory is reported and killed; one that does not is left, and nothing is said.
func TestAGuestHarnessAloneNearTheLimit(t *testing.T) {
	near := int64(19 * gi / 10)
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{near}})
	r.agents, r.spared = nil, []int{7}
	g.Check()
	if !reflect.DeepEqual(r.effects[:3], []string{"clear-shm", "report", "kill"}) ||
		!reflect.DeepEqual(r.killed, [][]int{{7}}) {
		t.Fatalf("effects %v, killed %v", r.effects, r.killed)
	}
	if len(r.kills) != 1 || r.kills[0].Peak != uint64(near) {
		t.Fatalf("kills: %+v", r.kills)
	}
	g2, r2 := rig(&script{limit: int64(2 * gi), usage: []int64{near, int64(200 * mi)}})
	r2.agents, r2.spared = nil, []int{7}
	g2.Check()
	if !reflect.DeepEqual(r2.effects, []string{"clear-shm"}) {
		t.Fatalf("effects: %v: the clear of shm freed the memory", r2.effects)
	}
}

func TestOffWithNoLimitOrNoUsage(t *testing.T) {
	g, r := rig(&script{limit: 0, usage: []int64{int64(19 * gi / 10)}})
	if g.Check() {
		t.Fatal("Check says a limit was read, and there is none")
	}
	g2, r2 := rig(&script{limit: int64(2 * gi), usage: []int64{-1}})
	if !g2.Check() {
		t.Fatal("a limit was read")
	}
	if len(r.effects)+len(r2.effects) != 0 {
		t.Fatalf("effects: %v %v", r.effects, r2.effects)
	}
}

// A guard that waits for its report to be on the wire, a short time and no more.
func TestTheGuardWaitsForItsReportABoundedTime(t *testing.T) {
	s := &script{limit: int64(2 * gi), usage: []int64{int64(19 * gi / 10), 0}}
	never := make(chan struct{})
	killed := false
	g := New(s, Effects{
		Agents:   func() []int { return []int{42} },
		Kill:     func(p []int) int { killed = true; return 1 },
		ClearShm: func() {},
		Report:   func(Kill) <-chan struct{} { return never },
		Log:      func(string) {},
	}, nil)
	start := time.Now()
	g.Check()
	if !killed {
		t.Fatal("a report that is not taken holds the kill")
	}
	if d := time.Since(start); d < ReportWait || d > ReportWait+time.Second {
		t.Fatalf("waited %s, want about %s", d, ReportWait)
	}
}

func TestAKernelKillThatTheGuardMissedIsReportedOnceWithItsCount(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(100 * mi)}, oomKill: []int64{0, 1}})
	g.Check() // the base
	r.step(15 * time.Millisecond)
	g.Check() // the rise, held for a kill of the guard
	if len(r.kills) != 0 {
		t.Fatal("a rise waits Fold for a kill of the guard")
	}
	r.step(Fold)
	g.Check()
	if !reflect.DeepEqual(r.kills, []Kill{{Limit: 2 * gi, Processes: 1}}) {
		t.Fatalf("kills: %+v", r.kills)
	}
	for _, e := range r.effects {
		if e == "kill" {
			t.Fatal("the guard killed nothing: the kernel did")
		}
	}
	if line := r.effects[len(r.effects)-2]; !strings.HasPrefix(line, "log: jr2.guest action=kernel-kill processes=1 cause=") ||
		!strings.Contains(line, " limit=2Gi msg=\"the kernel killed one process of this container for memory") {
		t.Fatalf("log: %v", r.effects)
	}
	r.step(Fold)
	g.Check()
	if len(r.kills) != 1 {
		t.Fatal("one rise, one report")
	}
}

func TestTheFirstReadOfTheKernelsCountIsTheBase(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(100 * mi)}, oomKill: []int64{3}})
	g.Check()
	r.step(2 * Fold)
	g.Check()
	if len(r.kills) != 0 {
		t.Fatalf("kills: %+v", r.kills)
	}
}

func TestRisesAddUpAndAnUnreadCountKeepsWhatWasSeen(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(100 * mi)}, oomKill: []int64{0, 1, -1, 3}})
	for range 4 {
		g.Check()
		r.step(15 * time.Millisecond)
	}
	r.step(Fold)
	g.Check()
	if !reflect.DeepEqual(r.kills, []Kill{{Limit: 2 * gi, Processes: 3}}) {
		t.Fatalf("kills: %+v", r.kills)
	}
}

func TestAKernelKillNearAKillOfTheGuardIsTheSameSpike(t *testing.T) {
	// After: the guard fires at the second poll, the kernel's count rises on the third.
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(100 * mi), int64(19 * gi / 10), int64(100 * mi)}, oomKill: []int64{0, 0, 1}})
	for range 3 {
		g.Check()
		r.step(15 * time.Millisecond)
	}
	r.step(2 * Fold)
	g.Check()
	if len(r.kills) != 1 || r.kills[0].Peak == 0 {
		t.Fatalf("kills: %+v, want the guard's alone", r.kills)
	}
	// Before: the kernel's count rises, then the guard fires.
	g, r = rig(&script{limit: int64(2 * gi), usage: []int64{int64(100 * mi), int64(100 * mi), int64(19 * gi / 10), int64(100 * mi)}, oomKill: []int64{0, 1}})
	for range 3 {
		g.Check()
		r.step(15 * time.Millisecond)
	}
	r.step(2 * Fold)
	g.Check()
	if len(r.kills) != 1 || r.kills[0].Peak == 0 {
		t.Fatalf("kills: %+v, want the guard's alone", r.kills)
	}
}

func TestAKernelKillWellAfterAKillOfTheGuardIsAKillOfItsOwn(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(19 * gi / 10), int64(100 * mi)}, oomKill: []int64{0, 0, 1}})
	g.Check()
	r.step(2 * Fold)
	g.Check()
	r.step(2 * Fold)
	g.Check() // the rise
	r.step(Fold)
	g.Check()
	if len(r.kills) != 2 || r.kills[1].Processes != 1 {
		t.Fatalf("kills: %+v", r.kills)
	}
}

func TestAKernelCountThatGoesDownIsANewBase(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(100 * mi)}, oomKill: []int64{5, 0, 0}})
	for range 3 {
		g.Check()
		r.step(Fold)
	}
	if len(r.kills) != 0 {
		t.Fatalf("kills: %+v", r.kills)
	}
}

func TestTheCauseOfAKernelKill(t *testing.T) {
	for _, c := range []struct {
		oom   []int64
		cause string
	}{
		{[]int64{0, 1}, CauseLimit},
		{[]int64{0, 0}, CauseSandbox},
		{[]int64{-1}, ""},
		// The kernel counts oom before the kill it makes for it: a rise a poll before is the kill's.
		{[]int64{0, 1, 1}, CauseLimit},
	} {
		killsAt := []int64{0, 1}
		if len(c.oom) == 3 {
			killsAt = []int64{0, 0, 1}
		}
		g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(100 * mi)}, oomKill: killsAt, oom: c.oom})
		for range len(killsAt) {
			g.Check()
			r.step(15 * time.Millisecond)
		}
		r.step(Fold)
		g.Check()
		if len(r.kills) != 1 || r.kills[0].Cause != c.cause {
			t.Fatalf("oom %v: kills %+v, want cause %q", c.oom, r.kills, c.cause)
		}
	}
}

func TestAStalledGuardTakesTheBaseOfOomFromAnEarlierPoll(t *testing.T) {
	// No poll for 3.7 s, then oom 0 -> 2 and oom_kill 0 -> 1 in one read (measured in a Kata guest).
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(100 * mi)}, oomKill: []int64{0, 1}, oom: []int64{0, 2}})
	g.Check()
	r.step(3700 * time.Millisecond)
	g.Check()
	r.step(Fold)
	g.Check()
	if len(r.kills) != 1 || r.kills[0].Cause != CauseLimit {
		t.Fatalf("kills: %+v", r.kills)
	}
}

func TestARiseOfOomThatAKillOfTheGuardCoveredIsNotTheCauseOfALaterKernelKill(t *testing.T) {
	// The guard fires with oom 1; a kernel kill well after, with no new oom, is the Sandbox's.
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(19 * gi / 10), int64(100 * mi)}, oomKill: []int64{0, 0, 0, 1}, oom: []int64{1}})
	g.Check()
	for range 3 {
		r.step(2 * Fold)
		g.Check()
	}
	r.step(Fold)
	g.Check()
	if len(r.kills) != 2 || r.kills[1].Cause != CauseSandbox {
		t.Fatalf("kills: %+v", r.kills)
	}
}

func TestCauseOf(t *testing.T) {
	for _, c := range []struct {
		kills, rise int64
		want        string
	}{{1, 0, CauseSandbox}, {1, 1, CauseLimit}, {2, 3, CauseLimit}, {2, 1, ""}, {1, -1, ""}} {
		if got := CauseOf(c.kills, c.rise); got != c.want {
			t.Fatalf("CauseOf(%d, %d) = %q, want %q", c.kills, c.rise, got, c.want)
		}
	}
}

func TestFormatBytes(t *testing.T) {
	for b, want := range map[uint64]string{2 * gi: "2Gi", 19 * gi / 10: "1.9Gi", 512 * mi: "512Mi", 100 * mi: "100Mi"} {
		if got := FormatBytes(b); got != want {
			t.Fatalf("FormatBytes(%d) = %q, want %q", b, got, want)
		}
	}
}

func write(t *testing.T, dir, name, text string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestTheReaderOfCgroupV2(t *testing.T) {
	root := t.TempDir()
	c := Cgroup{Root: root}
	if _, ok := c.Limit(); ok {
		t.Fatal("a folder with no files has no limit")
	}
	write(t, root, "memory.max", "max\n")
	if _, ok := c.Limit(); ok {
		t.Fatal("`max` is no limit")
	}
	write(t, root, "memory.max", "2147483648\n")
	write(t, root, "memory.current", "2000000000\n")
	write(t, root, "memory.stat", "anon 1000\nfile 99999999\nshmem 24\nshmem_thp 7\n")
	write(t, root, "memory.events", "low 0\nhigh 0\nmax 4\noom 2\noom_kill 1\noom_group_kill 0\n")
	write(t, root, "cgroup.procs", "1\n7\n12\n")
	if l, ok := c.Limit(); !ok || l != 2*gi {
		t.Fatalf("limit %d %v", l, ok)
	}
	if u, ok := c.Usage(); !ok || u != 1024 {
		t.Fatalf("usage %d %v: anon + shmem, never memory.current or file", u, ok)
	}
	if ev := c.Events(); ev != (Events{OomKill: 1, Oom: 2}) {
		t.Fatalf("events %+v", ev)
	}
	if p := c.Procs(); !reflect.DeepEqual(p, []int{1, 7, 12}) {
		t.Fatalf("procs %v", p)
	}
	// A line with no number is no count, not a count of 0.
	write(t, root, "memory.events", "oom\noom_kill \n")
	if ev := c.Events(); ev != (Events{OomKill: -1, Oom: -1}) {
		t.Fatalf("events %+v", ev)
	}
	write(t, root, "memory.stat", "anon x\nshmem 1\n")
	if _, ok := c.Usage(); ok {
		t.Fatal("a usage that is no number is no usage")
	}
}

func TestTheReaderOfCgroupV1(t *testing.T) {
	root := t.TempDir()
	mem := filepath.Join(root, "memory")
	write(t, mem, "memory.limit_in_bytes", "9223372036854771712\n")
	c := Cgroup{Root: root}
	if _, ok := c.Limit(); ok {
		t.Fatal("v1's near-max number is no limit")
	}
	write(t, mem, "memory.limit_in_bytes", "1073741824\n")
	write(t, mem, "memory.stat", "cache 5\nrss 100\nshmem 3\ntotal_rss 1000\ntotal_shmem 24\n")
	write(t, mem, "memory.oom_control", "oom_kill_disable 0\nunder_oom 0\noom_kill 3\n")
	write(t, mem, "cgroup.procs", "1\n9\n")
	if l, ok := c.Limit(); !ok || l != gi {
		t.Fatalf("limit %d %v", l, ok)
	}
	if u, ok := c.Usage(); !ok || u != 1024 {
		t.Fatalf("usage %d %v: total_rss + total_shmem", u, ok)
	}
	if ev := c.Events(); ev != (Events{OomKill: 3, Oom: -1}) {
		t.Fatalf("events %+v: v1 has no oom count, so no cause", ev)
	}
	if p := c.Procs(); !reflect.DeepEqual(p, []int{1, 9}) {
		t.Fatalf("procs %v", p)
	}
}

func TestAgentPidsSparesPID1AndTheGuestAgent(t *testing.T) {
	if got := AgentPids([]int{0, 1, 7, 12, 30}, 12); !reflect.DeepEqual(got, []int{7, 30}) {
		t.Fatalf("got %v", got)
	}
}

// The guard against a cgroup folder of the test that lists real processes: it kills the Agent's
// and spares the one that stands for the guest agent. The limit is the folder's, not the kernel's.
func TestTheGuardKillsRealProcessesAndSparesTheGuestAgent(t *testing.T) {
	root := t.TempDir()
	shm := t.TempDir()
	start := func() *exec.Cmd {
		cmd := exec.Command("sleep", "60")
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
		return cmd
	}
	agent1, agent2, spared := start(), start(), start()
	write(t, root, "memory.max", "1000\n")
	write(t, root, "memory.stat", "anon 950\nshmem 0\n")
	write(t, root, "cgroup.procs", strings.Join([]string{
		"1", strconv.Itoa(agent1.Process.Pid), strconv.Itoa(spared.Process.Pid), strconv.Itoa(agent2.Process.Pid),
	}, "\n")+"\n")
	write(t, shm, "seg", "x")
	var reported []Kill
	cg := Cgroup{Root: root}
	g := New(cg, Effects{
		Agents:   func() []int { return AgentPids(cg.Procs(), spared.Process.Pid) },
		Kill:     KillPids,
		ClearShm: func() { ClearDir(shm) },
		Report:   func(k Kill) <-chan struct{} { reported = append(reported, k); return nil },
		Log:      func(string) {},
	}, nil)
	g.Check()
	for _, cmd := range []*exec.Cmd{agent1, agent2} {
		err := cmd.Wait()
		ws, _ := cmd.ProcessState.Sys().(syscall.WaitStatus)
		if err == nil || !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
			t.Fatalf("pid %d: %v, want a SIGKILL", cmd.Process.Pid, err)
		}
	}
	if err := spared.Process.Signal(syscall.Signal(0)); err != nil {
		t.Fatalf("the spared process ended: %v", err)
	}
	if len(reported) != 1 || reported[0].Peak != 950 || reported[0].Limit != 1000 {
		t.Fatalf("reported %+v", reported)
	}
	if entries, _ := os.ReadDir(shm); len(entries) != 0 {
		t.Fatalf("shm holds %d entries after the kill", len(entries))
	}
}

func TestClearDirEmptiesTheFolderKeepsItAndDoesNotFollowALink(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	write(t, outside, "keep", "mine")
	write(t, dir, "a", "1")
	write(t, filepath.Join(dir, "sub", "deep"), "b", "2")
	if err := os.Symlink(outside, filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	ClearDir(dir)
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("entries %v, err %v", entries, err)
	}
	if _, err := os.Stat(filepath.Join(outside, "keep")); err != nil {
		t.Fatalf("the link was followed: %v", err)
	}
	ClearDir(filepath.Join(dir, "missing")) // no error, no panic
}
