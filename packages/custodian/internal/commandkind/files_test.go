package commandkind

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/guestwire"
	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

func sumOf(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

// put writes a file into the Agent's Worktree, and does not commit it.
func (r *podRig) put(name, text string) {
	r.t.Helper()
	at := filepath.Join(r.pod.Tree, name)
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		r.t.Fatal(err)
	}
	if err := os.WriteFile(at, []byte(text), 0o755); err != nil {
		r.t.Fatal(err)
	}
}

// from is a file of `files` that comes from the Agent's Worktree.
func from(to, name, sum string) wire.CommandFile {
	return wire.CommandFile{To: to, From: &wire.CommandFrom{Worktree: "app/jr2-run-1", Path: name}, SHA256: sum}
}

func filled(to string, parts ...wire.TextPart) wire.CommandFile {
	text := wire.Text(parts)
	return wire.CommandFile{To: to, Text: &text}
}

// withFiles is the start of a command with files, no secret in its env and no clone.
func (r *podRig) withFiles(files []wire.CommandFile, argv ...wire.PlainOrFile) *wire.StartRequest {
	r.t.Helper()
	return &wire.StartRequest{Kind: wire.KindCommand, TimeoutMs: time.Minute.Milliseconds(),
		Command: &wire.CommandPodSpec{Argv: argv, Files: files, Tail: 4096, Value: newValue()}}
}

// inPod checks req, starts its Command pod and runs it.
func (r *podRig) inPod(req *wire.StartRequest) wire.Output {
	r.t.Helper()
	r.startCommandPod(r.addr, r.check(req).Command.Value)
	return r.run(req)
}

// notStarted fails the test when out is not a command that could not start for why, or when the program ran. The
// outcome says that nothing ran, and the Orchestrator writes it one time beside the reason, so the reason has no such words.
func (r *podRig) notStarted(what string, out wire.Output, why string) {
	r.t.Helper()
	if out.Outcome != wire.OutcomeNotStarted || out.Command != nil || !strings.Contains(out.Reason, why) ||
		strings.Contains(out.Reason, "did not run") {
		r.t.Fatalf("%s: got %+v, want %q", what, out, why)
	}
	for _, dir := range []string{checkoutDir, emptyDir} {
		if _, err := os.Stat(filepath.Join(r.podDir, dir, "ran")); !os.IsNotExist(err) {
			r.t.Fatalf("%s: the program ran", what)
		}
	}
}

// newPodDir gives the rig an empty work folder for one more Command pod.
func (r *podRig) newPodDir() {
	r.t.Helper()
	r.podDir = filepath.Join(r.t.TempDir(), "command-pod")
	if err := os.MkdirAll(r.podDir, 0o755); err != nil {
		r.t.Fatal(err)
	}
	r.runner.PodRoot = r.podDir
}

