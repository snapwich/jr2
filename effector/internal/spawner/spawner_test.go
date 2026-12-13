package spawner

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// The test binary doubles as the serving process: `spawner` serves the channel on its stdin and
// stdout, as the guest agent serves it on a connection (package guest).
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "spawner" {
		syscall.Exit(ServeWith(os.Stdin, os.Stdout, os.Stderr, Options{}))
	}
	// A run under nohup starts with SIGHUP ignored, and an ignored signal stays ignored across exec,
	// so no spawn would get its terminal's hang-up. A handler of the test's own is reset to the
	// default at exec, so each spawner and its spawns start with the default, as in a pod.
	signal.Notify(make(chan os.Signal, 1), syscall.SIGHUP)
	os.Exit(m.Run())
}

// harness is the test's side of one spawner's channel.
type harness struct {
	t      *testing.T
	cmd    *exec.Cmd
	in     *os.File
	stderr *lockedBuffer
	frames chan map[string]any
	// held are frames that arrived while the test waited for another id.
	held []map[string]any
	// ended is closed when the spawner has ended; err is then its exit.
	ended chan struct{}
	err   error
}

// lockedBuffer is the spawner's stderr, which os/exec writes while a test reads it.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// wait is the spawner's exit, or false when it has not ended within d.
func (h *harness) wait(d time.Duration) (error, bool) {
	select {
	case <-h.ended:
		return h.err, true
	case <-time.After(d):
		return nil, false
	}
}

// socketPair is one end for the test and one for the spawner, as Node's `stdio: "pipe"` makes.
func socketPair(t *testing.T) (mine, theirs *os.File) {
	t.Helper()
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	return os.NewFile(uintptr(fds[0]), "mine"), os.NewFile(uintptr(fds[1]), "theirs")
}

// start runs the spawner in a process of its own. extra are its fds from 3 on, which it inherits
// with no close-on-exec.
func start(t *testing.T, extra ...*os.File) *harness {
	t.Helper()
	args := []string{"spawner"}
	inMine, inTheirs := socketPair(t)
	outMine, outTheirs := socketPair(t)
	h := &harness{t: t, in: inMine, stderr: &lockedBuffer{}, frames: make(chan map[string]any, 1024),
		ended: make(chan struct{})}
	h.cmd = exec.Command(os.Args[0], args...)
	h.cmd.Stdin, h.cmd.Stdout, h.cmd.Stderr = inTheirs, outTheirs, h.stderr
	h.cmd.ExtraFiles = extra
	if err := h.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	_ = inTheirs.Close()
	_ = outTheirs.Close()
	go func() {
		r := bufio.NewReader(outMine)
		for {
			line, err := r.ReadBytes('\n')
			if len(line) > 0 {
				var f map[string]any
				if err := json.Unmarshal(line, &f); err != nil {
					h.frames <- map[string]any{"op": "bad-json", "line": string(line)}
				} else {
					h.frames <- f
				}
			}
			if err != nil {
				close(h.frames)
				return
			}
		}
	}()
	go func() {
		h.err = h.cmd.Wait()
		close(h.ended)
	}()
	t.Cleanup(func() {
		_ = h.in.Close()
		if _, ok := h.wait(5 * time.Second); !ok {
			_ = h.cmd.Process.Kill()
		}
	})
	return h
}

func (h *harness) send(frame any) {
	h.t.Helper()
	var b []byte
	if s, ok := frame.(string); ok {
		b = []byte(s)
	} else {
		var err error
		if b, err = json.Marshal(frame); err != nil {
			h.t.Fatal(err)
		}
	}
	if _, err := h.in.Write(append(b, '\n')); err != nil {
		h.t.Fatal(err)
	}
}

// next is the next frame for id, within 10 s. A frame for another id is held for its own call.
func (h *harness) next(id string) map[string]any {
	h.t.Helper()
	for i, f := range h.held {
		if f["id"] == id {
			h.held = append(h.held[:i], h.held[i+1:]...)
			return f
		}
	}
	deadline := time.After(10 * time.Second)
	for {
		select {
		case f, ok := <-h.frames:
			if !ok {
				h.t.Fatalf("the channel ended while waiting for %s; stderr: %s", id, h.stderr.String())
			}
			if f["id"] == id {
				return f
			}
			h.held = append(h.held, f)
		case <-deadline:
			h.t.Fatalf("no frame for %s; stderr: %s", id, h.stderr.String())
		}
	}
}

// result is a spawn's whole answer: its pid, its output and its exit frame.
type result struct {
	pid            int
	stdout, stderr string
	exit           map[string]any
}

// collect reads the frames of spawn id up to its exit frame.
func (h *harness) collect(id string) result {
	h.t.Helper()
	var r result
	f := h.next(id)
	if f["op"] != "started" {
		h.t.Fatalf("%s: got %v, not started", id, f)
	}
	r.pid = int(f["pid"].(float64))
	for {
		f := h.next(id)
		switch f["op"] {
		case "out":
			b, err := base64.StdEncoding.DecodeString(f["data"].(string))
			if err != nil {
				h.t.Fatal(err)
			}
			if f["stream"] == "stdout" {
				r.stdout += string(b)
			} else {
				r.stderr += string(b)
			}
		case "exit":
			r.exit = f
			return r
		default:
			h.t.Fatalf("%s: unexpected frame %v", id, f)
		}
	}
}

