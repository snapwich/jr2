// Package commandkind runs a credentialed `command` (ADR-0067): a command whose env names a secret.
// It is a kind of the Effector of a Sandbox's Custodian: it runs in a Command pod (ADR-0068), and
// the Effector drives it. The Effector mounts nothing of the Sandbox or of the pod:
// it talks to the guest agent of each, on the connection that each one opened to the Effector's
// listener for guest agents (port 7444, package guestwire). EVERY ANSWER OF EITHER GUEST AGENT IS
// THAT POD'S WORD, and the Effector checks it:
//
//  1. The start names the Command object's random value (`command.value`). The Effector expects that
//     value on its listener while the command lives, and takes the one connection that gives it as
//     the Command pod: neither the Sandbox nor another Command pod has the value. It waits for that
//     connection within the command's own timeout. At most MaxPods commands wait for or hold a pod
//     at one time; one more could not start.
//  2. The commit (the pin, read from the Sandbox's guest agent when the start came) comes from the
//     Repo cache first, and the Effector carries only what the cache does not hold (ADR-0068,
//     ADR-0051). The pod's guest agent clones the Repo as a Sandbox's attach does: its own https
//     url, the blob filter, no checkout (clone). The pod is behind the Fence of its Sandbox, so the
//     clone goes to the pair's `proxy`, which sends it to the cache with the pair's capability; the
//     Effector holds no part of it. A clone that fails is a command that could not start, with
//     git's words, the cache's reason among them. When the clone holds the pin, nothing is carried.
//     Else the Effector finds the commits that both hold, in the two directions: it asks the pod for
//     its clone's tips (the newest remote branches, at most maxTips) and the Sandbox which of them
//     it holds, then the Sandbox for its own remote tips and the pod which of them its clone holds.
//     The cache is often ahead of the Sandbox on each branch (a fetch of the clone makes the cache
//     ask the remote, ADR-0053), and then only the Sandbox's own tips are common. It carries a
//     bundle of the pin with the common tips as its prerequisites: an answer of either pod that
//     names a commit the Effector did not ask about is refused. Nothing is written into the
//     Sandbox: the Effector writes the bundle's
//     header (the prerequisites, and one ref, `refs/heads/command`, at the pin) into the pod, then
//     the pack that the Sandbox's git streams (`pack-objects --revs --stdout` of the pin, less the
//     prerequisites) by the safe stream write, a part at a time: it reads the next part of the
//     Sandbox's output only when the pod wrote all but a small window of what came before, so it
//     never holds the bundle, and it counts the bytes against the bound of a Handoff, 1 GiB
//     (ADR-0080). In the pod, as a nested Workspace's cut takes a Handoff (ADR-0080): the bundle
//     must name exactly one ref, at the pin; it is unbundled into a git folder of its own whose
//     alternates are the clone's objects, and git refuses it there when the clone lacks a
//     prerequisite; the clone fetches that ref over file:// with fetch.fsckObjects, so git checks
//     each object that enters it (each object alone: the clone is partial, so a link to a blob
//     above the filter is not checked; carryMissing); the fetched ref must be the pin; then a
//     detached checkout of the pin. A blob above the filter that the new commits did not change is
//     in neither the clone nor the bundle: the checkout gets it from the cache, by git's own fetch
//     of a missing object, as a Sandbox's checkout does. A commit's id is the hash of its content,
//     so a Sandbox that bundles another commit, or other objects, cannot put another tree under the
//     pin, and neither can a cache. No LFS filter is configured, so each Git LFS file is its pointer (ADR-0053).
//  3. The command is spawned in the pod, in the checkout, with PATH (the pod's own), HOME and TMPDIR
//     (folders of the pod that are not the checkout), and each variable the author named as a
//     `secret_env` (guest.proto): the pod's guest agent reads each value from its own secret file. The Effector
//     sends the names, never a value. The output is scrubbed as it streams, and only a bounded tail
//     is kept. At the timeout the process group gets SIGKILL; at a stop (ADR-0067) SIGTERM, then
//     SIGKILL after StopGrace. The spawn has AT_END_KILL: when the pod's connection ends, its guest agent
//     kills the command, and the Effect settles `unknown` (the command ran, and was cut).
//
// It never spawns a command in the Sandbox: a command that names no secret is the Harness's, in the
// Sandbox (ADR-0067), and the wire refuses it here.
package commandkind

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/gitclean"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/guestwire"
	"github.com/snapwich/jr2/packages/custodian/internal/proxy"
	"github.com/snapwich/jr2/packages/custodian/internal/pushkind"
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// DefaultMaxBundle is the bound on the bytes of a commit's bundle: the bound of a Handoff (ADR-0080).
const DefaultMaxBundle = 1 << 30

