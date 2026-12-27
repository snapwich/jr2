// Package memguard is the memory guard of the guest agent (ADR-0061, layer 4). The guest agent is
// the first process of the container of the Sandbox Image, and each process of the Agent is in the
// same cgroup. On the node's kernel the kubelet sets `memory.oom.group`, so a kernel kill at the
// container's limit ends the whole container. The guard gets there first: from the guest agent's
// start it reads anon + shmem from `memory.stat` against `memory.max` every 15 ms, and near the
// limit it kills every process of the cgroup except the guest agent, checks usage again, and
// clears `/dev/shm`. It does this with or without a `bash` call running, because a dev server that
// an earlier call left running is one of the Agent's processes too. It spares the own process of
// each guest harness (ADR-0086) unless the usage stays near the limit after the other processes
// are gone: then that process holds the memory, and the guard kills it too, before the kernel kills
// the whole container.
//
// Never `memory.current`: it counts reclaimable page cache, and a `cargo build` would read as near
// the limit with nothing to kill. The guard is best-effort: a fast spike, or memory that anon +
// shmem does not show (page tables), beats any poll, and the kernel's kill is the last backstop.
// So the same poll reads the kernel's own count of its memory kills in this cgroup (`oom_kill` in
// `memory.events`). A rise that no kill of the guard explains is a kernel kill that the guard
// missed and the guest agent lived through. It is reported as a kill of the guard is, with the
// count of processes, its cause where the guard can tell it (`oom` in the same file), and no peak.
//
// Where the files are cgroup v1, the guard reads the usage and the limit there. A Sandbox on
// the kernel of its node (the Level `node`, ADR-0089) shows them on a node whose kubelet runs on
// cgroup v1: jr2 does not refuse such a node. A Kata guest of jr2's handler shows cgroup v2. On
// cgroup v1 the guard reads `memory.stat` (rss + shmem) against `memory.limit_in_bytes`, and the kernel's count from
// `memory.oom_control`, which has no `oom` count, so a kernel kill there has no cause.
//
// The decision (Guard) takes its reads, its clock and its effects as seams. The process side
// (Cgroup, KillPids, ClearDir) is thin on purpose.
package memguard

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/logline"
)

// PollEvery is how often the guard reads the cgroup. The lab won 6/6 on amd64 at 10 ms (0.8% of a
// core) and only half at 50 ms (ADR-0061).
const PollEvery = 15 * time.Millisecond

// ProbeEvery is how often a guard with no limit to read looks for one again. With no limit there
// is nothing to guard (a host run), so it reads one file a second, not one every poll.
const ProbeEvery = time.Second

// Threshold is the fraction of the limit at which the guard fires. The lab's guard fired at 90–96%.
const Threshold = 0.9

// Fold is how near in time a kernel kill and a kill of the guard must be to count as one spike,
// and how long a kernel kill waits for a kill of the guard before it is reported alone (ADR-0061).
const Fold = time.Second

// MaxProcesses is the most processes that one report of a kernel kill names: the Harness's
// `MAX_KILLED_PROCESSES` (wire.ts).
const MaxProcesses = 999

// The causes of a kernel kill (ADR-0061): at the container's limit, or the Sandbox ran out.
const (
	CauseLimit   = "limit"
	CauseSandbox = "sandbox"
)

// Kill is one kill as the guard reports it. A kill of the guard has Peak (it killed every process
// of the Agent), Processes 0, and Top. A kernel kill that the guard missed has Processes, how many
// the kernel killed, Peak 0, Cause where the guard could tell it, and no Top: the kernel's count
// does not say which process (ADR-0061).
type Kill struct {
	Peak      uint64
	Limit     uint64
	Processes int
	Cause     string
	// Top is the processes of a kill of the guard that held the most memory, at most MaxTop of
	// them, largest first, read after their SIGSTOP and before their SIGKILL (procs.go, ADR-0087).
	// Empty when the guard could read none.
	Top []Process
	// At is when the guard reported the kill, by the monotonic clock: the report says how long it
	// waited before it was sent.
	At time.Time
}

// Events is the two counts of `memory.events`. A count of -1 could not be read.
type Events struct {
	OomKill int64
	Oom     int64
}