// ADR-0068: a command with `files` and no `pin` starts in an empty folder, and its files are in a folder of their own,
// each with the mode 0644. The output has the sha256 of each `from` file alone: a `text` with a secret has none, and
// its value is scrubbed.
func TestACommandWithFilesAndNoPinHasTheFilesAlone(t *testing.T) {
	r := newPodRig(t, "")
	r.put("dist/app.tgz", "the bytes")
	req := r.withFiles([]wire.CommandFile{
		from("app.tgz", "dist/app.tgz", sumOf("the bytes")),
		filled(".docker/config.json", wire.TextPart{Text: new(`{"auth":"`)}, wire.TextPart{Secret: new("token")},
			wire.TextPart{Text: new(`"}`)}),
	}, wire.PlainOrFile{Plain: "sh"}, wire.PlainOrFile{Plain: "-c"},
		wire.PlainOrFile{Plain: `pwd; ls -A; cat "$0"; echo; cat "$CONFIG"; echo; stat -c %a "$0" "$CONFIG"; ls -A ..; ` +
			`cat; echo "$CI" >&2; env | cut -d= -f1 | sort | tr '\n' ' ' >&2`},
		wire.PlainOrFile{FileAt: "app.tgz"})
	req.Command.Env = map[string]wire.PlainOrFile{"CONFIG": {FileAt: ".docker/config.json"}, "CI": {Plain: "yes"}}
	req.Command.Stdin = new("the stdin\n")
	out := r.inPod(req)
	want := filepath.Join(r.podDir, emptyDir) + "\nthe bytes\n" + `{"auth":"[secret:token]"}` +
		"\n644\n644\nempty\nfiles\nhome\nstarted\ntmp\nthe stdin\n"
	if code(out) != 0 || stdout(out) != want {
		t.Fatalf("got %+v\nstdout %q\nwant   %q\nstderr %q", out, stdout(out), want, stderr(out))
	}
	// The env is what the author named, plus PATH, HOME, TMPDIR and what `sh` sets.
	if got := stderr(out); got != "yes\nCI CONFIG HOME PATH PWD TMPDIR " {
		t.Fatalf("stderr %q", got)
	}
	if want := []wire.CarriedFile{{To: "app.tgz", SHA256: sumOf("the bytes")}}; !reflect.DeepEqual(out.Command.Files, want) {
		t.Fatalf("the files are %+v", out.Command.Files)
	}
	if out.Command.Dirty != nil {
		t.Fatal("a command with no clone says dirty")
	}
	raw, err := wire.Encode(out)
	if err != nil || strings.Contains(string(raw), tokenValue) {
		t.Fatalf("%s %v", raw, err)
	}
}

// ADR-0068: with `pin` the files are beside the clone, never in it. The Effector writes them after the last git of the
// pod has ended: git never runs beside a file of the Agent.
func TestTheFilesOfAPinnedCommandComeAfterEachGitAndAreBesideTheClone(t *testing.T) {
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	r := newPodRig(t, "")
	sha := r.pod.Commit("work", map[string]string{"a.txt": "committed\n"})
	r.put("hook", "#!/bin/sh\necho hooked\n")
	bin, seen := filepath.Join(t.TempDir(), "bin"), filepath.Join(t.TempDir(), "seen")
	if err := os.Mkdir(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\necho \"git $1 $(ls -A '" + r.podDir + "' | tr '\\n' ' ')\" >> '" + seen + "'\nexec " + realGit + " \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	req := r.withFiles([]wire.CommandFile{from(".git/hooks/post-checkout", "hook", sumOf("#!/bin/sh\necho hooked\n"))},
		words(realGit, "status", "--porcelain", "--ignored")...)
	req.Command.Clone = r.clone(sha)
	r.startGuest(r.addr, r.check(req).Command.Value,
		spawner.Options{Env: []string{"PATH=" + bin + ":" + hostPath}, SecretsDir: r.secret})
	out := r.run(req)
	if code(out) != 0 || stdout(out) != "" || out.Command.Dirty == nil {
		t.Fatalf("got %+v %q %q", out, stdout(out), stderr(out))
	}
	if _, err := os.Stat(filepath.Join(r.podDir, filesDir, ".git/hooks/post-checkout")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(r.podDir, checkoutDir, ".git/hooks/post-checkout")); !os.IsNotExist(err) {
		t.Fatalf("the file is in the clone: %v", err)
	}
	gits, err := os.ReadFile(seen)
	if err != nil || !bytes.Contains(gits, []byte("git ")) {
		t.Fatalf("no git of the pod was seen: %q %v", gits, err)
	}
	if bytes.Contains(gits, []byte(filesDir)) {
		t.Fatalf("a git of the pod ran beside the files: %s", gits)
	}
}

