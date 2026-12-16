package memguard

import (
	"bytes"
	"cmp"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

// The top processes of a kill of the guard (ADR-0087): before it kills, the guard names the few
// processes of the Agent that held the most memory, for a person who reads the run's record later.
// What the Agent reads does not change. A name is the file name of the process's program, with its
// `comm` when the two differ (label), so it is data of the Sandbox: the Harness and the
// Orchestrator bound it and escape it.
//
// The guard is on the path to a kill that must come before the kernel's, so the read has bounds:
// the guard first stops each process that it will kill (SIGSTOP), so that none grows during the
// read; then it reads at most MaxRead of them, for at most ReadBudget; then it reports and kills.
// A pid that it cannot read (it ended, or `hidepid` hides it) is left out, and the kill always
// happens.

// MaxTop is the most processes that one kill names, largest first: the Harness's
// `MAX_TOP_PROCESSES` (wire.ts).
const MaxTop = 5

// MaxRead is the most pids whose status the guard reads for one kill.
const MaxRead = 64

// ReadBudget is the longest time that the guard reads statuses for one kill. A read that starts
// within it ends; no read starts after it.
var ReadBudget = 5 * time.Millisecond

// MaxNameBytes is the most bytes of JSON text of a name that the guard sends. A longer name is cut
// at a UTF-8 boundary (the Harness's `fitsWire(name, 64)`).
const MaxNameBytes = 64

// Process is one of the top processes of a kill: its name (label, data of the Sandbox) and its
// size, `RssAnon` + `RssShmem` of `/proc/<pid>/status`: the memory that the guard reads in the
// cgroup (anon + shmem), less the page cache.
type Process struct {
	Name  string
	Bytes uint64
}

// StopPids sends SIGSTOP to each pid. A pid that has ended is not an error. A stopped process
// takes SIGKILL as a running one does.
func StopPids(pids []int) {
	for _, pid := range pids {
		_ = syscall.Kill(pid, syscall.SIGSTOP)
	}
}

// Top reads the status of the processes of pids under the proc folder root (`/proc` in a pod), at
// most MaxRead of them for at most ReadBudget, and gives the MaxTop largest, largest first.
func Top(root string, pids []int) []Process {
	return topOf(func(pid int) (Process, bool) { return ReadStatus(root, pid) }, pids, time.Now, ReadBudget)
}

// topOf is Top with its read and its clock as seams.
func topOf(read func(int) (Process, bool), pids []int, now func() time.Time, budget time.Duration) []Process {
	var out []Process
	start := now()
	for i, pid := range pids {
		if i >= MaxRead || now().Sub(start) >= budget {
			break
		}
		if p, ok := read(pid); ok {
			out = append(out, p)
		}
	}
	slices.SortStableFunc(out, func(a, b Process) int { return cmp.Compare(b.Bytes, a.Bytes) })
	if len(out) > MaxTop {
		out = out[:MaxTop:MaxTop]
	}
	return out
}

// ReadStatus reads the name (label, name) and the size of the process pid under `<root>/<pid>`.
// False when its status cannot be read, or has no `Name` or no `RssAnon` (a kernel thread, or a
// process that has ended and is not reaped).
func ReadStatus(root string, pid int) (Process, bool) {
	dir := filepath.Join(root, strconv.Itoa(pid))
	p, ok := readStatus(dir)
	if !ok {
		return Process{}, false
	}
	p.Name = name(label(dir, p.Name))
	return p, true
}

// label is the name of a process for a person: the file name of its program (`<dir>/exe`), and its
// `comm` after a `:` when the two differ. The kernel cuts a `comm` at 15 bytes, so a `comm` that
// starts the program's name is the same name. A runtime gives its main thread a `comm` of its own
// (Node.js: `MainThread`), and a script has its own name as `comm` and its interpreter as program,
// so each of the two alone can hide what ran. When the guard cannot read the program (the process
// ended, or it is not the guard's to read), the label is the `comm`.
func label(dir, comm string) string {
	exe, err := os.Readlink(filepath.Join(dir, "exe"))
	if err != nil {
		return comm
	}
	exe = filepath.Base(strings.TrimSuffix(exe, " (deleted)"))
	if exe == "" || exe == "." || exe == "/" {
		return comm
	}
	if comm == "" || strings.HasPrefix(exe, comm) {
		return exe
	}
	return exe + ":" + comm
}

// readStatus reads the `comm`, as the kernel writes it, and the size from `<dir>/status`.
func readStatus(dir string) (Process, bool) {
	raw, err := os.ReadFile(filepath.Join(dir, "status"))
	if err != nil {
		return Process{}, false
	}
	var p Process
	var named, anon bool
	for len(raw) > 0 {
		line := raw
		if i := bytes.IndexByte(raw, '\n'); i >= 0 {
			line, raw = raw[:i], raw[i+1:]
		} else {
			raw = nil
		}
		key, value, ok := bytes.Cut(line, []byte{':'})
		if !ok {
			continue
		}
		switch string(key) {
		case "Name":
			p.Name = string(bytes.TrimSpace(value))
			named = true
		case "RssAnon":
			n, ok := kib(value)
			if !ok {
				return Process{}, false
			}
			p.Bytes += n
			anon = true
		case "RssShmem":
			if n, ok := kib(value); ok {
				p.Bytes += n
			}
			// The last field that the guard needs: the kernel writes it after RssAnon.
			if named && anon {
				return p, true
			}
		}
	}
	return p, named && anon
}

// kib reads a value of the form `  123 kB` as bytes.
func kib(value []byte) (uint64, bool) {
	text := strings.TrimSuffix(strings.TrimSpace(string(value)), " kB")
	n, err := strconv.ParseUint(strings.TrimSpace(text), 10, 64)
	if err != nil {
		return 0, false
	}
	return n << 10, true
}

// name is a label as the guard sends it: valid UTF-8, with each control character (below U+0020)
// as U+FFFD, and at most MaxNameBytes bytes of JSON text. The Harness measures a name as the JSON
// text of the string (`fitsWire`), so `"` and `\` count two bytes, and a control character would
// count six: `/proc/<pid>/status` escapes only some of them, and a process of the Sandbox sets its
// own `comm` (PR_SET_NAME) and names its own program file. Out of that bound, the Harness drops
// the kill's whole `top` (ADR-0087).
func name(raw string) string {
	var b strings.Builder
	size := 0
	for _, r := range strings.ToValidUTF8(raw, "\uFFFD") {
		if r < 0x20 {
			r = utf8.RuneError
		}
		cost := utf8.RuneLen(r)
		if r == '"' || r == '\\' {
			cost = 2
		}
		if size+cost > MaxNameBytes {
			break
		}
		size += cost
		b.WriteRune(r)
	}
	return b.String()
}