// Reader is the cgroup as the guard reads it.
type Reader interface {
	// Limit is the memory limit in bytes; false when there is none or it cannot be read.
	Limit() (uint64, bool)
	// Usage is anon + shmem in bytes; false when it cannot be read.
	Usage() (uint64, bool)
	// Events are the kernel's counts; -1 for each that cannot be read.
	Events() Events
}

// Effects are what the guard does.
type Effects struct {
	// Agents lists the Agent's processes now: each process of the cgroup but the guest agent and
	// each spared process.
	Agents func() []int
	// Spared lists the spared processes now: the own process of each guest harness (ADR-0086). The
	// guard kills them only when the usage stays near the limit after it killed each other process.
	// Nil: none.
	Spared func() []int
	// Stop sends SIGSTOP to each pid, before the guard reads them for Top: a stopped process does
	// not grow during the read. Nil: none is stopped.
	Stop func(pids []int)
	// Top names the processes of pids that hold the most memory (procs.go). Nil: a kill names none.
	Top func(pids []int) []Process
	// Kill sends SIGKILL to each pid, and gives how many it signalled.
	Kill func(pids []int) int
	// ClearShm empties /dev/shm.
	ClearShm func()
	// Report gives one kill to the Harness. It gives a channel that closes when the kill is on the
	// wire, or nil when no connection is live (the kill is kept). The guard waits on it a short
	// time before it kills (ReportWait), so the Harness reads the kill before the exits that it
	// makes: the running `bash` call then answers the guard's text.
	Report func(Kill) <-chan struct{}
	// Log is the guest agent's log: it gets each line whole, in the log form (package logline).
	Log func(string)
	// Sleep waits; nil is time.Sleep. A test gives a sleep that moves its own clock.
	Sleep func(time.Duration)
}

// ReportWait is how long the guard waits for its report to be on the wire before it kills. A send
// takes microseconds; a connection that does not take the report in this time does not hold the
// guard, and the kill goes on.
var ReportWait = 25 * time.Millisecond

// SpareWait is the longest time that the guard waits, after it killed the other processes, for
// their memory to be free, before it decides to kill a spared process. A read right after a kill
// can still count the memory of a process that has not ended yet: without the wait, that read
// would end a guest harness for nothing. The wait stops at the first read below the line, and
// when each killed process is gone. A spike that grows during the wait can beat it, and then the
// kernel kills: the last backstop, as for any spike that beats a poll.
var SpareWait = 300 * time.Millisecond

// Guard is the decision. Check is one poll; Run polls until stop.
type Guard struct {
	read Reader
	fx   Effects
	now  func() time.Time

	// limit is the last limit read, for a kernel kill's report; 0 before one was read.
	limit uint64
	// fired is when the guard last killed, and firedSet whether it ever did.
	fired    time.Time
	firedSet bool
	// kernelCount is the kernel's count when last read; -1 before the first read.
	kernelCount int64
	rise        *rise
	// oomReads are the reads of `oom` in the last 2 * Fold, oldest first.
	oomReads []oomRead
	// oomTaken is the `oom` count that the kills accounted for until now took; -1 for none. A rise
	// of `oom` up to it is one of those kills', and is not the cause of a later one.
	oomTaken int64

	// peak is the largest usage read, and peakLimit the last limit read: Peak reads them from
	// another goroutine (the sender of the frames, package guest).
	peak      atomic.Uint64
	peakLimit atomic.Uint64
}

// rise is a rise of the kernel's count not yet reported: how many processes, when it was seen, the
// `oom` count from before it (-1: none read), and the `oom` count of the last poll that saw the
// count rise (-1: that poll read none).
type rise struct {
	processes int64
	since     time.Time
	oomBase   int64
	oomSeen   int64
}

type oomRead struct {
	at  time.Time
	oom int64
}

// New is a guard over read, with fx. now is the clock (default time.Now, which carries Go's
// monotonic reading: a step of the wall clock does not join two spikes or split one).
func New(read Reader, fx Effects, now func() time.Time) *Guard {
	if now == nil {
		now = time.Now
	}
	return &Guard{read: read, fx: fx, now: now, kernelCount: -1, oomTaken: -1}
}