// ADR-0068: a sha256 that is not of the bytes, and one that is lost or malformed, settles the command as one that could
// not start. The wire refuses the last ones too: only the word `none` is "no check".
func TestAnExpectedSha256IsNeverNoCheck(t *testing.T) {
	r := newPodRig(t, "")
	r.put("a", "the bytes")
	run := func(sum string) wire.Output {
		r.newPodDir()
		req := r.withFiles([]wire.CommandFile{from("a", "a", sum)}, words("touch", "ran")...)
		r.startCommandPod(r.addr, req.Command.Value)
		return r.run(req)
	}
	for _, sum := range []string{sumOf("other bytes"), "", "NONE", "undefined", strings.ToUpper(sumOf("the bytes")),
		sumOf("the bytes")[:63], sumOf("the bytes") + "\n"} {
		r.notStarted(fmt.Sprintf("%q", sum), run(sum), "its sha256 is not the expected one")
		// The guest agent removes the file when the Effector gives the write up.
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			if _, err := os.Lstat(filepath.Join(r.podDir, filesDir, "a")); os.IsNotExist(err) {
				break
			} else if time.Now().After(deadline) {
				t.Fatalf("%q: the refused file is in the pod: %v", sum, err)
			}
		}
	}
	for _, sum := range []string{sumOf("the bytes"), wire.NoSHA256} {
		if out := run(sum); code(out) != 0 || out.Command.Files[0].SHA256 != sumOf("the bytes") {
			t.Fatalf("%q: got %+v", sum, out)
		}
	}
}

// ADR-0068, ADR-0076: a file with more than one hard link, a link, a FIFO, a folder and a file that is not there each
// settle the command as one that could not start.
func TestAFileThatIsNotOnePlainFileOfTheWorktreeIsNotCarried(t *testing.T) {
	r := newPodRig(t, "")
	r.put("a", "the bytes")
	r.put("dir/b", "b")
	at := func(name string) string { return filepath.Join(r.pod.Tree, name) }
	for _, err := range []error{os.Link(at("a"), at("hard")), os.Symlink("dir/b", at("soft")), os.Symlink("dir", at("softdir")),
		syscall.Mkfifo(at("fifo"), 0o644)} {
		if err != nil {
			t.Fatal(err)
		}
	}
	for name, why := range map[string]string{"hard": "has 2 hard links", "soft": "ELOOP", "softdir/b": "ELOOP",
		"fifo": "ENOTREG", "dir": "EISDIR", "none": "ENOENT"} {
		r.newPodDir()
		req := r.withFiles([]wire.CommandFile{from("x", name, wire.NoSHA256)}, words("touch", "ran")...)
		r.notStarted(name, r.inPod(req), why)
	}
}

// ADR-0068: one bound holds for the bytes of all files of a command.
func TestTheBoundIsOfAllFilesOfACommand(t *testing.T) {
	r := newPodRig(t, "")
	r.put("a", "123456")
	r.runner.MaxFiles = 12
	two := []wire.CommandFile{from("a", "a", wire.NoSHA256), from("b", "a", wire.NoSHA256)}
	if out := r.inPod(r.withFiles(two, words("true")...)); code(out) != 0 {
		t.Fatalf("at the bound: %+v", out)
	}
	r.newPodDir()
	r.runner.MaxFiles = 11
	r.notStarted("above the bound", r.inPod(r.withFiles(two, words("touch", "ran")...)),
		"b: the files of the command hold more than 11 bytes")
	r.newPodDir()
	two[1] = filled("b", wire.TextPart{Text: new("123456")})
	r.notStarted("a text above the bound", r.inPod(r.withFiles(two, words("touch", "ran")...)),
		"b: the files of the command hold more than 11 bytes")
}

