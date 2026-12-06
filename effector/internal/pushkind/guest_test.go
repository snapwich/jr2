package pushkind

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/snapwich/jr2/effector/internal/gittest"
	"github.com/snapwich/jr2/effector/internal/guestwire"
	"github.com/snapwich/jr2/effector/internal/spawner"
	"github.com/snapwich/jr2/effector/internal/wire"
)

// realSandbox serves the frames of a real guest agent in this process (spawner.ServeWith, as the
// guest agent does on its connection), with the pod's work root as the Sandbox's.
func realSandbox(t *testing.T) Sandbox {
	t.Helper()
	a, b := net.Pipe()
	go spawner.ServeWith(b, b, io.Discard, spawner.Options{})
	conn := guestwire.NewConn(a)
	t.Cleanup(conn.Close)
	return func(context.Context) (*guestwire.Conn, error) { return conn, nil }
}

// sandboxFixture is a push fixture whose runner reads the Agent's repository only from a guest
// agent: no work root and no node cache is mounted (ADR-0068).
func sandboxFixture(t *testing.T, sb func(*fixture) Sandbox) *fixture {
	t.Helper()
	f := newFixture(t, "")
	f.runner.SandboxRoot = f.pod.Work
	f.runner.WorkRoot = filepath.Join(t.TempDir(), "no-such-mount")
	f.runner.ReposRoot = filepath.Join(t.TempDir(), "no-such-mount")
	f.runner.Sandbox = sb(f)
	return f
}

func (f *fixture) sandboxPush(t *testing.T) wire.Output {
	t.Helper()
	spec := &wire.PushSpec{
		Repo: wire.RepoRef{GitDir: "app/default/.git", Worktree: "app/jr2-work", Cache: "app-key"},
		URL:  f.pod.Remote, Branch: f.pod.Branch, Credential: "*",
	}
	req := &wire.StartRequest{Kind: wire.KindPush, Push: spec, TimeoutMs: 60_000}
	if err := req.Validate(); err != nil {
		t.Fatal(err)
	}
	if msg := f.runner.Check(req); msg != "" {
		t.Fatal(msg)
	}
	pin, err := f.runner.PinFromSandbox(context.Background(), spec.Repo, spec.Branch)
	if err != nil {
		return rejected("start", err.Error(), "")
	}
	spec.Pin = pin
	return f.runner.Run(context.Background(), req)
}