// Run polls until stop is closed: every PollEvery while a limit is read, every ProbeEvery while
// none is.
func (g *Guard) Run(stop <-chan struct{}) {
	for {
		wait := ProbeEvery
		if g.Check() {
			wait = PollEvery
		}
		select {
		case <-stop:
			return
		case <-time.After(wait):
		}
	}
}

// Check is one poll: read, and fire when usage is near the limit; then read the kernel's count.
// It says whether a limit was read.
func (g *Guard) Check() bool {
	now := g.now()
	on, firedNow := g.guard(now)
	g.countKernelKills(now, firedNow)
	return on
}

// Peak is the largest usage that the guard read since its start, and the last limit that it read;
// 0, 0 before it read a limit (ADR-0087). The peak never goes down: not after a kill, and not when
// the limit changes. It is the same usage that the guard guards (anon + shmem), so it leaves out
// the page cache, a User Container and a container that Docker started (ADR-0061).
func (g *Guard) Peak() (peak, limit uint64) {
	return g.peak.Load(), g.peakLimit.Load()
}

// usage reads the usage and keeps the running peak.
func (g *Guard) usage() (uint64, bool) {
	u, ok := g.read.Usage()
	// The guard's goroutine is the one writer.
	if ok && u > g.peak.Load() {
		g.peak.Store(u)
	}
	return u, ok
}

func (g *Guard) guard(now time.Time) (on, fired bool) {
	limit, ok := g.read.Limit()
	if !ok {
		return false, false
	}
	g.limit = limit
	g.peakLimit.Store(limit)
	peak, ok := g.usage()
	if !ok || float64(peak) < float64(limit)*Threshold {
		return true, false
	}
	pids := g.fx.Agents()
	if len(pids) == 0 {
		// No process of the Agent runs but the spared ones: the memory is shm left behind, the guest
		// agent's own, or a guest harness's own. Clear shm first. With nothing spared, or with the
		// usage below the line after the clear, say nothing: a log line every poll would bury the log.
		g.fx.ClearShm()
		if len(g.spared()) == 0 || !g.staysNear(limit) {
			return true, false
		}
	}
	// Stopped first, so that no process grows while the guard reads the top ones and waits for its
	// report; then killed. With no process of the Agent but the spared ones, the guard has decided
	// to kill those (above), and they are the processes of this kill.
	victims := pids
	if len(victims) == 0 {
		victims = g.spared()
	}
	if g.fx.Stop != nil {
		g.fx.Stop(victims)
	}
	var top []Process
	if g.fx.Top != nil {
		top = g.fx.Top(victims)
	}
	g.report(Kill{Peak: peak, Limit: limit, Top: top, At: now})
	what, killed := "the Agent's processes", "agents"
	if len(pids) > 0 {
		g.fx.Kill(pids)
		// Checked again: a process forked between the list and the kill escapes the first pass.
		if g.near(limit) {
			g.fx.Kill(g.fx.Agents())
		}
		// shm files outlive the processes that wrote them and stay charged to the cgroup (ADR-0060).
		g.fx.ClearShm()
	}
	// A spared guest harness holds the memory when the usage stays near the limit after each other
	// process is gone: the kernel would kill the whole container next. The Harness resumes the guest
	// harness once in the Turn (ADR-0061, layer 5).
	if spared := g.spared(); len(spared) > 0 && (len(pids) == 0 || g.staysNear(limit)) {
		g.fx.Kill(spared)
		what, killed = "the Agent's processes and its guest harness", "agents,guest-harness"
	}
	g.fx.Log(logline.Line("guest", "action", "memory-kill", "peak", FormatBytes(peak), "limit", FormatBytes(limit),
		"killed", killed, "msg", MemoryLimitKilled+": killed "+what+" and cleared /dev/shm (ADR-0061)"))
	g.fired, g.firedSet = now, true
	return true, true
}

// report gives kill to the Harness and waits, at most ReportWait, until it is on the wire. The
// report goes before the kill, so the Harness reads it before the exit of each process it ends.
func (g *Guard) report(kill Kill) {
	if done := g.fx.Report(kill); done != nil {
		select {
		case <-done:
		case <-time.After(ReportWait):
		}
	}
}

// near reads the usage and says whether it is at or above the line. A read that fails is not near.
func (g *Guard) near(limit uint64) bool {
	u, ok := g.usage()
	return ok && float64(u) >= float64(limit)*Threshold
}