// ADR-0068: the size and the bytes are the Sandbox's word. The sha256 is of the bytes that the Effector carried, and a
// file that is not of the size that it had at the open is not carried.
func TestAFileThatChangesWhileItIsReadIsRefused(t *testing.T) {
	r := newPodRig(t, "")
	for _, c := range []struct {
		what, size, sent, sum, why string
	}{
		{"other bytes than those that were checked", "good", "evil", sumOf("good"), "its sha256 is not the expected one"},
		{"more bytes", "good", "good and more", wire.NoSHA256, "changed while it was read"},
		{"fewer bytes", "good", "go", wire.NoSHA256, "changed while it was read"},
		{"no bytes", "good", "", wire.NoSHA256, "changed while it was read"},
	} {
		r.newPodDir()
		here, there := net.Pipe()
		conn, agent := guestwire.NewConn(here, func(string) {}), frametest.NewAgent(there)
		t.Cleanup(func() { conn.Close(); agent.Close() })
		go func() {
			for {
				m, err := agent.Next()
				if err != nil {
					return
				}
				if m.GetStreamRead() == nil {
					continue
				}
				agent.Answer(m.GetCall(), &guestpb.ReadOpened{Size: new(uint64(len(c.size))), Links: new(uint64(1))})
				if c.sent != "" {
					agent.Answer(m.GetCall(), &guestpb.Part{Data: []byte(c.sent)})
				}
				agent.Answer(m.GetCall(), &guestpb.ReadEnd{Total: new(uint64(len(c.sent)))})
			}
		}()
		r.runner.Sandbox = func(context.Context) (*guestwire.Conn, error) { return conn, nil }
		r.notStarted(c.what, r.inPod(r.withFiles([]wire.CommandFile{from("a", "a", c.sum)}, words("touch", "ran")...)), c.why)
	}
}

// ADR-0068: a secret of a `text` that the pod does not hold settles the command as one that could not start.
func TestATextWithASecretThatThePodDoesNotHoldCouldNotStart(t *testing.T) {
	r := newPodRig(t, "")
	r.runner.Held().Values["gone"] = "another-secret-value"
	req := r.withFiles([]wire.CommandFile{filled("a", wire.TextPart{Secret: new("gone")})}, words("touch", "ran")...)
	r.notStarted("no secret file", r.inPod(req), "a: the Command pod could not write it: ENOENT")
}

// ADR-0068: a command with `worktree: false` needs nothing of the Sandbox: its guest agent is not asked.
func TestACommandWithNoCloneAndNoFromFileAsksNothingOfTheSandbox(t *testing.T) {
	r := newPodRig(t, "")
	r.runner.Sandbox = func(context.Context) (*guestwire.Conn, error) {
		t.Error("the Sandbox was asked")
		return nil, guestwire.ErrClosed
	}
	req := r.start(newValue(), time.Minute, "sh", "-c", `echo "$TOKEN"; pwd; ls -A`)
	req.Command.Clone = nil
	if out := r.inPod(req); stdout(out) != "[secret:token]\n"+filepath.Join(r.podDir, emptyDir)+"\n" {
		t.Fatalf("got %+v %q", out, stdout(out))
	}
}

// ADR-0068: a pinned command with no secret gets none: its env is PATH, HOME and TMPDIR alone.
func TestAPinnedCommandWithNoSecretGetsNone(t *testing.T) {
	r := newPodRig(t, "")
	sha := r.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	r.pod.Commit("later", map[string]string{"a.txt": "later\n"})
	req := r.withFiles(nil, words("sh", "-c", "git rev-parse HEAD; cat a.txt; env | cut -d= -f1 | sort")...)
	req.Command.Clone = r.clone(sha)
	out := r.inPod(req)
	if code(out) != 0 || stdout(out) != sha+"\na\nHOME\nPATH\nPWD\nTMPDIR\n" {
		t.Fatalf("got %+v %q %q", out, stdout(out), stderr(out))
	}
}

