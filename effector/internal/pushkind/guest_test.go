package pushkind

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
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

// sandboxRequest is a push of the Agent's branch from the Sandbox, with the pin read from its
// guest agent; set changes the spec first.
func (f *fixture) sandboxRequest(t *testing.T, set func(*wire.PushSpec)) *wire.StartRequest {
	t.Helper()
	spec := &wire.PushSpec{
		Repo: wire.RepoRef{GitDir: "app/default/.git", Worktree: "app/jr2-work", Cache: "app-key"},
		URL:  f.pod.Remote, Branch: f.pod.Branch, Credential: "*",
	}
	if set != nil {
		set(spec)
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
		t.Fatal(err)
	}
	spec.Pin = pin
	return req
}

// sandboxLFSFixture is an LFS push fixture (a real git-lfs; it skips without one) whose runner
// reads the Agent's repository only from a real guest agent.
func sandboxLFSFixture(t *testing.T, sign string) (*fixture, *lfsServer) {
	t.Helper()
	f := lfsFixture(t, sign)
	f.runner.SandboxRoot = f.pod.Work
	f.runner.WorkRoot = filepath.Join(t.TempDir(), "no-such-mount")
	f.runner.ReposRoot = filepath.Join(t.TempDir(), "no-such-mount")
	f.runner.Sandbox = realSandbox(t)
	lfs := newLFSServer(t, f)
	srv := httptest.NewServer(lfs)
	t.Cleanup(srv.Close)
	// The base's .lfsconfig names the server: the Effector reads it at the base that it fetched.
	lfsConfigAtBase(t, f, srv.URL+"/lfs")
	return f, lfs
}

func withBase(spec *wire.PushSpec) { spec.Base = "main" }

// ADR-0067: an LFS object that the server lacks is read from the Sandbox's guest agent, checked
// against its oid, and uploaded before the branch moves.
func TestAnLFSObjectIsReadFromTheSandboxAndUploaded(t *testing.T) {
	f, lfs := sandboxLFSFixture(t, "")
	content := "a large file's bytes, in the Sandbox\n"
	sha, oid := largeFile(t, f, "assets/big.bin", content, true)
	out := f.runner.Run(t.Context(), f.sandboxRequest(t, withBase))
	if out.Outcome != wire.OutcomePushed || out.Push.Published != sha {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if string(lfs.held(oid)) != content || remoteRef(f) != sha {
		t.Fatalf("the server holds %q; the remote holds %q", lfs.held(oid), remoteRef(f))
	}
}

// ADR-0067, ADR-0080: what the Sandbox's file holds is its word. A file of another size than its
// pointer's, or of bytes that do not hash to the oid, is rejected, and the branch does not move;
// a pointer whose size (one, or all together) is past the bound reads nothing.
func TestAnLFSObjectThatTheSandboxLiesAboutIsRejected(t *testing.T) {
	cases := []struct {
		name string
		set  func(t *testing.T, f *fixture)
		want string
	}{
		{"larger file", func(t *testing.T, f *fixture) {
			_, oid := largeFile(t, f, "big.bin", "the real bytes\n", false)
			putObject(t, f.pod.GitDir, oid, []byte("the real bytes, and more\n"))
		}, "holds more than the 15 bytes the pointer says"},
		{"smaller file", func(t *testing.T, f *fixture) {
			_, oid := largeFile(t, f, "big.bin", "the real bytes\n", false)
			putObject(t, f.pod.GitDir, oid, []byte("short\n"))
		}, "its file holds 6 bytes, and the pointer says 15"},
		{"other bytes", func(t *testing.T, f *fixture) {
			_, oid := largeFile(t, f, "big.bin", "the real bytes\n", false)
			putObject(t, f.pod.GitDir, oid, []byte("THE REAL BYTES\n"))
		}, "does not match its oid"},
		{"one past the bound", func(t *testing.T, f *fixture) {
			// No file at all: a read would say that it is not there.
			f.pod.Commit("huge", map[string]string{"big.bin": fmt.Sprintf(
				"version https://git-lfs.github.com/spec/v1\noid sha256:%s\nsize %d\n", sum256("x"), int64(100)<<30)})
		}, "is 107374182400 bytes, more than the 65536 bytes"},
		{"all past the bound", func(t *testing.T, f *fixture) {
			for i, name := range []string{"one.bin", "two.bin"} {
				f.pod.Commit(name, map[string]string{name: fmt.Sprintf(
					"version https://git-lfs.github.com/spec/v1\noid sha256:%s\nsize %d\n", sum256(name), 40000+i)})
			}
		}, "the LFS objects that the server lacks are more than the 65536 bytes"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f, lfs := sandboxLFSFixture(t, "")
			f.runner.MaxPack = 64 << 10
			before := remoteRef(f)
			tc.set(t, f)
			out := f.runner.Run(t.Context(), f.sandboxRequest(t, withBase))
			if out.Outcome != wire.OutcomeRejected || out.Push.Stage != "upload" || !strings.Contains(out.Reason, tc.want) {
				t.Fatalf("got %+v %+v", out, out.Push)
			}
			if remoteRef(f) != before || len(puts(lfs.requests())) != 0 {
				t.Fatal("the branch moved, or an object went up")
			}
		})
	}
}

