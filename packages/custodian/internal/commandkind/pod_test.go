package commandkind

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/gittest"
	"github.com/snapwich/jr2/packages/custodian/internal/guest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestwire"
	"github.com/snapwich/jr2/packages/custodian/internal/identity"
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

const (
	branch       = "jr2/run-1"
	sandboxValue = "the-sandbox-value-0123456789"
	tokenValue   = "a-secret-token-value-42"
)

// podRig is an Effector's listener for guest agents with two real guest agents behind it, each in
// a temp root of its own: the Sandbox (the Agent's repository in its work root), and, when a test
// starts one, a Command pod (its work folder and its secret files).
type podRig struct {
	t      *testing.T
	l      *guestwire.Listener
	addr   string
	pub    ed25519.PublicKey
	pod    *gittest.Pod
	podDir string
	secret string
	runner *PodRunner
	logs   *lines
}

type lines struct {
	mu sync.Mutex
	b  []string
}

func (l *lines) add(s string) { l.mu.Lock(); l.b = append(l.b, s); l.mu.Unlock() }
func (l *lines) all() string  { l.mu.Lock(); defer l.mu.Unlock(); return strings.Join(l.b, "\n") }

// hostPath is the PATH of the test's guest agents: the host's tools.
const hostPath = "/usr/local/bin:/usr/bin:/bin"

func newPodRig(t *testing.T, sandboxPath string) *podRig {
	t.Helper()
	return newPodRigFormat(t, sandboxPath, "sha1")
}

// newPodRigFormat is newPodRig with the Agent's repository in an object format: sha1 or sha256.
func newPodRigFormat(t *testing.T, sandboxPath, format string) *podRig {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := identity.Certificate(priv)
	if err != nil {
		t.Fatal(err)
	}
	logs := &lines{}
	l := guestwire.NewListener(identity.GuestTLS(cert), logs.add)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = l.Serve(ln) }()
	t.Cleanup(func() { _ = ln.Close(); l.Close() })
	r := &podRig{t: t, l: l, addr: ln.Addr().String(), pub: pub, pod: gittest.NewPodFormat(t, branch, format), logs: logs}
	// The Instance's Repo cache: the fixture's bare cache, which serves a filtered clone and a
	// fetch of one object, as the cache does (packages/operator/internal/instancecache, uploadpack.go).
	gittest.Git(t, r.pod.Cache, "config", "uploadpack.allowFilter", "true")
	gittest.Git(t, r.pod.Cache, "config", "uploadpack.allowAnySHA1InWant", "true")

	// The Sandbox: its guest agent dials the Effector with the Sandbox's value. Its PATH is the
	// Sandbox's word, which a hostile Sandbox chooses.
	if err := l.Expect(sandboxValue); err != nil {
		t.Fatal(err)
	}
	if sandboxPath == "" {
		sandboxPath = hostPath
	}
	r.startGuest(r.addr, sandboxValue, spawner.Options{Env: []string{"PATH=" + sandboxPath}})

	r.podDir = filepath.Join(t.TempDir(), "command-pod")
	r.secret = filepath.Join(t.TempDir(), "secrets")
	for _, d := range []string{r.podDir, r.secret} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(r.secret, "token"), []byte(tokenValue+"\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	r.runner = &PodRunner{Guests: l,
		Sandbox:     func(ctx context.Context) (*guestwire.Conn, error) { return l.Peer(ctx, sandboxValue) },
		SandboxRoot: r.pod.Work, PodRoot: r.podDir,
		// The tests' guest agents run on the host: the pod clones the fixture's cache by its path.
		CloneURL: func(string) (string, error) { return "file://" + r.pod.Cache, nil },
		Secrets:  map[string]string{"token": tokenValue}, Scrubber: scrub.New(map[string]string{"token": tokenValue})}
	return r
}

// startGuest runs a real guest agent's loop to the Effector at addr, as jr2-guest does, until the
// test ends.
func (r *podRig) startGuest(addr, value string, opts spawner.Options) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		guest.RunEffector(ctx, guest.Config{Effector: addr, EffectorKey: r.pub, EffectorValue: value}, opts, io.Discard)
		close(done)
	}()
	r.t.Cleanup(func() { cancel(); <-done })
}