// ADR-0067: a command in a Command pod starts at most one time. A second start with the value of a pod that had its
// start runs nothing, also at an Effector whose process started again. It says `unknown`, because the first one's
// command may have acted.
func TestACommandPodTakesOneStart(t *testing.T) {
	r := newPodRig(t, "")
	r.put("a", "a")
	files := []wire.CommandFile{from("a", "a", wire.NoSHA256)}
	first := r.withFiles(files, words("true")...)
	if out := r.inPod(first); code(out) != 0 {
		t.Fatalf("got %+v", out)
	}
	again := func(what string) {
		t.Helper()
		req := r.withFiles(files, words("touch", "ran")...)
		req.Command.Value = first.Command.Value
		if out := r.run(req); out.Outcome != wire.OutcomeUnknown || out.Reason != secondStart {
			t.Fatalf("%s: got %+v", what, out)
		}
		if _, err := os.Stat(filepath.Join(r.podDir, emptyDir, "ran")); !os.IsNotExist(err) {
			t.Fatalf("%s: the command ran", what)
		}
	}
	again("the same Effector")
	// A pod that was made again for one Command object has the value, and not the mark of the first one.
	kept := r.podDir
	r.newPodDir()
	r.startCommandPod(r.addr, first.Command.Value)
	again("a pod that was made again")
	r.podDir, r.runner.PodRoot = kept, kept
	r.runner.used = nil // An Effector whose process started again: the pod's guest agent connects again.
	again("an Effector that started again")
}

// ADR-0067: when the connection ends between the start of the program and the pod's word of it, the program may have
// acted. The outcome does not say that it did not run.
func TestAStartThatThePodDidNotConfirmIsUnknown(t *testing.T) {
	r := newPodRig(t, "")
	relay := newRelay(t, r.addr)
	req := r.withFiles([]wire.CommandFile{filled("a")}, words("touch", "ran")...)
	var cut atomic.Bool
	r.startGuest(relay.addr, req.Command.Value, spawner.Options{Env: []string{"PATH=" + hostPath}, SecretsDir: r.secret,
		Start: func(cmd *exec.Cmd) error {
			err := cmd.Start()
			if slices.Contains(cmd.Args, "ran") && cut.CompareAndSwap(false, true) {
				relay.cut()
			}
			return err
		}})
	out := r.run(req)
	if out.Outcome != wire.OutcomeUnknown || !strings.Contains(out.Reason, "it may have acted") ||
		strings.Contains(out.Reason, "did not run") {
		t.Fatalf("got %+v", out)
	}
}

// ADR-0067: when the timeout passes between the start of the program and the pod's word of it, the reason does not say
// that the command did not start.
func TestATimeoutBeforeThePodConfirmsTheStartIsUnknown(t *testing.T) {
	r := newPodRig(t, "")
	req := r.withFiles([]wire.CommandFile{filled("a")}, words("touch", "ran")...)
	req.TimeoutMs = (3 * time.Second).Milliseconds()
	settled := make(chan struct{})
	r.startGuest(r.addr, req.Command.Value, spawner.Options{Env: []string{"PATH=" + hostPath}, SecretsDir: r.secret,
		Start: func(cmd *exec.Cmd) error {
			err := cmd.Start()
			if slices.Contains(cmd.Args, "ran") {
				<-settled
			}
			return err
		}})
	out := r.run(req)
	close(settled)
	if out.Outcome != wire.OutcomeUnknown || out.Reason != "the command's timeout passed before the Command pod said "+
		"whether the command started; it may have acted" {
		t.Fatalf("got %+v", out)
	}
}

// ADR-0068: the reason of a program that is not in the image is the Effector's word, apart from a program that ends
// with 127.
func TestAProgramThatIsNotThereIsNotStarted(t *testing.T) {
	r := newPodRig(t, "")
	req := r.withFiles([]wire.CommandFile{filled("a")}, words("no-such-program")...)
	req.Command.Tail = 0
	r.notStarted("no program", r.inPod(req), "no-such-program: ")
	r.newPodDir()
	out := r.inPod(r.withFiles([]wire.CommandFile{filled("a")}, words("sh", "-c", "exit 127")...))
	if out.Outcome != wire.OutcomeExited || code(out) != 127 {
		t.Fatalf("got %+v", out)
	}
}

