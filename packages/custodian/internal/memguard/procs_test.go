package memguard

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The top processes of a kill of the guard and the running peak (ADR-0087): the guard stops the
// processes of the kill, reads the largest, reports them and kills; a kernel kill names none; the
// peak never goes down.

// withTop gives the rig's guard a Stop and a Top that record their calls, and a Top that names
// the processes of top.
func withTop(g *Guard, r *rec, top []Process) (stopped, read *[][]int) {
	stopped, read = &[][]int{}, &[][]int{}
	g.fx.Stop = func(p []int) {
		r.effects = append(r.effects, "stop")
		*stopped = append(*stopped, p)
	}
	g.fx.Top = func(p []int) []Process {
		r.effects = append(r.effects, "top")
		*read = append(*read, p)
		return top
	}
	return stopped, read
}

func TestTheGuardStopsReadsReportsThenKills(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(19 * gi / 10), int64(200 * mi)}})
	r.agents = []int{42, 43}
	top := []Process{{Name: "node", Bytes: gi}, {Name: "sh", Bytes: mi}}
	stopped, read := withTop(g, r, top)
	g.Check()
	if want := []string{"stop", "top", "report", "kill", "clear-shm"}; !reflect.DeepEqual(r.effects[:5], want) {
		t.Fatalf("effects %v, want %v first: SIGSTOP, then the read, the report and the kill", r.effects, want)
	}
	if !reflect.DeepEqual(*stopped, [][]int{{42, 43}}) || !reflect.DeepEqual(*read, [][]int{{42, 43}}) {
		t.Fatalf("stopped %v, read %v", *stopped, *read)
	}
	if len(r.kills) != 1 || !reflect.DeepEqual(r.kills[0].Top, top) || r.kills[0].Peak != 19*gi/10 {
		t.Fatalf("kills: %+v", r.kills)
	}
}

// A spared guest harness is not stopped with the others: it may live.
func TestASparedProcessIsNotStopped(t *testing.T) {
	near := int64(19 * gi / 10)
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{near, near, int64(200 * mi)}})
	r.spared = []int{7}
	stopped, _ := withTop(g, r, nil)
	g.Check()
	if !reflect.DeepEqual(*stopped, [][]int{{42}}) {
		t.Fatalf("stopped %v, want only the Agent's process that is not spared", *stopped)
	}
	for _, p := range r.killed {
		if reflect.DeepEqual(p, []int{7}) {
			t.Fatalf("killed %v: the usage fell, so the guest harness lives", r.killed)
		}
	}
}

// With no other process of the Agent, the guard has decided to kill the guest harness before it
// reports: then that process is the kill, and it is the one named.
func TestAGuestHarnessThatTheGuardKillsAloneIsNamed(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(19 * gi / 10)}})
	r.agents, r.spared = nil, []int{7}
	stopped, read := withTop(g, r, []Process{{Name: "claude", Bytes: gi}})
	g.Check()
	if !reflect.DeepEqual(*stopped, [][]int{{7}}) || !reflect.DeepEqual(*read, [][]int{{7}}) ||
		!reflect.DeepEqual(r.killed, [][]int{{7}}) {
		t.Fatalf("stopped %v, read %v, killed %v", *stopped, *read, r.killed)
	}
	if len(r.kills) != 1 || len(r.kills[0].Top) != 1 || r.kills[0].Top[0].Name != "claude" {
		t.Fatalf("kills: %+v", r.kills)
	}
}

// A read that names nothing does not hold the kill.
func TestTheKillHappensWhenNoProcessCanBeRead(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(19 * gi / 10), 0}})
	withTop(g, r, nil)
	g.Check()
	if len(r.killed) == 0 || len(r.kills) != 1 || r.kills[0].Top != nil {
		t.Fatalf("killed %v, kills %+v", r.killed, r.kills)
	}
}

func TestAKernelKillNamesNoProcess(t *testing.T) {
	g, r := rig(&script{limit: int64(2 * gi), usage: []int64{int64(100 * mi)}, oomKill: []int64{0, 1}})
	stopped, read := withTop(g, r, []Process{{Name: "x", Bytes: 1}})
	g.Check()
	r.step(15 * time.Millisecond)
	g.Check()
	r.step(Fold)
	g.Check()
	if len(r.kills) != 1 || r.kills[0].Processes != 1 || r.kills[0].Top != nil {
		t.Fatalf("kills: %+v", r.kills)
	}
	if len(*stopped)+len(*read) != 0 {
		t.Fatalf("stopped %v, read %v: the guard did not act", *stopped, *read)
	}
}