var path = "/usr/local/bin:/usr/bin:/bin"

func spawnFrame(id string, argv ...string) map[string]any {
	return map[string]any{"op": "spawn", "id": id, "argv": argv, "env": map[string]string{"PATH": path}, "cwd": "/"}
}

func gone(pid int) bool {
	for range 100 {
		if err := syscall.Kill(pid, 0); err == syscall.ESRCH {
			return true
		}
		if b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat"); err == nil {
			fields := strings.Fields(string(b[bytes.LastIndexByte(b, ')')+1:]))
			if len(fields) > 0 && fields[0] == "Z" {
				return true
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	return false
}

// A spawn runs argv with exactly the env it names, in its cwd, and answers started, its output on
// each stream, and its exit code.
func TestASpawnRunsArgvWithItsEnvAndCwdAndAnswersItsOutputAndExit(t *testing.T) {
	h := start(t)
	dir := t.TempDir()
	h.send(map[string]any{"op": "spawn", "id": "1", "argv": []string{"sh", "-c", "env | sort; pwd; echo err >&2; exit 3"},
		"env": map[string]string{"PATH": path, "A_NAME": "a value"}, "cwd": dir})
	r := h.collect("1")
	want := "A_NAME=a value\nPATH=" + path + "\n"
	if !strings.HasPrefix(r.stdout, want) || !strings.Contains(r.stdout, dir+"\n") || r.stderr != "err\n" {
		t.Fatalf("stdout %q stderr %q", r.stdout, r.stderr)
	}
	if lines := strings.Split(strings.TrimSpace(r.stdout), "\n"); len(lines) != 4 {
		// sh itself adds PWD; nothing else of the spawner's own env.
		t.Fatalf("the child's env is not the frame's: %q", r.stdout)
	}
	if r.exit["code"] != float64(3) || r.exit["signal"] != nil {
		t.Fatalf("exit %v", r.exit)
	}
}

// The out frames keep the order in which the child wrote to its two streams: a write to stdout
// that comes before a write to stderr is never sent after it. (When both pipes hold output at one
// read, no reader can know the order; the spawner sends stdout first.) Many spawns at once load
// the host, as a loaded test run does.
func TestOutFramesKeepTheOrderOfTheTwoStreams(t *testing.T) {
	h := start(t)
	const n = 30
	for i := range n {
		h.send(spawnFrame(strconv.Itoa(i), "sh", "-c", "echo out; echo err >&2"))
	}
	for i := range n {
		id := strconv.Itoa(i)
		if f := h.next(id); f["op"] != "started" {
			t.Fatalf("%s: got %v, not started", id, f)
		}
		var order []string
		for {
			f := h.next(id)
			if f["op"] == "exit" {
				break
			}
			b, _ := base64.StdEncoding.DecodeString(f["data"].(string))
			order = append(order, f["stream"].(string)+":"+string(b))
		}
		if got := strings.Join(order, ""); got != "stdout:out\nstderr:err\n" {
			t.Fatalf("%s: the frames are out of order: %q", id, got)
		}
	}
}

// stdin: a spawn with stdin true reads what the stdin frames send, and ends at stdin-end; one with
// stdin false reads /dev/null.
func TestStdinFramesReachTheChild(t *testing.T) {
	h := start(t)
	f := spawnFrame("cat", "cat")
	f["stdin"] = true
	h.send(f)
	h.send(map[string]any{"op": "stdin", "id": "cat", "data": base64.StdEncoding.EncodeToString([]byte("one "))})
	h.send(map[string]any{"op": "stdin", "id": "cat", "data": base64.StdEncoding.EncodeToString([]byte("two"))})
	h.send(map[string]any{"op": "stdin-end", "id": "cat"})
	if r := h.collect("cat"); r.stdout != "one two" || r.exit["code"] != float64(0) {
		t.Fatalf("%+v", r)
	}
	h.send(spawnFrame("null", "cat"))
	if r := h.collect("null"); r.stdout != "" || r.exit["code"] != float64(0) {
		t.Fatalf("%+v", r)
	}
}

// Each spawn leads its own process group, and a signal frame reaches the whole group: the shell and
// the process that it started.
func TestASignalReachesTheSpawnsProcessGroup(t *testing.T) {
	h := start(t)
	h.send(spawnFrame("g", "sh", "-c", "sleep 100 & echo $!; wait"))
	started := h.next("g")
	pid := int(started["pid"].(float64))
	if pgid, err := syscall.Getpgid(pid); err != nil || pgid != pid {
		t.Fatalf("the child does not lead its own group: pgid %d %v", pgid, err)
	}
	out := h.next("g")
	b, _ := base64.StdEncoding.DecodeString(out["data"].(string))
	sleeper, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil {
		t.Fatalf("%v: %q", err, b)
	}
	h.send(map[string]any{"op": "signal", "id": "g", "signal": "SIGTERM"})
	if exit := h.next("g"); exit["op"] != "exit" || exit["signal"] != "SIGTERM" || exit["code"] != nil {
		t.Fatalf("exit %v", exit)
	}
	if !gone(sleeper) {
		t.Fatal("the process the shell started is alive")
	}
}

// A process that the spawn leaves running holds the pipes open; exit still comes, and the group can
// be signalled by the spawn's id after it.
func TestExitComesWhileABackgroundProcessHoldsThePipes(t *testing.T) {
	h := start(t)
	h.send(spawnFrame("bg", "sh", "-c", "sleep 100 & echo $!"))
	began := time.Now()
	r := h.collect("bg")
	if time.Since(began) > 5*time.Second || r.exit["code"] != float64(0) {
		t.Fatalf("exit %v after %v", r.exit, time.Since(began))
	}
	sleeper, err := strconv.Atoi(strings.TrimSpace(r.stdout))
	if err != nil {
		t.Fatal(err)
	}
	if syscall.Kill(sleeper, 0) != nil {
		t.Fatal("the background process ended with the shell")
	}
	h.send(map[string]any{"op": "signal", "id": "bg", "signal": "SIGKILL"})
	if !gone(sleeper) {
		t.Fatal("a signal after exit did not reach the group")
	}
}

// What cannot start answers error with its errno, and the spawner goes on.
func TestASpawnThatCannotStartAnswersItsErrno(t *testing.T) {
	h := start(t)
	h.send(spawnFrame("missing", "no-such-program-jr2"))
	if f := h.next("missing"); f["op"] != "error" || f["code"] != "ENOENT" {
		t.Fatalf("%v", f)
	}
	f := spawnFrame("cwd", "true")
	f["cwd"] = "/no/such/folder"
	h.send(f)
	if f := h.next("cwd"); f["op"] != "error" || f["code"] != "ENOENT" {
		t.Fatalf("%v", f)
	}
	h.send(spawnFrame("ok", "true"))
	if r := h.collect("ok"); r.exit["code"] != float64(0) {
		t.Fatalf("%+v", r)
	}
}

// read, write, stat, readdir and unlink: a write makes the missing folders; a read answers the
// bytes; a stat answers the kind, the size and the real path; a readdir answers the sorted names; an
// unlink removes a link's own name and not what it names, and removes no folder; a failure answers
// the errno.
func TestFileOps(t *testing.T) {
	h := start(t)
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "a", "b", "f.txt")
	data := []byte("bytes \x00\xff of a file\n")
	h.send(map[string]any{"op": "write", "id": "w", "path": file, "data": base64.StdEncoding.EncodeToString(data)})
	if f := h.next("w"); f["op"] != "ok" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "read", "id": "r", "path": file})
	f := h.next("r")
	if got, _ := base64.StdEncoding.DecodeString(fmt.Sprint(f["data"])); f["op"] != "ok" || !bytes.Equal(got, data) {
		t.Fatalf("%v", f)
	}
	if err := os.Symlink(file, filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	h.send(map[string]any{"op": "stat", "id": "s", "path": filepath.Join(dir, "link")})
	if f := h.next("s"); f["op"] != "ok" || f["kind"] != "file" || f["size"] != float64(len(data)) ||
		f["realpath"] != file || f["mtimeMs"] == nil {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "stat", "id": "d", "path": dir})
	if f := h.next("d"); f["kind"] != "directory" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "readdir", "id": "ls", "path": dir})
	if f := h.next("ls"); f["op"] != "ok" || fmt.Sprint(f["names"]) != "[a link]" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "readdir", "id": "ls-empty", "path": filepath.Join(dir, "a", "b", "c")})
	if f := h.next("ls-empty"); f["op"] != "error" || f["code"] != "ENOENT" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "unlink", "id": "rm-link", "path": filepath.Join(dir, "link")})
	if f := h.next("rm-link"); f["op"] != "ok" {
		t.Fatalf("%v", f)
	}
	if _, err := os.Lstat(filepath.Join(dir, "link")); !os.IsNotExist(err) {
		t.Fatal("the link is still there")
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatalf("the unlink of a link removed what it names: %v", err)
	}
	for id, frame := range map[string]map[string]any{
		"ENOENT":  {"op": "read", "path": filepath.Join(dir, "none")},
		"EISDIR":  {"op": "read", "path": dir},
		"EINVAL":  {"op": "stat", "path": "relative/path"},
		"ENOTDIR": {"op": "readdir", "path": file},
		// unlink(2) of a folder: Linux answers EISDIR; the folder stays.
		"unlink-dir":     {"op": "unlink", "path": filepath.Join(dir, "a")},
		"unlink-missing": {"op": "unlink", "path": filepath.Join(dir, "none")},
		"unlink-rel":     {"op": "unlink", "path": "relative"},
		"readdir-rel":    {"op": "readdir", "path": "relative"},
	} {
		frame["id"] = id
		h.send(frame)
		want := map[string]string{"unlink-dir": "EISDIR", "unlink-missing": "ENOENT", "unlink-rel": "EINVAL",
			"readdir-rel": "EINVAL"}[id]
		if want == "" {
			want = id
		}
		if f := h.next(id); f["op"] != "error" || f["code"] != want || f["message"] == "" {
			t.Errorf("%s: %v", id, f)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "a", "b", "f.txt")); err != nil {
		t.Fatalf("the unlink of a folder removed it: %v", err)
	}
}

