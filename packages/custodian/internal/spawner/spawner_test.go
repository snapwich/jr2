package spawner

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// The test binary doubles as the serving process: `spawner` serves the connection on its stdin and
// stdout, as the guest agent serves it on a TLS connection (package guest).
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "spawner" {
		syscall.Exit(ServeWith(os.Stdin, os.Stdout, os.Stderr, Options{}))
	}
	os.Exit(m.Run())
}

// harness is the test's side of one spawner's connection. Its Peer holds each frame of the spawner to its limits
// and to the order of its call.
type harness struct {
	*frametest.Peer
	t      *testing.T
	in     *os.File
	stderr *lockedBuffer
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

// socketPair is one end for the test and one for the spawner.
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
	inMine, inTheirs := socketPair(t)
	outMine, outTheirs := socketPair(t)
	h := &harness{t: t, in: inMine, stderr: &lockedBuffer{}, ended: make(chan struct{})}
	cmd := exec.Command(os.Args[0], "spawner")
	cmd.Stdin, cmd.Stdout, cmd.Stderr = inTheirs, outTheirs, h.stderr
	cmd.ExtraFiles = extra
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	_ = inTheirs.Close()
	_ = outTheirs.Close()
	h.Peer = frametest.NewPeer(t, guestframe.AtHarness, inMine, outMine, true)
	go func() {
		h.err = cmd.Wait()
		close(h.ended)
	}()
	t.Cleanup(func() {
		_ = h.in.Close()
		if _, ok := h.wait(5 * time.Second); !ok {
			_ = cmd.Process.Kill()
		}
	})
	return h
}

// served is a spawner with opts in this process, on a pipe.
type served struct {
	*frametest.Peer
	t    testing.TB
	conn net.Conn
	code chan int
}

func serve(t testing.TB, opts Options) *served {
	t.Helper()
	a, b := net.Pipe()
	s := &served{t: t, conn: a, code: make(chan int, 1)}
	at := opts.Peer
	if at == (guestframe.Reader{}) {
		at = guestframe.AtHarness
	}
	go func() {
		s.code <- ServeWith(b, b, io.Discard, opts)
		// The end of the connection: a later send of the spawner fails.
		_ = b.Close()
	}()
	s.Peer = frametest.NewPeer(t, at, a, a, true)
	t.Cleanup(func() { _ = a.Close() })
	return s
}

// close ends the connection, and gives what ServeWith gave.
func (s *served) close() int {
	s.t.Helper()
	_ = s.conn.Close()
	return s.result()
}

func (s *served) result() int {
	s.t.Helper()
	select {
	case code := <-s.code:
		return code
	case <-time.After(20 * time.Second):
		s.t.Fatal("the spawner did not end")
		return -1
	}
}