// ADR-0067: a signed push and a squashed push through the Sandbox's guest agent publish new
// commits on the base that the Effector fetched, with the Agent's tree, and upload the same LFS
// object.
func TestASignedAndASquashedPushThroughTheSandbox(t *testing.T) {
	for _, mode := range []string{"sign", "squash"} {
		t.Run(mode, func(t *testing.T) {
			f, lfs := sandboxLFSFixture(t, "ssh")
			content := "signed and large\n"
			_, oid := largeFile(t, f, "big.bin", content, true)
			sha := f.pod.Commit("more", map[string]string{"n.txt": "n\n"})
			f.pod.Plant()
			out := f.runner.Run(t.Context(), f.sandboxRequest(t, func(spec *wire.PushSpec) {
				spec.Base = "main"
				spec.Sign = mode == "sign"
				if mode == "squash" {
					msg := "one squashed commit"
					spec.Squash = &msg
				}
			}))
			if out.Outcome != wire.OutcomePushed || out.Push.Source != sha || out.Push.Published == sha {
				t.Fatalf("got %+v %+v", out, out.Push)
			}
			pub := remoteRef(f)
			if pub != out.Push.Published {
				t.Fatalf("the remote holds %q, the output says %q", pub, out.Push.Published)
			}
			want := "2"
			if mode == "squash" {
				want = "1"
			}
			if n := remoteGit(t, f, "rev-list", "--count", pub, "--not", "main"); n != want {
				t.Fatalf("%s commits published on the base, want %s", n, want)
			}
			if mode == "sign" {
				for c := range strings.FieldsSeq(remoteGit(t, f, "rev-list", pub, "--not", "main")) {
					verify(t, f, c)
				}
			}
			if remoteGit(t, f, "rev-parse", pub+"^{tree}") != gittest.Git(t, f.pod.Tree, "rev-parse", sha+"^{tree}") {
				t.Fatal("the published tree is not the Agent's")
			}
			if string(lfs.held(oid)) != content {
				t.Fatalf("the server holds %q", lfs.held(oid))
			}
			if ran := f.pod.Ran(); len(ran) != 0 {
				t.Fatalf("planted programs ran: %v", ran)
			}
		})
	}
}