// `read` with `max`: a file of at most `max` bytes is read whole; a longer one answers ETOOLARGE and
// sends none of its bytes; so does a file that stat gives as 0 bytes and that reads longer (a file of
// /proc). A `max` below 0 is EINVAL.
func TestReadWithMax(t *testing.T) {
	h := start(t)
	dir := t.TempDir()
	file := filepath.Join(dir, "f")
	if err := os.WriteFile(file, []byte("0123456789"), 0o644); err != nil {
		t.Fatal(err)
	}
	h.send(map[string]any{"op": "read", "id": "fits", "path": file, "max": 10})
	if f := h.next("fits"); f["op"] != "ok" || f["data"] != base64.StdEncoding.EncodeToString([]byte("0123456789")) {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "read", "id": "big", "path": file, "max": 9})
	if f := h.next("big"); f["op"] != "error" || f["code"] != "ETOOLARGE" || f["data"] != nil ||
		!strings.Contains(fmt.Sprint(f["message"]), "10 bytes, more than 9") {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "read", "id": "proc", "path": "/proc/self/status", "max": 16})
	if f := h.next("proc"); f["op"] != "error" || f["code"] != "ETOOLARGE" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "read", "id": "neg", "path": file, "max": -1})
	if f := h.next("neg"); f["op"] != "error" || f["code"] != "EINVAL" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "read", "id": "dir", "path": dir, "max": 100})
	if f := h.next("dir"); f["op"] != "error" || f["code"] != "EISDIR" {
		t.Fatalf("%v", f)
	}
}

