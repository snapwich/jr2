package commandkind

// A credentialed `command` of the Effector of a Sandbox's Custodian: it runs in a Command pod
// (ADR-0068), and the Effector drives it. The Effector mounts nothing of the Sandbox or of the pod:
// it talks to the guest agent of each, on the connection that each one opened to the Effector's
// listener for guest agents (port 7444, package guestwire). EVERY ANSWER OF EITHER GUEST AGENT IS
// THAT POD'S WORD, and the Effector checks it:
//
//  1. The start names the Command object's random value (`command.value`). The Effector expects that
//     value on its listener while the command lives, and takes the one connection that gives it as
//     the Command pod: neither the Sandbox nor another Command pod has the value. It waits for that
//     connection within the command's own timeout. At most MaxPods commands wait for or hold a pod
//     at one time; one more could not start.
//  2. The commit (the pin, read from the Sandbox's guest agent when the start came) goes from the
//     Sandbox to the pod as a git bundle of its whole history, and never through the Repo cache.
//     In the Sandbox: a git folder of its own in the Sandbox's TMPDIR, whose alternates are the
//     Agent's objects, with one ref, `refs/heads/command`, at the pin; `git bundle create` of that
//     ref. The Effector reads the bundle by the safe stream read and writes it into the pod by the
//     safe stream write, a part at a time: it reads a part from the Sandbox only when the pod wrote
//     all but a small window of what came before, so it never holds the bundle, and it counts the
//     bytes against the bound of a Handoff, 1 GiB (ADR-0080). In the pod, as a nested Workspace's
//     cut takes a Handoff (ADR-0080): the bundle must name exactly one ref, at the pin; it is
//     unbundled into a git folder of its own whose alternates are the clone's objects; the clone
//     fetches that ref over file:// with fetch.fsckObjects, so git checks each object that enters
//     it; the fetched ref must be the pin; then a detached checkout of the pin. A commit's id is the
//     hash of its content, so a Sandbox that bundles another commit, or other objects, cannot put
//     another tree under the pin. No LFS filter is configured, so each Git LFS file is its pointer.
//  3. The command is spawned in the pod, in the checkout, with PATH (the pod's own), HOME and TMPDIR
//     (folders of the pod that are not the checkout), and each variable the author named as a
//     `secretEnv`: the pod's guest agent reads each value from its own secret file. The Effector
//     sends the names, never a value. The output is scrubbed as it streams, and only a bounded tail
//     is kept. At the timeout the process group gets SIGKILL; at a stop (ADR-0067) SIGTERM, then
//     SIGKILL after StopGrace. The spawn is `tied`: when the pod's connection ends, its guest agent
//     kills the command, and the Effect settles `unknown` (the command ran, and was cut).
//
// It never spawns a command in the Sandbox: a command that names no secret is the Harness's, in the
// Sandbox (ADR-0067), and the wire refuses it here.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/snapwich/jr2/effector/internal/guestwire"
	"github.com/snapwich/jr2/effector/internal/pushkind"
	"github.com/snapwich/jr2/effector/internal/scrub"
	"github.com/snapwich/jr2/effector/internal/wire"
)

// DefaultMaxBundle is the bound on the bytes of a commit's bundle: the bound of a Handoff (ADR-0080).
const DefaultMaxBundle = 1 << 30

// DefaultMaxPods is how many credentialed commands of one Effector may wait for or hold a Command
// pod at one time. A Workspace's Machine invokes its Effects one state at a time, so a few are many.
const DefaultMaxPods = 8

// KillWait is how long the Effector waits for a command's exit after its SIGKILL.
var KillWait = 10 * time.Second

// SandboxTmp is the folder of the Sandbox where the bundle is made: its TMPDIR.
const SandboxTmp = "/tmp"

// PodRoot is the work folder of a Command pod, which the operator gives it writable: the checkout,
// HOME, TMPDIR and the bundle's folder are in it.
const PodRoot = "/work"

// maxGitAnswer bounds the stdout of each git whose answer the Effector reads.
const maxGitAnswer = 4096

// commandRef is the one ref of the bundle.
const commandRef = "refs/heads/command"

// errTimedOut is the cause of a command whose timeout passed.
var errTimedOut = errors.New("the command's timeout passed")