// The peak is the largest usage read, by any read of the guard, and never goes down: not after a
// kill and not when the limit changes.
func TestThePeakNeverGoesDown(t *testing.T) {
	s := &script{limit: int64(2 * gi), usage: []int64{int64(100 * mi), int64(300 * mi), int64(200 * mi)}}
	g, r := rig(s)
	if p, l := g.Peak(); p != 0 || l != 0 {
		t.Fatalf("before a read: %d %d", p, l)
	}
	for _, want := range []uint64{100 * mi, 300 * mi, 300 * mi} {
		g.Check()
		r.step(PollEvery)
		if p, l := g.Peak(); p != want || l != 2*gi {
			t.Fatalf("peak %d limit %d, want %d of %d", p, l, want, 2*gi)
		}
	}
	// A kill: the read near the limit and the reads after it.
	s.usage, s.u = []int64{int64(19 * gi / 10), int64(10 * mi)}, 0
	g.Check()
	if p, _ := g.Peak(); p != 19*gi/10 {
		t.Fatalf("peak %d after the kill, want the read that fired", p)
	}
	s.limit = int64(4 * gi)
	g.Check()
	if p, l := g.Peak(); p != 19*gi/10 || l != 4*gi {
		t.Fatalf("peak %d limit %d after a new limit", p, l)
	}
}