// `lstat` does not follow a link: a link answers the kind `link` and the text it holds, a link
// that names nothing too; a file and a folder answer as `stat` does, with no realpath.
func TestLstat(t *testing.T) {
	h := start(t)
	dir := t.TempDir()
	file := filepath.Join(dir, "f")
	if err := os.WriteFile(file, []byte("abc"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("f", filepath.Join(dir, "rel")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/nowhere/at/all", filepath.Join(dir, "dangling")); err != nil {
		t.Fatal(err)
	}
	h.send(map[string]any{"op": "lstat", "id": "rel", "path": filepath.Join(dir, "rel")})
	if f := h.next("rel"); f["op"] != "ok" || f["kind"] != "link" || f["target"] != "f" || f["size"] != float64(1) || f["mtimeMs"] == nil {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "lstat", "id": "dangling", "path": filepath.Join(dir, "dangling")})
	if f := h.next("dangling"); f["kind"] != "link" || f["target"] != "/nowhere/at/all" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "lstat", "id": "file", "path": file})
	if f := h.next("file"); f["kind"] != "file" || f["size"] != float64(3) || f["target"] != nil || f["realpath"] != nil {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "lstat", "id": "dir", "path": dir})
	if f := h.next("dir"); f["kind"] != "directory" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "lstat", "id": "none", "path": filepath.Join(dir, "none")})
	if f := h.next("none"); f["op"] != "error" || f["code"] != "ENOENT" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "lstat", "id": "rel-path", "path": "relative"})
	if f := h.next("rel-path"); f["op"] != "error" || f["code"] != "EINVAL" {
		t.Fatalf("%v", f)
	}
}

// A frame with an id and a wrong op or field answers EINVAL and the channel goes on; a second spawn
// with an id in use is refused. A frame that is not JSON, or has no id, ends the spawner: the two
// sides no longer agree.
func TestAnInvalidFrame(t *testing.T) {
	h := start(t)
	for id, frame := range map[string]map[string]any{
		"op":     {"op": "fly"},
		"argv":   {"op": "spawn", "argv": []string{}},
		"signal": {"op": "signal", "signal": "SIGNOPE"},
		"data":   {"op": "write", "path": "/x", "data": "not base64!"},
	} {
		frame["id"] = id
		h.send(frame)
		if f := h.next(id); f["op"] != "error" || f["code"] != "EINVAL" {
			t.Errorf("%s: %v", id, f)
		}
	}
	h.send(spawnFrame("dup", "sleep", "1"))
	h.next("dup")
	h.send(spawnFrame("dup", "true"))
	if f := h.next("dup"); f["op"] != "error" || f["code"] != "EINVAL" {
		t.Fatalf("a second spawn with an id in use: %v", f)
	}
	for _, bad := range []any{"this is not json", map[string]any{"op": "read", "path": "/x"},
		map[string]any{"op": "read", "id": 7, "path": "/x"}} {
		h := start(t)
		h.send(bad)
		err, ok := h.wait(5 * time.Second)
		if !ok {
			t.Fatalf("%v: the spawner went on", bad)
		}
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 2 {
			t.Fatalf("%v: the spawner ended with %v", bad, err)
		}
	}
}

// A child holds no fd of the channel: its open fds are its own pipes and /dev/null, and none is a
// socket.
func TestAChildHoldsNoFdOfTheChannel(t *testing.T) {
	h := start(t)
	h.send(spawnFrame("fds", "sh", "-c", `for f in /proc/$$/fd/*; do echo "$f $(readlink "$f")"; done`))
	r := h.collect("fds")
	if strings.Contains(r.stdout, "socket:") || r.exit["code"] != float64(0) {
		t.Fatalf("the child holds a socket: %q", r.stdout)
	}
	if n := len(strings.Split(strings.TrimSpace(r.stdout), "\n")); n > 4 {
		// 0, 1, 2 and the one the glob read, at most.
		t.Fatalf("the child holds more fds than its own: %q", r.stdout)
	}
}