// PodRunner runs the credentialed commands of the Effector of a Sandbox's Custodian.
type PodRunner struct {
	// Guests is the Effector's listener for guest agents: the Command pods connect there.
	Guests *guestwire.Listener
	// Sandbox gives the live connection of the Sandbox's guest agent.
	Sandbox pushkind.Sandbox
	// SandboxRoot is the Sandbox's work root ("" is /work), SandboxTmp its folder for the bundle
	// ("" is SandboxTmp), PodRoot the Command pod's work folder ("" is PodRoot). Only tests, whose
	// guest agents run on the test's host, set them.
	SandboxRoot, SandboxTmp, PodRoot string
	// Secrets are the secrets this Effector holds: a command may name only these. The Effector
	// sends none of them; it holds them to scrub the output (ADR-0068).
	Secrets  map[string]string
	Scrubber *scrub.Scrubber
	// MaxBundle is the bound on a bundle's bytes; 0 is DefaultMaxBundle.
	MaxBundle int64
	// MaxPods is the most commands that wait for or hold a pod; 0 is DefaultMaxPods.
	MaxPods int

	mu   sync.Mutex
	pods int
}

// Missing names what makes the start a defect of jr2 or config: a secret this Effector does not
// hold, or no Command object's value.
func (r *PodRunner) Missing(req *wire.StartRequest) string {
	if req.Command.Value == "" {
		return "none, and no Command object's value (command.value): a credentialed command runs in a Command pod (ADR-0068)"
	}
	for _, name := range req.Secrets() {
		if _, ok := r.Secrets[name]; !ok {
			return name
		}
	}
	return ""
}

// Pin reads the tip of the cut's branch from the Sandbox's guest agent, when the start names no
// commit; "" when it could not be read (the run then says why).
func (r *PodRunner) Pin(req *wire.StartRequest) string {
	if req.Command.Pin == "" {
		req.Command.Pin, _ = pushkind.ReadPin(context.Background(), r.Sandbox, r.SandboxRoot, req.Command.Repo,
			req.Command.Branch)
	}
	return req.Command.Pin
}

// Run runs the command in its Command pod, and answers the outcome scrubbed.
func (r *PodRunner) Run(ctx context.Context, req *wire.StartRequest) wire.Output {
	timeout := time.Duration(req.TimeoutMs) * time.Millisecond
	run, cancel := context.WithTimeoutCause(ctx, timeout, errTimedOut)
	defer cancel()
	out := r.run(ctx, run, req.Command)
	out.Reason = r.Scrubber.String(out.Reason)
	if out.Command != nil {
		out.Command.Tail = r.Scrubber.String(out.Command.Tail)
	}
	return out
}

// couldNotStart is the outcome of a command whose program did not start. A stop (ADR-0067) is
// `unknown`, it did not run; the Effector's own end too; else it is `exited` 127 with the reason in
// its tail, the Effector's form for a command that could not start (ADR-0067).
func couldNotStart(ctx context.Context, why string) wire.Output {
	switch {
	case errors.Is(context.Cause(ctx), wire.ErrStopped):
		return wire.Output{Outcome: wire.OutcomeUnknown, Reason: wire.StoppedBeforeStart}
	case ctx.Err() != nil:
		return wire.Output{Outcome: wire.OutcomeUnknown, Reason: "the Effector stopped before the command started; it did not run"}
	}
	return wire.Output{Outcome: wire.OutcomeExited, Command: &wire.CommandResult{Code: new(127),
		Tail: why + "; it did not run\n"}}
}

// failure is the words of a step's error: a timeout says so, and a pod's or a Sandbox's own words
// are bounded.
func failure(run context.Context, step string, err error) string {
	if errors.Is(context.Cause(run), errTimedOut) {
		return step + ": the command's timeout passed before the command started"
	}
	var big *guestwire.ErrTooLarge
	if errors.As(err, &big) {
		return fmt.Sprintf("%s: more than %d bytes", step, big.Max)
	}
	return step + ": " + guestwire.Words(err.Error(), 300)
}