func (g *Guard) spared() []int {
	if g.fx.Spared == nil {
		return nil
	}
	return g.fx.Spared()
}

// staysNear says whether the usage stays at or above the line after a kill of the other processes.
// It reads every PollEvery: below the line at a read is false; near it when no other process of the
// Agent is left, or when SpareWait has passed, is true.
func (g *Guard) staysNear(limit uint64) bool {
	sleep := g.fx.Sleep
	if sleep == nil {
		sleep = time.Sleep
	}
	start := g.now()
	for {
		if !g.near(limit) {
			return false
		}
		if len(g.fx.Agents()) == 0 || g.now().Sub(start) >= SpareWait {
			return true
		}
		sleep(PollEvery)
	}
}

// MemoryLimitKilled is the prefix of the text of a kill, as the Harness says it
// (`MEMORY_LIMIT_KILLED` in `kill-board.ts`).
const MemoryLimitKilled = "killed: memory limit"

// countKernelKills reads the kernel's count of its memory kills in this cgroup (ADR-0061). The
// first read is the base: a kill before the guard started is not reported. A rise waits Fold for a
// kill of the guard; a rise within Fold of one, before or after it, is that kill's, and is not
// reported again. Else it is reported alone.
func (g *Guard) countKernelKills(now time.Time, firedNow bool) {
	ev := g.read.Events()
	// The base of `oom` for a rise is a read of an earlier poll, by Fold where one is kept: the
	// kernel counts `oom` before the kill it makes for it, and a container at its limit can stall
	// this process, so the poll that sees the kill can also be the first to see its `oom`. Never
	// less than the count that the kills accounted for until now took.
	earlier := g.oomBefore(now.Add(-Fold))
	oomBase := earlier
	if g.oomTaken >= 0 && (oomBase < 0 || g.oomTaken > oomBase) {
		oomBase = g.oomTaken
	}
	seen := int64(-1)
	if ev.Oom >= 0 {
		seen = ev.Oom
		// A count that went down is a new cgroup's: nothing of it is taken.
		if g.oomTaken >= 0 && ev.Oom < g.oomTaken {
			g.oomTaken = -1
		}
		g.oomReads = append(g.oomReads, oomRead{at: now, oom: ev.Oom})
		// Keep the reads of the last 2 * Fold, and the newest read before them.
		for len(g.oomReads) > 2 && !g.oomReads[1].at.After(now.Add(-2*Fold)) {
			g.oomReads = g.oomReads[1:]
		}
	}
	if ev.OomKill >= 0 {
		// A count that went down is a new cgroup's: it is the new base.
		if g.kernelCount >= 0 && ev.OomKill > g.kernelCount {
			r := &rise{processes: ev.OomKill - g.kernelCount, since: now, oomBase: oomBase, oomSeen: seen}
			if g.rise != nil {
				r.processes += g.rise.processes
				r.since = g.rise.since
				r.oomBase = g.rise.oomBase
			}
			g.rise = r
		}
		g.kernelCount = ev.OomKill
	}
	// A kill of the guard at this poll: each `oom` read until now is its spike's.
	if firedNow {
		g.takeOom(g.lastOom())
	}
	r := g.rise
	if r == nil {
		return
	}
	if g.firedSet && absDuration(r.since.Sub(g.fired)) <= Fold {
		g.rise = nil
		g.takeOom(g.lastOom())
		return
	}
	if now.Sub(r.since) < Fold || g.limit == 0 {
		return
	}
	g.rise = nil
	// The count at the poll that saw the kill, not this poll's: an `oom` read since then can be the
	// next kill's, which the kernel has counted and not yet made.
	g.takeOom(r.oomSeen)
	processes := int(min(r.processes, MaxProcesses))
	oomNow := g.lastOom()
	oomRise := int64(-1)
	if r.oomBase >= 0 && oomNow >= 0 {
		oomRise = oomNow - r.oomBase
	}
	cause := CauseOf(r.processes, oomRise)
	why := "and it cannot tell whether at its limit (oom_kill in memory.events)"
	switch cause {
	case CauseLimit:
		why = "at its limit (oom rose with oom_kill in memory.events)"
	case CauseSandbox:
		why = "below its limit: the Sandbox ran out of memory (oom_kill rose in memory.events, oom did not)"
	}
	what := "one process"
	if processes != 1 {
		what = fmt.Sprintf("%d processes", processes)
	}
	named := cause
	if named == "" {
		named = "unknown"
	}
	g.fx.Log(logline.Line("guest", "action", "kernel-kill", "processes", processes, "cause", named,
		"limit", FormatBytes(g.limit), "msg", fmt.Sprintf("the kernel killed %s of this container for memory %s; "+
			"the guard did not act first, and it cannot say which process (ADR-0061)", what, why)))
	g.fx.Report(Kill{Limit: g.limit, Processes: processes, Cause: cause, At: now})
}

