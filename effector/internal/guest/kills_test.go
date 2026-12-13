package guest

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/snapwich/jr2/effector/internal/memguard"
	"github.com/snapwich/jr2/effector/internal/spawner"
)

// The guest agent's list of memory kills (ADR-0061): kept while no connection is live, bounded
// with the oldest dropped and counted, and sent in order on the next connection, as events of the
// spawner's channel.

func guardKill(peak uint64) memguard.Kill {
	return memguard.Kill{Peak: peak, Limit: 1 << 30, At: time.Now()}
}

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
	var sent []map[string]any
	got := make(chan struct{}, KeptKills)
	detach := k.Attach(func(f map[string]any) bool {
		sent = append(sent, f)
		got <- struct{}{}
		return true
	})
	for range KeptKills {
		<-got
	}
	detach()
	if sent[0]["peakBytes"] != uint64(4) || sent[0]["dropped"] != 3 {
		t.Fatalf("first frame %v: the oldest kept, with the count of the 3 dropped", sent[0])
	}
	if _, ok := sent[1]["dropped"]; ok {
		t.Fatalf("second frame %v: the count goes once", sent[1])
	}
	if sent[KeptKills-1]["peakBytes"] != uint64(KeptKills+3) {
		t.Fatalf("last frame %v", sent[KeptKills-1])
	}
	if kept, dropped := k.Pending(); kept != 0 || dropped != 0 {
		t.Fatalf("after the send: kept %d dropped %d", kept, dropped)
	}
}

func TestAKillWhoseSendFailedWaitsForTheNextConnection(t *testing.T) {
	k := NewKills()
	tried := make(chan struct{}, 1)
	detach := k.Attach(func(map[string]any) bool { tried <- struct{}{}; return false })
	k.Report(guardKill(7))
	<-tried
	detach()
	if kept, _ := k.Pending(); kept != 1 {
		t.Fatalf("kept %d, want the kill whose send failed", kept)
	}
	frames := make(chan map[string]any, 1)
	detach = k.Attach(func(f map[string]any) bool { frames <- f; return true })
	defer detach()
	if f := <-frames; f["peakBytes"] != uint64(7) {
		t.Fatalf("frame %v", f)
	}
}

func TestALiveReportClosesItsChannelWhenSent(t *testing.T) {
	k := NewKills()
	detach := k.Attach(func(map[string]any) bool { return true })
	defer detach()
	done := k.Report(guardKill(1))
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the report was never sent")
	}
}

func TestTheFramesOfAKernelKillAndAGuardKill(t *testing.T) {
	g := killFrame(memguard.Kill{Peak: 5, Limit: 10, At: time.Now()}, 0)
	if g["op"] != "memory-kill" || g["peakBytes"] != uint64(5) || g["limitBytes"] != uint64(10) || g["processes"] != nil {
		t.Fatalf("guard kill frame %v", g)
	}
	kk := killFrame(memguard.Kill{Limit: 10, Processes: 2, Cause: "sandbox", At: time.Now().Add(-time.Second)}, 0)
	if kk["processes"] != 2 || kk["cause"] != "sandbox" || kk["peakBytes"] != nil || kk["ageMs"].(int64) < 1000 {
		t.Fatalf("kernel kill frame %v", kk)
	}
	if _, ok := killFrame(memguard.Kill{Limit: 10, Processes: 1, At: time.Now()}, 0)["cause"]; ok {
		t.Fatal("no cause where the guard could not tell it")
	}
}

