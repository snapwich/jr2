package guest

import (
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/memguard"
	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
)

// The guest agent's list of memory kills (ADR-0061): kept while no connection is live, bounded
// with the oldest dropped and counted, and sent in order on the next connection, as events of the
// connection.

func guardKill(peak uint64) memguard.Kill {
	return memguard.Kill{Peak: peak, Limit: 1 << 30, At: time.Now()}
}

func guardOf(event *guestpb.FromGuest) *guestpb.GuardKill { return event.GetMemoryKill().GetGuard() }

func TestKillsWaitWhileNoConnectionIsLive(t *testing.T) {
	k := NewKills()
	if done := k.Report(guardKill(1)); done != nil {
		t.Fatal("with no connection the guard must not wait for a send")
	}
	if kept, dropped := k.Pending(); kept != 1 || dropped != 0 {
		t.Fatalf("kept %d dropped %d", kept, dropped)
	}
}

func TestTheListIsBoundedAndTheDroppedAreCountedOnTheNextSend(t *testing.T) {
	k := NewKills()
	for i := range KeptKills + 3 {
		k.Report(guardKill(uint64(i + 1)))
	}
	if kept, dropped := k.Pending(); kept != KeptKills || dropped != 3 {
		t.Fatalf("kept %d dropped %d", kept, dropped)
	}
	var sent []*guestpb.FromGuest
	got := make(chan struct{}, KeptKills)
	detach := k.Attach(func(f *guestpb.FromGuest) bool {
		sent = append(sent, f)
		got <- struct{}{}
		return true
	})
	for range KeptKills {
		<-got
	}
	detach()
	if guardOf(sent[0]).GetPeakBytes() != 4 || sent[0].GetMemoryKill().GetDropped() != 3 {
		t.Fatalf("first frame %v: the oldest kept, with the count of the 3 dropped", sent[0])
	}
	if sent[1].GetMemoryKill().GetDropped() != 0 {
		t.Fatalf("second frame %v: the count goes once", sent[1])
	}
	if guardOf(sent[KeptKills-1]).GetPeakBytes() != KeptKills+3 {
		t.Fatalf("last frame %v", sent[KeptKills-1])
	}
	if kept, dropped := k.Pending(); kept != 0 || dropped != 0 {
		t.Fatalf("after the send: kept %d dropped %d", kept, dropped)
	}
}

func TestAKillWhoseSendFailedWaitsForTheNextConnection(t *testing.T) {
	k := NewKills()
	tried := make(chan struct{}, 1)
	detach := k.Attach(func(*guestpb.FromGuest) bool { tried <- struct{}{}; return false })
	k.Report(guardKill(7))
	<-tried
	detach()
	if kept, _ := k.Pending(); kept != 1 {
		t.Fatalf("kept %d, want the kill whose send failed", kept)
	}
	frames := make(chan *guestpb.FromGuest, 1)
	detach = k.Attach(func(f *guestpb.FromGuest) bool { frames <- f; return true })
	defer detach()
	if f := <-frames; guardOf(f).GetPeakBytes() != 7 {
		t.Fatalf("frame %v", f)
	}
}

func TestALiveReportClosesItsChannelWhenSent(t *testing.T) {
	k := NewKills()
	detach := k.Attach(func(*guestpb.FromGuest) bool { return true })
	defer detach()
	done := k.Report(guardKill(1))
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the report was never sent")
	}
}

// killOf is the event of kill, as the Harness reads it.
func killOf(t *testing.T, kill memguard.Kill) *guestpb.MemoryKill {
	t.Helper()
	return onTheWire(t, killFrame(kill, 0)).GetMemoryKill()
}

func onTheWire(t *testing.T, event *guestpb.FromGuest) *guestpb.FromGuest {
	t.Helper()
	event.Call = new(uint32(0))
	b, err := proto.Marshal(event)
	if err != nil {
		t.Fatal(err)
	}
	got := &guestpb.FromGuest{}
	if r := guestframe.Decode(b, got); r != nil {
		t.Fatalf("the Harness refuses %v: %v", event, r)
	}
	return got
}