// ADR-0068, ADR-0067: the Effector of a Sandbox's Custodian pushes the Agent's branch end to end,
// reading the repository only from the guest agent: the pin by its git, the objects as a pack
// that index-pack checks; no program that the Agent planted in its repository runs.
func TestAPushReadsTheSandboxOnlyThroughItsGuestAgent(t *testing.T) {
	f := sandboxFixture(t, func(*fixture) Sandbox { return realSandbox(t) })
	sha := f.pod.Commit("work", map[string]string{"a.txt": "a\n", "big.bin": strings.Repeat("z", 200<<10)})
	out := f.sandboxPush(t)
	if out.Outcome != wire.OutcomePushed || out.Push.Published != sha || out.Push.NewCommits != 1 {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if remoteRef(f) != sha {
		t.Fatalf("the remote holds %q", remoteRef(f))
	}
	again := f.sandboxPush(t)
	if again.Outcome != wire.OutcomePushed || !again.Push.Unchanged {
		t.Fatalf("again: %+v %+v", again, again.Push)
	}
	// A second commit: the pack holds only what the remote does not.
	sha2 := f.pod.Commit("more", map[string]string{"b.txt": "b\n"})
	// The Agent plants a program in each place that git could run one from (gittest.Plant).
	f.pod.Plant()
	if out := f.sandboxPush(t); out.Outcome != wire.OutcomePushed || remoteRef(f) != sha2 {
		t.Fatalf("second: %+v %+v", out, out.Push)
	}
	if ran := f.pod.Ran(); len(ran) != 0 {
		t.Fatalf("planted programs ran: %v", ran)
	}
	if entries, _ := os.ReadDir(f.runner.Scratch); len(entries) != 0 {
		t.Fatalf("the call's directory was left: %v", entries)
	}
}

// ADR-0080's bound: objects past MaxPack are refused, and nothing is pushed.
func TestAPushWhoseObjectsPassTheBoundIsRejected(t *testing.T) {
	f := sandboxFixture(t, func(*fixture) Sandbox { return realSandbox(t) })
	f.runner.MaxPack = 4096
	random := make([]byte, 64<<10)
	_, _ = rand.Read(random)
	f.pod.Commit("big", map[string]string{"r.bin": base64.StdEncoding.EncodeToString(random)})
	out := f.sandboxPush(t)
	if out.Outcome != wire.OutcomeRejected || out.Push.Stage != "import" || !strings.Contains(out.Reason, "more than 4096 bytes") {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if remoteRef(f) != "" {
		t.Fatal("the remote moved")
	}
}

// fakeGuest answers the frames of the Effector as a lying guest agent would: env, then each spawn
// by its git command, with what answer gives (its stdout, and whether it then exits 0). kills
// counts the SIGKILLs it was sent.
type fakeGuest struct {
	answer func(cmd string, stdin []byte, send func(map[string]any), id string)
	kills  atomic.Int32
}

func (g *fakeGuest) sandbox(t *testing.T) Sandbox {
	a, b := net.Pipe()
	conn := guestwire.NewConn(a)
	t.Cleanup(conn.Close)
	t.Cleanup(func() { _ = b.Close() })
	go func() {
		w := json.NewEncoder(b)
		var mu sync.Mutex
		send := func(v map[string]any) { mu.Lock(); defer mu.Unlock(); _ = w.Encode(v) }
		r := bufio.NewReaderSize(b, 1<<20)
		stdin := map[string][]byte{}
		cmds := map[string]string{}
		for {
			line, err := r.ReadBytes('\n')
			if err != nil {
				return
			}
			var f map[string]any
			if json.Unmarshal(line, &f) != nil {
				return
			}
			id, _ := f["id"].(string)
			switch f["op"] {
			case "env":
				send(map[string]any{"id": id, "op": "ok", "env": map[string]string{"PATH": "/usr/bin:/bin"}})
			case "spawn":
				argv, _ := f["argv"].([]any)
				cmd := ""
				for _, a := range argv {
					if s, _ := a.(string); s == "rev-parse" || s == "cat-file" || s == "pack-objects" {
						cmd = s
					}
				}
				cmds[id] = cmd
				send(map[string]any{"id": id, "op": "started", "pid": 4242})
				if in, _ := f["stdin"].(bool); !in {
					go g.answer(cmd, nil, send, id)
				}
			case "stdin":
				data, _ := base64.StdEncoding.DecodeString(f["data"].(string))
				stdin[id] = append(stdin[id], data...)
			case "stdin-end":
				go g.answer(cmds[id], stdin[id], send, id)
			case "signal":
				g.kills.Add(1)
			}
		}
	}()
	return func(context.Context) (*guestwire.Conn, error) { return conn, nil }
}

func out(send func(map[string]any), id string, data []byte) {
	for len(data) > 0 {
		n := min(len(data), 32<<10)
		send(map[string]any{"id": id, "op": "out", "stream": "stdout", "data": base64.StdEncoding.EncodeToString(data[:n])})
		data = data[n:]
	}
}

func exit0(send func(map[string]any), id string) {
	send(map[string]any{"id": id, "op": "exit", "code": 0, "signal": nil})
}

// packOf is a real pack of revs from the Agent's repository, made by the test as a lying guest
// agent could.
func packOf(t *testing.T, gitDir, revs string) []byte {
	t.Helper()
	cmd := exec.Command("git", "--git-dir="+gitDir, "pack-objects", "--revs", "--stdout", "-q")
	cmd.Stdin = strings.NewReader(revs)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	b, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// A guest agent that lies (ADR-0068: each answer is the Sandbox's word). The pin that is not a
// commit id, a pack that is not a pack, a pack without the pinned commit, a pack that holds
// another branch's commits, and a pack that never ends: none pushes what it should not, and none
// holds the Effector.
func TestALyingGuestAgentPushesNothingItShouldNot(t *testing.T) {
	t.Run("a pin that is not a commit id", func(t *testing.T) {
		g := &fakeGuest{answer: func(cmd string, _ []byte, send func(map[string]any), id string) {
			out(send, id, []byte("refs/heads/main\n"))
			exit0(send, id)
		}}
		f := sandboxFixture(t, func(*fixture) Sandbox { return g.sandbox(t) })
		o := f.sandboxPush(t)
		if o.Outcome != wire.OutcomeRejected || !strings.Contains(o.Reason, "has no branch") {
			t.Fatalf("got %+v", o)
		}
	})
	t.Run("a pin answer past its bound", func(t *testing.T) {
		g := &fakeGuest{answer: func(cmd string, _ []byte, send func(map[string]any), id string) {
			out(send, id, []byte(strings.Repeat("a", 4096)))
			exit0(send, id)
		}}
		f := sandboxFixture(t, func(*fixture) Sandbox { return g.sandbox(t) })
		if o := f.sandboxPush(t); o.Outcome != wire.OutcomeRejected {
			t.Fatalf("got %+v", o)
		}
	})
	for _, tc := range []struct {
		name, want string
		pack       func(f *fixture, sha, side string) []byte
	}{
		{"a pack that is not a pack", "index-pack", func(*fixture, string, string) []byte {
			return []byte("PACK this is not a pack at all, only words")
		}},
		{"a pack without the pinned commit", "do not hold commit", func(f *fixture, _, side string) []byte {
			return packOf(t, f.pod.GitDir, side+"\n^origin/HEAD\n")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var sha, side string
			var fx *fixture
			g := &fakeGuest{answer: func(cmd string, _ []byte, send func(map[string]any), id string) {
				switch cmd {
				case "rev-parse":
					out(send, id, []byte(sha+"\n"))
				case "pack-objects":
					out(send, id, tc.pack(fx, sha, side))
				}
				exit0(send, id)
			}}
			fx = sandboxFixture(t, func(*fixture) Sandbox { return g.sandbox(t) })
			gittest.Git(t, fx.pod.Tree, "switch", "-q", "-c", "side")
			side = fx.pod.Commit("side", map[string]string{"s.txt": "s\n"})
			gittest.Git(t, fx.pod.Tree, "switch", "-q", fx.pod.Branch)
			sha = fx.pod.Commit("work", map[string]string{"a.txt": "a\n"})
			o := fx.sandboxPush(t)
			if o.Outcome != wire.OutcomeRejected || o.Push.Stage != "import" || !strings.Contains(o.Reason, tc.want) {
				t.Fatalf("got %+v %+v", o, o.Push)
			}
			if remoteRef(fx) != "" {
				t.Fatal("the remote moved")
			}
		})
	}
	t.Run("a pack that holds another branch's commits", func(t *testing.T) {
		var sha, side string
		var fx *fixture
		g := &fakeGuest{answer: func(cmd string, _ []byte, send func(map[string]any), id string) {
			switch cmd {
			case "rev-parse":
				out(send, id, []byte(sha+"\n"))
			case "pack-objects":
				out(send, id, packOf(t, fx.pod.GitDir, sha+"\n"+side+"\n^origin/HEAD\n"))
			}
			exit0(send, id)
		}}
		fx = sandboxFixture(t, func(*fixture) Sandbox { return g.sandbox(t) })
		gittest.Git(t, fx.pod.Tree, "switch", "-q", "-c", "side")
		side = fx.pod.Commit("side", map[string]string{"s.txt": "s\n"})
		gittest.Git(t, fx.pod.Tree, "switch", "-q", fx.pod.Branch)
		sha = fx.pod.Commit("work", map[string]string{"a.txt": "a\n"})
		o := fx.sandboxPush(t)
		if o.Outcome != wire.OutcomePushed || remoteRef(fx) != sha {
			t.Fatalf("got %+v %+v", o, o.Push)
		}
		refs := gittest.Git(t, fx.pod.Root, "--git-dir="+fx.pod.Remote, "for-each-ref", "--format=%(refname)")
		if refs != "refs/heads/"+fx.pod.Branch+"\nrefs/heads/main" && refs != "refs/heads/main\nrefs/heads/"+fx.pod.Branch {
			t.Fatalf("the remote holds refs %q", refs)
		}
		if exec.Command("git", "--git-dir="+fx.pod.Remote, "cat-file", "-e", side).Run() == nil {
			t.Fatal("the other branch's commit reached the remote")
		}
	})
	t.Run("a pack that never ends", func(t *testing.T) {
		var sha string
		g := &fakeGuest{}
		g.answer = func(cmd string, _ []byte, send func(map[string]any), id string) {
			switch cmd {
			case "rev-parse":
				out(send, id, []byte(sha+"\n"))
				exit0(send, id)
			case "cat-file":
				exit0(send, id)
			case "pack-objects":
				out(send, id, []byte("PACK"))
				// ...and nothing more, ever.
			}
		}
		fx := sandboxFixture(t, func(*fixture) Sandbox { return g.sandbox(t) })
		fx.runner.ImportDeadline = time.Second
		sha = fx.pod.Commit("work", map[string]string{"a.txt": "a\n"})
		start := time.Now()
		o := fx.sandboxPush(t)
		if o.Outcome != wire.OutcomeRejected || !strings.Contains(o.Reason, "deadline") || time.Since(start) > 20*time.Second {
			t.Fatalf("got %+v %+v", o, o.Push)
		}
		deadline := time.Now().Add(5 * time.Second)
		for g.kills.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if g.kills.Load() == 0 {
			t.Fatal("the guest agent's process was not killed")
		}
	})
}