// ADR-0068: each stream has its own tail, and is scrubbed before it is cut to it: a cut through the value leaves no
// part of it.
func TestEachStreamIsScrubbedAndThenCutToItsOwnTail(t *testing.T) {
	r := newPodRig(t, "")
	req := r.start(newValue(), time.Minute, "sh", "-c",
		`printf '%s-out' "$TOKEN"; printf '%s-err' "$TOKEN" >&2; exit 4`)
	req.Command.Clone = nil
	req.Command.Tail = 12
	out := r.inPod(req)
	if code(out) != 4 || stdout(out) != "t:token]-out" || stderr(out) != "t:token]-err" {
		t.Fatalf("got %+v %q %q", out, stdout(out), stderr(out))
	}
}

// ADR-0067: with `maxOutput`, exit code 0 gives the whole stdout, and `cut` when it is longer. Another exit code gives
// the tail, as each other command does.
func TestAWholeStdoutIsForExitCode0(t *testing.T) {
	r := newPodRig(t, "")
	run := func(script string) wire.Output {
		r.newPodDir()
		req := r.withFiles([]wire.CommandFile{filled("a")}, words("sh", "-c", script)...)
		req.Command.Tail, req.Command.MaxOutput = 2, new(8)
		return r.inPod(req)
	}
	for _, c := range []struct {
		script, stdout string
		cut            *bool
	}{
		{"printf 12345678; printf 1234 >&2", "12345678", new(false)},
		{"printf 123456789; printf 1234 >&2", "12345678", new(true)},
		{"printf 12345678; printf 1234 >&2; exit 1", "78", nil},
		// A stdout that is not UTF-8 cannot be given whole: the answer never says that it is.
		{`printf '1\3772'; printf 1234 >&2`, "1\uFFFD2", new(true)},
		{`printf '1\357\277\2752'; printf 1234 >&2`, "1\uFFFD2", new(false)},
	} {
		out := run(c.script)
		if stdout(out) != c.stdout || !reflect.DeepEqual(out.Command.Cut, c.cut) || stderr(out) != "34" {
			t.Fatalf("%s: got %+v %q %q", c.script, out.Command, stdout(out), stderr(out))
		}
	}
}

// ADR-0068: a file above the size of each window goes through the Effector whole.
func TestALargeFileIsCarriedWhole(t *testing.T) {
	r := newPodRig(t, "")
	text := randomText(5 << 20)
	r.put("big", text)
	req := r.withFiles([]wire.CommandFile{from("deep/er/big", "big", sumOf(text))}, wire.PlainOrFile{Plain: "sha256sum"},
		wire.PlainOrFile{FileAt: "deep/er/big"})
	if out := r.inPod(req); !strings.HasPrefix(stdout(out), sumOf(text)+" ") {
		t.Fatalf("got %+v %q", out, stdout(out))
	}
}

// ADR-0067: a stop while the files are being written settles `unknown`, and says that the command did not run.
func TestAStopWhileTheFilesAreWrittenRunsNothing(t *testing.T) {
	r := newPodRig(t, "")
	here, there := net.Pipe()
	conn := guestwire.NewConn(here, func(string) {})
	t.Cleanup(func() { conn.Close(); _ = there.Close() })
	// A Sandbox that takes the read and never answers it.
	asked := make(chan struct{})
	go func() {
		var one [1]byte
		_, _ = there.Read(one[:])
		close(asked)
		_, _ = io.Copy(io.Discard, there)
	}()
	r.runner.Sandbox = func(context.Context) (*guestwire.Conn, error) { return conn, nil }
	req := r.withFiles([]wire.CommandFile{from("a", "a", wire.NoSHA256)}, words("touch", "ran")...)
	r.startCommandPod(r.addr, r.check(req).Command.Value)
	ctx, stop := context.WithCancelCause(context.Background())
	go func() { <-asked; stop(wire.ErrStopped) }()
	if out := r.runner.Run(ctx, req); out.Outcome != wire.OutcomeUnknown || out.Reason != wire.StoppedBeforeStart {
		t.Fatalf("got %+v", out)
	}
}