// startCommandPod runs the guest agent of a Command pod that gives value: the pod's env is PATH
// alone, and it reads its secret files.
func (r *podRig) startCommandPod(addr, value string) {
	r.startGuest(addr, value, spawner.Options{Env: []string{"PATH=" + hostPath}, SecretsDir: r.secret})
}

// snapshot is each path beneath root with its mode, size and mtime, one per line.
func snapshot(t *testing.T, root string) string {
	t.Helper()
	var b strings.Builder
	err := filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		size := info.Size()
		if d.IsDir() {
			size = 0
		}
		fmt.Fprintf(&b, "%s %v %d %d\n", p, info.Mode(), size, info.ModTime().UnixNano())
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return b.String()
}

func newValue() string {
	var b [18]byte
	_, _ = rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

func (r *podRig) start(value string, timeout time.Duration, argv ...string) *wire.StartRequest {
	r.t.Helper()
	return r.check(&wire.StartRequest{Kind: wire.KindCommand, TimeoutMs: timeout.Milliseconds(),
		Command: &wire.CommandPodSpec{
			Clone: r.clone(""), Argv: words(argv...), Tail: 4096, Value: value,
			Secrets: map[string]wire.EnvRef{"TOKEN": {Secret: "token"}, "TOKEN_FILE": {Secret: "token", Path: true}},
		}})
}

// check fails the test when the wire or the runner refuses req, and gives req.
func (r *podRig) check(req *wire.StartRequest) *wire.StartRequest {
	r.t.Helper()
	if err := req.Validate(); err != nil {
		r.t.Fatal(err)
	}
	if m := r.runner.Missing(req); m != "" {
		r.t.Fatal(m)
	}
	return req
}

func (r *podRig) clone(pin string) *wire.CommandClone {
	return &wire.CommandClone{Repo: wire.RepoRef{GitDir: "app/default/.git", Worktree: "app/jr2-run-1"},
		URL: "https://github.com/ourorg/app.git", Branch: branch, Pin: pin}
}

func words(argv ...string) []wire.PlainOrFile {
	out := make([]wire.PlainOrFile, 0, len(argv))
	for _, a := range argv {
		out = append(out, wire.PlainOrFile{Plain: a})
	}
	return out
}

func (r *podRig) run(req *wire.StartRequest) wire.Output {
	r.t.Helper()
	if pin := r.runner.Pin(req); (pin == "") != (req.Command.Clone == nil) {
		r.t.Fatalf("the pin is %q", pin)
	}
	return r.runner.Run(context.Background(), req)
}

func stdout(out wire.Output) string {
	if out.Command == nil || out.Command.Stdout == nil {
		return "(no stdout)"
	}
	return *out.Command.Stdout
}

func stderr(out wire.Output) string {
	if out.Command == nil || out.Command.Stderr == nil {
		return "(no stderr)"
	}
	return *out.Command.Stderr
}

func code(out wire.Output) int {
	if out.Command == nil || out.Command.Code == nil {
		return -1000
	}
	return *out.Command.Code
}

// ADR-0068: the Effector reads the commit from the Sandbox's guest agent, carries its bundle into the
// Command pod, and runs the command there against that commit, with the secrets the pod reads from
// its own files; the output is scrubbed, and `dirty` says the Worktree held an uncommitted edit.
func TestACredentialedCommandRunsInItsCommandPodAgainstThePinnedCommit(t *testing.T) {
	r := newPodRig(t, "")
	sha := r.pod.Commit("work", map[string]string{"a.txt": "committed\n"})
	// An edit the Agent did not commit: the command never sees it.
	if err := os.WriteFile(filepath.Join(r.pod.Tree, "a.txt"), []byte("uncommitted\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r.pod.Plant()
	before := snapshot(t, r.pod.Root)
	value := newValue()
	r.startCommandPod(r.addr, value)
	req := r.start(value, time.Minute, "sh", "-c",
		`echo "token=$TOKEN"; echo "file=$(cat "$TOKEN_FILE")"; git rev-parse HEAD; cat a.txt; pwd; `+
			`echo "home=$HOME tmp=$TMPDIR"; ls -a`)
	out := r.run(req)
	if out.Outcome != wire.OutcomeExited || code(out) != 0 {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	tail := stdout(out)
	for _, want := range []string{"token=[secret:token]\n", "file=[secret:token]\n", sha + "\n", "committed\n",
		filepath.Join(r.podDir, "checkout") + "\n", "home=" + filepath.Join(r.podDir, "home")} {
		if !strings.Contains(tail, want) {
			t.Fatalf("%q is not in the tail %q", want, tail)
		}
	}
	if strings.Contains(tail, tokenValue) || strings.Contains(tail, "uncommitted") {
		t.Fatalf("the tail holds the secret or the uncommitted edit: %q", tail)
	}
	if out.Command.Dirty == nil || !*out.Command.Dirty {
		t.Fatal("the Worktree held an uncommitted edit, and dirty is false")
	}
	// The bundle and its git folder are gone from the pod, and nothing was written into the
	// Sandbox: no file of its root was made, changed or removed (ADR-0068).
	if _, err := os.Stat(filepath.Join(r.podDir, "in")); !os.IsNotExist(err) {
		t.Fatalf("the Command pod's bundle folder is left: %v", err)
	}
	if after := snapshot(t, r.pod.Root); after != before {
		t.Fatalf("the Sandbox's root changed:\nbefore:\n%s\nafter:\n%s", before, after)
	}
	if ran := r.pod.Ran(); len(ran) != 0 {
		t.Fatalf("programs the Agent planted ran: %v", ran)
	}

	// The child's env is what the author named, plus PATH, HOME and TMPDIR: nothing else.
	value2 := newValue()
	r.startCommandPod(r.addr, value2)
	if err := os.RemoveAll(r.podDir); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(r.podDir, 0o755); err != nil {
		t.Fatal(err)
	}
	out = r.run(r.start(value2, time.Minute, "env"))
	if out.Outcome != wire.OutcomeExited || code(out) != 0 {
		t.Fatalf("env: %+v %+v", out, out.Command)
	}
	lines := strings.Split(strings.TrimSpace(stdout(out)), "\n")
	names := make([]string, 0, len(lines))
	for _, line := range lines {
		name, _, _ := strings.Cut(line, "=")
		names = append(names, name)
	}
	slices.Sort(names)
	if strings.Join(names, ",") != "HOME,PATH,TMPDIR,TOKEN,TOKEN_FILE" {
		t.Fatalf("the child's env is %v", names)
	}
}

// ADR-0068: a Command pod whose guest agent never connects runs nothing; the Effector waits for it
// within the command's timeout, and the command could not start.
// A SHA-256 Repo's commit reaches its Command pod as a SHA-1 one's does (ADR-0080: a pin is a
// sha-1 or a sha-256 id): the bundle's header names the object format, and the pod's git folders
// are made in it.
func TestASHA256CommitRunsInItsCommandPod(t *testing.T) {
	r := newPodRigFormat(t, "", "sha256")
	sha := r.pod.Commit("work", map[string]string{"a.txt": "committed\n"})
	if len(sha) != 64 {
		t.Fatalf("the fixture's commit %q is not sha-256", sha)
	}
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "sh", "-c", "git rev-parse HEAD; cat a.txt"))
	if out.Outcome != wire.OutcomeExited || code(out) != 0 || !strings.Contains(stdout(out), sha+"\ncommitted\n") {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
}

func TestACommandWhosePodNeverConnectsCouldNotStart(t *testing.T) {
	r := newPodRig(t, "")
	r.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	started := time.Now()
	out := r.run(r.start(newValue(), 2*time.Second, "true"))
	if out.Outcome != wire.OutcomeNotStarted ||
		!strings.Contains(out.Reason, "did not connect") {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	if took := time.Since(started); took > 10*time.Second {
		t.Fatalf("the wait took %s, past the command's timeout", took)
	}
}

// ADR-0068: one value names one pod. A command whose value is the Sandbox's own could not start,
// with nothing done in the Sandbox, and the Sandbox's guest agent stays connected: the command's
// end does not forget the Sandbox's value.
func TestACommandWithTheSandboxsValueCouldNotStart(t *testing.T) {
	r := newPodRig(t, "")
	r.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	out := r.run(r.start(sandboxValue, 20*time.Second, "sh", "-c", "touch ran"))
	if out.Outcome != wire.OutcomeNotStarted ||
		!strings.Contains(out.Reason, "expects already") {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	for _, p := range []string{filepath.Join(r.podDir, "checkout"), filepath.Join(r.pod.Tree, "ran")} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s was made: %v", p, err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := r.runner.Sandbox(ctx); err != nil {
		t.Fatalf("the Sandbox's guest agent was cut off: %v", err)
	}
}

// ADR-0068: a second command with the value of a command in flight could not start, and the first
// one runs to its end in its own pod.
func TestTwoCommandsWithOneValue(t *testing.T) {
	r := newPodRig(t, "")
	r.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	value := newValue()
	r.startCommandPod(r.addr, value)
	first := r.start(value, time.Minute, "sh", "-c", "sleep 3; echo first-done")
	if r.runner.Pin(first) == "" {
		t.Fatal("no pin")
	}
	done := make(chan wire.Output, 1)
	go func() { done <- r.runner.Run(context.Background(), first) }()
	// The first command holds its pod: its checkout is there.
	deadline := time.Now().Add(20 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(r.podDir, "checkout", "a.txt")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the first command did not start")
		}
		time.Sleep(50 * time.Millisecond)
	}
	second := r.run(r.start(value, 10*time.Second, "sh", "-c", "echo second"))
	if second.Outcome != wire.OutcomeNotStarted || !strings.Contains(second.Reason, "expects already") {
		t.Fatalf("second: %+v %+v", second, second.Command)
	}
	out := <-done
	if out.Outcome != wire.OutcomeExited || code(out) != 0 || !strings.Contains(stdout(out), "first-done") {
		t.Fatalf("first: %+v %+v", out, out.Command)
	}
}

// ADR-0068: a guest agent that gives another value is refused, and is never the Command pod: the
// Sandbox, which has its own value, cannot answer in the pod's place either.
func TestAGuestAgentWithAWrongValueIsNotTheCommandPod(t *testing.T) {
	r := newPodRig(t, "")
	r.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	// A guest agent with another value; the Sandbox's own connection, with its value, is live too.
	r.startCommandPod(r.addr, newValue())
	out := r.run(r.start(newValue(), 3*time.Second, "sh", "-c", "touch ran"))
	if out.Outcome != wire.OutcomeNotStarted || !strings.Contains(out.Reason, "did not connect") {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	if !strings.Contains(r.logs.all(), "not of a pod that this Effector expects") {
		t.Fatalf("the wrong value was not refused: %s", r.logs.all())
	}
	if _, err := os.Stat(filepath.Join(r.podDir, "checkout", "ran")); !os.IsNotExist(err) {
		t.Fatal("the command ran")
	}
}

// ADR-0068: a Sandbox that packs another commit than the pinned one is refused: the Effector writes
// the bundle's one ref, at the pin, so the pod's git finds no pin in the pack, and the command does
// not run.
func TestASandboxThatSendsAnotherCommitIsRefused(t *testing.T) {
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	// The Sandbox's PATH is its word: its "git" packs the commit before the pin.
	bin := filepath.Join(t.TempDir(), "bin")
	if err := os.Mkdir(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	r := newPodRig(t, bin+":"+hostPath)
	other := r.pod.Commit("other", map[string]string{"a.txt": "other\n"})
	r.pod.Commit("pinned", map[string]string{"a.txt": "pinned\n"})
	script := "#!/bin/sh\n" +
		"case \"$*\" in *pack-objects*) cat >/dev/null; echo " + other + " | " + realGit + " \"$@\"; exit $?;; esac\n" +
		"exec " + realGit + " \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "sh", "-c", "touch ran"))
	if out.Outcome != wire.OutcomeNotStarted ||
		!strings.Contains(out.Reason, "the Sandbox's bundle does not hold commit") {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	if _, err := os.Stat(filepath.Join(r.podDir, "checkout", "ran")); !os.IsNotExist(err) {
		t.Fatal("the command ran")
	}
}

// ADR-0068, ADR-0080: a commit whose bundle is past the bound is not carried, and the command could
// not start.
func TestABundlePastTheBoundIsNotCarried(t *testing.T) {
	r := newPodRig(t, "")
	r.runner.MaxBundle = 4096
	random := make([]byte, 64<<10)
	_, _ = rand.Read(random)
	r.pod.Commit("big", map[string]string{"r.bin": base64.StdEncoding.EncodeToString(random)})
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "true"))
	if out.Outcome != wire.OutcomeNotStarted || !strings.Contains(out.Reason, "more than 4096 bytes") {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
}

// ADR-0067, ADR-0068: output past the bound is cut to its tail, scrubbed before the cut; the
// Effector holds no more than a bounded part of it.
func TestOutputPastTheBoundIsCutToItsTail(t *testing.T) {
	r := newPodRig(t, "")
	r.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	value := newValue()
	r.startCommandPod(r.addr, value)
	req := r.start(value, time.Minute, "sh", "-c",
		`yes 0123456789abcdef | head -c 8000000; echo; echo "$TOKEN"; echo END`)
	req.Command.Tail = 200
	out := r.run(req)
	if out.Outcome != wire.OutcomeExited || code(out) != 0 {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	tail := stdout(out)
	if len([]rune(tail)) > 200 || !strings.HasSuffix(tail, "[secret:token]\nEND\n") {
		t.Fatalf("the tail is %d characters: %q", len([]rune(tail)), tail)
	}
}

// ADR-0067: at the timeout the command's process group is killed, and the outcome is `timeout` with
// the tail so far.
func TestATimeoutKillsTheCommandsGroup(t *testing.T) {
	r := newPodRig(t, "")
	r.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, 4*time.Second, "sh", "-c", `sleep 60 & echo $! > child; echo started; wait`))
	if out.Outcome != wire.OutcomeTimeout || !strings.Contains(stdout(out), "started") {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	waitGone(t, filepath.Join(r.podDir, "checkout", "child"))
}

// ADR-0067: a stop sends SIGTERM to the group, and the outcome is `exited` with that signal.
func TestAStopEndsTheCommandWithSigterm(t *testing.T) {
	r := newPodRig(t, "")
	r.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	value := newValue()
	r.startCommandPod(r.addr, value)
	req := r.start(value, time.Minute, "sh", "-c", `echo $$ > me; echo started; sleep 60`)
	r.runner.Pin(req)
	ctx, stop := context.WithCancelCause(context.Background())
	go func() {
		waitFile(t, filepath.Join(r.podDir, "checkout", "me"))
		stop(wire.ErrStopped)
	}()
	out := r.runner.Run(ctx, req)
	if out.Outcome != wire.OutcomeExited || out.Command.Signal != "SIGTERM" {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
}

// ADR-0068: when the Command pod's connection ends mid-command, its guest agent kills the command,
// which the Effector cannot read any more: the outcome is `unknown`, and a connection that the pod
// makes again does not make the command run on.
func TestACommandPodThatReconnectsMidCommandEndsTheCommand(t *testing.T) {
	r := newPodRig(t, "")
	r.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	relay := newRelay(t, r.addr)
	value := newValue()
	r.startCommandPod(relay.addr, value)
	req := r.start(value, time.Minute, "sh", "-c", `echo $$ > me; echo started; sleep 60; touch late`)
	go func() {
		waitFile(t, filepath.Join(r.podDir, "checkout", "me"))
		relay.cut()
	}()
	started := time.Now()
	out := r.run(req)
	if out.Outcome != wire.OutcomeUnknown || !strings.Contains(out.Reason, "connection to the Effector ended") {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	if took := time.Since(started); took > 30*time.Second {
		t.Fatalf("the outcome took %s", took)
	}
	waitGone(t, filepath.Join(r.podDir, "checkout", "me"))
	if _, err := os.Stat(filepath.Join(r.podDir, "checkout", "late")); !os.IsNotExist(err) {
		t.Fatal("the command ran on")
	}
}

// relay is a TCP relay between a guest agent and the Effector's listener, whose live connections a
// test can cut.
type relay struct {
	addr  string
	mu    sync.Mutex
	conns []net.Conn
}

func newRelay(t *testing.T, to string) *relay {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	r := &relay{addr: ln.Addr().String()}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			u, err := net.Dial("tcp", to)
			if err != nil {
				_ = c.Close()
				continue
			}
			r.mu.Lock()
			r.conns = append(r.conns, c, u)
			r.mu.Unlock()
			go func() { _, _ = io.Copy(u, c); _ = u.Close() }()
			go func() { _, _ = io.Copy(c, u); _ = c.Close() }()
		}
	}()
	return r
}

func (r *relay) cut() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, c := range r.conns {
		_ = c.Close()
	}
	r.conns = nil
}

func waitFile(t *testing.T, file string) {
	for range 600 {
		if b, err := os.ReadFile(file); err == nil && len(strings.TrimSpace(string(b))) > 0 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Errorf("%s was not written in 30 s", file)
}

// waitGone waits until the process whose pid file names is gone.
func waitGone(t *testing.T, file string) {
	t.Helper()
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil {
		t.Fatal(err)
	}
	for range 200 {
		if err := syscall.Kill(pid, 0); err == syscall.ESRCH {
			return
		}
		if st, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat"); err == nil {
			if f := strings.Fields(string(st[strings.LastIndexByte(string(st), ')')+1:])); len(f) > 0 && f[0] == "Z" {
				return
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("process %d still runs", pid)
}

// toCache publishes the Agent's branch tip to the fixture's cache as main: the cache then holds
// that commit and its history.
func (r *podRig) toCache() {
	r.t.Helper()
	gittest.Git(r.t, r.pod.Tree, "push", "-q", "--", r.pod.Cache, "HEAD:refs/heads/main")
}

// randomText is n bytes of random base64: git cannot compress it.
func randomText(n int) string {
	b := make([]byte, n*3/4)
	_, _ = rand.Read(b)
	return base64.StdEncoding.EncodeToString(b)
}

// ADR-0068, ADR-0051: the Command pod clones the Repo from the cache, and the Effector carries only
// the commits that the cache does not hold. The cache's history is far above the bound of the
// bundle, and the command runs: what crossed the Effector is the Agent's one new commit. The pod's
// clone is the attach's filtered clone, with the Repo's url as its origin.
func TestOnlyTheCommitsThatTheCacheDoesNotHoldCrossTheEffector(t *testing.T) {
	r := newPodRig(t, "")
	for i := range 20 {
		r.pod.Commit(fmt.Sprintf("history %d", i), map[string]string{fmt.Sprintf("h%d.txt", i): randomText(64 << 10)})
	}
	r.toCache()
	sha := r.pod.Commit("work", map[string]string{"a.txt": "committed\n"})
	r.runner.MaxBundle = 16 << 10
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "sh", "-c",
		`git rev-parse HEAD; cat a.txt; git config remote.origin.url; git config remote.origin.promisor; `+
			`git config remote.origin.partialclonefilter; wc -c < h0.txt`))
	if out.Outcome != wire.OutcomeExited || code(out) != 0 {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	want := sha + "\ncommitted\nfile://" + r.pod.Cache + "\ntrue\nblob:limit=1048576\n"
	if !strings.HasPrefix(stdout(out), want) {
		t.Fatalf("the tail is %q, not %q and the size of h0.txt", stdout(out), want)
	}
}

// ownObjects makes the Sandbox's repository hold its objects itself, as a clone over the network
// does: the fixture's clone reads the cache's objects through its alternates.
func (r *podRig) ownObjects() {
	r.t.Helper()
	dflt := filepath.Join(r.pod.Work, r.pod.Slot, "default")
	gittest.Git(r.t, dflt, "repack", "-q", "-a", "-d")
	if err := os.Remove(filepath.Join(r.pod.GitDir, "objects", "info", "alternates")); err != nil {
		r.t.Fatal(err)
	}
}

// upstream pushes one commit onto the cache's main from a clone of its own, as a commit of another
// person comes into the cache when it asks the remote (ADR-0053). files go in the commit.
func (r *podRig) upstream(files map[string]string) {
	r.t.Helper()
	up := filepath.Join(r.t.TempDir(), "upstream")
	gittest.Git(r.t, r.pod.Root, "clone", "-q", "--", r.pod.Cache, up)
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(up, name), []byte(body), 0o644); err != nil {
			r.t.Fatal(err)
		}
	}
	gittest.Git(r.t, up, "add", "-A")
	gittest.Git(r.t, up, "commit", "-qm", "upstream")
	gittest.Git(r.t, up, "push", "-q", "origin", "HEAD:refs/heads/main")
}

// ADR-0068, ADR-0053: the cache has a commit on each branch that the Sandbox did not fetch, so no
// tip of the pod's clone is in the Sandbox. The Sandbox's own remote tips are in the pod's clone,
// and they are the bundle's prerequisites: what crosses the Effector is the Agent's one new commit,
// not the history.
func TestOnlyTheNewCommitsCrossTheEffectorWhenTheCacheIsAhead(t *testing.T) {
	r := newPodRig(t, "")
	for i := range 20 {
		r.pod.Commit(fmt.Sprintf("history %d", i), map[string]string{fmt.Sprintf("h%d.txt", i): randomText(64 << 10)})
	}
	r.toCache()
	gittest.Git(t, filepath.Join(r.pod.Work, r.pod.Slot, "default"), "fetch", "-q", "origin")
	r.ownObjects()
	sha := r.pod.Commit("work", map[string]string{"a.txt": "committed\n"})
	r.upstream(map[string]string{"up.txt": "upstream\n"})
	r.runner.MaxBundle = 64 << 10
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "sh", "-c", "git rev-parse HEAD; cat a.txt"))
	if out.Outcome != wire.OutcomeExited || code(out) != 0 || stdout(out) != sha+"\ncommitted\n" {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
}

// ADR-0068, ADR-0051: the Sandbox is a partial clone, and its history has a blob above the filter
// that it does not hold. When no commit is common to the Sandbox and the pod's clone, the bundle is
// the pin's whole history: the Sandbox's git packs no blob that it does not hold, and fetches none,
// so nothing is written into the Sandbox; the pod's checkout gets the blob from the cache.
func TestThePackOfAPartialSandboxFetchesNothingIntoTheSandbox(t *testing.T) {
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(t.TempDir(), "bin")
	if err := os.Mkdir(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	// The Sandbox says that it holds no tip of the pod's clone, and that it has no remote tip.
	script := "#!/bin/sh\n" +
		"case \"$*\" in *--ignore-missing*) cat >/dev/null; exit 0;; *for-each-ref*refs/remotes/*) exit 0;; esac\n" +
		"exec " + realGit + " \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	r := newPodRig(t, bin+":"+hostPath)
	r.ownObjects()
	dflt := filepath.Join(r.pod.Work, r.pod.Slot, "default")
	gittest.Git(t, dflt, "config", "remote.origin.promisor", "true")
	gittest.Git(t, dflt, "config", "remote.origin.partialclonefilter", "blob:limit=1m")
	big := make([]byte, 2<<20)
	_, _ = rand.Read(big)
	r.upstream(map[string]string{"big.bin": string(big)})
	gittest.Git(t, dflt, "fetch", "-q", "origin")
	// The Agent's commit on the new main, made with no checkout: a checkout would fetch the blob.
	commit := gittest.Git(t, dflt, "commit-tree", "-p", "origin/main", "-m", "work", "origin/main^{tree}")
	gittest.Git(t, dflt, "update-ref", "refs/heads/"+branch, commit)
	before := snapshot(t, filepath.Join(r.pod.GitDir, "objects"))
	r.runner.MaxBundle = 64 << 10
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "sh", "-c", "git rev-parse HEAD; git hash-object big.bin"))
	want := commit + "\n" + gittest.Git(t, r.pod.Cache, "rev-parse", "main:big.bin") + "\n"
	if out.Outcome != wire.OutcomeExited || code(out) != 0 || stdout(out) != want {
		t.Fatalf("got %+v %+v, want the tail %q", out, out.Command, want)
	}
	if after := snapshot(t, filepath.Join(r.pod.GitDir, "objects")); after != before {
		t.Fatalf("the Sandbox's objects changed:\nbefore:\n%s\nafter:\n%s", before, after)
	}
}

// ADR-0068: a pin that the cache holds already is in the pod's clone, and nothing is carried: no
// bundle of one byte fits, and the Sandbox's git packs nothing.
func TestAPinThatTheCacheHoldsCarriesNothing(t *testing.T) {
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(t.TempDir(), "bin")
	if err := os.Mkdir(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	calls := filepath.Join(t.TempDir(), "calls")
	script := "#!/bin/sh\necho \"$*\" >> " + calls + "\nexec " + realGit + " \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	r := newPodRig(t, bin+":"+hostPath)
	sha := r.pod.Commit("work", map[string]string{"a.txt": "published\n"})
	r.toCache()
	r.runner.MaxBundle = 1
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "sh", "-c", "git rev-parse HEAD; cat a.txt"))
	if out.Outcome != wire.OutcomeExited || code(out) != 0 || stdout(out) != sha+"\npublished\n" {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	ran, _ := os.ReadFile(calls)
	if strings.Contains(string(ran), "pack-objects") {
		t.Fatalf("the Sandbox's git packed objects: %s", ran)
	}
}

// ADR-0051, ADR-0053: the clone takes no blob above 1 MiB, and the new commits did not change the
// large file, so its blob is in neither the clone nor the bundle: the checkout gets it from the
// cache, by git's own fetch of a missing object, as a Sandbox's checkout does. No LFS filter runs.
func TestALargeBlobThatTheNewCommitsDidNotChangeComesFromTheCache(t *testing.T) {
	r := newPodRig(t, "")
	big := make([]byte, 2<<20)
	_, _ = rand.Read(big)
	r.pod.Commit("large", map[string]string{"big.bin": string(big)})
	r.toCache()
	r.pod.Commit("work", map[string]string{"a.txt": "small change\n"})
	r.runner.MaxBundle = 64 << 10
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "sh", "-c", "git hash-object big.bin; cat a.txt"))
	want := gittest.Git(t, r.pod.Tree, "rev-parse", "HEAD:big.bin") + "\nsmall change\n"
	if out.Outcome != wire.OutcomeExited || code(out) != 0 || stdout(out) != want {
		t.Fatalf("got %+v %+v, want the tail %q", out, out.Command, want)
	}
}