func TestTheFramesOfAKernelKillAndAGuardKill(t *testing.T) {
	g := killOf(t, memguard.Kill{Peak: 5, Limit: 10, At: time.Now()})
	if g.GetGuard().GetPeakBytes() != 5 || g.GetLimitBytes() != 10 {
		t.Fatalf("guard kill frame %v", g)
	}
	for cause, want := range map[string]guestpb.KillCause{
		memguard.CauseSandbox: guestpb.KillCause_KILL_CAUSE_SANDBOX, memguard.CauseLimit: guestpb.KillCause_KILL_CAUSE_LIMIT,
		"": guestpb.KillCause_KILL_CAUSE_UNKNOWN,
	} {
		k := killOf(t, memguard.Kill{Limit: 10, Processes: 2, Cause: cause, At: time.Now().Add(-time.Second)})
		if k.GetKernel().GetProcesses() != 2 || k.GetKernel().GetCause() != want || k.GetAgeMs() < 1000 {
			t.Fatalf("kernel kill frame %v", k)
		}
	}
}

// A number outside its limit goes as the nearest one inside it: the Harness would end the connection on it, and the
// kill would go again on each new one.
func TestEachEventKeepsToItsLimits(t *testing.T) {
	const most = 1 << 50
	g := killOf(t, memguard.Kill{Peak: 1 << 60, Limit: 0, At: time.Now().Add(time.Hour),
		Top: []memguard.Process{{Name: "a", Bytes: 1 << 60}}})
	if g.GetGuard().GetPeakBytes() != most || g.GetLimitBytes() != 1 || g.GetAgeMs() != 0 ||
		g.GetGuard().GetTop()[0].GetBytes() != most {
		t.Errorf("%v", g)
	}
	if k := killOf(t, memguard.Kill{Limit: 1 << 60, Processes: 5000, At: time.Now()}); k.GetKernel().GetProcesses() != 999 {
		t.Errorf("%v", k)
	}
	if p := onTheWire(t, peakFrame(1<<60, 1<<60)).GetMemoryPeak(); p.GetPeakBytes() != most || p.GetLimitBytes() != most {
		t.Errorf("%v", p)
	}
	// The guard makes a name and a list that fit.
	name, top := guestframe.LimitOf(&guestpb.KilledProcess{}, "name"), guestframe.LimitOf(&guestpb.GuardKill{}, "top")
	if name.GetMaxBytes() != memguard.MaxNameBytes || name.GetMaxJsonBytes() != memguard.MaxNameBytes ||
		top.GetMaxItems() != memguard.MaxTop {
		t.Errorf("the guard's bounds and the definition's differ: %v %v", name, top)
	}
}

// On the connection: a kill kept before it starts is its first frame, an event
// with no call; a kill while it runs comes too; after it ends, a kill waits again.
func TestKillsGoOnTheConnectionAsEvents(t *testing.T) {
	k := NewKills()
	k.Report(guardKill(11))
	h := serve(t, spawner.Options{Attach: k.Attach})
	if m := h.Next(0); guardOf(m).GetPeakBytes() != 11 {
		t.Fatalf("first frame %v", m)
	}
	k.Report(memguard.Kill{Limit: 1 << 30, Processes: 1, Cause: memguard.CauseLimit, At: time.Now()})
	if m := h.Next(0).GetMemoryKill().GetKernel(); m.GetProcesses() != 1 || m.GetCause() != guestpb.KillCause_KILL_CAUSE_LIMIT {
		t.Fatalf("second frame %v", m)
	}
	h.close()
	if done := k.Report(guardKill(12)); done != nil {
		t.Fatal("after the connection ended none is live")
	}
	if kept, _ := k.Pending(); kept != 1 {
		t.Fatalf("kept %d", kept)
	}
}

// served is a spawner with opts, and its peer.
type served struct {
	*frametest.Peer
	close func()
}

func serve(t *testing.T, opts spawner.Options) served {
	a, b := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		spawner.ServeWith(b, b, io.Discard, opts)
		_ = b.Close()
	}()
	end := func() {
		_ = a.Close()
		<-done
	}
	t.Cleanup(end)
	return served{frametest.NewPeer(t, guestframe.AtHarness, a, a, true), end}
}