// A child holds no fd that the serving process inherited from its parent with no close-on-exec, as
// the guest agent can from the container runtime: the spawn names its 0, 1 and 2, and nothing more.
func TestAChildHoldsNoFdThatTheSpawnerInherited(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeAll(r, w) })
	inherited, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(int(w.Fd())))
	if err != nil {
		t.Fatal(err)
	}
	// The spawner gets the pipe as its fd 3, with no close-on-exec.
	h := start(t, w)
	h.send(spawnFrame("fds", "sh", "-c", `for f in /proc/$$/fd/*; do echo "$f $(readlink "$f")"; done`))
	got := h.collect("fds")
	if got.exit["code"] != float64(0) {
		t.Fatalf("the child ended with %v: %q", got.exit, got.stderr)
	}
	if strings.Contains(got.stdout, inherited) {
		t.Fatalf("the child holds the spawner's inherited fd %s: %q", inherited, got.stdout)
	}
}

// When the channel ends, the spawner ends with 0, and what it started runs on.
func TestWhatTheSpawnerStartedRunsOnAfterIt(t *testing.T) {
	h := start(t)
	h.send(spawnFrame("long", "sleep", "100"))
	pid := int(h.next("long")["pid"].(float64))
	t.Cleanup(func() { _ = syscall.Kill(-pid, syscall.SIGKILL) })
	_ = h.in.Close()
	err, ok := h.wait(5 * time.Second)
	if !ok {
		t.Fatal("the spawner did not end with its channel")
	}
	if err != nil {
		t.Fatalf("the spawner ended with %v: %s", err, h.stderr.String())
	}
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("the process ended with the spawner: %v", err)
	}
}

// A tied spawn ends with the channel: its process group is killed and its process is reaped before
// the spawner ends, so nothing that it started writes on after the end (a step's git, ADR-0075). An
// untied spawn runs on.
func TestATiedSpawnEndsWithTheChannelAndIsReapedFirst(t *testing.T) {
	h := start(t)
	tied := spawnFrame("tied", "sh", "-c", "sleep 100 & sleep 100")
	tied["tied"] = true
	h.send(tied)
	tiedPid := int(h.next("tied")["pid"].(float64))
	t.Cleanup(func() { _ = syscall.Kill(-tiedPid, syscall.SIGKILL) })
	h.send(spawnFrame("free", "sleep", "100"))
	freePid := int(h.next("free")["pid"].(float64))
	t.Cleanup(func() { _ = syscall.Kill(-freePid, syscall.SIGKILL) })
	_ = h.in.Close()
	if _, ok := h.wait(15 * time.Second); !ok {
		t.Fatal("the spawner did not end with its channel")
	}
	// The spawner reaped the tied process before it ended: it is gone at once, with no wait here.
	if err := syscall.Kill(tiedPid, 0); err != syscall.ESRCH {
		t.Fatalf("the tied spawn's process is still there after the spawner ended: %v", err)
	}
	// Each process of its group got the SIGKILL.
	if !gone(-tiedPid) {
		t.Fatal("a process of the tied spawn's group runs on")
	}
	if err := syscall.Kill(freePid, 0); err != nil {
		t.Fatalf("the untied spawn ended with the spawner: %v", err)
	}
}

// A spawn with a tty runs on a pseudo-terminal of its own: its controlling terminal, at the size
// that the spawn and each resize name. Its stdin frames are typed on it, and its output comes on
// stdout, the terminal's echo included.
func TestATtySpawnRunsOnATerminalOfItsOwn(t *testing.T) {
	h := start(t)
	f := spawnFrame("tty", "sh", "-c", `tty; stty size; read a; stty size; echo "got $a"; echo $$ $(cut -d" " -f6 /proc/$$/stat)`)
	f["tty"] = map[string]int{"rows": 24, "cols": 80}
	h.send(f)
	started := h.next("tty")
	if started["op"] != "started" {
		t.Fatalf("not started: %v", started)
	}
	pid := int(started["pid"].(float64))
	var out string
	for !strings.Contains(out, "24 80") {
		g := h.next("tty")
		if g["op"] != "out" || g["stream"] != "stdout" {
			t.Fatalf("before the size: %v (output %q)", g, out)
		}
		b, _ := base64.StdEncoding.DecodeString(g["data"].(string))
		out += string(b)
	}
	if !strings.Contains(out, "/dev/pts/") {
		t.Fatalf("no terminal: %q", out)
	}
	h.send(map[string]any{"op": "resize", "id": "tty", "rows": 40, "cols": 100})
	h.send(map[string]any{"op": "stdin", "id": "tty", "data": base64.StdEncoding.EncodeToString([]byte("hello\n"))})
	for {
		g := h.next("tty")
		if g["op"] == "exit" {
			if g["code"] != float64(0) {
				t.Fatalf("exit: %v (output %q)", g, out)
			}
			break
		}
		b, _ := base64.StdEncoding.DecodeString(g["data"].(string))
		out += string(b)
	}
	for _, want := range []string{"40 100", "got hello", fmt.Sprintf("%d %d", pid, pid)} {
		if !strings.Contains(strings.Join(strings.Fields(out), " "), want) {
			t.Fatalf("no %q in %q", want, out)
		}
	}
	// A resize of a spawn that ended, or one with no tty, does nothing; a bad size is EINVAL.
	h.send(map[string]any{"op": "resize", "id": "tty", "rows": 10, "cols": 10})
	h.send(map[string]any{"op": "resize", "id": "bad", "rows": 0, "cols": 10})
	if g := h.next("bad"); g["op"] != "error" || g["code"] != "EINVAL" {
		t.Fatalf("a bad size: %v", g)
	}
	bad := spawnFrame("bad-spawn", "true")
	bad["tty"] = map[string]int{"rows": 0, "cols": 80}
	h.send(bad)
	if g := h.next("bad-spawn"); g["op"] != "error" || g["code"] != "EINVAL" {
		t.Fatalf("a spawn with a bad size: %v", g)
	}
}