// DefaultMaxPods is how many credentialed commands of one Effector may wait for or hold a Command
// pod at one time. A Workspace's Machine invokes its Effects one state at a time, so a few are many.
const DefaultMaxPods = 8

// KillWait is how long the Effector waits for a command's exit after its SIGKILL.
var KillWait = 10 * time.Second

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
	// SandboxRoot is the Sandbox's work root ("" is /work), PodRoot the Command pod's work folder
	// ("" is PodRoot). Only tests, whose guest agents run on the test's host, set them.
	SandboxRoot, PodRoot string
	// Secrets are the secrets this Effector holds: a command may name only these. The Effector
	// sends none of them; it holds them to scrub the output (ADR-0068).
	Secrets  map[string]string
	Scrubber *scrub.Scrubber
	// MaxBundle is the bound on a bundle's bytes; 0 is DefaultMaxBundle.
	MaxBundle int64
	// MaxPods is the most commands that wait for or hold a pod; 0 is DefaultMaxPods.
	MaxPods int
	// CloneURL gives the url that the Command pod clones for the Repo's url; nil is the Repo's own
	// https url. Only tests, whose guest agents run on the test's host, set it.
	CloneURL func(repoURL string) (string, error)

	mu   sync.Mutex
	pods int
}

// Missing names what makes the start a defect of jr2 or config: a secret this Effector does not
// hold, or no Command object's value.
func (r *PodRunner) Missing(req *wire.StartRequest) string {
	if req.Command.Value == "" {
		return "none, and no Command object's value (command.value): a credentialed command runs in a Command pod (ADR-0068)"
	}
	if _, err := proxy.RepoHTTPSURL(req.Command.URL); err != nil {
		return "none, and no Repo url that the cache takes (command.url): the Command pod clones the Repo from the " +
			"cache (ADR-0068): " + err.Error()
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
		return wire.Output{Outcome: wire.OutcomeUnknown,
			Reason: "the Effector stopped before the command started; it did not run"}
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

// The two pods whose guest agents the Effector asks: their words name them.
const (
	whoPod     = "the Command pod"
	whoSandbox = "the Sandbox"
)

// git runs one git in the Command pod, and gives its stdout, or the words of why it failed.
func git(ctx context.Context, conn *guestwire.Conn, g guestwire.Git) (string, string) {
	return gitOf(ctx, conn, whoPod, g, maxGitAnswer)
}

// gitOf runs one git in the pod of who, and gives at most most bytes of its stdout, or the words of
// why it failed.
func gitOf(ctx context.Context, conn *guestwire.Conn, who string, g guestwire.Git, most int64) (string, string) {
	var out bytes.Buffer
	g.Stdout, g.MaxStdout = &out, most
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

// cloneFilter is the blob filter of the clone: the attach's (CLONE_FILTER, packages/harness,
// ADR-0051). A Command pod checks out one commit, so a slot's `clone: "full"` does not apply.
const cloneFilter = "--filter=blob:limit=1m"

// podCABundle is the bundle of the system store of a Command pod, which the operator mounts with
// the Sandbox's CA in it (ADR-0059): the clone trusts `proxy` by it. The git of the guest agent runs
// with a cleared env, so GIT_SSL_CAINFO of the pod's env does not reach it; the clone's config
// keeps the path, for the fetch of a missing object too.
const podCABundle = "/etc/ssl/certs/ca-certificates.crt"

// maxTips is the most tips of the clone that the Effector asks about: the newest remote branches.
// A tip that is not among them is not a prerequisite, so the bundle is larger, and still correct.
const maxTips = 256

// maxCloneWords is the most bytes of a failed clone's stderr that its outcome keeps.
const maxCloneWords = 600

// commitRemote is the remote, given on the command line alone, by which the clone fetches the
// bundle's ref from the bundle's own git folder.
const commitRemote = "jr2-commit"

// checkout clones the Repo from the cache into the pod, carries what the clone lacks of the pinned
// commit from the Sandbox, and checks the commit out there. It gives "" or the words of why the
// command could not start.
func (r *PodRunner) checkout(run context.Context, sandbox, pod *guestwire.Conn, spec *wire.CommandSpec) string {
	podRoot := or(r.PodRoot, PodRoot)
	for _, dir := range []string{"in", "checkout", "home", "tmp"} {
		if err := pod.Mkdir(run, podRoot, dir); err != nil {
			return failure(run, "the Command pod's folders could not be made", err)
		}
	}
	clone := path.Join(podRoot, "checkout")
	if why := r.clone(run, pod, spec, podRoot, clone); why != "" {
		return why
	}
	cloneGit := path.Join(clone, ".git")
	held, why := holds(run, pod, whoPod, cloneGit, []string{spec.Pin})
	if why != "" {
		return why
	}
	if len(held) == 0 {
		if why := r.carryMissing(run, sandbox, pod, spec, podRoot, clone); why != "" {
			return why
		}
	}
	got, why := git(run, pod, guestwire.Git{GitDir: cloneGit, Dir: clone,
		Args: []string{"rev-parse", "--verify", "-q", spec.Pin + "^{commit}"}})
	if why != "" || strings.TrimSpace(got) != spec.Pin {
		return "the Command pod's clone does not hold commit " + spec.Pin
	}
	if _, why := git(run, pod, guestwire.Git{GitDir: cloneGit, Dir: clone,
		Args: []string{"--work-tree=" + clone, "checkout", "-q", "--detach", spec.Pin}}); why != "" {
		return "commit " + spec.Pin + " could not be checked out: " + why
	}
	// The bundle and its git folder go before the command runs: it sees the checkout alone.
	if err := pod.Remove(run, podRoot, "in"); err != nil {
		return failure(run, "the Command pod's bundle could not be removed", err)
	}
	return ""
}

// clone clones the Repo into the pod's checkout folder, as a Sandbox's attach does
// (packages/harness/src/repo/attach.ts, ADR-0051): `git clone --no-checkout --filter=blob:limit=1m` of
// the Repo's own https url, with the trust of the system store, under the clean config of each git
// of the Effector. The pod's resolver and its Fence send it to the pair's `proxy`, and `proxy` to
// the cache. It gives "" or the words of why the command could not start: git's last lines, which
// hold the cache's reason.
func (r *PodRunner) clone(run context.Context, pod *guestwire.Conn, spec *wire.CommandSpec, podRoot,
	clone string) string {
	cloneURL := r.CloneURL
	if cloneURL == nil {
		cloneURL = proxy.RepoHTTPSURL
	}
	url, err := cloneURL(spec.URL)
	if err != nil {
		return "the Repo's url has no https form that the cache takes: " + guestwire.Words(err.Error(), 300)
	}
	exit, err := pod.RunGit(run, guestwire.Git{Dir: podRoot,
		Args: []string{"clone", "--no-checkout", cloneFilter, "--config", "http.sslCAInfo=" + podCABundle, "--",
			url, clone}, Stdout: io.Discard, MaxStdout: maxGitAnswer})
	if err != nil {
		return failure(run, "the Command pod could not clone the Repo from the Repo cache", err)
	}
	if exit.Code != 0 || exit.Signal != "" {
		return "the Command pod could not clone the Repo from the Repo cache: " + lastLines(exit.Stderr)
	}
	return ""
}

// lastLines is the end of a git's stderr, as words fit for an outcome: its last lines, joined, at
// most maxCloneWords bytes. git prints the server's reason (`remote: ...`) before its own last line.
func lastLines(stderr string) string {
	var lines []string
	for line := range strings.SplitSeq(strings.TrimSpace(stderr), "\n") {
		// git's own note of where it clones names a folder of the pod, and no reason.
		if !strings.HasPrefix(line, "Cloning into ") {
			lines = append(lines, line)
		}
	}
	if len(lines) > 4 {
		lines = lines[len(lines)-4:]
	}
	for i := range lines {
		lines[i] = strings.TrimSpace(lines[i])
	}
	text := strings.Join(lines, "; ")
	if len(text) > maxCloneWords {
		text = text[len(text)-maxCloneWords:]
	}
	return guestwire.Words(text, maxCloneWords)
}

// holds asks the git of who which of the commits ids its repository at gitDir holds, and gives
// them. It fetches no missing object: `rev-list --missing=allow-any` turns off the lazy fetch of a
// partial clone. An answer that names a commit the Effector did not ask about is refused: it is
// the pod's word.
func holds(run context.Context, conn *guestwire.Conn, who, gitDir string, ids []string) ([]string, string) {
	asked := make(map[string]bool, len(ids))
	for _, id := range ids {
		asked[id] = true
	}
	out, why := gitOf(run, conn, who, guestwire.Git{GitDir: gitDir,
		Args:  []string{"rev-list", "--missing=allow-any", "--ignore-missing", "--no-walk", "--stdin"},
		Stdin: []byte(strings.Join(ids, "\n") + "\n")}, int64(len(ids))*(64+2)+1)
	if why != "" {
		return nil, why
	}
	var held []string
	for id := range strings.FieldsSeq(out) {
		if !asked[id] {
			return nil, who + "'s git named commit " + guestwire.Words(id, 80) + ", which the Effector did not ask about"
		}
		if !slices.Contains(held, id) {
			held = append(held, id)
		}
	}
	return held, ""
}

// tips are the tips of who's repository at gitDir: its newest remote branches, at most maxTips,
// each a commit id of the pin's format. It is that pod's word: the other pod says which of them it
// holds, and git in the Command pod refuses a bundle whose prerequisite its clone lacks.
func tips(run context.Context, conn *guestwire.Conn, who, gitDir, pin string) ([]string, string) {
	out, why := gitOf(run, conn, who, guestwire.Git{GitDir: gitDir,
		Args: []string{"for-each-ref", "--sort=-committerdate", "--count=" + strconv.Itoa(maxTips),
			"--format=%(objectname)", "refs/remotes/origin/"}}, maxTips*(64+2))
	if why != "" {
		return nil, why
	}
	var ids []string
	for id := range strings.FieldsSeq(out) {
		if !gitclean.IsSha(id) || len(id) != len(pin) {
			return nil, who + "'s repository named a tip that is not a commit id: " + guestwire.Words(id, 80)
		}
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	if len(ids) > maxTips {
		return nil, who + "'s repository named more than " + strconv.Itoa(maxTips) + " tips"
	}
	return ids, ""
}

// common is the commits that both the Sandbox's repository and the pod's clone hold, which are the
// bundle's prerequisites: the clone's tips that the Sandbox holds, and the Sandbox's own remote tips
// that the clone holds. Each list of tips is one pod's word, and the other pod says which of them
// it holds, so a commit is common only by the word of both.
func (r *PodRunner) common(run context.Context, sandbox, pod *guestwire.Conn, spec *wire.CommandSpec,
	cloneGit string) ([]string, string) {
	sandboxGit := guestwire.In(r.SandboxRoot, spec.Repo.GitDir)
	var both []string
	for _, side := range []struct {
		from, ask       *guestwire.Conn
		fromWho, askWho string
		fromGit, askGit string
	}{
		{pod, sandbox, whoPod, whoSandbox, cloneGit, sandboxGit},
		{sandbox, pod, whoSandbox, whoPod, sandboxGit, cloneGit},
	} {
		have, why := tips(run, side.from, side.fromWho, side.fromGit, spec.Pin)
		if why != "" {
			return nil, why
		}
		if len(have) == 0 {
			continue
		}
		held, why := holds(run, side.ask, side.askWho, side.askGit, have)
		if why != "" {
			return nil, why
		}
		for _, id := range held {
			if !slices.Contains(both, id) {
				both = append(both, id)
			}
		}
	}
	return both, ""
}

// carryMissing carries the commits of the pin that the pod's clone lacks from the Sandbox into the
// clone, as refs/jr2/command. It gives "" or the words of why it could not.
func (r *PodRunner) carryMissing(run context.Context, sandbox, pod *guestwire.Conn, spec *wire.CommandSpec,
	podRoot, clone string) string {
	cloneGit := path.Join(clone, ".git")
	prerequisites, why := r.common(run, sandbox, pod, spec, cloneGit)
	if why != "" {
		return why
	}
	if why := r.carry(run, sandbox, pod, spec, podRoot, prerequisites); why != "" {
		return why
	}

	format := "--object-format=" + gitclean.ObjectFormatOf(spec.Pin)
	in := path.Join(podRoot, "in")
	bundle := path.Join(in, "commit.bundle")
	heads, why := git(run, pod, guestwire.Git{Dir: in, Args: []string{"bundle", "list-heads", bundle}})
	if why != "" {
		return why
	}
	if strings.TrimSpace(heads) != spec.Pin+" "+commandRef {
		return "the Sandbox's bundle does not name exactly one ref at commit " + spec.Pin
	}
	quarantine := path.Join(in, "git")
	if _, why := git(run, pod, guestwire.Git{Dir: in,
		Args: []string{"init", "-q", "--bare", "--template=", format, quarantine}}); why != "" {
		return why
	}
	if err := pod.Mkdir(run, podRoot, "in/git/objects/info"); err != nil {
		return failure(run, "the Command pod's git folder could not be made", err)
	}
	alternates := path.Join(cloneGit, "objects") + "\n"
	if err := writeSmall(run, pod, podRoot, "in/git/objects/info/alternates", alternates); err != nil {
		return failure(run, "the Command pod's git folder could not be made", err)
	}
	// git checks here that the clone holds each prerequisite, and that what each one reaches is
	// in the folder's history. The clean config reads no ref of an alternate
	// (core.alternateRefsCommand), and a blob above the filter is in neither the clone nor this
	// folder, so each prerequisite is a ref of the folder first: git then walks none of them.
	if len(prerequisites) > 0 {
		var refs strings.Builder
		for i, p := range prerequisites {
			fmt.Fprintf(&refs, "create refs/jr2/have/%d %s\n", i, p)
		}
		if _, why := git(run, pod, guestwire.Git{GitDir: quarantine,
			Args: []string{"update-ref", "--stdin"}, Stdin: []byte(refs.String())}); why != "" {
			return "the Command pod's clone does not hold a tip that it named: " + why
		}
	}
	if _, why := git(run, pod, guestwire.Git{GitDir: quarantine,
		Args: []string{"bundle", "unbundle", bundle}}); why != "" {
		return why
	}
	if _, why := git(run, pod, guestwire.Git{GitDir: quarantine,
		Args: []string{"update-ref", commandRef, spec.Pin}}); why != "" {
		return "the Sandbox's bundle does not hold commit " + spec.Pin + " (" + why + ")"
	}
	// The clone is partial: a tree of the bundle can name a blob above the filter that neither the
	// clone nor the bundle holds, which the checkout gets from the cache. git checks the links of a
	// fetch (`index-pack --strict`) unless the fetch is from a promisor remote, where it checks each
	// object alone (`--fsck-objects`). So the bundle's git folder is a promisor remote of this fetch
	// alone, on the command line, with a filter that its upload-pack does not serve (its config has
	// no uploadpack.allowFilter), so the fetch takes each object of the bundle that the clone lacks.
	// Nothing of it is written into the clone's config.
	if _, why := git(run, pod, guestwire.Git{GitDir: cloneGit, Dir: clone,
		Args: []string{"-c", "fetch.fsckObjects=true", "-c", "protocol.file.allow=always",
			"-c", "remote." + commitRemote + ".url=file://" + quarantine,
			"-c", "remote." + commitRemote + ".promisor=true",
			"-c", "remote." + commitRemote + ".partialCloneFilter=blob:limit=1m",
			"fetch", "-q", "--no-tags", "--no-write-fetch-head", commitRemote,
			"+" + commandRef + ":refs/jr2/command"}}); why != "" {
		return "the commit's objects were refused: " + why
	}
	got, why := git(run, pod, guestwire.Git{GitDir: cloneGit, Dir: clone,
		Args: []string{"rev-parse", "--verify", "-q", "refs/jr2/command^{commit}"}})
	if why != "" || strings.TrimSpace(got) != spec.Pin {
		return "the Command pod's clone does not hold commit " + spec.Pin
	}
	return ""
}

// carry writes the bundle of the pin into the pod, as <podRoot>/in/commit.bundle, and writes
// nothing into the Sandbox (ADR-0068). The bundle is git's v2 form (v3 for a SHA-256 pin): a header
// that the Effector writes, with the prerequisites and one ref, refs/heads/command, at the pin,
// then the pack of the pin and all that it reaches less what the prerequisites reach, which the
// Sandbox's git streams (`pack-objects --revs --stdout`, against the Agent's own objects, under the
// clean config). `--missing=allow-promisor` packs no blob that the Agent's own partial clone does
// not hold, and fetches none: the cache holds each such blob, and the pod's checkout gets it from
// there. `git bundle create` cannot serve: it writes a file, and it names its tips by refs, where
// the pin is a commit id. The pack goes straight from the Sandbox's connection into the pod's file:
// each part is written into the pod, which takes at most a window that it did not write yet, before
// the Effector reads the next part of the Sandbox's output. The spawn's output has no credit of its
// own, so this wait holds the Sandbox's connection: while a part waits for the pod, no other call on
// that connection moves, at most until the command's timeout. The bytes count against the bound of
// a Handoff. The Effector does not parse the pack: the pod's git checks it. It gives "" or the words
// of why it could not.
func (r *PodRunner) carry(run context.Context, sandbox, pod *guestwire.Conn, spec *wire.CommandSpec,
	podRoot string, prerequisites []string) string {
	maxBundle := r.MaxBundle
	if maxBundle <= 0 {
		maxBundle = DefaultMaxBundle
	}
	tooLarge := fmt.Sprintf("the bundle of commit %s is more than %d bytes, the bound of a Handoff (ADR-0080)",
		spec.Pin, maxBundle)
	header := bundleHeader(spec.Pin, prerequisites)
	if int64(len(header)) >= maxBundle {
		return tooLarge
	}
	to, err := pod.CreateFile(run, podRoot, "in/commit.bundle", 0o600)
	if err != nil {
		return failure(run, "the Command pod's bundle could not be made", err)
	}
	if _, err := to.Write([]byte(header)); err != nil {
		to.Cancel()
		return failure(run, "the bundle could not be carried from the Sandbox to the Command pod", err)
	}
	var revs strings.Builder
	revs.WriteString(spec.Pin + "\n")
	for _, p := range prerequisites {
		revs.WriteString("^" + p + "\n")
	}
	exit, err := sandbox.RunGit(run, guestwire.Git{GitDir: guestwire.In(r.SandboxRoot, spec.Repo.GitDir),
		Args:  []string{"pack-objects", "--revs", "--stdout", "-q", "--missing=allow-promisor"},
		Stdin: []byte(revs.String()), Stdout: to, MaxStdout: maxBundle - int64(len(header))})
	if err != nil {
		to.Cancel()
		var big *guestwire.ErrTooLarge
		if errors.As(err, &big) {
			return tooLarge
		}
		return failure(run, "the bundle could not be carried from the Sandbox to the Command pod", err)
	}
	if exit.Code != 0 || exit.Signal != "" {
		to.Cancel()
		return "the Agent's repository does not hold commit " + spec.Pin + ", or its git did not pack it: " +
			guestwire.LastLine(exit.Stderr)
	}
	if err := to.Close(); err != nil {
		return failure(run, "the Command pod's bundle could not be written", err)
	}
	return ""
}

// bundleHeader is the header of a bundle of one ref, commandRef, at pin, with prerequisites: git's
// v2 form for a SHA-1 id, and its v3 form, which names the object format, for a SHA-256 one (git
// reads a v2 bundle as SHA-1 outside a repository).
func bundleHeader(pin string, prerequisites []string) string {
	var b strings.Builder
	if format := gitclean.ObjectFormatOf(pin); format != gitclean.FormatSHA1 {
		b.WriteString("# v3 git bundle\n@object-format=" + format + "\n")
	} else {
		b.WriteString("# v2 git bundle\n")
	}
	for _, p := range prerequisites {
		b.WriteString("-" + p + "\n")
	}
	b.WriteString(pin + " " + commandRef + "\n\n")
	return b.String()
}

// execute spawns the command in the pod's checkout and follows it to its outcome.
func (r *PodRunner) execute(outer, run context.Context, pod *guestwire.Conn, spec *wire.CommandSpec) wire.Output {
	podRoot := or(r.PodRoot, PodRoot)
	secret := make(map[string]*guestpb.SecretRef, len(spec.Env))
	for name, ref := range spec.Env {
		if ref.Path {
			secret[name] = &guestpb.SecretRef{Give: &guestpb.SecretRef_PathOf{PathOf: ref.Secret}}
		} else {
			secret[name] = &guestpb.SecretRef{Give: &guestpb.SecretRef_ValueOf{ValueOf: ref.Secret}}
		}
	}
	spawn := guestwire.Spawn{
		Argv: spec.Argv,
		Env: map[string]string{"PATH": pod.Path(run), "HOME": path.Join(podRoot, "home"),
			"TMPDIR": path.Join(podRoot, "tmp")},
		SecretEnv: secret,
		Cwd:       path.Join(podRoot, "checkout"),
	}
	// Scrubbed as it streams, across the parts' borders, BEFORE it is cut to its tail (ADR-0068).
	tail := newTailBuffer(spec.Tail, r.Scrubber.Stream())
	proc, err := pod.Start(run, spawn, func(_ guestpb.OutputStream, data []byte) { _, _ = tail.Write(data) })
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
			// The stop's signals went: the connection's end kills what is left (AT_END_KILL).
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