// CauseOf is why the kernel killed kills processes, from the rise of the container's `oom` count
// over the same time (ADR-0061). No rise: each kill was for memory outside the limit (sandbox). A
// rise of at least one for each kill: at the limit. A smaller rise, or none read (-1), or a count
// that went down: no cause.
func CauseOf(kills, oomRise int64) string {
	switch {
	case oomRise < 0:
		return ""
	case oomRise == 0:
		return CauseSandbox
	case oomRise >= kills:
		return CauseLimit
	}
	return ""
}

func (g *Guard) takeOom(count int64) {
	if count < 0 {
		return
	}
	if g.oomTaken < 0 || count > g.oomTaken {
		g.oomTaken = count
	}
}

func (g *Guard) lastOom() int64 {
	if len(g.oomReads) == 0 {
		return -1
	}
	return g.oomReads[len(g.oomReads)-1].oom
}

// oomBefore is the `oom` count as last read at or before at; the oldest read kept when none is that
// old; -1 when none is kept.
func (g *Guard) oomBefore(at time.Time) int64 {
	if len(g.oomReads) == 0 {
		return -1
	}
	found := g.oomReads[0].oom
	for _, r := range g.oomReads {
		if !r.at.After(at) {
			found = r.oom
		}
	}
	return found
}

func absDuration(d time.Duration) time.Duration {
	if d < 0 {
		return -d
	}
	return d
}

// FormatBytes is a byte count the way a Size is written: `2Gi`, `1.9Gi`, `512Mi`.
func FormatBytes(b uint64) string {
	gi := float64(b) / (1 << 30)
	if gi >= 1 {
		return strconv.FormatFloat(float64(int64(gi*10+0.5))/10, 'f', -1, 64) + "Gi"
	}
	return strconv.FormatInt(int64(float64(b)/(1<<20)+0.5), 10) + "Mi"
}

// Cgroup reads the memory files of a cgroup folder: cgroup v2 at Root, or cgroup v1 at
// Root/memory. It looks for each at every read, so a folder that appears later is read then.
type Cgroup struct {
	Root string
}

// v1Unlimited is where cgroup v1 writes "no limit": a number near the largest int64.
const v1Unlimited = uint64(1) << 62

// dir is the folder of the memory files, and whether they are v1's.
func (c Cgroup) dir() (string, bool) {
	if _, err := os.Stat(filepath.Join(c.Root, "memory.max")); err == nil {
		return c.Root, false
	}
	v1 := filepath.Join(c.Root, "memory")
	if _, err := os.Stat(filepath.Join(v1, "memory.limit_in_bytes")); err == nil {
		return v1, true
	}
	return c.Root, false
}

// Limit reads `memory.max` (v2) or `memory.limit_in_bytes` (v1).
func (c Cgroup) Limit() (uint64, bool) {
	dir, v1 := c.dir()
	name := "memory.max"
	if v1 {
		name = "memory.limit_in_bytes"
	}
	raw, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return 0, false
	}
	text := strings.TrimSpace(string(raw))
	if text == "max" {
		return 0, false
	}
	n, err := strconv.ParseUint(text, 10, 64)
	if err != nil || n == 0 || (v1 && n >= v1Unlimited) {
		return 0, false
	}
	return n, true
}