// ADR-0068: which of the clone's tips the Sandbox holds is the Sandbox's word. An answer that names
// a commit the Effector did not ask about is refused: it would be a prerequisite of the bundle that
// the pod's clone lacks. The command does not run.
func TestASandboxThatNamesAPrerequisiteThatThePodLacksIsRefused(t *testing.T) {
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(t.TempDir(), "bin")
	if err := os.Mkdir(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	r := newPodRig(t, bin+":"+hostPath)
	sha := r.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	// Each question of which commits it holds is answered with the pin, which the pod's clone lacks.
	script := "#!/bin/sh\n" +
		"case \"$*\" in *--ignore-missing*) cat >/dev/null; echo " + sha + "; exit 0;; esac\n" +
		"exec " + realGit + " \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "sh", "-c", "touch ran"))
	if out.Outcome != wire.OutcomeNotStarted ||
		!strings.Contains(out.Reason, "the Sandbox's git named commit "+sha+", which the Effector did not ask about") {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	if _, err := os.Stat(filepath.Join(r.podDir, "checkout", "ran")); !os.IsNotExist(err) {
		t.Fatal("the command ran")
	}
}

// ADR-0068, ADR-0051: a clone that the cache refuses settles the command as one that could not
// start, with the cache's reason, and nothing is written into the Sandbox.
func TestACloneThatTheCacheRefusesCouldNotStart(t *testing.T) {
	r := newPodRig(t, "")
	r.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	cache := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, "the capability does not name this Repo\n")
	}))
	t.Cleanup(cache.Close)
	r.runner.CloneURL = func(string) (string, error) { return cache.URL + "/ourorg/app.git", nil }
	before := snapshot(t, r.pod.Root)
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "sh", "-c", "touch ran"))
	if out.Outcome != wire.OutcomeNotStarted ||
		!strings.Contains(out.Reason, "the Command pod could not clone the Repo from the Repo cache") ||
		!strings.Contains(out.Reason, "the capability does not name this Repo") {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	if _, err := os.Stat(filepath.Join(r.podDir, "checkout", "ran")); !os.IsNotExist(err) {
		t.Fatal("the command ran")
	}
	if after := snapshot(t, r.pod.Root); after != before {
		t.Fatalf("the Sandbox's root changed:\nbefore:\n%s\nafter:\n%s", before, after)
	}
}

// ADR-0068: the Command pod clones the Repo by its url, so a start that names none, or one that the
// cache would refuse, is a defect of jr2: nothing starts.
func TestACommandWithNoRepoURLIsADefect(t *testing.T) {
	runner := &PodRunner{Secrets: map[string]string{"token": tokenValue}}
	for _, url := range []string{"", "file:///srv/app.git", "https://10.0.0.1/app.git"} {
		req := &wire.StartRequest{Kind: wire.KindCommand, Command: &wire.CommandPodSpec{
			Clone: &wire.CommandClone{URL: url}, Value: newValue(),
			Secrets: map[string]wire.EnvRef{"TOKEN": {Secret: "token"}}}}
		if m := runner.Missing(req); !strings.Contains(m, "command.clone.url") {
			t.Errorf("%q: Missing is %q", url, m)
		}
	}
}