func TestGuardConfigFromEnv(t *testing.T) {
	env := map[string]string{}
	get := func(k string) string { return env[k] }
	if c := GuardConfigFromEnv(get, false); c != (GuardConfig{Cgroup: DefaultCgroup, Shm: DefaultShm}) {
		t.Fatalf("%+v: a guest agent that is not PID 1 empties no /dev/shm of others", c)
	}
	if c := GuardConfigFromEnv(get, true); !c.ClearAtStart {
		t.Fatal("PID 1 empties its /dev/shm at its start")
	}
	env[EnvShm], env[EnvCgroup] = "/t/shm", "/t/cg"
	if c := GuardConfigFromEnv(get, false); c != (GuardConfig{Cgroup: "/t/cg", Shm: "/t/shm", ClearAtStart: true}) {
		t.Fatalf("%+v", c)
	}
}

// StartGuard empties the shm folder at its start, then guards: with a cgroup folder of the test that
// lists a real child, near its limit, the child is killed and the kill is kept for the Harness.
func TestStartGuardClearsShmAndReportsAKill(t *testing.T) {
	dir := t.TempDir()
	shm := filepath.Join(dir, "shm")
	cg := filepath.Join(dir, "cg")
	for _, d := range []string{shm, cg} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(shm, "left"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	child := exec.Command("sleep", "60")
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = child.Process.Kill() }()
	for name, text := range map[string]string{
		"cgroup.procs": "1\n" + strconv.Itoa(os.Getpid()) + "\n" + strconv.Itoa(child.Process.Pid) + "\n",
		"memory.stat":  "anon 2040109465\nshmem 0\n",
		"memory.max":   "2147483648\n",
	} {
		if err := os.WriteFile(filepath.Join(cg, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	kills := NewKills()
	stop := make(chan struct{})
	defer close(stop)
	hold, killed, goOn := holdAtTheKill(t)
	StartGuard(GuardConfig{Cgroup: cg, Shm: shm, ClearAtStart: true}, kills, os.Getpid(), nil, hold, stop)
	if entries, _ := os.ReadDir(shm); len(entries) != 0 {
		t.Fatal("the shm folder was not emptied at the start")
	}
	_ = child.Wait()
	ws, _ := child.ProcessState.Sys().(syscall.WaitStatus)
	if !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
		t.Fatalf("the child ended %v, want a SIGKILL", child.ProcessState)
	}
	// The test process is in cgroup.procs too, as the guest agent is: it is spared, or this test
	// would not be here to read the list.
	killed()
	if kept, _ := kills.Pending(); kept != 1 {
		t.Fatalf("kept %d kills, want 1", kept)
	}
	// The usage stays near the limit and cgroup.procs still lists the child, which is reaped now. A
	// poll near the limit clears the shm folder, after its report where it makes one. So a file that
	// is gone shows a whole poll.
	again := filepath.Join(shm, "again")
	if err := os.WriteFile(again, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	goOn()
	deadline := time.Now().Add(20 * time.Second)
	for {
		if _, err := os.Stat(again); os.IsNotExist(err) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the guard did not poll again")
		}
		time.Sleep(time.Millisecond)
	}
	if kept, _ := kills.Pending(); kept != 1 {
		t.Fatalf("kept %d kills: a pid that is gone is no reason to report again", kept)
	}
}

// holdAtTheKill is a log func that holds the guard at the line of its kill: killed waits for that
// line, and the guard goes on when the test calls goOn. So the test reaps the killed child before
// the guard's next poll, which would find a zombie alive and report again.
func holdAtTheKill(t *testing.T) (log func(string), killed, goOn func()) {
	said := make(chan struct{})
	release := make(chan struct{})
	var once, end sync.Once
	goOn = func() { end.Do(func() { close(release) }) }
	t.Cleanup(goOn)
	killed = func() {
		t.Helper()
		select {
		case <-said:
		case <-time.After(20 * time.Second):
			t.Fatal("the guard said no kill in 20s")
		}
	}
	return func(string) {
		once.Do(func() { close(said) })
		<-release
	}, killed, goOn
}

// The guard spares the own process of a guest harness, which the spawner marked, and kills its
// descendant and each other process of the Agents (ADR-0061). A killed process that is not yet
// reaped (here, a child of the test that it waits for later) holds the guard's wait, and the usage
// falls in that wait: the guest harness lives. The mark ends with the process.
func TestTheGuardSparesAGuestHarnessAndKillsItsDescendants(t *testing.T) {
	old := memguard.SpareWait
	memguard.SpareWait = time.Minute
	t.Cleanup(func() { memguard.SpareWait = old })
	r := guardAGuestHarness(t)
	// Not reaped until the end: kill(pid, 0) reaches a zombie, so the guard waits.
	unreaped := exec.Command("sleep", "60")
	if err := unreaped.Start(); err != nil {
		t.Fatal(err)
	}
	r.start(unreaped.Process.Pid)
	r.othersKilled()
	// The killed processes' memory is free.
	r.write("memory.stat", "anon 0\nshmem 0\n")
	if line := r.log(); !strings.HasPrefix(line, "jr2.guest action=memory-kill ") ||
		!strings.Contains(line, " killed=agents msg=\"killed: memory limit: killed the Agent's processes and cleared") {
		t.Fatalf("the guard said %q", line)
	}
	_ = unreaped.Wait()
	r.stop()
	if err := syscall.Kill(r.harness, 0); err != nil {
		t.Fatalf("the guest harness was killed: %v", err)
	}
	// The guest harness ends: its mark ends with it.
	if err := syscall.Kill(r.harness, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	r.exitOf(r.h)
	if r.spared.Has(r.harness) {
		t.Fatal("the mark outlived the process")
	}
}

// When the usage stays near the limit after each other process is gone, the guest harness holds
// the memory: the guard kills it too, before the kernel ends the whole container (ADR-0061). A
// killed process that is not yet reaped (here, a child of the test) holds the guard's wait, so the
// guest harness lives and sees the end of its child; the reap of it is what lets the guard go on.
func TestTheGuardKillsAGuestHarnessThatHoldsTheMemory(t *testing.T) {
	old := memguard.SpareWait
	memguard.SpareWait = time.Minute
	t.Cleanup(func() { memguard.SpareWait = old })
	r := guardAGuestHarness(t)
	unreaped := exec.Command("sleep", "60")
	if err := unreaped.Start(); err != nil {
		t.Fatal(err)
	}
	r.start(unreaped.Process.Pid)
	r.othersKilled()
	_ = unreaped.Wait()
	if e := r.exitOf(r.h); e.GetSignal() != "SIGKILL" {
		t.Fatalf("the guest harness: %v", e)
	}
	if line := r.log(); !strings.Contains(line, " killed=agents,guest-harness msg=\"killed: memory limit: killed the Agent's processes and its guest harness") {
		t.Fatalf("the guard said %q", line)
	}
	r.stop()
	if r.spared.Has(r.harness) {
		t.Fatal("the mark outlived the process")
	}
}

// guestHarnessRig is a spawner with a guest harness that has a child, another process of the
// Agents, and a cgroup folder near its limit that lists them.
type guestHarnessRig struct {
	t                     *testing.T
	spared                *Spared
	harness, child, other int
	cg                    string
	shm                   string
	logs                  chan string
	kills                 *Kills
	stopGuard             chan struct{}
	peer                  *frametest.Peer
	// h and o are the calls of the guest harness and of the other process.
	h, o uint32
}

func guardAGuestHarness(t *testing.T) *guestHarnessRig {
	r := &guestHarnessRig{t: t, spared: NewSpared(), logs: make(chan string, 8), kills: NewKills()}
	r.peer = serve(t, spawner.Options{GuestHarness: r.spared.Mark}).Peer
	spawn := func(guestHarness bool, script string) (call uint32, pid int) {
		s := frametest.Spawn("sh", "-c", script)
		s.GuestHarness = &guestHarness
		call = r.peer.Open(s)
		first := r.peer.Next(call)
		// A spawn that failed has no pid. A 0 here would make the Cleanup kill the process group of the test.
		if first.GetStarted() == nil {
			t.Fatalf("the spawn of %q: got %v, not Started", script, first)
		}
		return call, int(first.GetStarted().GetPid())
	}
	// The guest harness starts a child, says its pid, and waits for it, as a shell call does.
	r.h, r.harness = spawn(true, "sleep 60 & echo $!; wait; echo child-ended; sleep 60")
	out := string(r.peer.Next(r.h).GetOutput().GetData())
	child, err := strconv.Atoi(strings.TrimSpace(out))
	if err != nil {
		t.Fatalf("the child's pid %q", out)
	}
	r.child = child
	r.o, r.other = spawn(false, "sleep 60")
	if !r.spared.Has(r.harness) || r.spared.Has(r.child) || r.spared.Has(r.other) {
		t.Fatal("the marks")
	}
	dir := t.TempDir()
	r.shm, r.cg = filepath.Join(dir, "shm"), filepath.Join(dir, "cg")
	for _, d := range []string{r.shm, r.cg} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		for _, pid := range []int{r.harness, r.child, r.other} {
			if pid > 1 {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
	})
	return r
}

// exitOf reads the frames of call to its Exit.
func (r *guestHarnessRig) exitOf(call uint32) *guestpb.Exit {
	r.t.Helper()
	return r.peer.Collect(call).Exit
}

func (r *guestHarnessRig) write(name, text string) {
	if err := os.WriteFile(filepath.Join(r.cg, name), []byte(text), 0o644); err != nil {
		r.t.Fatal(err)
	}
}

// start lists the processes, and more, in cgroup.procs, sets the usage near the limit, and starts
// the guard. The usage falls when the guard says that it killed the guest harness, which held the
// memory. The guard says it in the poll of the kill, so its next poll reads the lower usage, also
// where the host is slow to reap the guest harness.
func (r *guestHarnessRig) start(more ...int) {
	var list strings.Builder
	for _, p := range append([]int{1, os.Getpid(), r.harness, r.child, r.other}, more...) {
		list.WriteString(strconv.Itoa(p) + "\n")
	}
	r.write("cgroup.procs", list.String())
	r.write("memory.max", "2147483648\n")
	r.write("memory.stat", "anon 2040109465\nshmem 0\n")
	r.stopGuard = make(chan struct{})
	StartGuard(GuardConfig{Cgroup: r.cg, Shm: r.shm}, r.kills, os.Getpid(), r.spared,
		func(line string) {
			if strings.Contains(line, " killed=agents,guest-harness ") {
				if err := os.WriteFile(filepath.Join(r.cg, "memory.stat"), []byte("anon 0\nshmem 0\n"), 0o644); err != nil {
					r.t.Error(err)
				}
			}
			select {
			case r.logs <- line:
			default:
			}
		}, r.stopGuard)
}

// othersKilled waits until the other process and the guest harness's child are killed: its `wait`
// returns.
func (r *guestHarnessRig) othersKilled() {
	r.t.Helper()
	if e := r.exitOf(r.o); e.GetSignal() != "SIGKILL" {
		r.t.Fatalf("the other process: %v", e)
	}
	if out := string(r.peer.Next(r.h).GetOutput().GetData()); out != "child-ended\n" {
		r.t.Fatalf("the guest harness said %q", out)
	}
}

// log is the guard's next log line.
func (r *guestHarnessRig) log() string {
	r.t.Helper()
	select {
	case line := <-r.logs:
		return line
	case <-time.After(20 * time.Second):
		r.t.Fatal("the guard said nothing in 20s")
	}
	return ""
}

func (r *guestHarnessRig) stop() {
	r.t.Helper()
	close(r.stopGuard)
	if err := syscall.Kill(r.child, 0); err == nil {
		// Reaped by its parent's `wait`, so it is gone; a zombie would answer.
		r.t.Fatalf("the child %d is there", r.child)
	}
	if kept, _ := r.kills.Pending(); kept != 1 {
		r.t.Fatalf("kept %d kills, want 1: the guest harness's kill is part of the same spike", kept)
	}
}

func TestSparedCountsEachMark(t *testing.T) {
	s := NewSpared()
	u1, u2 := s.Mark(7), s.Mark(7)
	u1()
	u1()
	if !s.Has(7) {
		t.Fatal("one unmark of two ended the mark, or an unmark counted twice")
	}
	u2()
	if s.Has(7) || len(s.without([]int{7, 8})) != 2 {
		t.Fatal("the mark is still there")
	}
	var none *Spared
	if got := none.without([]int{3}); len(got) != 1 {
		t.Fatal("a nil set spares a pid")
	}
}

// A kill of the guard carries its top processes, in their order; a kernel kill has no place for them; a kill with
// none read has an empty list (ADR-0087).
func TestTheTopProcessesOfAKillOfTheGuard(t *testing.T) {
	top := []memguard.Process{{Name: "node", Bytes: 900}, {Name: "sh", Bytes: 4}}
	want := &guestpb.GuardKill{PeakBytes: new(uint64(5)), Top: []*guestpb.KilledProcess{
		{Name: new("node"), Bytes: new(uint64(900))}, {Name: new("sh"), Bytes: new(uint64(4))},
	}}
	if g := killOf(t, memguard.Kill{Peak: 5, Limit: 10, Top: top, At: time.Now()}).GetGuard(); !proto.Equal(g, want) {
		t.Fatalf("guard kill frame %v", g)
	}
	if k := killOf(t, memguard.Kill{Limit: 10, Processes: 1, Top: top, At: time.Now()}); k.GetKernel() == nil {
		t.Fatalf("kernel kill frame %v", k)
	}
	if g := killOf(t, memguard.Kill{Peak: 5, Limit: 10, At: time.Now()}).GetGuard(); g == nil || len(g.GetTop()) != 0 {
		t.Fatalf("a kill whose processes could not be read: %v", g)
	}
}

// peakSource is a running peak that the test moves.
type peakSource struct {
	mu          sync.Mutex
	peak, limit uint64
}

func (p *peakSource) read() (uint64, uint64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.peak, p.limit
}
func (p *peakSource) set(peak uint64) { p.mu.Lock(); p.peak = peak; p.mu.Unlock() }

// framesOf attaches a connection that records its frames.
func framesOf(t *testing.T, k *Kills) (frames chan *guestpb.FromGuest, detach func()) {
	frames = make(chan *guestpb.FromGuest, 256)
	d := k.Attach(func(f *guestpb.FromGuest) bool { frames <- f; return true })
	var once sync.Once
	detach = func() { once.Do(d) }
	t.Cleanup(detach)
	return frames, detach
}

func nextFrame(t *testing.T, frames chan *guestpb.FromGuest, within time.Duration) *guestpb.FromGuest {
	t.Helper()
	select {
	case f := <-frames:
		return f
	case <-time.After(within):
		return nil
	}
}

// Each connection gets the peak at its start, after the kills that waited; then a frame each time
// the peak passed the last one sent by limit/64, at most one each PeakEvery.
func TestThePeakFramesAtTheStartAndAtEachStep(t *testing.T) {
	old := PeakEvery
	PeakEvery = 200 * time.Millisecond
	t.Cleanup(func() { PeakEvery = old })
	const limit = 64 << 20
	src := &peakSource{peak: 10 << 20, limit: limit}
	k := NewKills()
	k.SetPeak(src.read)
	k.Report(guardKill(3))
	frames, detach := framesOf(t, k)
	if f := nextFrame(t, frames, 5*time.Second); f.GetMemoryKill() == nil {
		t.Fatalf("first frame %v: the kill that waited goes first", f)
	}
	f := nextFrame(t, frames, 5*time.Second)
	if f.GetMemoryPeak().GetPeakBytes() != 10<<20 || f.GetMemoryPeak().GetLimitBytes() != limit {
		t.Fatalf("second frame %v", f)
	}
	// A rise smaller than limit/64 (1 MiB) is not sent.
	src.set(10<<20 + 1<<19)
	if f := nextFrame(t, frames, 3*PeakEvery); f != nil {
		t.Fatalf("frame %v for a rise below limit/64", f)
	}
	// A rise of limit/64 is.
	src.set(11 << 20)
	f = nextFrame(t, frames, 5*time.Second)
	if f.GetMemoryPeak().GetPeakBytes() != 11<<20 {
		t.Fatalf("frame %v", f)
	}
	// Rises at each poll: at most one frame each PeakEvery.
	stop := make(chan struct{})
	go func() {
		for i := uint64(12); ; i++ {
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Millisecond):
				src.set(i << 20)
			}
		}
	}()
	var at []time.Time
	for len(at) < 4 {
		if f := nextFrame(t, frames, 5*time.Second); f.GetMemoryPeak() == nil {
			t.Fatalf("frame %v", f)
		}
		at = append(at, time.Now())
	}
	close(stop)
	for i := 1; i < len(at); i++ {
		if d := at[i].Sub(at[i-1]); d < PeakEvery-20*time.Millisecond {
			t.Fatalf("two peak frames %v apart, want at least %v", d, PeakEvery)
		}
	}
	// A new connection gets the peak at its start again.
	detach()
	frames2, _ := framesOf(t, k)
	if f := nextFrame(t, frames2, 5*time.Second); f.GetMemoryPeak() == nil {
		t.Fatalf("first frame of a new connection %v", f)
	}
}

// No peak read yet (no limit), or no source: no frame.
func TestNoPeakFrameBeforeAPeak(t *testing.T) {
	old := PeakEvery
	PeakEvery = 40 * time.Millisecond
	t.Cleanup(func() { PeakEvery = old })
	src := &peakSource{}
	k := NewKills()
	k.SetPeak(src.read)
	frames, _ := framesOf(t, k)
	if f := nextFrame(t, frames, 5*PeakEvery); f != nil {
		t.Fatalf("frame %v before the guard read a peak", f)
	}
	src.set(1)
	src.mu.Lock()
	src.limit = 1 << 30
	src.mu.Unlock()
	if f := nextFrame(t, frames, 5*time.Second); f.GetMemoryPeak().GetPeakBytes() != 1 {
		t.Fatalf("frame %v: the first peak goes at once, whatever its size", f)
	}
	k2 := NewKills()
	frames2, _ := framesOf(t, k2)
	if f := nextFrame(t, frames2, 5*PeakEvery); f != nil {
		t.Fatalf("frame %v with no source", f)
	}
}

// Peak frames at each tick do not hold a kill: a kill reported between them is sent at once.
func TestPeakFramesDoNotHoldAKill(t *testing.T) {
	old := PeakEvery
	PeakEvery = 4 * time.Millisecond
	t.Cleanup(func() { PeakEvery = old })
	src := &peakSource{peak: 1, limit: 64}
	k := NewKills()
	k.SetPeak(src.read)
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for i := uint64(2); ; i++ {
			select {
			case <-stop:
				return
			case <-time.After(time.Millisecond):
				src.set(i)
			}
		}
	}()
	frames, _ := framesOf(t, k)
	for i := range 60 {
		done := k.Report(guardKill(uint64(1000 + i)))
		select {
		case <-done:
		case <-time.After(memguard.ReportWait):
			t.Fatalf("kill %d was not on the wire within ReportWait", i)
		}
	}
	kills, peaks := 0, 0
	for kills < 60 {
		f := nextFrame(t, frames, 5*time.Second)
		if f == nil {
			break
		}
		if f.GetMemoryKill() != nil {
			kills++
		} else {
			peaks++
		}
	}
	if kills != 60 || peaks == 0 {
		t.Fatalf("%d kills and %d peaks on the wire", kills, peaks)
	}
}