// Usage reads anon + shmem of `memory.stat` (v2), or rss + shmem (v1, the hierarchy's `total_`
// values where the file has them).
func (c Cgroup) Usage() (uint64, bool) {
	dir, v1 := c.dir()
	keys := [2]string{"anon", "shmem"}
	if v1 {
		keys = [2]string{"rss", "shmem"}
	}
	vals, err := readKeyed(filepath.Join(dir, "memory.stat"))
	if err != nil {
		return 0, false
	}
	if v1 {
		if _, ok := vals["total_rss"]; ok {
			keys = [2]string{"total_rss", "total_shmem"}
		}
	}
	var sum uint64
	found := false
	for _, k := range keys {
		v, ok := vals[k]
		if !ok {
			continue
		}
		if v < 0 {
			// A line with no number: no usage, and no fire.
			return 0, false
		}
		sum += uint64(v)
		found = true
	}
	return sum, found
}

// Events reads `oom_kill` and `oom` of `memory.events` (v2), or `oom_kill` of `memory.oom_control`
// (v1, which has no `oom` count).
func (c Cgroup) Events() Events {
	dir, v1 := c.dir()
	name := "memory.events"
	if v1 {
		name = "memory.oom_control"
	}
	vals, err := readKeyed(filepath.Join(dir, name))
	ev := Events{OomKill: -1, Oom: -1}
	if err != nil {
		return ev
	}
	if v, ok := vals["oom_kill"]; ok {
		ev.OomKill = v
	}
	if v, ok := vals["oom"]; ok && !v1 {
		ev.Oom = v
	}
	return ev
}

// Procs reads the pids of `cgroup.procs`, in the folder of the memory files.
func (c Cgroup) Procs() []int {
	dir, _ := c.dir()
	raw, err := os.ReadFile(filepath.Join(dir, "cgroup.procs"))
	if err != nil {
		return nil
	}
	var pids []int
	for line := range strings.SplitSeq(string(raw), "\n") {
		if pid, err := strconv.Atoi(strings.TrimSpace(line)); err == nil {
			pids = append(pids, pid)
		}
	}
	return pids
}

// readKeyed reads a file of `key value` lines. A value that is not digits alone is -1: `oom_kill`
// with no number is no count, not a count of 0 (which would read as a new base).
func readKeyed(path string) (map[string]int64, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	vals := map[string]int64{}
	sc := bufio.NewScanner(bytes.NewReader(raw))
	for sc.Scan() {
		key, value, _ := strings.Cut(sc.Text(), " ")
		value = strings.TrimSpace(value)
		n, err := strconv.ParseInt(value, 10, 64)
		if err != nil || n < 0 || strings.ContainsAny(value, "+-") {
			n = -1
		}
		if _, seen := vals[key]; !seen {
			vals[key] = n
		}
	}
	return vals, nil
}

// AgentPids is each pid of procs but PID 1 and self (the guest agent): the Agent's processes
// (ADR-0061). PID 1 is the guest agent in a pod; where it is not (a test), it is the namespace's
// first process, which no process of the Agent is.
func AgentPids(procs []int, self int) []int {
	var out []int
	for _, pid := range procs {
		if pid > 1 && pid != self {
			out = append(out, pid)
		}
	}
	return out
}

// Alive is each pid of pids that is still there (signal 0 reaches it). A pid that cgroup.procs still
// lists after its kill is not a process of the Agent to kill again, nor a reason to report again.
func Alive(pids []int) []int {
	var out []int
	for _, pid := range pids {
		if err := syscall.Kill(pid, 0); err == nil || errors.Is(err, syscall.EPERM) {
			out = append(out, pid)
		}
	}
	return out
}

// KillPids sends SIGKILL to each pid, and gives how many it signalled. A pid that has ended is
// not an error.
func KillPids(pids []int) int {
	n := 0
	for _, pid := range pids {
		if err := syscall.Kill(pid, syscall.SIGKILL); err == nil {
			n++
		}
	}
	return n
}

// ClearDir empties dir and keeps it (the pod's memory-backed `/dev/shm`, ADR-0060). A folder that
// is missing or that it cannot read is not an error. os.RemoveAll removes a link and never what it
// names, and walks by open folders, so a link that a process puts in place of a folder during the
// walk does not lead it out of dir.
func ClearDir(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		// Another uid's file (a User Container's, ADR-0005) is not ours to free.
		_ = os.RemoveAll(filepath.Join(dir, e.Name()))
	}
}
