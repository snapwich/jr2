package guest

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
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
	// PID 1 is a pod's guest agent: a seam in its env does not move the guard or what it empties.
	if c := GuardConfigFromEnv(get, true); c != (GuardConfig{Cgroup: DefaultCgroup, Shm: DefaultShm, ClearAtStart: true}) {
		t.Fatalf("%+v: PID 1 read a test seam", c)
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
	StartGuard(GuardConfig{Cgroup: cg, Shm: shm, ClearAtStart: true}, kills, os.Getpid(), func(string) {}, stop)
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