func TestTheTopProcessesAreTheLargestFirstAndAtMostFive(t *testing.T) {
	sizes := map[int]uint64{1: 10, 2: 70, 3: 30, 4: 50, 5: 20, 6: 60, 7: 40}
	read := func(pid int) (Process, bool) {
		return Process{Name: "p" + strconv.Itoa(pid), Bytes: sizes[pid]}, true
	}
	got := topOf(read, []int{1, 2, 3, 4, 5, 6, 7}, time.Now, time.Hour)
	want := []Process{{"p2", 70}, {"p6", 60}, {"p4", 50}, {"p7", 40}, {"p3", 30}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestTheReadIsBoundedByCountAndByTime(t *testing.T) {
	var reads int
	read := func(pid int) (Process, bool) { reads++; return Process{Name: "p", Bytes: uint64(pid)}, true }
	pids := make([]int, 200)
	for i := range pids {
		pids[i] = i + 1
	}
	topOf(read, pids, time.Now, time.Hour)
	if reads != MaxRead {
		t.Fatalf("read %d pids, want MaxRead (%d)", reads, MaxRead)
	}
	// A clock that moves 1 ms at each read: a budget of 5 ms reads 5 pids.
	at := time.Unix(0, 0)
	reads = 0
	slow := func(pid int) (Process, bool) { reads++; at = at.Add(time.Millisecond); return Process{Bytes: 1}, true }
	topOf(slow, pids, func() time.Time { return at }, 5*time.Millisecond)
	if reads != 5 {
		t.Fatalf("read %d pids in a budget of 5 ms at 1 ms each, want 5", reads)
	}
}

func TestAPidThatCannotBeReadIsLeftOut(t *testing.T) {
	root := t.TempDir()
	status := func(pid int, text string) {
		dir := filepath.Join(root, strconv.Itoa(pid))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		write(t, dir, "status", text)
	}
	status(10, "Name:\tnode\nUmask:\t0022\nState:\tT (stopped)\nRssAnon:\t  1048576 kB\nRssFile:\t  500 kB\nRssShmem:\t 1024 kB\n")
	status(11, "Name:\tkthreadd\nState:\tS (sleeping)\n") // a kernel thread: no RssAnon
	status(12, "Name:\tsh\nRssAnon:\tlots kB\nRssShmem:\t0 kB\n")
	status(13, "Name:\tpython3\nRssAnon:\t2048 kB\nRssShmem:\t0 kB\n")
	long := strings.Repeat("é", 40) // 80 bytes
	status(14, "Name:\t"+long+"\xff\nRssAnon:\t4 kB\nRssShmem:\t0 kB\n")
	got := Top(root, []int{10, 11, 12, 13, 14, 99})
	if len(got) != 3 {
		t.Fatalf("got %v: 11 (no RssAnon), 12 (no number) and 99 (no file) are left out", got)
	}
	if got[0] != (Process{Name: "node", Bytes: (1048576 + 1024) << 10}) || got[1] != (Process{Name: "python3", Bytes: 2048 << 10}) {
		t.Fatalf("got %v: RssAnon + RssShmem, not RssFile, largest first", got)
	}
	if n := got[2].Name; len(n) > MaxNameBytes || !strings.HasPrefix(n, "éé") || strings.ContainsRune(n, '�') {
		t.Fatalf("name %q (%d bytes): at most %d bytes, cut at a UTF-8 boundary", n, len(n), MaxNameBytes)
	}
}

// The name is the program's file name, and the `comm` after a `:` when the two differ.
func TestANameIsTheProgramAndItsCommWhenTheyDiffer(t *testing.T) {
	root := t.TempDir()
	proc := func(pid int, comm, exe string) {
		dir := filepath.Join(root, strconv.Itoa(pid))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		write(t, dir, "status", "Name:\t"+comm+"\nRssAnon:\t4 kB\nRssShmem:\t0 kB\n")
		if exe != "" {
			if err := os.Symlink(exe, filepath.Join(dir, "exe")); err != nil {
				t.Fatal(err)
			}
		}
	}
	for pid, c := range []struct{ comm, exe, want string }{
		{"MainThread", "/usr/local/bin/node", "node:MainThread"},                       // a runtime names its main thread
		{"build.sh", "/usr/bin/bash", "bash:build.sh"},                                 // a script, and its interpreter
		{"python3.12", "/usr/bin/python3.12", "python3.12"},                            // the same name
		{"chrome_crashpad", "/opt/chrome_crashpad_handler", "chrome_crashpad_handler"}, // a comm cut at 15 bytes
		{"esbuild", "/work/node_modules/.bin/esbuild (deleted)", "esbuild"},
		{"sh", "", "sh"},  // no program to read: the comm
		{"sh", "/", "sh"}, // a program with no file name: the comm
		{"x\x01", "/bin/a\x02b", "a\ufffdb:x\ufffd"},
	} {
		proc(pid+1, c.comm, c.exe)
		got, ok := ReadStatus(root, pid+1)
		if !ok || got.Name != c.want {
			t.Errorf("comm %q, exe %q: got %q, %v; want %q", c.comm, c.exe, got.Name, ok, c.want)
		}
	}
}

// A name is bounded as the Harness measures it, in bytes of JSON text (guest.proto): a process of
// the Sandbox that names itself with control bytes, quotes or backslashes does not make the Harness
// drop the whole `top` of the kill (ADR-0087).
func TestANameFitsTheHarnessBoundAsJSONText(t *testing.T) {
	jsonBytes := func(s string) int {
		var b bytes.Buffer
		e := json.NewEncoder(&b)
		e.SetEscapeHTML(false) // as JSON.stringify: < > & are not escaped
		if err := e.Encode(s); err != nil {
			t.Fatal(err)
		}
		return b.Len() - 3 // the quotes and the newline of Encode
	}
	for _, raw := range []string{
		strings.Repeat("\x01", 15), // prctl(PR_SET_NAME): 90 bytes of JSON text as \u0001
		strings.Repeat("\x1b", 64),
		strings.Repeat(`"`, 40),
		strings.Repeat(`\`, 40),
		strings.Repeat("é", 40),
	} {
		n := name(raw)
		if got := jsonBytes(n); got > MaxNameBytes {
			t.Errorf("name(%q) = %q: %d bytes of JSON text, more than %d", raw, n, got, MaxNameBytes)
		}
		if n == "" {
			t.Errorf("name(%q) is empty", raw)
		}
	}
	if n := name("\x01\x01node"); n != "\uFFFD\uFFFDnode" {
		t.Errorf("got %q: a control character is U+FFFD, the rest is kept", n)
	}
	if n := name(strings.Repeat(`"`, 40)); n != strings.Repeat(`"`, 32) {
		t.Errorf("got %q: a quote is two bytes of JSON text", n)
	}
}

// Against the real /proc: a stopped child of the test (the test binary, whose Go runtime holds
// anon memory; `sleep` holds none) is read with its name and a size, and SIGKILL ends it.
func TestStopPidsAndTopOfARealProcess(t *testing.T) {
	if os.Getenv("JR2_MEMGUARD_SLEEP") == "1" {
		time.Sleep(time.Minute)
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run", "^TestStopPidsAndTopOfARealProcess$")
	cmd.Env = append(os.Environ(), "JR2_MEMGUARD_SLEEP=1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	pid := cmd.Process.Pid
	// The child's runtime has started when it holds anon memory.
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if p, ok := ReadStatus("/proc", pid); ok && p.Bytes > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the child holds no anon memory")
		}
	}
	StopPids([]int{pid})
	deadline := time.Now().Add(5 * time.Second)
	for !stoppedState(pid) {
		if time.Now().After(deadline) {
			t.Fatal("the child was not stopped")
		}
		time.Sleep(time.Millisecond)
	}
	got := Top("/proc", []int{pid, 1 << 30})
	if len(got) != 1 || got[0].Name != comm(filepath.Base(os.Args[0])) || got[0].Bytes == 0 {
		t.Fatalf("got %v", got)
	}
	if KillPids([]int{pid}) != 1 {
		t.Fatal("the SIGKILL of a stopped process")
	}
	_ = cmd.Wait()
	if ws, _ := cmd.ProcessState.Sys().(syscall.WaitStatus); !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
		t.Fatalf("the child ended %v", cmd.ProcessState)
	}
}

// comm is a program's name as the kernel keeps it: at most 15 bytes.
func comm(name string) string { return name[:min(len(name), 15)] }

func stoppedState(pid int) bool {
	raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		return false
	}
	s := string(raw)
	i := strings.LastIndexByte(s, ')')
	return i >= 0 && i+2 < len(s) && s[i+2] == 'T'
}