// The terminal ends with the spawn: a job that the shell left in the background gets the hang-up,
// and the exit frame does not wait for it.
func TestATtySpawnsTerminalHangsUpAtItsExit(t *testing.T) {
	h := start(t)
	f := spawnFrame("tty", "sh", "-c", "sleep 100 & echo $!")
	f["tty"] = map[string]int{"rows": 24, "cols": 80}
	h.send(f)
	r := h.collect("tty")
	if r.exit["code"] != float64(0) {
		t.Fatalf("exit: %+v", r)
	}
	bg, err := strconv.Atoi(strings.TrimSpace(r.stdout))
	if err != nil {
		t.Fatalf("no pid: %q", r.stdout)
	}
	if !gone(bg) {
		_ = syscall.Kill(bg, syscall.SIGKILL)
		t.Fatalf("the background job %d outlived its terminal", bg)
	}
}

// Many spawns at once each answer their own output and exit, and the frames of one never carry
// another's bytes.
func TestConcurrentSpawnsKeepTheirOwnFrames(t *testing.T) {
	h := start(t)
	const n = 20
	for i := range n {
		h.send(spawnFrame("c"+strconv.Itoa(i), "sh", "-c", fmt.Sprintf("for j in 1 2 3; do echo %d-$j; done", i)))
	}
	var mu sync.Mutex
	got := map[string]string{}
	exits := 0
	deadline := time.After(20 * time.Second)
	for exits < n {
		select {
		case f := <-h.frames:
			id := fmt.Sprint(f["id"])
			switch f["op"] {
			case "out":
				b, _ := base64.StdEncoding.DecodeString(f["data"].(string))
				mu.Lock()
				got[id] += string(b)
				mu.Unlock()
			case "exit":
				exits++
			}
		case <-deadline:
			t.Fatalf("%d exits of %d", exits, n)
		}
	}
	for i := range n {
		id := "c" + strconv.Itoa(i)
		want := fmt.Sprintf("%d-1\n%d-2\n%d-3\n", i, i, i)
		if got[id] != want {
			t.Errorf("%s: %q", id, got[id])
		}
	}
}

// A paused spawn's output is not read: its pipe fills, its writes block, and no exit comes while it
// is paused, even after the grace. At the resume, all of its output comes, then its exit.
func TestAPausedSpawnsOutputWaitsForTheResume(t *testing.T) {
	h := start(t)
	const size = 8 << 20
	f := spawnFrame("big", "sh", "-c", fmt.Sprintf("read go; head -c %d /dev/zero", size))
	f["stdin"] = true
	h.send(f)
	if g := h.next("big"); g["op"] != "started" {
		t.Fatalf("not started: %v", g)
	}
	h.send(map[string]any{"op": "pause", "id": "big"})
	h.send(map[string]any{"op": "stdin", "id": "big", "data": base64.StdEncoding.EncodeToString([]byte("go\n"))})
	got := 0
	quiet := time.After(GraceAfterExit*3 + 200*time.Millisecond)
wait:
	for {
		select {
		case g, ok := <-h.frames:
			if !ok {
				t.Fatalf("the channel ended; stderr: %s", h.stderr.String())
			}
			if g["op"] == "exit" {
				t.Fatalf("an exit while paused: %v", g)
			}
			if g["op"] == "out" {
				b, _ := base64.StdEncoding.DecodeString(g["data"].(string))
				got += len(b)
			}
		case <-quiet:
			break wait
		}
	}
	// One read can land as the pause lands; no more.
	if got > 128<<10 {
		t.Fatalf("%d bytes came while paused", got)
	}
	h.send(map[string]any{"op": "resume", "id": "big"})
	r := result{}
	for {
		g := h.next("big")
		if g["op"] == "exit" {
			r.exit = g
			break
		}
		b, _ := base64.StdEncoding.DecodeString(g["data"].(string))
		got += len(b)
	}
	if got != size || r.exit["code"] != float64(0) {
		t.Fatalf("got %d bytes, exit %v", got, r.exit)
	}
	// A pause of a spawn that ended, or of no spawn, does nothing.
	h.send(map[string]any{"op": "pause", "id": "big"})
	h.send(map[string]any{"op": "resume", "id": "none"})
	h.send(spawnFrame("after", "echo", "ok"))
	if r := h.collect("after"); r.stdout != "ok\n" {
		t.Fatalf("%+v", r)
	}
}