// On the spawner's channel: a kill kept before the channel starts is its first frame, an event
// with no id; a kill while it runs comes too; after the channel ends, a kill waits again.
func TestKillsGoOnTheSpawnersChannelAsEvents(t *testing.T) {
	k := NewKills()
	k.Report(guardKill(11))
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	served := make(chan struct{})
	go func() {
		defer close(served)
		spawner.ServeWith(inR, outW, io.Discard, spawner.Options{Attach: k.Attach})
		_ = outW.Close()
	}()
	lines := bufio.NewScanner(outR)
	read := func() map[string]any {
		t.Helper()
		if !lines.Scan() {
			t.Fatal("no frame")
		}
		var f map[string]any
		if err := json.Unmarshal(lines.Bytes(), &f); err != nil {
			t.Fatal(err)
		}
		return f
	}
	if f := read(); f["op"] != "memory-kill" || f["peakBytes"] != float64(11) || f["id"] != nil {
		t.Fatalf("first frame %v", f)
	}
	k.Report(memguard.Kill{Limit: 1 << 30, Processes: 1, Cause: "limit", At: time.Now()})
	if f := read(); f["processes"] != float64(1) || f["cause"] != "limit" {
		t.Fatalf("second frame %v", f)
	}
	_ = inW.Close()
	go func() { _, _ = io.Copy(io.Discard, outR) }()
	<-served
	if done := k.Report(guardKill(12)); done != nil {
		t.Fatal("after the channel ended no connection is live")
	}
	if kept, _ := k.Pending(); kept != 1 {
		t.Fatalf("kept %d", kept)
	}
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
	StartGuard(GuardConfig{Cgroup: cg, Shm: shm, ClearAtStart: true}, kills, os.Getpid(), nil, func(string) {}, stop)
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
	deadline := time.Now().Add(5 * time.Second)
	for {
		if kept, _ := kills.Pending(); kept >= 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("no kill was kept")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if kept, _ := kills.Pending(); kept != 1 {
		t.Fatalf("kept %d kills: a pid that is gone is no reason to report again", kept)
	}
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
	if line := r.log(); !strings.Contains(line, "killed the Agent's processes and cleared") {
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
	r.next("h", "exit")
	if r.spared.Has(r.harness) {
		t.Fatal("the mark outlived the process")
	}
}

// When the usage stays near the limit after each other process is gone, the guest harness holds
// the memory: the guard kills it too, before the kernel ends the whole container (ADR-0061).
func TestTheGuardKillsAGuestHarnessThatHoldsTheMemory(t *testing.T) {
	r := guardAGuestHarness(t)
	r.start()
	r.othersKilled()
	if e := r.next("h", "exit"); e["signal"] != "SIGKILL" {
		t.Fatalf("the guest harness: %v", e)
	}
	if line := r.log(); !strings.Contains(line, "killed the Agent's processes and its guest harness") {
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
	next                  func(id, op string) map[string]any
}

func guardAGuestHarness(t *testing.T) *guestHarnessRig {
	r := &guestHarnessRig{t: t, spared: NewSpared(), logs: make(chan string, 8), kills: NewKills()}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	served := make(chan struct{})
	go func() {
		defer close(served)
		spawner.ServeWith(inR, outW, io.Discard, spawner.Options{GuestHarness: r.spared.Mark})
		_ = outW.Close()
	}()
	// The frames, read by a goroutine, so that a frame that never comes fails the test in time.
	lines := make(chan []byte)
	go func() {
		defer close(lines)
		sc := bufio.NewScanner(outR)
		for sc.Scan() {
			lines <- append([]byte(nil), sc.Bytes()...)
		}
	}()
	t.Cleanup(func() {
		_ = inW.Close()
		go func() {
			for range lines {
			}
		}()
		<-served
	})
	frames := map[string][]map[string]any{}
	r.next = func(id, op string) map[string]any {
		t.Helper()
		for {
			for i, f := range frames[id] {
				if f["op"] == op {
					frames[id] = append(frames[id][:i], frames[id][i+1:]...)
					return f
				}
			}
			var line []byte
			select {
			case l, ok := <-lines:
				if !ok {
					t.Fatalf("no %s frame of %s", op, id)
				}
				line = l
			case <-time.After(20 * time.Second):
				t.Fatalf("no %s frame of %s in 20s", op, id)
			}
			var f map[string]any
			if err := json.Unmarshal(line, &f); err != nil {
				t.Fatal(err)
			}
			fid, _ := f["id"].(string)
			frames[fid] = append(frames[fid], f)
		}
	}
	spawn := func(id string, guestHarness bool, script string) int {
		f := map[string]any{"op": "spawn", "id": id, "argv": []string{"sh", "-c", script},
			"env": map[string]string{"PATH": os.Getenv("PATH")}, "cwd": "/", "guestHarness": guestHarness}
		b, _ := json.Marshal(f)
		go func() { _, _ = inW.Write(append(b, '\n')) }()
		return int(r.next(id, "started")["pid"].(float64))
	}
	// The guest harness starts a child, says its pid, and waits for it, as a shell call does.
	r.harness = spawn("h", true, "sleep 60 & echo $!; wait; echo child-ended; sleep 60")
	out, _ := base64.StdEncoding.DecodeString(r.next("h", "out")["data"].(string))
	child, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		t.Fatalf("the child's pid %q", out)
	}
	r.child = child
	r.other = spawn("o", false, "sleep 60")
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
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})
	return r
}

func (r *guestHarnessRig) write(name, text string) {
	if err := os.WriteFile(filepath.Join(r.cg, name), []byte(text), 0o644); err != nil {
		r.t.Fatal(err)
	}
}

// start lists the processes, and more, in cgroup.procs, sets the usage near the limit, and starts
// the guard.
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
	if e := r.next("o", "exit"); e["signal"] != "SIGKILL" {
		r.t.Fatalf("the other process: %v", e)
	}
	if out, _ := base64.StdEncoding.DecodeString(r.next("h", "out")["data"].(string)); string(out) != "child-ended\n" {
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