// StartGuard names the killed child, and gives the list its running peak.
func TestStartGuardNamesTheKilledProcessAndKeepsThePeak(t *testing.T) {
	dir := t.TempDir()
	shm, cg := filepath.Join(dir, "shm"), filepath.Join(dir, "cg")
	for _, d := range []string{shm, cg} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	child := exec.Command("sleep", "60")
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = child.Process.Kill() }()
	for name, text := range map[string]string{
		"cgroup.procs": "1\n" + strconv.Itoa(os.Getpid()) + "\n" + strconv.Itoa(child.Process.Pid) + "\n",
		"memory.stat":  "anon 2040109465\nshmem 0\n",
		"memory.max":   "2147483648\n",
	} {
		if err := os.WriteFile(filepath.Join(cg, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	kills := NewKills()
	stop := make(chan struct{})
	defer close(stop)
	hold, killed, _ := holdAtTheKill(t)
	StartGuard(GuardConfig{Cgroup: cg, Shm: shm}, kills, os.Getpid(), nil, hold, stop)
	_ = child.Wait()
	killed()
	kills.mu.Lock()
	kept := append([]pendingKill(nil), kills.kept...)
	read := kills.peak
	kills.mu.Unlock()
	if len(kept) != 1 {
		t.Fatalf("kept %d kills, want 1", len(kept))
	}
	if top := kept[0].kill.Top; len(top) != 1 || top[0].Name != "sleep" {
		t.Fatalf("top %v: the killed child, by its name", top)
	}
	if peak, limit := read(); peak != 2040109465 || limit != 2147483648 {
		t.Fatalf("peak %d of %d", peak, limit)
	}
}