// A spawn with oomScoreAdj is marked by the spawner itself, before its `started` frame, and its
// children inherit the mark (ADR-0061). A value out of the kernel's range is refused.
func TestOomScoreAdjMarksTheChild(t *testing.T) {
	if _, err := os.Stat("/proc/self/oom_score_adj"); err != nil {
		t.Skip("no /proc/self/oom_score_adj on this host")
	}
	h := start(t)
	frame := spawnFrame("1", "sh", "-c", "sleep 0.2; cat /proc/self/oom_score_adj; sh -c 'cat /proc/$$/oom_score_adj'")
	frame["oomScoreAdj"] = 1000
	h.send(frame)
	if r := h.collect("1"); r.stdout != "1000\n1000\n" {
		t.Fatalf("stdout %q stderr %q", r.stdout, r.stderr)
	}
	h.send(spawnFrame("2", "sh", "-c", "cat /proc/self/oom_score_adj"))
	if r := h.collect("2"); r.stdout == "1000\n" {
		t.Fatalf("a spawn with no oomScoreAdj was marked: %q", r.stdout)
	}
	bad := spawnFrame("3", "true")
	bad["oomScoreAdj"] = 1001
	h.send(bad)
	if f := h.next("3"); f["op"] != "error" || f["code"] != "EINVAL" {
		t.Fatalf("got %v", f)
	}
}

// `env` answers the serving process's start env as data, less the guest agent's own config.
func TestEnvAnswersTheStartEnvWithoutTheGuestConfig(t *testing.T) {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan int, 1)
	go func() {
		done <- ServeWith(inR, outW, io.Discard, Options{Env: []string{
			"PATH=/usr/bin", "A=b=c", "EMPTY=", "JR2_GUEST_VALUE=secret-ish", "JR2_GUEST_HARNESS=h:1", "NOEQUALS", "=x",
		}})
		_ = outW.Close()
	}()
	go func() { _, _ = inW.Write([]byte(`{"op":"env","id":"e"}` + "\n")) }()
	line, err := bufio.NewReader(outR).ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		ID  string            `json:"id"`
		Op  string            `json:"op"`
		Env map[string]string `json:"env"`
	}
	if err := json.Unmarshal(line, &f); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"PATH": "/usr/bin", "A": "b=c", "EMPTY": ""}
	if f.ID != "e" || f.Op != "ok" || fmt.Sprint(f.Env) != fmt.Sprint(want) {
		t.Fatalf("got %s", line)
	}
	_ = inW.Close()
	if code := <-done; code != 0 {
		t.Fatalf("exit %d", code)
	}
}

// A program is found on the child's PATH, and never by an empty or relative entry: the current
// folder is the Agent's. (The Harness asks the spawner to find a shell, ADR-0084.)
func TestAProgramIsFoundOnPathNeverByARelativeEntry(t *testing.T) {
	h := start(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "tool"), []byte("#!/bin/sh\necho found\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	found := map[string]any{"op": "spawn", "id": "1", "argv": []string{"tool"},
		"env": map[string]string{"PATH": ".:" + dir}, "cwd": "/"}
	h.send(found)
	if r := h.collect("1"); r.stdout != "found\n" {
		t.Fatalf("stdout %q stderr %q", r.stdout, r.stderr)
	}
	relative := map[string]any{"op": "spawn", "id": "2", "argv": []string{"tool"},
		"env": map[string]string{"PATH": ":."}, "cwd": dir}
	h.send(relative)
	if f := h.next("2"); f["op"] != "error" || f["code"] != "ENOENT" {
		t.Fatalf("got %v", f)
	}
}

// `read` and `write` never wait on a FIFO or a device: each answers ENOTREG at once, with a reason
// that names the kind, and no thread of the guest agent stays in an open (ADR-0076). A write to a
// regular file that does not exist yet still makes it.
func TestReadAndWriteRefuseAFileThatIsNotRegular(t *testing.T) {
	h := start(t)
	dir := t.TempDir()
	fifo := filepath.Join(dir, "fifo")
	if err := syscall.Mkfifo(fifo, 0o644); err != nil {
		t.Fatal(err)
	}
	data := base64.StdEncoding.EncodeToString([]byte("x"))
	began := time.Now()
	for id, frame := range map[string]map[string]any{
		"read-fifo":      {"op": "read", "path": fifo},
		"read-fifo-max":  {"op": "read", "path": fifo, "max": 10},
		"write-fifo":     {"op": "write", "path": fifo, "data": data},
		"read-device":    {"op": "read", "path": "/dev/zero", "max": 10},
		"write-device":   {"op": "write", "path": "/dev/null", "data": data},
		"read-device-nm": {"op": "read", "path": "/dev/zero"},
	} {
		frame["id"] = id
		h.send(frame)
		f := h.next(id)
		kind := "a FIFO"
		if strings.Contains(id, "device") {
			kind = "a character device"
		}
		if f["op"] != "error" || f["code"] != "ENOTREG" || !strings.Contains(fmt.Sprint(f["message"]), kind) {
			t.Errorf("%s: %v", id, f)
		}
	}
	if d := time.Since(began); d > 5*time.Second {
		t.Fatalf("the refusals took %v", d)
	}
	// The FIFO is still a FIFO: the write made no file in its place.
	if info, err := os.Lstat(fifo); err != nil || info.Mode()&os.ModeNamedPipe == 0 {
		t.Fatalf("the FIFO: %v %v", info, err)
	}
	h.send(map[string]any{"op": "write", "id": "new", "path": filepath.Join(dir, "new"), "data": data})
	if f := h.next("new"); f["op"] != "ok" {
		t.Fatalf("%v", f)
	}
}

// openFds counts the fds of this process.
func openFds(t *testing.T) int {
	t.Helper()
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatal(err)
	}
	return len(entries)
}