// ADR-0067: a base that the remote does not hold is no error of the push: the pack is larger, and
// the push goes on.
func TestAPushWhoseBaseTheRemoteLacksStillPublishes(t *testing.T) {
	f := sandboxFixture(t, func(*fixture) Sandbox { return realSandbox(t) })
	sha := f.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	out := f.runner.Run(t.Context(), f.sandboxRequest(t, func(spec *wire.PushSpec) { spec.Base = "no-such-branch" }))
	if out.Outcome != wire.OutcomePushed || out.Push.Published != sha || remoteRef(f) != sha {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
}

// fakeCache is the Instance's Repo cache for one test: git's smart HTTP (git http-backend) over a
// mirror of the remote, and the GET of one LFS object, each only with the Repo's url in its
// Jr2-Repo-Url header, as the cache refuses a request without it (ADR-0053).
type fakeCache struct {
	t      *testing.T
	root   string
	mirror string
	url    string
	lfs    map[string][]byte
	mu     sync.Mutex
	asked  int
	wrong  int
	// capabilities are the Jr2-Capability headers of each request, in order.
	capabilities [][]string
}

func newFakeCache(t *testing.T, f *fixture) *fakeCache {
	t.Helper()
	c := &fakeCache{t: t, root: t.TempDir(), url: f.pod.Remote, lfs: map[string][]byte{}}
	c.mirror = filepath.Join(c.root, f.pod.Remote)
	if err := os.MkdirAll(filepath.Dir(c.mirror), 0o755); err != nil {
		t.Fatal(err)
	}
	gittest.Git(t, c.root, "clone", "-q", "--mirror", f.pod.Remote, c.mirror)
	srv := httptest.NewServer(c)
	t.Cleanup(srv.Close)
	// By a name of its own: the LFS server of a test is on 127.0.0.1, and the cache is never a
	// target of an upload.
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	f.runner.RepoCache = net.JoinHostPort("localhost", port)
	return c
}

func (c *fakeCache) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	if r.Header.Get(HeaderRepoURL) != c.url {
		c.wrong++
		c.mu.Unlock()
		http.Error(w, "no Repo url", http.StatusBadRequest)
		return
	}
	c.asked++
	c.capabilities = append(c.capabilities, r.Header.Values("Jr2-Capability"))
	c.mu.Unlock()
	if _, oid, ok := strings.Cut(r.URL.Path, ".git/info/lfs/objects/"); ok {
		body, held := c.lfs[oid]
		if r.Method != http.MethodGet || !held {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(body)
		return
	}
	execPath, err := exec.Command("git", "--exec-path").Output()
	if err != nil {
		c.t.Error(err)
		return
	}
	h := &cgi.Handler{Path: filepath.Join(strings.TrimSpace(string(execPath)), "git-http-backend"),
		Env: []string{"GIT_PROJECT_ROOT=" + c.root, "GIT_HTTP_EXPORT_ALL=1"}}
	h.ServeHTTP(w, r)
}

func (c *fakeCache) counts() (int, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.asked, c.wrong
}

// ADR-0067: the push asks the Instance's Repo cache, with the Repo's url in its header. A commit
// that a branch of the cache holds is not new, and the Sandbox need not send it.
func TestAPushAsksTheInstancesRepoCache(t *testing.T) {
	f := sandboxFixture(t, func(*fixture) Sandbox { return realSandbox(t) })
	cache := newFakeCache(t, f)
	held := f.pod.Commit("held", map[string]string{"a.txt": "a\n"})
	// Another branch holds the Agent's first commit, in the cache alone: the remote's own branch
	// list does not show it to this push.
	gittest.Git(t, f.pod.Root, "--git-dir="+f.pod.GitDir, "push", "-q", cache.mirror, held+":refs/heads/other")
	sha := f.pod.Commit("new", map[string]string{"b.txt": "b\n"})
	out := f.sandboxPush(t)
	if out.Outcome != wire.OutcomePushed || out.Push.Published != sha || remoteRef(f) != sha {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if out.Push.NewCommits != 1 {
		t.Fatalf("%d new commits, want 1: the cache's branch holds the first", out.Push.NewCommits)
	}
	if asked, wrong := cache.counts(); asked == 0 || wrong != 0 {
		t.Fatalf("the cache was asked %d times, %d with no Repo url", asked, wrong)
	}
}

// ADR-0051: each request of a push to the Instance's Repo cache, its fetch and its read of an LFS
// object, carries the pair's capability of the Effector's config, and no request to the remote
// (the push and the LFS upload) carries it.
func TestAPushGivesTheCacheItsCapabilityAndTheRemoteNone(t *testing.T) {
	const capability = "eyJ2IjoxfQ.c2lnbmF0dXJl"
	f, lfs := sandboxLFSFixture(t, "")
	srv, _ := httpsLFS(t, f, lfs)
	// The fake cache is on the name localhost (newFakeCache), which this lookup must give too.
	names(f, map[string]string{"git.example.com": "127.0.0.1", "localhost": "127.0.0.1"})
	var mu sync.Mutex
	var remote []string
	inner := srv.Config.Handler
	srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		remote = append(remote, r.Header.Values("Jr2-Capability")...)
		mu.Unlock()
		inner.ServeHTTP(w, r)
	})
	f.runner.Config.CacheCapability = capability
	cache := newFakeCache(t, f)
	url := onName(t, srv.URL, "git.example.com") + "/" + filepath.Base(f.pod.Remote)
	cache.url = url
	gittest.Git(t, cache.root, "clone", "-q", "--mirror", f.pod.Remote, filepath.Join(cache.root, filepath.Base(f.pod.Remote)))
	content := "held by the cache alone\n"
	sha, oid := largeFile(t, f, "big.bin", content, false)
	cache.lfs[oid] = []byte(content)
	out := f.runner.Run(t.Context(), f.sandboxRequest(t, func(spec *wire.PushSpec) { spec.URL = url; spec.Base = "main" }))
	if out.Outcome != wire.OutcomePushed || out.Push.Published != sha || string(lfs.held(oid)) != content {
		t.Fatalf("got %+v %+v; the server holds %q", out, out.Push, lfs.held(oid))
	}
	cache.mu.Lock()
	seen := slices.Clone(cache.capabilities)
	cache.mu.Unlock()
	if len(seen) == 0 {
		t.Fatal("the cache was not asked")
	}
	for i, got := range seen {
		if len(got) != 1 || got[0] != capability {
			t.Fatalf("request %d to the cache carried the capability %q", i, got)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(remote) != 0 {
		t.Fatalf("the remote got the capability: %q", remote)
	}
}

// ADR-0067: a cache that cannot be asked does not fail the push: the Binding's base comes from the
// remote, and the pack is larger.
func TestAPushWhoseRepoCacheIsDownStillPublishes(t *testing.T) {
	f := sandboxFixture(t, func(*fixture) Sandbox { return realSandbox(t) })
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f.runner.RepoCache = ln.Addr().String()
	_ = ln.Close()
	sha := f.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	out := f.sandboxPush(t)
	if out.Outcome != wire.OutcomePushed || out.Push.Published != sha || out.Push.NewCommits != 1 {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
}

// ADR-0067: an LFS object that the Sandbox does not hold is read from the Instance's Repo cache,
// checked against its oid; bytes that do not match are rejected, and the branch does not move.
func TestAnLFSObjectThatOnlyTheRepoCacheHoldsIsUploaded(t *testing.T) {
	for _, good := range []bool{true, false} {
		t.Run(map[bool]string{true: "good", false: "other bytes"}[good], func(t *testing.T) {
			f, lfs := sandboxLFSFixture(t, "")
			cache := newFakeCache(t, f)
			content := "held by the cache alone\n"
			sha, oid := largeFile(t, f, "big.bin", content, false)
			cache.lfs[oid] = []byte(content)
			if !good {
				cache.lfs[oid] = []byte(strings.ToUpper(content))
			}
			before := remoteRef(f)
			out := f.runner.Run(t.Context(), f.sandboxRequest(t, withBase))
			if good {
				if out.Outcome != wire.OutcomePushed || out.Push.Published != sha || string(lfs.held(oid)) != content {
					t.Fatalf("got %+v %+v; the server holds %q", out, out.Push, lfs.held(oid))
				}
				return
			}
			if out.Outcome != wire.OutcomeRejected || !strings.Contains(out.Reason, "Instance's Repo cache does not match its oid") {
				t.Fatalf("got %+v %+v", out, out.Push)
			}
			if remoteRef(f) != before || lfs.held(oid) != nil {
				t.Fatal("the branch moved, or the object went up")
			}
		})
	}
}

// A SHA-256 Repo pushes as a SHA-1 one does (ADR-0080: a pin is a sha-1 or a sha-256 id): the
// clean repository takes the pin's object format, and a signed copy carries its signature in the
// header that git reads in that format, `gpgsig-sha256`, so that git verifies it.
func TestASHA256RepoPushesPlainAndSigned(t *testing.T) {
	for _, sign := range []bool{false, true} {
		t.Run(fmt.Sprint("sign=", sign), func(t *testing.T) {
			f := newFixtureFormat(t, "ssh", "sha256")
			f.runner.SandboxRoot = f.pod.Work
			f.runner.WorkRoot = filepath.Join(t.TempDir(), "no-such-mount")
			f.runner.ReposRoot = filepath.Join(t.TempDir(), "no-such-mount")
			f.runner.Sandbox = realSandbox(t)
			sha := f.pod.Commit("work", map[string]string{"a.txt": "a\n"})
			if len(sha) != 64 {
				t.Fatalf("the fixture's commit %q is not sha-256", sha)
			}
			out := f.runner.Run(t.Context(), f.sandboxRequest(t, func(spec *wire.PushSpec) { spec.Sign = sign }))
			if out.Outcome != wire.OutcomePushed || out.Push.Source != sha || remoteRef(f) != out.Push.Published {
				t.Fatalf("got %+v %+v", out, out.Push)
			}
			if !sign {
				if out.Push.Published != sha {
					t.Fatalf("published %q, not the Agent's %q", out.Push.Published, sha)
				}
				return
			}
			pub := remoteRef(f)
			if raw := remoteGit(t, f, "cat-file", "commit", pub); !strings.Contains(raw, "\ngpgsig-sha256 ") {
				t.Fatalf("the signed copy has no gpgsig-sha256 header:\n%s", raw)
			}
			verify(t, f, pub)
			// The push again: the remote's tip is this push's own, so nothing new goes out.
			again := f.runner.Run(t.Context(), f.sandboxRequest(t, func(spec *wire.PushSpec) {
				spec.Sign = true
				spec.Pairs = []wire.Pair{{Published: pub, Source: sha}}
			}))
			if again.Outcome != wire.OutcomePushed || remoteRef(f) != pub {
				t.Fatalf("again: %+v %+v", again, again.Push)
			}
		})
	}
}