// gone waits until the process pid has ended, or for -pid each process of its group. A zombie has ended: it stays
// until its parent reaps it, and PID 1 of a container can be a program that reaps nothing.
func gone(pid int) bool {
	for range 100 {
		if err := syscall.Kill(pid, 0); err == syscall.ESRCH || !runs(pid) {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	return false
}

// runs says whether /proc has the process pid, or for -pid a process of its group, that is no zombie.
func runs(pid int) bool {
	stats, _ := filepath.Glob("/proc/[0-9]*/stat")
	for _, file := range stats {
		b, err := os.ReadFile(file)
		if err != nil {
			continue
		}
		// After the name: the state, the parent and the group.
		fields := strings.Fields(string(b[bytes.LastIndexByte(b, ')')+1:]))
		if len(fields) < 3 || fields[0] == "Z" {
			continue
		}
		if file == "/proc/"+strconv.Itoa(pid)+"/stat" || fields[2] == strconv.Itoa(-pid) {
			return true
		}
	}
	return false
}

// A group that has only a zombie is gone, and one with a process that runs is not.
func TestGoneTakesAZombieAsEnded(t *testing.T) {
	cmd := exec.Command("sleep", "100")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Wait() }()
	pid := cmd.Process.Pid
	if !runs(pid) || !runs(-pid) {
		t.Error("a process that runs is gone")
	}
	_ = cmd.Process.Kill()
	// It has no Wait yet, so it is a zombie.
	if !gone(pid) || !gone(-pid) {
		t.Error("a zombie is not gone")
	}
}

// pidIn is the pid that a program printed.
func pidIn(t *testing.T, out string) int {
	t.Helper()
	pid, err := strconv.Atoi(strings.TrimSpace(out))
	if err != nil {
		t.Fatalf("no pid in %q", out)
	}
	return pid
}

// started is the pid of a Spawn, whose first answer it reads.
func started(t *testing.T, p *frametest.Peer, call uint32) int {
	t.Helper()
	m := p.Next(call)
	if m.GetStarted() == nil {
		t.Fatalf("call %d: got %v, not Started", call, m)
	}
	return int(m.GetStarted().GetPid())
}

func openRead(path string, most uint64) *guestpb.Read { return &guestpb.Read{Path: &path, Max: &most} }

func write(path, data string) *guestpb.Write { return &guestpb.Write{Path: &path, Data: []byte(data)} }

func names(path string, most uint32) *guestpb.Readdir {
	return &guestpb.Readdir{Path: &path, Max: &most}
}

// signalOf is a Signal.
func signalOf(name string) *guestpb.Signal { return &guestpb.Signal{Name: &name} }

// A Spawn runs argv with exactly the env it names, in its cwd, and answers Started, its output on
// each stream, and its exit code.
func TestASpawnRunsArgvWithItsEnvAndCwdAndAnswersItsOutputAndExit(t *testing.T) {
	h := start(t)
	dir := t.TempDir()
	s := frametest.Spawn("sh", "-c", "env | sort; pwd; echo err >&2; exit 3")
	s.Env["A_NAME"], s.Folder = "a value", in(dir)
	r := h.Run(s)
	want := "A_NAME=a value\nPATH=" + frametest.Path + "\n"
	if !strings.HasPrefix(r.Stdout, want) || !strings.Contains(r.Stdout, dir+"\n") || r.Stderr != "err\n" {
		t.Fatalf("stdout %q stderr %q", r.Stdout, r.Stderr)
	}
	if lines := strings.Split(strings.TrimSpace(r.Stdout), "\n"); len(lines) != 4 {
		// sh itself adds PWD; nothing else of the spawner's own env.
		t.Fatalf("the child's env is not the frame's: %q", r.Stdout)
	}
	if code, ok := r.Exit.GetEnd().(*guestpb.Exit_Code); !ok || code.Code != 3 {
		t.Fatalf("exit %v", r.Exit)
	}
}

// The Outputs keep the order in which the child wrote to its two streams: a write to stdout
// that comes before a write to stderr is never sent after it. (When both pipes hold output at one
// read, no reader can know the order; the spawner sends stdout first.) Many spawns at once load
// the host, as a loaded test run does.
func TestOutputsKeepTheOrderOfTheTwoStreams(t *testing.T) {
	h := start(t)
	calls := make([]uint32, 0, 30)
	for range 30 {
		calls = append(calls, h.Open(frametest.Spawn("sh", "-c", "echo out; echo err >&2")))
	}
	for _, call := range calls {
		started(t, h.Peer, call)
		var order strings.Builder
		for {
			m := h.Next(call)
			if m.GetExit() != nil {
				break
			}
			fmt.Fprintf(&order, "%v:%s", m.GetOutput().GetStream(), m.GetOutput().GetData())
		}
		if got := order.String(); got != "OUTPUT_STREAM_STDOUT:out\nOUTPUT_STREAM_STDERR:err\n" {
			t.Fatalf("%d: the frames are out of order: %q", call, got)
		}
	}
}

// A Spawn with `stdin` reads what each Stdin sends, and ends at StdinEnd; one without it reads /dev/null.
func TestStdinReachesTheChild(t *testing.T) {
	h := start(t)
	s := frametest.Spawn("cat")
	s.Stdin = new(true)
	call := h.Open(s)
	h.Later(call, &guestpb.Stdin{Data: []byte("one ")})
	h.Later(call, &guestpb.Stdin{Data: []byte("two")})
	h.Later(call, &guestpb.StdinEnd{})
	if r := h.Collect(call); r.Stdout != "one two" || !r.Good() {
		t.Fatalf("%+v", r)
	}
	if r := h.Run(frametest.Spawn("cat")); r.Stdout != "" || !r.Good() {
		t.Fatalf("%+v", r)
	}
}

// Each spawn leads its own process group, and a Signal reaches the whole group: the shell and
// the process that it started.
func TestASignalReachesTheSpawnsProcessGroup(t *testing.T) {
	h := start(t)
	call := h.Open(frametest.Spawn("sh", "-c", "sleep 100 & echo $!; wait"))
	pid := started(t, h.Peer, call)
	if pgid, err := syscall.Getpgid(pid); err != nil || pgid != pid {
		t.Fatalf("the child does not lead its own group: pgid %d %v", pgid, err)
	}
	sleeper := pidIn(t, string(h.Next(call).GetOutput().GetData()))
	h.Later(call, signalOf("SIGTERM"))
	if exit := h.Next(call).GetExit(); exit.GetSignal() != "SIGTERM" {
		t.Fatalf("exit %v", exit)
	}
	if !gone(sleeper) {
		t.Fatal("the process the shell started is alive")
	}
}

// A process that the spawn leaves running holds the pipes open; Exit still comes, and the group can
// be signalled by the spawn's call after it.
func TestExitComesWhileABackgroundProcessHoldsThePipes(t *testing.T) {
	h := start(t)
	began := time.Now()
	call := h.Open(frametest.Spawn("sh", "-c", "sleep 100 & echo $!"))
	r := h.Collect(call)
	if time.Since(began) > 5*time.Second || !r.Good() {
		t.Fatalf("exit %v after %v", r.Exit, time.Since(began))
	}
	sleeper := pidIn(t, r.Stdout)
	if syscall.Kill(sleeper, 0) != nil {
		t.Fatal("the background process ended with the shell")
	}
	h.Later(call, signalOf("SIGKILL"))
	if !gone(sleeper) {
		t.Fatal("a signal after Exit did not reach the group")
	}
}

// in is the folder of a Spawn, whose links are followed.
func in(dir string) *guestpb.Spawn_Cwd { return &guestpb.Spawn_Cwd{Cwd: dir} }

// guest.proto, Spawn: with `cwd_no_link` the process starts in the folder that the guest agent opened. What a program
// puts at the path between the open and the start has no effect, and a program that is named by a path is that of the
// opened folder too. A link at any part of the path is refused.
func TestASpawnStartsInTheFolderThatWasOpened(t *testing.T) {
	dir := realTemp(t)
	d, outside := filepath.Join(dir, "d"), filepath.Join(dir, "outside")
	for _, folder := range []string{d, outside} {
		if err := os.Mkdir(folder, 0o755); err != nil {
			t.Fatal(err)
		}
		text := "#!/bin/sh\necho the tool of " + filepath.Base(folder) + "; cat name\n"
		for name, text := range map[string]string{"tool": text, "name": filepath.Base(folder)} {
			if err := os.WriteFile(filepath.Join(folder, name), []byte(text), 0o755); err != nil {
				t.Fatal(err)
			}
		}
	}
	noLink := func(folder string) *guestpb.Spawn {
		s := frametest.Spawn("./tool")
		s.Folder = &guestpb.Spawn_CwdNoLink{CwdNoLink: folder}
		return s
	}
	swap := func() {}
	h := serve(t, Options{Start: func(cmd *exec.Cmd) error { swap(); return cmd.Start() }})
	if r := h.Run(noLink(d)); r.Stdout != "the tool of d\nd" {
		t.Fatalf("%+v", r)
	}
	swap = func() {
		if err := os.Rename(d, d+".old"); err != nil {
			t.Error(err)
		}
		if err := os.Symlink(outside, d); err != nil {
			t.Error(err)
		}
	}
	if r := h.Run(noLink(d)); r.Stdout != "the tool of d\nd" {
		t.Fatalf("a link that came after the open: %+v", r)
	}
	swap = func() { t.Error("a process started") }
	frametest.WantError(t, "a link", h.Ask(noLink(d)), "ELOOP", "follows no link")
	frametest.WantError(t, "a file", h.Ask(noLink(filepath.Join(outside, "name"))), "ENOTDIR", "")
	frametest.WantError(t, "nothing", h.Ask(noLink(filepath.Join(dir, "gone"))), "ENOENT", "")
}

// What cannot start answers Error with its errno, and the spawner goes on.
func TestASpawnThatCannotStartAnswersItsErrno(t *testing.T) {
	h := start(t)
	frametest.WantError(t, "a missing program", h.Ask(frametest.Spawn("no-such-program-jr2")), "ENOENT", "")
	s := frametest.Spawn("true")
	s.Folder = in("/no/such/folder")
	frametest.WantError(t, "a missing cwd", h.Ask(s), "ENOENT", "")
	if r := h.Run(frametest.Spawn("true")); !r.Good() {
		t.Fatalf("%+v", r)
	}
}

// Read, Write, Stat, Readdir and Unlink: a write makes the missing folders; a read answers the
// bytes; a stat answers the kind, the size and the real path; a readdir answers the sorted names; an
// unlink removes a link's own name and not what it names, and removes no folder; a failure answers
// the errno.
func TestFileOps(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	file := filepath.Join(dir, "a", "b", "f.txt")
	const data = "bytes \x00\xff of a file\n"
	if m := h.Ask(write(file, data)); m.GetDone() == nil {
		t.Fatalf("%v", m)
	}
	if m := h.Ask(openRead(file, 1<<20)); string(m.GetReadResult().GetData()) != data {
		t.Fatalf("%v", m)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(file, link); err != nil {
		t.Fatal(err)
	}
	st := h.Ask(&guestpb.Stat{Path: &link}).GetStatResult()
	if st.GetKind() != guestpb.StatKind_STAT_KIND_FILE || st.GetSize() != uint64(len(data)) || st.GetRealpath() != file ||
		time.Since(time.UnixMilli(st.GetMtimeMs())).Abs() > time.Hour {
		t.Fatalf("%v", st)
	}
	if st := h.Ask(&guestpb.Stat{Path: &dir}).GetStatResult(); st.GetKind() != guestpb.StatKind_STAT_KIND_DIRECTORY {
		t.Fatalf("%v", st)
	}
	if st := h.Ask(&guestpb.Stat{Path: new("/dev/null")}).GetStatResult(); st.GetKind() != guestpb.StatKind_STAT_KIND_OTHER {
		t.Fatalf("%v", st)
	}
	if m := h.Ask(names(dir, 10)); fmt.Sprint(m.GetReaddirResult().GetNames()) != "[a link]" {
		t.Fatalf("%v", m)
	}
	if m := h.Ask(&guestpb.Unlink{Path: &link}); m.GetDone() == nil {
		t.Fatalf("%v", m)
	}
	if _, err := os.Lstat(link); !os.IsNotExist(err) {
		t.Fatal("the link is still there")
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatalf("the unlink of a link removed what it names: %v", err)
	}
	none, rel := filepath.Join(dir, "none"), "relative/path"
	for _, c := range []struct {
		body proto.Message
		code string
	}{
		{openRead(none, 9), "ENOENT"},
		{openRead(dir, 9), "EISDIR"},
		{names(filepath.Join(dir, "a", "b", "c"), 9), "ENOENT"},
		{names(file, 9), "ENOTDIR"},
		{&guestpb.Stat{Path: &none}, "ENOENT"},
		// unlink(2) of a folder: Linux answers EISDIR; the folder stays.
		{&guestpb.Unlink{Path: new(filepath.Join(dir, "a"))}, "EISDIR"},
		{&guestpb.Unlink{Path: &none}, "ENOENT"},
		{openRead(rel, 9), "EINVAL"},
		{write(rel, ""), "EINVAL"},
		{&guestpb.Stat{Path: &rel}, "EINVAL"},
		{&guestpb.Lstat{Path: &rel}, "EINVAL"},
		{names(rel, 9), "EINVAL"},
		{&guestpb.Unlink{Path: &rel}, "EINVAL"},
	} {
		frametest.WantError(t, fmt.Sprintf("%T %v", c.body, c.body), h.Ask(c.body), c.code, "")
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatalf("the unlink of a folder removed it: %v", err)
	}
}

// A file of at most `max` bytes is read whole; a longer one answers ETOOLARGE and sends none of its bytes; so does a
// file that stat gives as 0 bytes and that reads longer (a file of /proc), and a file above the limit of a
// ReadResult, whatever the `max`.
func TestReadWithMax(t *testing.T) {
	h := start(t)
	dir := t.TempDir()
	file := filepath.Join(dir, "f")
	if err := os.WriteFile(file, []byte("0123456789"), 0o644); err != nil {
		t.Fatal(err)
	}
	if m := h.Ask(openRead(file, 10)); string(m.GetReadResult().GetData()) != "0123456789" {
		t.Fatalf("%v", m)
	}
	frametest.WantError(t, "a longer file", h.Ask(openRead(file, 9)), "ETOOLARGE", "10 bytes, more than 9")
	frametest.WantError(t, "a file of /proc", h.Ask(openRead("/proc/self/status", 16)), "ETOOLARGE", "")
	frametest.WantError(t, "a folder", h.Ask(openRead(dir, 100)), "EISDIR", "")
	if err := os.Truncate(file, 63<<20+1); err != nil {
		t.Fatal(err)
	}
	frametest.WantError(t, "a file above 63 MiB", h.Ask(openRead(file, 1<<40)), "ETOOLARGE", "more than 66060288")
	if err := os.Truncate(file, 63<<20); err != nil {
		t.Fatal(err)
	}
	if m := h.Ask(openRead(file, 1<<40)); len(m.GetReadResult().GetData()) != 63<<20 {
		t.Fatalf("a file of 63 MiB: %v", m.GetError())
	}
}

// An Lstat does not follow a link: a link answers its kind and the text it holds, a link
// that names nothing too; a file and a folder answer as a Stat does, with no target.
func TestLstat(t *testing.T) {
	h := start(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "f"), []byte("abc"), 0o644); err != nil {
		t.Fatal(err)
	}
	for name, target := range map[string]string{"rel": "f", "dangling": "/nowhere/at/all"} {
		if err := os.Symlink(target, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	for name, want := range map[string]*guestpb.LstatResult{
		"rel":      {Kind: new(guestpb.FileKind_FILE_KIND_LINK), Size: new(uint64(1)), Target: new("f")},
		"dangling": {Kind: new(guestpb.FileKind_FILE_KIND_LINK), Size: new(uint64(15)), Target: new("/nowhere/at/all")},
		"f":        {Kind: new(guestpb.FileKind_FILE_KIND_FILE), Size: new(uint64(3)), Target: new("")},
	} {
		got := h.Ask(&guestpb.Lstat{Path: new(filepath.Join(dir, name))}).GetLstatResult()
		if time.Since(time.UnixMilli(got.GetMtimeMs())).Abs() > time.Hour {
			t.Errorf("%s: changed at %d", name, got.GetMtimeMs())
		}
		want.MtimeMs = new(got.GetMtimeMs())
		if !proto.Equal(got, want) {
			t.Errorf("%s: got %v, want %v", name, got, want)
		}
	}
	if m := h.Ask(&guestpb.Lstat{Path: &dir}).GetLstatResult(); m.GetKind() != guestpb.FileKind_FILE_KIND_DIRECTORY {
		t.Fatalf("%v", m)
	}
	if m := h.Ask(&guestpb.Lstat{Path: new("/dev/null")}).GetLstatResult(); m.GetKind() != guestpb.FileKind_FILE_KIND_OTHER {
		t.Fatalf("%v", m)
	}
	frametest.WantError(t, "none", h.Ask(&guestpb.Lstat{Path: new(filepath.Join(dir, "none"))}), "ENOENT", "")
}

// A link with no target, which a FUSE file system can give, is EOVERFLOW: the peer ends the connection on such an answer.
func TestALinkWithNoTargetIsNotSent(t *testing.T) {
	var refused *safeError
	if _, err := linkTarget("/x", ""); !errors.As(err, &refused) || refused.code != codeOverflow {
		t.Errorf("%v", err)
	}
	if got, err := linkTarget("/x", "a\xffb"); err != nil || got != "a\ufffdb" {
		t.Errorf("%q %v", got, err)
	}
}

// A request with a wrong value answers EINVAL with the name of the field, and the connection goes on. (Each wrong
// frame that ends the connection is in the sessions.)
func TestARequestWithAWrongValue(t *testing.T) {
	h := start(t)
	noName := frametest.Spawn("")
	oom := frametest.Spawn("true")
	oom.Oom = &guestpb.Spawn_OomScoreAdj{OomScoreAdj: 1001}
	cwd := frametest.Spawn("true")
	cwd.Folder = in("")
	for words, body := range map[string]proto.Message{
		"argv is empty":           &guestpb.Spawn{Folder: in("/"), Stdin: new(false), AtEnd: noName.AtEnd, Oom: noName.Oom, GuestHarness: new(false)},
		"spawn: argv is empty":    noName,
		"spawn.oom_score_adj":     oom,
		"spawn.cwd":               cwd,
		"value: readdir.max":      names("/", 100_002),
		"value: stream_read.path": &guestpb.StreamRead{Root: new("/"), Path: new("../x"), Max: new(uint64(1)), Window: new(uint32(0))},
	} {
		frametest.WantError(t, words, h.Ask(body), "EINVAL", words)
	}
	// One that is not decoded, because it is large.
	frametest.WantError(t, "a large one", h.Ask(write("relative", strings.Repeat("a", 1<<20))), "EINVAL", "write.path")
	if r := h.Run(frametest.Spawn("true")); !r.Good() {
		t.Fatalf("%+v", r)
	}
}

// A wrong value in a later frame fails its call: the process group of a Spawn is killed, also of a paused one, and
// Error comes in the place of Exit. The connection and the other calls go on. After the last frame it does nothing.
func TestAWrongLaterFrameFailsItsSpawn(t *testing.T) {
	h := start(t)
	other := h.Open(frametest.Spawn("sleep", "100"))
	defer func() { h.Later(other, signalOf("SIGKILL")) }()
	for words, body := range map[string]proto.Message{
		"signal.name":                 signalOf("TERM"),
		`"SIGNOPE" is no signal name`: signalOf("SIGNOPE"),
		"stdin.data":                  &guestpb.Stdin{Data: make([]byte, 1<<20+1)},
	} {
		s := frametest.Spawn("sh", "-c", "sleep 100 & echo $!; wait")
		s.Stdin = new(true)
		call := h.Open(s)
		pid := started(t, h.Peer, call)
		sleeper := pidIn(t, string(h.Next(call).GetOutput().GetData()))
		h.Later(call, &guestpb.Pause{})
		h.Later(call, body)
		h.Later(call, &guestpb.Pause{})
		frametest.WantError(t, words, h.Next(call), "EINVAL", words)
		if !gone(pid) || !gone(sleeper) {
			t.Errorf("%s: a process of the group runs on", words)
		}
		h.Later(call, body)
	}
	if r := h.Run(frametest.Spawn("true")); !r.Good() || h.Held() != 1 {
		t.Fatalf("%+v, and %d frames that no call asked for", r, h.Held()-1)
	}
}

// guest.proto, Stdin: at most 64 MiB wait for a process that does not read. One byte more fails the call, and the
// guest agent holds no more. What a process does not take, because it closed its stdin, waits nowhere.
func TestTheStdinThatWaitsIsBounded(t *testing.T) {
	h := serve(t, Options{})
	s := frametest.Spawn("sleep", "100")
	s.Stdin = new(true)
	call := h.Open(s)
	pid := started(t, h.Peer, call)
	mib := &guestpb.Stdin{Data: make([]byte, 1<<20)}
	for range maxStdinWaiting / (1 << 20) {
		h.Later(call, mib)
	}
	if m := h.Try(call, 100*time.Millisecond); m != nil {
		t.Fatalf("64 MiB: %v", m)
	}
	h.Later(call, &guestpb.Stdin{Data: []byte("a")})
	frametest.WantError(t, "one byte more", h.Next(call), "EINVAL", "stdin")
	if !gone(pid) {
		t.Error("the process runs on")
	}
	closed := frametest.Spawn("sh", "-c", "exec 0<&-; echo closed; sleep 0.5; echo end")
	closed.Stdin = new(true)
	call = h.Open(closed)
	started(t, h.Peer, call)
	h.Next(call)
	for range 2 * maxStdinWaiting / (1 << 20) {
		h.Later(call, mib)
	}
	if r := h.Collect(call); r.Stdout != "end\n" || !r.Good() {
		t.Errorf("a process that closed its stdin: %+v", r)
	}
}

// Many small Stdins cost no more memory than their bytes: they wait in one piece.
func TestSmallStdinsWaitTogether(t *testing.T) {
	r, w := io.Pipe()
	q := newStdinQueue(w)
	for range 200_000 {
		if !q.push([]byte("ab")) {
			t.Fatal("a small stdin was refused")
		}
	}
	q.mu.Lock()
	pieces := len(q.chunks)
	q.mu.Unlock()
	if pieces > 10 {
		t.Errorf("%d pieces wait", pieces)
	}
	q.end()
	if b, err := io.ReadAll(r); err != nil || string(b) != strings.Repeat("ab", 200_000) {
		t.Errorf("%d bytes came, %v", len(b), err)
	}
}

// Each kind of the definition opens a call or is a later frame of one, and the spawner answers each request.
func TestEachKindIsServed(t *testing.T) {
	fields := (&guestpb.ToGuest{}).ProtoReflect().Descriptor().Oneofs().ByName("frame").Fields()
	for i := range fields.Len() {
		if _, ok := opensCall[string(fields.Get(i).Name())]; !ok {
			t.Errorf("%s: does it open a call?", fields.Get(i).Name())
		}
	}
	if len(opensCall) != fields.Len() {
		t.Errorf("%d kinds, and the definition has %d", len(opensCall), fields.Len())
	}
}

// A child holds no fd of the connection: its open fds are its own pipes and /dev/null, and none is a
// socket.
func TestAChildHoldsNoFdOfTheConnection(t *testing.T) {
	h := start(t)
	r := h.Run(frametest.Spawn("sh", "-c", `for f in /proc/$$/fd/*; do echo "$f $(readlink "$f")"; done`))
	if strings.Contains(r.Stdout, "socket:") || !r.Good() {
		t.Fatalf("the child holds a socket: %q", r.Stdout)
	}
	if n := len(strings.Split(strings.TrimSpace(r.Stdout), "\n")); n > 4 {
		// 0, 1, 2 and the one the glob read, at most.
		t.Fatalf("the child holds more fds than its own: %q", r.Stdout)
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
	got := h.Run(frametest.Spawn("sh", "-c", `for f in /proc/$$/fd/*; do echo "$f $(readlink "$f")"; done`))
	if !got.Good() {
		t.Fatalf("the child ended with %v: %q", got.Exit, got.Stderr)
	}
	if strings.Contains(got.Stdout, inherited) {
		t.Fatalf("the child holds the spawner's inherited fd %s: %q", inherited, got.Stdout)
	}
}

// When the connection ends, the spawner ends with 0, and what it started runs on.
func TestWhatTheSpawnerStartedRunsOnAfterIt(t *testing.T) {
	h := start(t)
	pid := started(t, h.Peer, h.Open(frametest.Spawn("sleep", "100")))
	t.Cleanup(func() { _ = syscall.Kill(-pid, syscall.SIGKILL) })
	_ = h.in.Close()
	err, ok := h.wait(5 * time.Second)
	if !ok {
		t.Fatal("the spawner did not end with its connection")
	}
	if err != nil {
		t.Fatalf("the spawner ended with %v: %s", err, h.stderr.String())
	}
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("the process ended with the spawner: %v", err)
	}
}

// An AT_END_KILL spawn ends with the connection: its process group is killed and its process is reaped before
// the spawner ends, so nothing that it started writes on after the end (a step's git, ADR-0075). An
// AT_END_RUN_ON spawn runs on.
func TestAnAtEndKillSpawnEndsWithTheConnectionAndIsReapedFirst(t *testing.T) {
	h := start(t)
	tied := frametest.Spawn("sh", "-c", "sleep 100 & sleep 100")
	tied.AtEnd = new(guestpb.AtEnd_AT_END_KILL)
	tiedPid := started(t, h.Peer, h.Open(tied))
	t.Cleanup(func() { _ = syscall.Kill(-tiedPid, syscall.SIGKILL) })
	freePid := started(t, h.Peer, h.Open(frametest.Spawn("sleep", "100")))
	t.Cleanup(func() { _ = syscall.Kill(-freePid, syscall.SIGKILL) })
	_ = h.in.Close()
	if _, ok := h.wait(15 * time.Second); !ok {
		t.Fatal("the spawner did not end with its connection")
	}
	// The spawner reaped the tied process before it ended: it is gone at once, with no wait here.
	if err := syscall.Kill(tiedPid, 0); err != syscall.ESRCH {
		t.Fatalf("the AT_END_KILL spawn's process is still there after the spawner ended: %v", err)
	}
	// Each process of its group got the SIGKILL.
	if !gone(-tiedPid) {
		t.Fatal("a process of the AT_END_KILL spawn's group runs on")
	}
	if err := syscall.Kill(freePid, 0); err != nil {
		t.Fatalf("the AT_END_RUN_ON spawn ended with the spawner: %v", err)
	}
}

// Each end of the connection, good or wrong, waits until an AT_END_KILL spawn is reaped. The reap is held here, so an
// end that does not wait comes before it in each run.
func TestEachEndWaitsForTheReapOfAnAtEndKillSpawn(t *testing.T) {
	stat, err := guestframe.AtGuest.Encode(frametest.ToGuest(2, &guestpb.Stat{Path: new("/")}))
	if err != nil {
		t.Fatal(err)
	}
	callOf0 := slices.Clone(stat)
	callOf0[guestframe.LengthBytes+1] = 0
	for name, end := range map[string]struct {
		bytes []byte
		code  int
	}{
		"between two frames": {nil, 0},
		"a length of 0":      {[]byte{0, 0, 0, 0}, 2},
		"a cut frame":        {stat[:len(stat)-1], 2},
		"a call of 0":        {callOf0, 2},
	} {
		t.Run(name, func(t *testing.T) {
			var reaped atomic.Bool
			h := serve(t, Options{Wait: func(p *os.Process) (*os.ProcessState, error) {
				state, err := p.Wait()
				time.Sleep(200 * time.Millisecond)
				reaped.Store(true)
				return state, err
			}})
			tied := frametest.Spawn("sleep", "100")
			tied.AtEnd = new(guestpb.AtEnd_AT_END_KILL)
			started(t, h.Peer, h.Open(tied))
			if end.bytes != nil {
				h.Raw(end.bytes)
			}
			// A wrong frame ends the connection by itself.
			if name == "between two frames" || name == "a cut frame" {
				_ = h.conn.Close()
			}
			code := h.result()
			if !reaped.Load() {
				t.Error("the connection ended before the process was reaped")
			}
			if code != end.code {
				t.Errorf("the end gave %d, want %d", code, end.code)
			}
		})
	}
}

// Many spawns at once each answer their own output and exit, and the frames of one never carry
// another's bytes.
func TestConcurrentSpawnsKeepTheirOwnFrames(t *testing.T) {
	h := start(t)
	calls := make([]uint32, 0, 20)
	for i := range 20 {
		calls = append(calls, h.Open(frametest.Spawn("sh", "-c", fmt.Sprintf("for j in 1 2 3; do echo %d-$j; done", i))))
	}
	for i, call := range calls {
		if r := h.Collect(call); r.Stdout != fmt.Sprintf("%d-1\n%d-2\n%d-3\n", i, i, i) || !r.Good() {
			t.Errorf("%d: %+v", call, r)
		}
	}
}

// A paused spawn's output is not read: its pipe fills, its writes block, and no Exit comes while it
// is paused, even after the grace. At the Resume, all of its output comes, then its Exit.
func TestAPausedSpawnsOutputWaitsForTheResume(t *testing.T) {
	h := start(t)
	const size = 8 << 20
	s := frametest.Spawn("sh", "-c", fmt.Sprintf("read go; head -c %d /dev/zero", size))
	s.Stdin = new(true)
	call := h.Open(s)
	started(t, h.Peer, call)
	h.Later(call, &guestpb.Pause{})
	h.Later(call, &guestpb.Stdin{Data: []byte("go\n")})
	got := 0
	for quiet := time.Now().Add(GraceAfterExit*3 + 200*time.Millisecond); time.Now().Before(quiet); {
		if m := h.Try(call, time.Until(quiet)); m.GetExit() != nil {
			t.Fatalf("an Exit while paused: %v", m)
		} else {
			got += len(m.GetOutput().GetData())
		}
	}
	// One read can land as the pause lands; no more.
	if got > 128<<10 {
		t.Fatalf("%d bytes came while paused", got)
	}
	h.Later(call, &guestpb.Resume{})
	r := h.Collect(call)
	if got += len(r.Stdout); got != size || !r.Good() {
		t.Fatalf("got %d bytes, exit %v", got, r.Exit)
	}
	// A Pause and a Resume of a spawn that ended do nothing.
	h.Later(call, &guestpb.Pause{})
	h.Later(call, &guestpb.Resume{})
	if r := h.Run(frametest.Spawn("echo", "ok")); r.Stdout != "ok\n" {
		t.Fatalf("%+v", r)
	}
}

// A spawn with `oom_score_adj` is marked by the spawner itself, before its Started, and its
// children inherit the mark (ADR-0061). One with `oom_inherit` keeps the value that it inherits.
func TestOomScoreAdjMarksTheChild(t *testing.T) {
	if _, err := os.Stat("/proc/self/oom_score_adj"); err != nil {
		t.Skip("no /proc/self/oom_score_adj on this host")
	}
	h := start(t)
	s := frametest.Spawn("sh", "-c", "sleep 0.2; cat /proc/self/oom_score_adj; sh -c 'cat /proc/$$/oom_score_adj'")
	s.Oom = &guestpb.Spawn_OomScoreAdj{OomScoreAdj: 1000}
	if r := h.Run(s); r.Stdout != "1000\n1000\n" {
		t.Fatalf("stdout %q stderr %q", r.Stdout, r.Stderr)
	}
	if r := h.Run(frametest.Spawn("cat", "/proc/self/oom_score_adj")); !r.Good() || r.Stdout == "1000\n" {
		t.Fatalf("a spawn with no oom_score_adj was marked: %q", r.Stdout)
	}
}

// Env answers the serving process's start env as data, less the guest agent's own config, with U+FFFD in the place
// of each wrong byte. An env above the limits of the answer is an Error, and the connection goes on.
func TestEnvAnswersTheStartEnvWithoutTheGuestConfig(t *testing.T) {
	h := serve(t, Options{Env: []string{
		"PATH=/usr/bin", "A=b=c", "EMPTY=", "JR2_GUEST_VALUE=secret-ish", "JR2_GUEST_HARNESS=h:1", "NOEQUALS", "=x",
		"BYTES=a\xff\xfeb",
	}})
	want := &guestpb.EnvResult{Env: map[string]string{"PATH": "/usr/bin", "A": "b=c", "EMPTY": "", "BYTES": "a\ufffd\ufffdb"}}
	if m := h.Ask(&guestpb.Env{}); !proto.Equal(m.GetEnvResult(), want) {
		t.Fatalf("got %v", m)
	}
	if code := h.close(); code != 0 {
		t.Fatalf("exit %d", code)
	}
	together := make([]string, 0, 17)
	for i := range 17 {
		together = append(together, fmt.Sprintf("N%d=%s", i, strings.Repeat("a", 128<<10-4)))
	}
	for words, env := range map[string][]string{
		"env_result.env.key": {strings.Repeat("N", 1025) + "=x"},
		"more than 2097152":  together,
	} {
		h := serve(t, Options{Env: env})
		frametest.WantError(t, words, h.Ask(&guestpb.Env{}), "EOVERFLOW", words)
		if m := h.Ask(&guestpb.Stat{Path: new("/")}); m.GetStatResult() == nil {
			t.Fatalf("%s: after it, got %v", words, m)
		}
	}
}

// A program is found on the child's PATH, and never by an empty or relative entry: the current
// folder is the Agent's. (The Harness asks the spawner to find a shell, ADR-0084.) A name with a slash is a path
// from `cwd`.
func TestAProgramIsFoundOnPathNeverByARelativeEntry(t *testing.T) {
	h := start(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "tool"), []byte("#!/bin/sh\necho found\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	found := frametest.Spawn("tool")
	found.Env["PATH"] = ".:" + dir
	if r := h.Run(found); r.Stdout != "found\n" {
		t.Fatalf("%+v", r)
	}
	slash := frametest.Spawn("./tool")
	slash.Folder = in(dir)
	if r := h.Run(slash); r.Stdout != "found\n" {
		t.Fatalf("%+v", r)
	}
	relative := frametest.Spawn("tool")
	relative.Env["PATH"], relative.Folder = ":.", in(dir)
	frametest.WantError(t, "a relative entry", h.Ask(relative), "ENOENT", "")
}

// A Read and a Write never wait on a FIFO or a device: each answers ENOTREG at once, with a reason
// that names the kind, and no thread of the guest agent stays in an open (ADR-0076). A write to a
// regular file that does not exist yet still makes it.
func TestReadAndWriteRefuseAFileThatIsNotRegular(t *testing.T) {
	h := start(t)
	dir := t.TempDir()
	fifo := filepath.Join(dir, "fifo")
	if err := syscall.Mkfifo(fifo, 0o644); err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	for _, c := range []struct {
		body proto.Message
		kind string
	}{
		{openRead(fifo, 1<<20), "a FIFO"},
		{write(fifo, "x"), "a FIFO"},
		{openRead("/dev/zero", 10), "a character device"},
		{write("/dev/null", "x"), "a character device"},
	} {
		frametest.WantError(t, fmt.Sprintf("%T of %s", c.body, c.kind), h.Ask(c.body), "ENOTREG", c.kind)
	}
	if d := time.Since(began); d > 5*time.Second {
		t.Fatalf("the refusals took %v", d)
	}
	// The FIFO is still a FIFO: the write made no file in its place.
	if info, err := os.Lstat(fifo); err != nil || info.Mode()&os.ModeNamedPipe == 0 {
		t.Fatalf("the FIFO: %v %v", info, err)
	}
	if m := h.Ask(write(filepath.Join(dir, "new"), "x")); m.GetDone() == nil {
		t.Fatalf("%v", m)
	}
}

// What the Sandbox has on its disk never ends the connection. A name that is not UTF-8 comes with U+FFFD in the place
// of each wrong byte, cut to the longest name of the definition; the names stay sorted; and a size that no
// frame can carry is an Error.
func TestAnAnswerAlwaysFitsTheProtocol(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	long := strings.Repeat("\xff", 255)
	for _, name := range []string{"b", "\xf0", long, "\xf0\x9f\x98\x80"} {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0o644); err != nil {
			t.Skipf("the test's file system takes no such name: %v", err)
		}
	}
	got := h.Ask(names(dir, 9)).GetReaddirResult().GetNames()
	want := []string{"b", "\ufffd", strings.Repeat("\ufffd", 85), "\U0001f600"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q", got)
	}
	target := "to-\xff\xfe"
	link := filepath.Join(dir, "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if m := h.Ask(&guestpb.Lstat{Path: &link}); m.GetLstatResult().GetTarget() != "to-\ufffd\ufffd" {
		t.Fatalf("%v", m)
	}
	big, err := os.Create("/dev/shm/jr2-spawner-test-" + strconv.Itoa(os.Getpid()))
	if err != nil {
		t.Skipf("no /dev/shm: %v", err)
	}
	defer func() { _ = big.Close(); _ = os.Remove(big.Name()) }()
	if err := big.Truncate(1 << 60); err != nil {
		t.Skipf("no file of 2^60 bytes: %v", err)
	}
	frametest.WantError(t, "a size above 2^53", h.Ask(&guestpb.Stat{Path: new(big.Name())}), "EOVERFLOW", "stat_result.size")
	if m := h.Ask(&guestpb.Stat{Path: &dir}); m.GetStatResult() == nil {
		t.Fatalf("after it: %v", m)
	}
}

// The words of an Error are UTF-8, and at most 64 KiB, cut between two characters.
func TestTheWordsOfAnErrorFit(t *testing.T) {
	e := errorFrame("EIO", "a"+strings.Repeat("\xff", 1<<16)).GetError()
	if got := e.GetMessage(); len(got) != 1+65535/3*3 && len(got) != 65536 || !strings.HasSuffix(got, "\ufffd") {
		t.Fatalf("%d bytes, and the end %q", len(got), got[len(got)-3:])
	}
	if got := cut("a\ufffd", 3); got != "a" {
		t.Fatalf("%q", got)
	}
}

// Each answer keeps to the bound of its peer: the Effector reads at most 256 KiB, so a larger answer there is an
// Error, and the connection goes on.
func TestAnAnswerKeepsToTheBoundOfItsPeer(t *testing.T) {
	file := filepath.Join(t.TempDir(), "f")
	if err := os.WriteFile(file, make([]byte, 256<<10), 0o644); err != nil {
		t.Fatal(err)
	}
	if m := serve(t, Options{}).Ask(openRead(file, 1<<20)); len(m.GetReadResult().GetData()) != 256<<10 {
		t.Fatalf("at the Harness: %v", m.GetError())
	}
	h := serve(t, Options{Peer: guestframe.AtEffector})
	frametest.WantError(t, "at the Effector", h.Ask(openRead(file, 1<<20)), "EOVERFLOW", "refused: length")
	if m := h.Ask(&guestpb.Stat{Path: &file}); m.GetStatResult() == nil {
		t.Fatalf("after it: %v", m)
	}
}

// An event with a value outside its limits is dropped: the peer would end the connection on it.
func TestAWrongEventIsDropped(t *testing.T) {
	sent := make(chan bool, 2)
	h := serve(t, Options{Attach: func(send func(*guestpb.FromGuest) bool) func() {
		go func() {
			for _, peak := range []uint64{0, 5} {
				sent <- send(&guestpb.FromGuest{Frame: &guestpb.FromGuest_MemoryPeak{
					MemoryPeak: &guestpb.MemoryPeak{PeakBytes: &peak, LimitBytes: new(uint64(9))}}})
			}
		}()
		return func() {}
	}})
	if m := h.Next(0); m.GetMemoryPeak().GetPeakBytes() != 5 || !<-sent || !<-sent {
		t.Fatalf("%v", m)
	}
}

func TestTheCallsThatAPeerOpened(t *testing.T) {
	var c calls
	for _, n := range []uint32{1, 2, 3, 7, 9, 10, 1<<32 - 1} {
		if !c.open(n) || c.open(n) || c.open(n-1) {
			t.Fatalf("call %d", n)
		}
	}
	for n, want := range map[uint32]bool{0: false, 1: true, 3: true, 4: false, 6: false, 7: true, 8: false, 10: true,
		11: false, 1<<32 - 1: true} {
		if c.has(n) != want {
			t.Errorf("call %d: %v", n, !want)
		}
	}
	if len(c.spans) != 4 {
		t.Errorf("%v", c.spans)
	}
}

func TestExitOf(t *testing.T) {
	if e := exitOf(nil); e.GetUnknown() == nil {
		t.Fatalf("a process with no status: %v", e)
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

// session serves one connection in this process: it spawns `sh -c 'read go; echo hi'`, pauses the
// spawn when pause is true, lets it write and end, and ends the connection.
func session(t *testing.T, pause bool) {
	t.Helper()
	h := serve(t, Options{})
	s := frametest.Spawn("sh", "-c", "read go; echo hi")
	s.Stdin = new(true)
	call := h.Open(s)
	started(t, h.Peer, call)
	if pause {
		h.Later(call, &guestpb.Pause{})
	}
	h.Later(call, &guestpb.Stdin{Data: []byte("go\n")})
	if !pause {
		h.Collect(call)
	}
	h.close()
}

// The end of the connection resumes each paused spawn, so that its output is read to the end and its
// relay ends: no fd and no goroutine of a paused spawn stays after a disconnect. Run it with -race.
func TestTheEndOfTheConnectionResumesAPausedSpawn(t *testing.T) {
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
		t.Fatalf("after the end of the connection: %d fds (was %d), %d goroutines (was %d)",
			openFds(t), fds, runtime.NumGoroutine(), routines)
	}
}

// `guest_harness` marks the child's pid before its Started, and the mark ends when the
// process is reaped, before its Exit. A spawner with no GuestHarness refuses it.
func TestGuestHarnessMarksThePidUntilItIsReaped(t *testing.T) {
	guestHarness := frametest.Spawn("sh", "-c", "sleep 0.2")
	guestHarness.GuestHarness = new(true)
	frametest.WantError(t, "no guest harness here", start(t).Ask(guestHarness), "EINVAL", "guest_harness")

	var mu sync.Mutex
	var events []string
	mark := func(pid int) func() {
		mu.Lock()
		defer mu.Unlock()
		events = append(events, "mark "+strconv.Itoa(pid))
		return func() {
			mu.Lock()
			defer mu.Unlock()
			events = append(events, "unmark "+strconv.Itoa(pid))
		}
	}
	so := func(want ...string) {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		if !slices.Equal(events, want) {
			t.Fatalf("got %q, want %q", events, want)
		}
	}
	h := serve(t, Options{GuestHarness: mark})
	call := h.Open(guestHarness)
	pid := strconv.Itoa(started(t, h.Peer, call))
	so("mark " + pid)
	h.Collect(call)
	so("mark "+pid, "unmark "+pid)
	// A spawn with no guest_harness is not marked.
	h.Run(frametest.Spawn("true"))
	so("mark "+pid, "unmark "+pid)
	if code := h.close(); code != 0 {
		t.Fatalf("exit %d", code)
	}
}