// session serves one channel in this process: it spawns `sh -c 'read go; echo hi'`, pauses the
// spawn when pause is true, lets it write and end, and ends the channel. It gives when ServeWith
// returned.
func session(t *testing.T, pause bool) {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan int, 1)
	go func() {
		code := ServeWith(inR, outW, io.Discard, Options{})
		// The channel's end, as a connection that closes: a later send of the spawner fails.
		_ = outW.Close()
		done <- code
	}()
	frames := make(chan map[string]any, 64)
	go func() {
		r := bufio.NewReader(outR)
		for {
			line, err := r.ReadBytes('\n')
			if err != nil {
				close(frames)
				return
			}
			var f map[string]any
			_ = json.Unmarshal(line, &f)
			select {
			case frames <- f:
			default:
			}
		}
	}()
	write := func(frame map[string]any) {
		b, _ := json.Marshal(frame)
		if _, err := inW.Write(append(b, '\n')); err != nil {
			t.Fatal(err)
		}
	}
	f := spawnFrame("p", "sh", "-c", "read go; echo hi")
	f["stdin"] = true
	write(f)
	if g := <-frames; g["op"] != "started" {
		t.Fatalf("not started: %v", g)
	}
	if pause {
		write(map[string]any{"op": "pause", "id": "p"})
	}
	write(map[string]any{"op": "stdin", "id": "p", "data": base64.StdEncoding.EncodeToString([]byte("go\n"))})
	if !pause {
		for g := range frames {
			if g["op"] == "exit" {
				break
			}
		}
	}
	_ = inW.Close()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the channel did not end")
	}
}

// The end of the channel resumes each paused spawn, so that its output is read to the end and its
// relay ends: no fd and no goroutine of a paused spawn stays after a disconnect. Run it with -race.
func TestTheEndOfTheChannelResumesAPausedSpawn(t *testing.T) {
	// A first session that is not paused: the fds and goroutines that the runtime keeps after its
	// first spawn are in the baseline.
	session(t, false)
	settle := func(fds, routines int) bool {
		for range 1000 {
			if openFds(t) <= fds && runtime.NumGoroutine() <= routines {
				return true
			}
			time.Sleep(10 * time.Millisecond)
		}
		return false
	}
	time.Sleep(GraceAfterExit + 100*time.Millisecond)
	fds, routines := openFds(t), runtime.NumGoroutine()
	session(t, true)
	if !settle(fds, routines) {
		t.Fatalf("after the end of the channel: %d fds (was %d), %d goroutines (was %d)",
			openFds(t), fds, runtime.NumGoroutine(), routines)
	}
}

// `guestHarness` marks the child's pid before its `started` frame, and the mark ends when the
// process is reaped, before its `exit` frame. A spawner with no GuestHarness refuses it.
func TestGuestHarnessMarksThePidUntilItIsReaped(t *testing.T) {
	h := start(t)
	refused := spawnFrame("1", "true")
	refused["guestHarness"] = true
	h.send(refused)
	if f := h.next("1"); f["op"] != "error" || f["code"] != "EINVAL" {
		t.Fatalf("got %v", f)
	}

	var mu sync.Mutex
	marked := map[int]bool{}
	var events []string
	mark := func(pid int) func() {
		mu.Lock()
		marked[pid] = true
		events = append(events, "mark "+strconv.Itoa(pid))
		mu.Unlock()
		return func() {
			mu.Lock()
			delete(marked, pid)
			events = append(events, "unmark "+strconv.Itoa(pid))
			mu.Unlock()
		}
	}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan int, 1)
	go func() {
		done <- ServeWith(inR, outW, io.Discard, Options{GuestHarness: mark})
		_ = outW.Close()
	}()
	frames := bufio.NewReader(outR)
	read := func() map[string]any {
		t.Helper()
		line, err := frames.ReadBytes('\n')
		if err != nil {
			t.Fatal(err)
		}
		var f map[string]any
		if err := json.Unmarshal(line, &f); err != nil {
			t.Fatal(err)
		}
		return f
	}
	send := func(f map[string]any) {
		b, _ := json.Marshal(f)
		go func() { _, _ = inW.Write(append(b, '\n')) }()
	}
	g := spawnFrame("g", "sh", "-c", "sleep 0.2")
	g["guestHarness"] = true
	send(g)
	f := read()
	if f["op"] != "started" {
		t.Fatalf("got %v", f)
	}
	pid := int(f["pid"].(float64))
	mu.Lock()
	if !marked[pid] {
		t.Fatalf("pid %d is not marked at its started frame", pid)
	}
	mu.Unlock()
	for f["op"] != "exit" {
		f = read()
	}
	mu.Lock()
	if marked[pid] || len(events) != 2 || events[1] != "unmark "+strconv.Itoa(pid) {
		t.Fatalf("at the exit frame: %v", events)
	}
	mu.Unlock()
	// A spawn with no guestHarness is not marked.
	send(spawnFrame("p", "true"))
	for f = read(); f["op"] != "exit"; f = read() {
	}
	mu.Lock()
	if len(events) != 2 {
		t.Fatalf("a plain spawn was marked: %v", events)
	}
	mu.Unlock()
	_ = inW.Close()
	if code := <-done; code != 0 {
		t.Fatalf("exit %d", code)
	}
}