func (r *PodRunner) take() bool {
	most := r.MaxPods
	if most <= 0 {
		most = DefaultMaxPods
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.pods >= most {
		return false
	}
	r.pods++
	return true
}

func (r *PodRunner) give() {
	r.mu.Lock()
	r.pods--
	r.mu.Unlock()
}

func or(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

func (r *PodRunner) run(outer, run context.Context, spec *wire.CommandSpec) wire.Output {
	if !r.take() {
		return couldNotStart(outer, "too many credentialed commands of this Effector wait for or hold a Command pod")
	}
	defer r.give()
	if spec.Pin == "" {
		return couldNotStart(outer, "the command has no commit: the Agent's branch "+spec.Branch+" could not be read")
	}
	// The value is good on the listener only while this command lives: a pod that dials after it
	// ended is refused, and its live connection is closed.
	// A value that the listener expects already (the Sandbox's, or a command's in flight) is
	// refused before anything is done: it names a pod that is not this command's.
	if err := r.Guests.Expect(spec.Value); err != nil {
		return couldNotStart(outer, "the command's value (command.value) is one that the Effector expects already: "+
			"the Sandbox's, or another command's in flight")
	}
	defer r.Guests.Forget(spec.Value)

	sandbox, err := r.Sandbox(run)
	if err != nil {
		return couldNotStart(outer, failure(run, "the Sandbox's guest agent is not connected", err))
	}
	dirty := r.dirty(run, sandbox, spec)
	pod, err := r.Guests.Peer(run, spec.Value)
	if err != nil {
		return couldNotStart(outer, failure(run, "the Command pod's guest agent did not connect to the Effector", err))
	}
	if why := r.checkout(run, sandbox, pod, spec); why != "" {
		if pod.IsDone() && run.Err() == nil {
			why = "the Command pod's connection ended before the command started (" + why + ")"
		}
		return couldNotStart(outer, why)
	}
	out := r.execute(outer, run, pod, spec)
	if out.Command != nil {
		out.Command.Dirty = dirty
	}
	return out
}

// dirty says whether the Agent's Worktree held edits that were not committed: `git status` of the
// Sandbox's guest agent, against the Worktree's own HEAD. It is the Sandbox's word: it informs, and
// decides nothing (ADR-0068). When it cannot tell, it says dirty.
//
// A status hashes each file whose stat changed, through the clean filter that the file's attributes
// name, and the Agent's config can name a program for it (a process filter that never answers holds
// the status). So the filters of the repository's config are each set empty first: what runs is git
// alone, as the clean config of every other git of the Effector has it.
func (r *PodRunner) dirty(run context.Context, sandbox *guestwire.Conn, spec *wire.CommandSpec) bool {
	ctx, cancel := context.WithTimeout(run, DirtyTimeout)
	defer cancel()
	tree := guestwire.In(r.SandboxRoot, spec.Repo.Worktree)
	var names bytes.Buffer
	exit, err := sandbox.RunGit(ctx, guestwire.Git{Dir: tree,
		Args:   []string{"config", "--name-only", "--get-regexp", `^filter\..*\.(clean|smudge|process)$`},
		Stdout: &names, MaxStdout: 16 << 10})
	// Exit 1: no such key.
	if err != nil || exit.Signal != "" || (exit.Code != 0 && exit.Code != 1) {
		return true
	}
	args := []string{"-c", "core.untrackedCache=false", "-c", "status.showUntrackedFiles=normal"}
	for key := range strings.SplitSeq(strings.TrimSpace(names.String()), "\n") {
		if key == "" {
			continue
		}
		if strings.ContainsAny(key, "=\x00") || len(args) > 2*maxFilterKeys {
			return true
		}
		args = append(args, "-c", key+"=")
	}
	var out bytes.Buffer
	exit, err = sandbox.RunGit(ctx, guestwire.Git{Dir: tree,
		Args:   append(args, "status", "--porcelain=v1", "--ignore-submodules=all", "--no-renames"),
		Stdout: &out, MaxStdout: maxGitAnswer})
	return err != nil || exit.Code != 0 || exit.Signal != "" || len(bytes.TrimSpace(out.Bytes())) > 0
}

// DirtyTimeout bounds the Sandbox's status: past it, the Worktree is said dirty.
var DirtyTimeout = 30 * time.Second

// maxFilterKeys is the most filter keys of the repository's config that dirty sets empty; a config
// with more is said dirty, and no status runs.
const maxFilterKeys = 64

// git runs one git in a pod, and gives its stdout, or the words of why it failed.
func git(ctx context.Context, conn *guestwire.Conn, who string, g guestwire.Git) (string, string) {
	var out bytes.Buffer
	g.Stdout, g.MaxStdout = &out, maxGitAnswer
	exit, err := conn.RunGit(ctx, g)
	if err != nil {
		return "", failure(ctx, who+"'s git did not run", err)
	}
	if exit.Code != 0 || exit.Signal != "" {
		return "", who + "'s git failed: " + guestwire.LastLine(exit.Stderr)
	}
	return out.String(), ""
}

// writeSmall writes data as a new file rel beneath root of a pod.
func writeSmall(ctx context.Context, conn *guestwire.Conn, root, rel, data string) error {
	w, err := conn.CreateFile(ctx, root, rel, 0o600)
	if err != nil {
		return err
	}
	if _, err := w.Write([]byte(data)); err != nil {
		w.Cancel()
		return err
	}
	return w.Close()
}

// checkout carries the pinned commit from the Sandbox into the pod and checks it out there. It
// gives "" or the words of why the command could not start.
func (r *PodRunner) checkout(run context.Context, sandbox, pod *guestwire.Conn, spec *wire.CommandSpec) string {
	podRoot := or(r.PodRoot, PodRoot)
	for _, dir := range []string{"in", "checkout", "home", "tmp"} {
		if err := pod.Mkdir(run, podRoot, dir); err != nil {
			return failure(run, "the Command pod's folders could not be made", err)
		}
	}
	clone := path.Join(podRoot, "checkout")
	if _, why := git(run, pod, "the Command pod", guestwire.Git{Dir: podRoot,
		Args: []string{"init", "-q", "--template=", clone}}); why != "" {
		return why
	}

	if why := r.carry(run, sandbox, pod, spec, podRoot); why != "" {
		return why
	}

	in := path.Join(podRoot, "in")
	bundle := path.Join(in, "commit.bundle")
	heads, why := git(run, pod, "the Command pod", guestwire.Git{Dir: in, Args: []string{"bundle", "list-heads", bundle}})
	if why != "" {
		return why
	}
	if strings.TrimSpace(heads) != spec.Pin+" "+commandRef {
		return "the Sandbox's bundle does not name exactly one ref at commit " + spec.Pin
	}
	quarantine := path.Join(in, "git")
	if _, why := git(run, pod, "the Command pod", guestwire.Git{Dir: in,
		Args: []string{"init", "-q", "--bare", "--template=", quarantine}}); why != "" {
		return why
	}
	if err := pod.Mkdir(run, podRoot, "in/git/objects/info"); err != nil {
		return failure(run, "the Command pod's git folder could not be made", err)
	}
	if err := writeSmall(run, pod, podRoot, "in/git/objects/info/alternates", path.Join(clone, ".git", "objects")+"\n"); err != nil {
		return failure(run, "the Command pod's git folder could not be made", err)
	}
	if _, why := git(run, pod, "the Command pod", guestwire.Git{GitDir: quarantine,
		Args: []string{"bundle", "unbundle", bundle}}); why != "" {
		return why
	}
	if _, why := git(run, pod, "the Command pod", guestwire.Git{GitDir: quarantine,
		Args: []string{"update-ref", commandRef, spec.Pin}}); why != "" {
		return "the Sandbox's bundle does not hold commit " + spec.Pin + " (" + why + ")"
	}
	cloneGit := path.Join(clone, ".git")
	if _, why := git(run, pod, "the Command pod", guestwire.Git{GitDir: cloneGit, Dir: clone,
		Args: []string{"-c", "fetch.fsckObjects=true", "-c", "protocol.file.allow=always", "fetch", "-q",
			"--no-tags", "--no-write-fetch-head", "file://" + quarantine, "+" + commandRef + ":refs/jr2/command"}}); why != "" {
		return "the commit's objects were refused: " + why
	}
	got, why := git(run, pod, "the Command pod", guestwire.Git{GitDir: cloneGit, Dir: clone,
		Args: []string{"rev-parse", "--verify", "-q", "refs/jr2/command^{commit}"}})
	if why != "" || strings.TrimSpace(got) != spec.Pin {
		return "the Command pod's clone does not hold commit " + spec.Pin
	}
	if _, why := git(run, pod, "the Command pod", guestwire.Git{GitDir: cloneGit, Dir: clone,
		Args: []string{"--work-tree=" + clone, "checkout", "-q", "--detach", spec.Pin}}); why != "" {
		return "commit " + spec.Pin + " could not be checked out: " + why
	}
	// The bundle and its git folder go before the command runs: it sees the checkout alone.
	if err := pod.Remove(run, podRoot, "in"); err != nil {
		return failure(run, "the Command pod's bundle could not be removed", err)
	}
	return ""
}

// carry makes the bundle of the pin in the Sandbox and writes it into the pod, as
// <podRoot>/in/commit.bundle. It gives "" or the words of why it could not.
func (r *PodRunner) carry(run context.Context, sandbox, pod *guestwire.Conn, spec *wire.CommandSpec, podRoot string) string {
	tmp := or(r.SandboxTmp, SandboxTmp)
	var b [12]byte
	_, _ = rand.Read(b[:])
	name := "jr2-command-" + hex.EncodeToString(b[:])
	if err := sandbox.Mkdir(run, tmp, name); err != nil {
		return failure(run, "the Sandbox's folder for the bundle could not be made", err)
	}
	defer func() {
		// The folder goes whatever the run's end, with a time of its own.
		ctx, cancel := context.WithTimeout(context.WithoutCancel(run), 30*time.Second)
		defer cancel()
		_ = sandbox.Remove(ctx, tmp, name)
	}()
	dir := path.Join(tmp, name)
	own := path.Join(dir, "git")
	if _, why := git(run, sandbox, "the Sandbox", guestwire.Git{Dir: dir,
		Args: []string{"init", "-q", "--bare", "--template=", own}}); why != "" {
		return why
	}
	if err := sandbox.Mkdir(run, dir, "git/objects/info"); err != nil {
		return failure(run, "the Sandbox's folder for the bundle could not be made", err)
	}
	objects := path.Join(guestwire.In(r.SandboxRoot, spec.Repo.GitDir), "objects")
	if err := writeSmall(run, sandbox, dir, "git/objects/info/alternates", objects+"\n"); err != nil {
		return failure(run, "the Sandbox's folder for the bundle could not be made", err)
	}
	if _, why := git(run, sandbox, "the Sandbox", guestwire.Git{GitDir: own,
		Args: []string{"update-ref", commandRef, spec.Pin}}); why != "" {
		return "the Agent's repository does not hold commit " + spec.Pin + " (" + why + ")"
	}
	file := path.Join(dir, "commit.bundle")
	if _, why := git(run, sandbox, "the Sandbox", guestwire.Git{GitDir: own,
		Args: []string{"bundle", "create", "-q", file, commandRef}}); why != "" {
		return "the Sandbox's git did not bundle commit " + spec.Pin + ": " + why
	}
	maxBundle := r.MaxBundle
	if maxBundle <= 0 {
		maxBundle = DefaultMaxBundle
	}
	tooLarge := fmt.Sprintf("the bundle of commit %s is more than %d bytes, the bound of a Handoff (ADR-0080)",
		spec.Pin, maxBundle)
	from, err := sandbox.OpenStream(run, dir, "commit.bundle", maxBundle)
	if guestwire.Is(err, "ETOOLARGE") {
		return tooLarge
	}
	if err != nil {
		return failure(run, "the Sandbox's bundle could not be read", err)
	}
	defer func() { _ = from.Close() }()
	if from.Links != 1 {
		return "the Sandbox's bundle has more than one link"
	}
	to, err := pod.CreateFile(run, podRoot, "in/commit.bundle", 0o600)
	if err != nil {
		return failure(run, "the Command pod's bundle could not be made", err)
	}
	// A pipe: one part of at most 64 KiB at a time, read from the Sandbox only when the pod took
	// all but a window of what came before (FileWriter.Write waits for that).
	buf := make([]byte, 64<<10)
	if _, err := io.CopyBuffer(writerOnly{to}, readerOnly{from}, buf); err != nil {
		to.Cancel()
		var big *guestwire.ErrTooLarge
		if errors.As(err, &big) {
			return tooLarge
		}
		return failure(run, "the bundle could not be carried from the Sandbox to the Command pod", err)
	}
	if err := to.Close(); err != nil {
		return failure(run, "the Command pod's bundle could not be written", err)
	}
	return ""
}

// readerOnly and writerOnly hide every method but Read and Write, so io.CopyBuffer uses the buffer.
type readerOnly struct{ r io.Reader }

func (r readerOnly) Read(p []byte) (int, error) { return r.r.Read(p) }

type writerOnly struct{ w io.Writer }

func (w writerOnly) Write(p []byte) (int, error) { return w.w.Write(p) }

// execute spawns the command in the pod's checkout and follows it to its outcome.
func (r *PodRunner) execute(outer, run context.Context, pod *guestwire.Conn, spec *wire.CommandSpec) wire.Output {
	podRoot := or(r.PodRoot, PodRoot)
	secret := make(map[string]guestwire.SecretRef, len(spec.Env))
	for name, ref := range spec.Env {
		secret[name] = guestwire.SecretRef{Secret: ref.Secret, Path: ref.Path}
	}
	spawn := guestwire.Spawn{
		Argv: spec.Argv,
		Env: map[string]string{"PATH": pod.Path(run), "HOME": path.Join(podRoot, "home"),
			"TMPDIR": path.Join(podRoot, "tmp")},
		SecretEnv: secret,
		Cwd:       path.Join(podRoot, "checkout"),
	}
	// Scrubbed as it streams, across the parts' borders, BEFORE it is cut to its tail (ADR-0068).
	tail := &tailBuffer{limit: 4 * spec.Tail, scrub: r.Scrubber.Stream()}
	proc, err := pod.Start(run, spawn, func(_ string, data []byte) { _, _ = tail.Write(data) })
	if err != nil {
		if errors.Is(err, guestwire.ErrClosed) || run.Err() != nil {
			return couldNotStart(outer, failure(run, "the command did not start", err))
		}
		// The guest agent's own words: a program not found, a secret file that is not there.
		return wire.Output{Outcome: wire.OutcomeExited, Command: &wire.CommandResult{Code: new(127),
			Tail: guestwire.Words(spec.Argv[0], 200) + ": " + guestwire.Words(err.Error(), 300) + "\n"}}
	}
	defer proc.Close()
	select {
	case <-proc.Done():
		return ended(proc, tail, spec.Tail, "")
	case <-run.Done():
	}
	cause := context.Cause(run)
	switch {
	case errors.Is(cause, wire.ErrStopped):
		// The stop route (ADR-0067): SIGTERM, then SIGKILL past the grace; the outcome is `exited`
		// with the signal the stop sent last, and the code when the program caught SIGTERM.
		sent := "SIGTERM"
		proc.Signal(sent)
		grace := time.NewTimer(StopGrace)
		defer grace.Stop()
		select {
		case <-proc.Done():
		case <-grace.C:
			sent = "SIGKILL"
			proc.Signal(sent)
			waitExit(proc)
		}
		return ended(proc, tail, spec.Tail, sent)
	case errors.Is(cause, errTimedOut):
		proc.Signal("SIGKILL")
		waitExit(proc)
		return wire.Output{Outcome: wire.OutcomeTimeout, Command: &wire.CommandResult{Tail: tail.tail(spec.Tail)}}
	}
	proc.Signal("SIGKILL")
	waitExit(proc)
	return wire.Output{Outcome: wire.OutcomeUnknown, Reason: "the Effector stopped while the command ran"}
}

// waitExit waits KillWait at most for the exit of a process that was sent SIGKILL.
func waitExit(proc *guestwire.Process) {
	t := time.NewTimer(KillWait)
	defer t.Stop()
	select {
	case <-proc.Done():
	case <-t.C:
	}
}

// ended is the outcome of a process whose exit came, or whose connection ended (stopped: the
// signal a stop sent last, or ""). The pod's exit frame is its word: a code, or a signal.
func ended(proc *guestwire.Process, tail *tailBuffer, n int, stopped string) wire.Output {
	exit, err := proc.Result()
	text := tail.tail(n)
	select {
	case <-proc.Done():
	default:
		err = errors.New("no exit came after SIGKILL")
	}
	if err != nil {
		if stopped != "" {
			// The stop's signals went: the connection's end kills what is left (`tied`).
			return wire.Output{Outcome: wire.OutcomeExited, Command: &wire.CommandResult{Signal: stopped, Tail: text}}
		}
		return wire.Output{Outcome: wire.OutcomeUnknown, Reason: "the Command pod's connection to the Effector ended " +
			"while the command ran, and its guest agent ended the command: it may have acted (ADR-0068)"}
	}
	if exit.Signal == "" && exit.Code < 0 {
		return wire.Output{Outcome: wire.OutcomeUnknown, Reason: "the Command pod's guest agent said the command " +
			"ended with no code and no signal"}
	}
	if stopped != "" {
		r := &wire.CommandResult{Signal: stopped, Tail: text}
		if exit.Signal == "" {
			code := exit.Code
			r.Code = &code
		}
		return wire.Output{Outcome: wire.OutcomeExited, Command: r}
	}
	if exit.Signal != "" {
		return wire.Output{Outcome: wire.OutcomeKilled, Command: &wire.CommandResult{Signal: exit.Signal, Tail: text}}
	}
	code := exit.Code
	return wire.Output{Outcome: wire.OutcomeExited, Command: &wire.CommandResult{Code: &code, Tail: text}}
}
