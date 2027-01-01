package server

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"github.com/snapwich/jr2/packages/custodian/internal/commandkind"
	"github.com/snapwich/jr2/packages/custodian/internal/gittest"
	"github.com/snapwich/jr2/packages/custodian/internal/guest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestwire"
	"github.com/snapwich/jr2/packages/custodian/internal/identity"
	"github.com/snapwich/jr2/packages/custodian/internal/kinds"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

const (
	sandboxValue = "the-sandbox-value-0123456789"
	// heldSecret is an Effect secret of this Effector, by the name jira. A command that names it gets it.
	heldSecret = "the-jira-secret-value"
	wireFiles  = "../../testdata/wire/"
)

// scriptRig is the routes on the Effector's mutual TLS, with the real runner and two real guest agents behind it, each
// in a folder of its own: the Sandbox, and the Command pod of each Script that a test starts.
type scriptRig struct {
	t      *testing.T
	srv    *Server
	url    string
	client *http.Client
	pod    *gittest.Pod
	listen *guestwire.Listener
	conf   guest.Config
	dir    string
	tmp    string
	bin    string
	// secrets has the secret files of each guest agent.
	secrets string
	runner  *commandkind.PodRunner
	log     *syncBuffer
}

// syncBuffer is the log of the server, which many goroutines write.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// logged waits for a line of the log.
func (r *scriptRig) logged(line string) {
	r.t.Helper()
	for range 200 {
		if strings.Contains(r.log.String(), line+"\n") {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	r.t.Fatalf("no line %q in the log:\n%s", line, r.log)
}

func newScriptRig(t *testing.T) *scriptRig {
	t.Helper()
	pub, priv := mustKey()
	cert, err := identity.Certificate(priv)
	if err != nil {
		t.Fatal(err)
	}
	r := &scriptRig{t: t, pod: gittest.NewPod(t, "jr2/run-1"), listen: guestwire.NewListener(identity.GuestTLS(cert), nil)}
	gittest.Git(t, r.pod.Cache, "config", "uploadpack.allowFilter", "true")
	gittest.Git(t, r.pod.Cache, "config", "uploadpack.allowAnySHA1InWant", "true")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = r.listen.Serve(ln) }()
	t.Cleanup(func() { _ = ln.Close(); r.listen.Close() })
	r.conf = guest.Config{Effector: ln.Addr().String(), EffectorKey: pub}
	if err := r.listen.Expect(sandboxValue); err != nil {
		t.Fatal(err)
	}
	r.startGuest(sandboxValue)
	root := t.TempDir()
	r.dir, r.tmp, r.bin = filepath.Join(root, "pod"), filepath.Join(root, "tmp"), filepath.Join(root, "bin")
	r.secrets = filepath.Join(root, "secrets")
	for _, d := range []string{r.dir, r.tmp, r.bin, r.secrets} {
		if err := os.Mkdir(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(r.secrets, "jira"), []byte(heldSecret), 0o400); err != nil {
		t.Fatal(err)
	}
	scrubber := scrub.New(map[string]string{"jira": heldSecret})
	r.runner = r.newRunner(scrubber)
	r.log = &syncBuffer{}
	r.srv = New(Options{Runner: &kinds.Runner{CommandPod: r.runner}, Scripts: r.runner, Scrubber: scrubber,
		Replica: wire.Replica{Name: "effector-a", Address: replicaAddress}, Hold: 5 * time.Second,
		Log: logline.Logger(r.log)})
	r.url = serveBoth(t, r.srv).URL
	mine, err := identity.Certificate(key)
	if err != nil {
		t.Fatal(err)
	}
	r.client = &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS13,
		Certificates: []tls.Certificate{mine}, InsecureSkipVerify: true}}} //nolint:gosec // the tests do not check the key
	t.Cleanup(r.client.CloseIdleConnections)
	return r
}

func (r *scriptRig) newRunner(scrubber *scrub.Scrubber) *commandkind.PodRunner {
	return &commandkind.PodRunner{Guests: r.listen, SandboxRoot: r.pod.Work, PodRoot: r.dir, Tmp: r.tmp, Scrubber: scrubber,
		Secrets:  map[string]string{"jira": heldSecret},
		Sandbox:  func(ctx context.Context) (*guestwire.Conn, error) { return r.listen.Peer(ctx, sandboxValue) },
		CloneURL: func(string) (string, error) { return "file://" + r.pod.Cache, nil }}
}

// startGuest runs a real guest agent that gives value, and gives its stop.
func (r *scriptRig) startGuest(value string) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	conf := r.conf
	conf.EffectorValue = value
	opts := spawner.Options{Env: []string{"PATH=" + r.bin + ":/usr/local/bin:/usr/bin:/bin"}, SecretsDir: r.secrets}
	go func() {
		guest.RunEffector(ctx, conf, opts, io.Discard)
		close(done)
	}()
	stop = func() { cancel(); <-done }
	r.t.Cleanup(stop)
	return stop
}

// program puts a program into the image of the pod.
func (r *scriptRig) program(name, text string) {
	r.t.Helper()
	if err := os.WriteFile(filepath.Join(r.bin, name), []byte("#!/bin/sh\n"+text), 0o755); err != nil {
		r.t.Fatal(err)
	}
}

func (r *scriptRig) send(method, path string, body []byte) (int, []byte) {
	r.t.Helper()
	req, err := http.NewRequest(method, r.url+path, bytes.NewReader(body))
	if err != nil {
		r.t.Fatal(err)
	}
	resp, err := r.client.Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		r.t.Fatal(err)
	}
	return resp.StatusCode, raw
}

// script sends a request of a Script itself.
func (r *scriptRig) script(method, id string, body []byte) (int, wire.ScriptState) {
	r.t.Helper()
	status, raw := r.send(method, "/scripts/"+id, body)
	var state wire.ScriptState
	if err := wire.Decode(bytes.NewReader(raw), &state); err != nil {
		r.t.Fatalf("%s %s: %d %s: %v", method, id, status, raw, err)
	}
	return status, state
}

// answered is the state of a call, and its bytes.
type answered struct {
	status int
	wire.ScriptCallState
	bytes []byte
}

func (a answered) String() string {
	head, _ := json.Marshal(a.ScriptCallState)
	return fmt.Sprintf("%d %s with %d bytes %.200q", a.status, head, len(a.bytes), a.bytes)
}

func (a answered) stdout() string { return string(a.bytes[:*a.Answer.Stdout]) }
func (a answered) stderr() string { return string(a.bytes[*a.Answer.Stdout:]) }

// ok says whether a program exited with 0.
func (a answered) ok() bool {
	return a.State == wire.StateSettled && a.Answer.Outcome == wire.OutcomeExited && a.Answer.Code != nil && *a.Answer.Code == 0
}

func (r *scriptRig) call(method, id string, n int, body []byte) answered {
	r.t.Helper()
	status, raw := r.send(method, "/scripts/"+id+"/calls/"+strconv.Itoa(n), body)
	a := answered{status: status}
	var err error
	if a.bytes, err = wire.ReadHead(raw, &a.ScriptCallState); err != nil {
		r.t.Fatalf("%s %d: %d %q: %v", method, n, status, raw, err)
	}
	return a
}

func headAndBytes(t *testing.T, head any, body string) []byte {
	t.Helper()
	raw, err := wire.Encode(head)
	if err != nil {
		t.Fatal(err)
	}
	return append(wire.Head(raw), body...)
}

// post starts a call, which the Effector must take.
func (r *scriptRig) post(id string, n int, call *wire.ScriptCall, body string) {
	r.t.Helper()
	if a := r.call("POST", id, n, headAndBytes(r.t, call, body)); a.status != 202 || a.State != wire.StateRunning {
		r.t.Fatalf("call %d: %s", n, a)
	}
}

// settle polls a call until it ended.
func (r *scriptRig) settle(id string, n int) answered {
	r.t.Helper()
	for range 12 {
		if a := r.call("GET", id, n, nil); a.State != wire.StateRunning {
			return a
		}
	}
	r.t.Fatalf("call %d did not end", n)
	return answered{}
}

func (r *scriptRig) run(id string, n int, call *wire.ScriptCall, body string) answered {
	r.t.Helper()
	r.post(id, n, call, body)
	return r.settle(id, n)
}

func sh(text string) *wire.ScriptCall {
	return &wire.ScriptCall{Call: wire.CallProgram, Argv: []string{"sh", "-c", text}, TimeoutMs: 60_000, MaxOutput: 1 << 20}
}

func file(kind, path string) *wire.ScriptCall {
	c := &wire.ScriptCall{Call: kind, Path: path}
	if kind == wire.CallRead {
		c.MaxOutput = 1 << 20
	}
	return c
}

func (r *scriptRig) openBody(value, pin string) []byte {
	r.t.Helper()
	raw, err := wire.Encode(wire.ScriptOpen{Repo: wire.RepoRef{GitDir: "app/default/.git", Worktree: "app/jr2-run-1"},
		URL: "https://github.com/ourorg/app.git", Pin: pin, Value: value, TimeoutMs: 60_000})
	if err != nil {
		r.t.Fatal(err)
	}
	return raw
}

// openedValue is the value of the Command object of the Script that open opens.
const openedValue = "the-value-of-the-pod-of-s"

// open opens the Script s on the tip of the branch, and gives the stop of its pod.
func (r *scriptRig) open() (stopPod func()) {
	r.t.Helper()
	stopPod = r.startGuest(openedValue)
	if status, state := r.script("POST", "s", r.openBody(openedValue, r.pod.Tip())); status != 202 || state.State != wire.ScriptOpening {
		r.t.Fatalf("got %d %+v", status, state)
	}
	r.ready("s")
	return stopPod
}

func (r *scriptRig) ready(id string) {
	r.t.Helper()
	for range 12 {
		status, state := r.script("GET", id, nil)
		if status == 200 && state.State == wire.ScriptReady {
			return
		}
		if state.State != wire.ScriptOpening {
			r.t.Fatalf("got %d %+v", status, state)
		}
	}
	r.t.Fatal("the Script did not open")
}

func (r *scriptRig) inClone(name string) string { return filepath.Join(r.dir, "checkout", name) }

func exampleOf(t *testing.T, name string) []byte {
	t.Helper()
	raw, err := os.ReadFile(wireFiles + name)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func examplesOf(t *testing.T, prefix string) []string {
	t.Helper()
	paths, err := filepath.Glob(wireFiles + prefix + "*.json")
	if err != nil || len(paths) == 0 {
		t.Fatalf("no file of %s: %v", prefix, err)
	}
	for i := range paths {
		paths[i] = filepath.Base(paths[i])
	}
	return paths
}

// sameJSON says whether the head of a, or v, is the file name.
func sameJSON(t *testing.T, name string, v any) {
	t.Helper()
	raw, err := wire.Encode(v)
	if err != nil {
		t.Fatal(err)
	}
	var got, want any
	if json.Unmarshal(raw, &got) != nil || json.Unmarshal(exampleOf(t, name), &want) != nil {
		t.Fatal("not JSON")
	}
	if g, w := fmt.Sprint(got), fmt.Sprint(want); g != w {
		t.Errorf("%s: got %s, want %s", name, g, w)
	}
}

// ADR-0068: each shared example of the wire goes through the real handler to a real guest agent. Only the commit and
// the folder /tmp are those of the test. The examples of an answer are what the Effector gives.
func TestTheExamplesOfAPinnedScriptGoThroughTheHandler(t *testing.T) {
	r := newScriptRig(t)
	pin := r.pod.Commit("work", map[string]string{"package.json": strings.Repeat("x", 812), "packages/app/a.txt": "a"})
	// 120 bytes on stdout: its stdin, one argument for each line, and what is left.
	r.program("npm", `printf '%-120s' "$(cat) $CI $(pwd | sed 's:.*/checkout/::') $*"; exit 1`)

	open := bytes.Replace(exampleOf(t, "script.open.json"), []byte("3f1c2b7a9d4e4f60a1b2c3d4e5f6071829304a5b"), []byte(pin), 1)
	r.startGuest("q8Zt0bW3nY5kR1xV7mC2pL9sD4fH6jK0")
	_, unknown := r.script("GET", "7f0c", nil)
	sameJSON(t, "script.state-unknown.json", unknown)
	if status, state := r.script("POST", "7f0c", open); status != 202 {
		t.Fatalf("got %d %+v", status, state)
	} else {
		sameJSON(t, "script.state-opening.json", state)
	}
	r.ready("7f0c")
	_, ready := r.script("POST", "7f0c", open)
	sameJSON(t, "script.state-ready.json", ready)

	const slow = 99
	r.post("7f0c", slow, sh("sleep 60"), "")
	if a := r.call("POST", "7f0c", slow, headAndBytes(t, sh("sleep 60"), "")); a.status != 200 {
		t.Fatal(a)
	} else {
		sameJSON(t, "script.answer-running.json", a.ScriptCallState)
	}
	stopped := r.call("DELETE", "7f0c", slow, nil)
	calls := map[string]func(a answered){
		"script.call-exists.json": func(a answered) { sameJSON(t, "script.answer-exists.json", a.ScriptCallState) },
		"script.call-read.json": func(a answered) {
			sameJSON(t, "script.answer-read.json", a.ScriptCallState)
			if len(a.bytes) != 812 {
				t.Error(a)
			}
		},
		"script.call-write.json": func(a answered) {
			sameJSON(t, "script.answer-write.json", a.ScriptCallState)
			if got, err := os.ReadFile(filepath.Join(r.tmp, "notes.md")); err != nil || string(got) != "the content" {
				t.Errorf("got %q %v", got, err)
			}
		},
		"script.call-program.json": func(a answered) {
			sameJSON(t, "script.answer-program.json", a.ScriptCallState)
			if !strings.HasPrefix(string(a.bytes), "the stdin 1 packages/app test -- --reporter=dot ") {
				t.Error(a)
			}
		},
		"script.call-program-minimal.json": func(a answered) {
			if !a.ok() || !strings.Contains(a.stdout(), "nothing to commit") {
				t.Error(a)
			}
		},
	}
	if names := examplesOf(t, "script.call-"); len(names) != len(calls) {
		t.Fatalf("the examples are %v", names)
	}
	n := 0
	for name, check := range calls {
		n++
		head := bytes.Replace(exampleOf(t, name), []byte("/tmp/"), []byte(r.tmp+"/"), 1)
		body := map[string]string{"script.call-program.json": "the stdin", "script.call-write.json": "the content"}[name]
		if a := r.call("POST", "7f0c", n, append(wire.Head(head), body...)); a.status != 202 {
			t.Fatalf("%s: %s", name, a)
		}
		check(r.settle("7f0c", n))
		r.call("DELETE", "7f0c", n, nil)
	}
	// The examples whose words are not fixed: the same fields come.
	keys := func(name string, a answered) {
		t.Helper()
		var want wire.ScriptCallState
		if err := json.Unmarshal(exampleOf(t, name), &want); err != nil {
			t.Fatal(err)
		}
		if a.State != want.State || (a.Reason == "") != (want.Reason == "") || (a.Answer == nil) != (want.Answer == nil) {
			t.Fatalf("%s: %s", name, a)
		}
		if g := a.Answer; g != nil {
			w := want.Answer
			if g.Call != w.Call || g.Outcome != w.Outcome || g.Signal != w.Signal || g.Error != w.Error ||
				(g.Stdout == nil) != (w.Stdout == nil) || (g.Reason == "") != (w.Reason == "") || g.Code != nil {
				t.Fatalf("%s: %s", name, a)
			}
		}
	}
	keys("script.answer-unknown.json", stopped)
	keys("script.answer-failed.json", r.run("7f0c", 20, file(wire.CallRead, "no-such-file"), ""))
	keys("script.answer-program-not-started.json", r.run("7f0c", 21,
		&wire.ScriptCall{Call: wire.CallProgram, Argv: []string{"no-such-program"}, TimeoutMs: 1000, MaxOutput: 1}, ""))
	keys("script.answer-program-killed.json", r.run("7f0c", 22, sh("kill -9 $$"), ""))
	quick := sh("sleep 60")
	quick.TimeoutMs = 300
	timeout := r.run("7f0c", 23, quick, "")
	sameJSON(t, "script.answer-program-timeout.json", timeout.ScriptCallState)
	_, ended := r.script("DELETE", "7f0c", nil)
	if ended.Reason == "" {
		t.Fatalf("got %+v", ended)
	}
	var want wire.ScriptState
	if err := json.Unmarshal(exampleOf(t, "script.state-ended.json"), &want); err != nil {
		t.Fatal(err)
	}
	ended.Reason = want.Reason
	sameJSON(t, "script.state-ended.json", ended)
	// A new example is one that this test does not know yet.
	if a, s := examplesOf(t, "script.answer-"), examplesOf(t, "script.state-"); len(a) != 10 || len(s) != 4 {
		t.Fatalf("the examples are %v %v", a, s)
	}
}

// Each shared example that the wire refuses gets 400 from the real handler, and nothing starts.
func TestTheExamplesThatTheWireRefusesGet400(t *testing.T) {
	r := newScriptRig(t)
	r.open()
	for _, name := range examplesOf(t, "script.reject-call-") {
		if status, raw := r.send("POST", "/scripts/s/calls/50", wire.Head(exampleOf(t, name))); status != 400 {
			t.Errorf("%s: %d %s", name, status, raw)
		}
	}
	for _, name := range examplesOf(t, "script.reject-open-") {
		if status, raw := r.send("POST", "/scripts/other", exampleOf(t, name)); status != 400 {
			t.Errorf("%s: %d %s", name, status, raw)
		}
	}
	if status, raw := r.send("POST", "/scripts/s/calls/50", []byte{0, 0, 1, 0, 'x'}); status != 400 {
		t.Errorf("a short head: %d %s", status, raw)
	}
	if a := r.call("GET", "s", 50, nil); a.status != 404 {
		t.Fatal(a)
	}
}

// ADR-0068: the log has no value, no path and no word of a pod or of a remote. The words of git are in the scrubbed answer.
func TestTheLogOfAScriptHasNoWordOfItsPod(t *testing.T) {
	r := newScriptRig(t)
	r.runner.CloneURL = func(string) (string, error) {
		return "https://127.0.0.1:1/no-such-folder/" + heldSecret + "/repo.git", nil
	}
	r.startGuest(openedValue)
	r.script("POST", "s", r.openBody(openedValue, r.pod.Tip()))
	_, state := r.script("GET", "s", nil)
	if state.State != wire.ScriptEnded || !strings.Contains(state.Reason, "/no-such-folder/[secret:jira]/repo.git") {
		t.Fatalf("got %+v", state)
	}
	r.logged("action=script-ended effect=s reason=open-failed")
	if log := r.log.String(); strings.Contains(log, heldSecret) || strings.Contains(log, "no-such-folder") {
		t.Fatalf("the log has the words of git:\n%s", log)
	}
}

// The body of a POST that can start nothing is read, so that the client gets the answer, and the Effector holds none of it.
func TestAPostThatStartsNothingHoldsNoBody(t *testing.T) {
	r := newScriptRig(t)
	r.open()
	large := headAndBytes(t, file(wire.CallWrite, "large"), strings.Repeat("a", 16<<20))
	most := sh("sleep 60")
	most.MaxOutput = wire.MaxScriptOutput
	r.post("s", 1, most, "")
	r.call("DELETE", "s", 2, nil)
	peer := &tls.ConnectionState{HandshakeComplete: true, PeerCertificates: []*x509.Certificate{{}}}
	for path, want := range map[string]int{"/scripts/none/calls/1": 404, "/scripts/s/calls/1": 200, "/scripts/s/calls/2": 200,
		"/scripts/s/calls/3": 429} {
		req, w := httptest.NewRequest("POST", path, bytes.NewReader(large)), httptest.NewRecorder()
		req.TLS = peer
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		r.srv.ServeHTTP(w, req)
		runtime.ReadMemStats(&after)
		if held := after.TotalAlloc - before.TotalAlloc; w.Code != want || held > 4<<20 || req.Body != nil && !atEnd(req.Body) {
			t.Errorf("%s: got %d, and the Effector took %d bytes", path, w.Code, held)
		}
		// The real client gets the same answer.
		if status, raw := r.send("POST", path, large); status != want {
			t.Errorf("%s: got %d %.200q", path, status, raw)
		}
	}
}

func atEnd(body io.Reader) bool {
	n, err := body.Read(make([]byte, 1))
	return n == 0 && err == io.EOF
}

// ADR-0090: the pod holds the clean commit, its programs have no secret, and a scrub of what they write comes before
// the cut.
func TestAPinnedScriptRunsOnACleanCloneWithNoSecret(t *testing.T) {
	r := newScriptRig(t)
	sha := r.pod.Commit("work", map[string]string{"a.txt": "committed\n", "secret.txt": "x " + heldSecret + " y"})
	if err := os.WriteFile(filepath.Join(r.pod.Tree, "a.txt"), []byte("an edit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r.open()
	a := r.run("s", 1, sh("git rev-parse HEAD; cat a.txt; git status --porcelain; env | sed 's/=.*//' | sort | tr '\\n' ,"), "")
	if !a.ok() || !strings.HasPrefix(a.stdout(), sha+"\ncommitted\n") {
		t.Fatal(a)
	}
	names := strings.Split(strings.TrimSuffix(a.stdout()[len(sha+"\ncommitted\n"):], ","), ",")
	names = slices.DeleteFunc(names, func(n string) bool { return slices.Contains([]string{"PWD", "SHLVL", "_", "OLDPWD"}, n) })
	if strings.Join(names, ",") != "HOME,PATH,TMPDIR" {
		t.Fatalf("the env of a program is %v", names)
	}
	// The value goes over the border of the first half.
	cut := sh("printf 'aaaa'; cat secret.txt; printf '%0100d' 0")
	cut.MaxOutput = 20
	if a := r.run("s", 2, cut, ""); !a.ok() || a.stdout() != "aaaax [sec"+"0000000000" || !*a.Answer.Cut {
		t.Fatal(a)
	}
	if a := r.run("s", 3, file(wire.CallRead, "secret.txt"), ""); string(a.bytes) != "x [secret:jira] y" || *a.Answer.Size != len(a.bytes) {
		t.Fatal(a)
	}
	bad := file(wire.CallRead, heldSecret)
	if a := r.run("s", 4, bad, ""); a.Answer.Error != "ENOENT" || strings.Contains(a.Answer.Reason, heldSecret) {
		t.Fatal(a)
	}
}

// ADR-0090: a program starts at most one time, by its number. A second start of a call that is deleted says that its end
// is not known.
func TestAProgramOfAScriptStartsOneTime(t *testing.T) {
	r := newScriptRig(t)
	r.open()
	call := sh("echo ran >> count; cat count")
	first := r.run("s", 1, call, "")
	again := r.call("POST", "s", 1, headAndBytes(t, call, ""))
	if again.status != 200 || !again.ok() || again.stdout() != "ran\n" || first.stdout() != "ran\n" {
		t.Fatalf("first %s, again %s", first, again)
	}
	r.call("DELETE", "s", 1, nil)
	late := r.call("POST", "s", 1, headAndBytes(t, call, ""))
	if late.status != 200 || late.State != wire.StateUnknown || !strings.Contains(late.Reason, "how it ended is not known") {
		t.Fatal(late)
	}
	// A DELETE that came before its start.
	if a := r.call("DELETE", "s", 2, nil); a.status != 404 || a.State != wire.StateUnknown {
		t.Fatal(a)
	}
	if a := r.call("POST", "s", 2, headAndBytes(t, call, "")); a.State != wire.StateUnknown {
		t.Fatal(a)
	}
	if got, _ := os.ReadFile(r.inClone("count")); string(got) != "ran\n" {
		t.Fatalf("it ran more than one time: %q", got)
	}
	if a := r.call("GET", "s", 7, nil); a.status != 404 || a.State != wire.StateUnknown {
		t.Fatal(a)
	}
}

// ADR-0090: at most 8 programs of a Script run at one time, and its calls hold at most 32 MiB together. A POST above a
// bound takes no number, so the same one starts later.
func TestTheBoundsOfOneScript(t *testing.T) {
	r := newScriptRig(t)
	r.open()
	wait := sh("until [ -e go ]; do sleep 0.02; done; echo went")
	for n := 1; n <= 8; n++ {
		r.post("s", n, wait, "")
	}
	ninth := headAndBytes(t, sh("echo ninth"), "")
	if status, raw := r.send("POST", "/scripts/s/calls/9", ninth); status != 429 || !strings.Contains(string(raw), "8 programs") {
		t.Fatalf("got %d %s", status, raw)
	}
	// A file call is no program.
	if a := r.run("s", 10, file(wire.CallWrite, "go"), ""); a.State != wire.StateSettled {
		t.Fatal(a)
	}
	for n := 1; n <= 8; n++ {
		if a := r.settle("s", n); a.stdout() != "went\n" {
			t.Fatal(a)
		}
	}
	if a := r.call("POST", "s", 9, ninth); a.status != 202 {
		t.Fatal(a)
	}
	r.settle("s", 9)
	for n := 1; n <= 9; n++ {
		r.call("DELETE", "s", n, nil)
	}

	most := sh("head -c 33554432 /dev/zero | tr '\\0' a; head -c 16777216 /dev/zero | tr '\\0' b >&2")
	most.MaxOutput = wire.MaxScriptOutput
	r.post("s", 20, most, "")
	if status, raw := r.send("POST", "/scripts/s/calls/21", ninth); status != 429 {
		t.Fatalf("got %d %.200s", status, raw)
	}
	a := r.settle("s", 20)
	if !a.ok() || a.stdout() != strings.Repeat("a", 16<<20) || a.stderr() != strings.Repeat("b", 16<<20) || !*a.Answer.Cut {
		t.Fatal(a)
	}
	// Its answer holds the memory until it is deleted.
	if status, _ := r.send("POST", "/scripts/s/calls/21", ninth); status != 429 {
		t.Fatalf("got %d", status)
	}
	r.call("DELETE", "s", 20, nil)
	if a := r.call("POST", "s", 21, ninth); a.status != 202 {
		t.Fatal(a)
	}
}

// ADR-0090: a longer stream keeps the first half and the last half of its bound, and each stream has its own bound.
func TestTheOutputOfAProgramIsItsFirstAndItsLastHalf(t *testing.T) {
	r := newScriptRig(t)
	r.open()
	a := r.run("s", 1, sh("seq 1 400000; echo short >&2"), "")
	var whole bytes.Buffer
	for i := 1; i <= 400000; i++ {
		fmt.Fprintln(&whole, i)
	}
	w := whole.String()
	if !*a.Answer.Cut || a.stdout() != w[:1<<19]+w[len(w)-1<<19:] || a.stderr() != "short\n" {
		t.Fatalf("got %s", a)
	}
	exact := sh("printf 12345")
	exact.MaxOutput = 5
	if a := r.run("s", 2, exact, ""); *a.Answer.Cut || a.stdout() != "12345" {
		t.Fatal(a)
	}
	exact.MaxOutput = 3
	if a := r.run("s", 3, exact, ""); !*a.Answer.Cut || a.stdout() != "145" {
		t.Fatal(a)
	}
	stdin := sh("wc -c")
	stdin.Stdin = true
	if a := r.run("s", 4, stdin, strings.Repeat("i", 16<<20)); strings.TrimSpace(a.stdout()) != "16777216" {
		t.Fatal(a)
	}
	// With no stdin the program reads nothing, and bytes that have no place are refused.
	if a := r.run("s", 5, sh("wc -c"), ""); strings.TrimSpace(a.stdout()) != "0" {
		t.Fatal(a)
	}
	if status, _ := r.send("POST", "/scripts/s/calls/6", headAndBytes(t, sh("true"), "bytes")); status != 400 {
		t.Fatalf("got %d", status)
	}
}

// ADR-0090: a file of 16 MiB goes in and out, though a frame of the guest agent has at most 256 KiB, and a longer one is
// refused.
func TestALargeFileOfAScript(t *testing.T) {
	r := newScriptRig(t)
	r.open()
	content := strings.Repeat("0123456789abcdef", 1<<20)
	if a := r.run("s", 1, file(wire.CallWrite, "new/folder/large"), content); a.State != wire.StateSettled || a.Answer.Call != wire.CallWrite {
		t.Fatal(a)
	}
	read := &wire.ScriptCall{Call: wire.CallRead, Path: "new/folder/large", MaxOutput: 16 << 20}
	if a := r.run("s", 2, read, ""); string(a.bytes) != content {
		t.Fatal(a)
	}
	read.MaxOutput--
	if a := r.run("s", 3, read, ""); a.Answer.Error != "ETOOLARGE" || a.Answer.Reason != "new/folder/large is longer than 16777215 bytes" {
		t.Fatal(a)
	}
	if status, _ := r.send("POST", "/scripts/s/calls/4", headAndBytes(t, file(wire.CallWrite, "x"), content+"x")); status != 400 {
		t.Fatalf("got %d", status)
	}
}

// ADR-0090: a path of a call stays in the clone and in the temporary folders of the Script, also through a link, and a
// link inside them is followed.
func TestAPathOfAScriptStaysInItsFolders(t *testing.T) {
	r := newScriptRig(t)
	r.pod.Commit("work", map[string]string{"a.txt": "a", "pkg/b.txt": "b"})
	r.open()
	if a := r.run("s", 1, sh("ln -s pkg inside; ln -s /etc out; ln -s /etc/hostname one; ln -s /proc/self/environ env; ln -s loop loop; "+
		"ln -s nowhere dangling; mkfifo fifo; echo t > $TMPDIR/t"), ""); !a.ok() {
		t.Fatal(a)
	}
	n := 1
	do := func(kind, path string) answered {
		t.Helper()
		n++
		return r.run("s", n, file(kind, path), map[bool]string{true: "new"}[kind == wire.CallWrite])
	}
	for path, want := range map[string]string{"a.txt": "a", "inside/b.txt": "b", "./pkg/../a.txt": "a",
		r.inClone("a.txt"): "a", filepath.Join(r.dir, "tmp", "t"): "t\n"} {
		if a := do(wire.CallRead, path); string(a.bytes) != want {
			t.Errorf("%s: %s", path, a)
		}
	}
	for path, want := range map[string]string{"/etc/hostname": "EACCES", "../home": "EACCES", "../started": "EACCES", "out/hostname": "EACCES",
		"one": "EACCES", "env": "EACCES", "/proc/self/environ": "EACCES", "pkg": "EISDIR", ".": "EISDIR", "fifo": "ENOTREG", "loop": "",
		"a.txt/x": "ENOTDIR"} {
		for _, kind := range []string{wire.CallRead, wire.CallWrite} {
			if a := do(kind, path); a.State != wire.StateSettled || a.Answer.Call != wire.CallFailed || want != "" && a.Answer.Error != want {
				t.Errorf("%s %s: %s", kind, path, a)
			}
		}
	}
	for path, want := range map[string]bool{"a.txt": true, "pkg": true, ".": true, "inside/b.txt": true, "no": false, "no/no": false,
		"a.txt/x": false, "dangling": false, "fifo": true} {
		if a := do(wire.CallExists, path); a.State != wire.StateSettled || a.Answer.Exists == nil || *a.Answer.Exists != want {
			t.Errorf("%s: %s", path, a)
		}
	}
	if a := do(wire.CallExists, "out/hostname"); a.State != wire.StateSettled || a.Answer.Error != "EACCES" {
		t.Error(a)
	}
	for _, path := range []string{"a.txt", "inside/deep/er/c.txt", "dangling"} {
		if a := do(wire.CallWrite, path); a.State != wire.StateSettled || a.Answer.Call != wire.CallWrite {
			t.Errorf("%s: %s", path, a)
		}
	}
	if a := do(wire.CallWrite, "out/x"); a.Answer.Error != "EACCES" {
		t.Error(a)
	}
	n++
	if a := r.run("s", n, sh("cat a.txt pkg/deep/er/c.txt; ls -A ../write; git status --porcelain a.txt"), ""); a.stdout() != "newnew M a.txt\n" {
		t.Error(a)
	}
	for cwd, want := range map[string]string{"no": "no folder no", "a.txt": "it is a file", "/etc": "not in the clone", "out": "not in the clone"} {
		n++
		call := sh("true")
		call.Cwd = cwd
		if a := r.run("s", n, call, ""); a.State != wire.StateSettled || a.Answer.Outcome != wire.NotStarted || !strings.Contains(a.Answer.Reason, want) {
			t.Errorf("%s: %s", cwd, a)
		}
	}
}

// swapping puts a folder of the clone, `d`, and a link out of the clone, `l`, in the place of each other, again and again
// until the test ends. It does this in place of a program of the commit, which runs as the same user. It gives the folder
// outside.
func (r *scriptRig) swapping() (outside string) {
	r.t.Helper()
	number, known := map[string]uintptr{"amd64": 316, "arm64": 276}[runtime.GOARCH]
	if !known {
		r.t.Skip("no number of renameat2 for this architecture")
	}
	outside = filepath.Join(filepath.Dir(r.dir), "outside")
	for _, dir := range []string{outside, r.inClone("d")} {
		if err := os.Mkdir(dir, 0o755); err != nil {
			r.t.Fatal(err)
		}
	}
	if err := os.Symlink(outside, r.inClone("l")); err != nil {
		r.t.Fatal(err)
	}
	d, _ := syscall.BytePtrFromString(r.inClone("d"))
	l, _ := syscall.BytePtrFromString(r.inClone("l"))
	stop, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		const atFdcwd, exchange = ^uintptr(99), 2
		for {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Microsecond):
			}
			_, _, _ = syscall.Syscall6(number, atFdcwd, uintptr(unsafe.Pointer(d)), atFdcwd, uintptr(unsafe.Pointer(l)),
				exchange, 0)
		}
	}()
	r.t.Cleanup(func() { close(stop); <-stopped })
	return outside
}

// ADR-0068: the folder of each program and the path of each file call is in the clone, in TMPDIR or in /tmp, also when a
// program of the commit puts a link out of them there after the Effector judged the path.
func TestNoCallOfAScriptLeavesItsFoldersWhileAFolderBecomesALink(t *testing.T) {
	r := newScriptRig(t)
	r.open()
	outside := r.swapping()
	for path, text := range map[string]string{filepath.Join(outside, "f"): "OUTSIDE", r.inClone("f"): "inside"} {
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	inside, n := 0, 0
	do := func(call *wire.ScriptCall, body string) answered {
		n++
		a := r.run("s", n, call, body)
		r.call("DELETE", "s", n, nil)
		if a.State != wire.StateSettled {
			t.Fatal(a)
		}
		return a
	}
	for i := 0; i < 300 || inside == 0 && i < 3000; i++ {
		here := sh("pwd -P")
		here.Cwd = "d"
		if a := do(here, ""); a.ok() {
			inside++
			if where := strings.TrimSpace(a.stdout()); where == outside {
				t.Fatalf("call %d: the program started in %s", n, where)
			}
		} else if a.Answer.Outcome != wire.NotStarted {
			t.Fatal(a)
		}
		if a := do(file(wire.CallRead, "d/f"), ""); strings.Contains(string(a.bytes), "OUTSIDE") {
			t.Fatalf("call %d read a file of the other folder", n)
		}
		do(file(wire.CallWrite, "d/w"), "written")
		if _, err := os.Lstat(filepath.Join(outside, "w")); err == nil {
			t.Fatalf("call %d wrote a file into the other folder", n)
		}
	}
	if inside == 0 {
		t.Fatal("no program started, so the test shows nothing")
	}
}

// ADR-0001: the operator bounds the Command pods of a Workspace that live at one time, and a Command object above the
// bound waits. So the Effector has no bound of its own: a command whose pod comes runs, also beside many pinned Scripts
// whose pods did not come yet, and a Script waits beside them too.
func TestACommandRunsBesideManyPinnedScriptsThatWaitForTheirPods(t *testing.T) {
	r := newScriptRig(t)
	const many = 20
	for i := range many {
		id, value := fmt.Sprintf("s%d", i), fmt.Sprintf("the-value-of-a-waiting-pod-%d", i)
		if status, state := r.script("POST", id, r.openBody(value, r.pod.Tip())); status != 202 || state.State != wire.ScriptOpening {
			t.Fatalf("got %d %+v", status, state)
		}
	}
	const value = "the-value-of-the-pod-of-a-command"
	r.startGuest(value)
	out := r.runner.Run(t.Context(), &wire.StartRequest{Kind: wire.KindCommand, TimeoutMs: 20_000, Command: &wire.CommandPodSpec{
		Argv: []wire.PlainOrFile{{Plain: "true"}}, Tail: 4096, Value: value}})
	if out.Outcome != wire.OutcomeExited || out.Command == nil || out.Command.Code == nil || *out.Command.Code != 0 {
		t.Fatalf("got %+v", out)
	}
	r.srv.mu.Lock()
	defer r.srv.mu.Unlock()
	for id, sc := range r.srv.scripts {
		if sc.state != wire.ScriptOpening {
			t.Errorf("%s is %s: %s", id, sc.state, sc.reason)
		}
	}
}

// ADR-0068: a file that a Script writes has the mode of each file that jr2 writes for a command, also under the umask of
// the guest agent (002), and also when it replaces a file with an execute bit.
func TestAFileThatAScriptWritesHasTheModeOfAFileOfFiles(t *testing.T) {
	old := syscall.Umask(0o002)
	t.Cleanup(func() { syscall.Umask(old) })
	r := newScriptRig(t)
	r.open()
	if a := r.run("s", 1, sh("echo old > run.sh; chmod 0775 run.sh"), ""); !a.ok() {
		t.Fatal(a)
	}
	for i, path := range []string{"run.sh", "new/a.txt"} {
		if a := r.run("s", 2+i, file(wire.CallWrite, path), "new"); a.State != wire.StateSettled || a.Answer.Call != wire.CallWrite {
			t.Fatalf("%s: %s", path, a)
		}
	}
	if a := r.run("s", 4, sh("stat -c %a run.sh new/a.txt"), ""); a.stdout() != "644\n644\n" {
		t.Fatal(a)
	}
}

func waitPid(t *testing.T, file string) int {
	t.Helper()
	for range 400 {
		if raw, err := os.ReadFile(file); err == nil && bytes.HasSuffix(raw, []byte("\n")) {
			pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
			if err != nil {
				t.Fatal(err)
			}
			return pid
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("%s was not written", file)
	return 0
}

func waitGone(t *testing.T, pid int) {
	t.Helper()
	for range 400 {
		stat, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
		if err != nil || syscall.Kill(pid, 0) == syscall.ESRCH || bytes.Contains(stat, []byte(") Z ")) {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("process %d still runs", pid)
}

// ADR-0090: the stop of a program ends its whole process group, and the group ends with its first process too.
func TestAStopEndsTheGroupOfAProgram(t *testing.T) {
	r := newScriptRig(t)
	r.open()
	r.post("s", 1, sh("trap '' TERM; (trap '' TERM; sleep 60) & echo $! > child; wait"), "")
	child := waitPid(t, r.inClone("child"))
	if a := r.call("DELETE", "s", 1, nil); a.status != 200 || a.State != wire.StateUnknown {
		t.Fatal(a)
	}
	waitGone(t, child)
	if a := r.run("s", 2, sh("sleep 60 > /dev/null 2>&1 & echo $! > second"), ""); !a.ok() {
		t.Fatal(a)
	}
	waitGone(t, waitPid(t, r.inClone("second")))
}

// ADR-0090: the end of a Script ends each program, forgets each call, and lets its pod connect no more.
func TestTheEndOfAScriptLeavesNothing(t *testing.T) {
	r := newScriptRig(t)
	r.open()
	r.run("s", 1, sh("echo one"), "")
	r.post("s", 2, sh("echo $$ > pid; sleep 60"), "")
	pid := waitPid(t, r.inClone("pid"))
	if status, state := r.script("DELETE", "s", nil); status != 200 || state.State != wire.ScriptEnded {
		t.Fatalf("got %d %+v", status, state)
	}
	waitGone(t, pid)
	r.logged("action=script-ended effect=s reason=deleted")
	for n := 1; n <= 3; n++ {
		if a := r.call("GET", "s", n, nil); a.status != 404 || a.State != wire.StateUnknown {
			t.Fatal(a)
		}
		if a := r.call("POST", "s", n, headAndBytes(t, sh("touch late"), "")); a.status != 200 || a.State != wire.StateUnknown {
			t.Fatal(a)
		}
	}
	// The id names one run. A second run of the Script has an id and a Command object of its own.
	const second = "another-value-012345"
	if _, state := r.script("POST", "s", r.openBody(second, r.pod.Tip())); state.State != wire.ScriptEnded {
		t.Fatalf("got %+v", state)
	}
	if status, state := r.script("POST", "s.2", r.openBody(second, r.pod.Tip())); status != 202 {
		t.Fatalf("got %d %+v", status, state)
	}
	r.script("DELETE", "s.2", nil)
	// The pod's guest agent dials again and again, and the listener does not take it.
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	if _, err := r.listen.Peer(ctx, openedValue); err == nil {
		t.Fatal("the pod of an ended Script is connected")
	}
	if _, err := os.Stat(r.inClone("late")); err == nil {
		t.Fatal("a call started after the end")
	}
	// The Effector drains at once, and drops the mark in the end.
	drained, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	r.srv.Drain(drained)
	if drained.Err() != nil {
		t.Fatal("an ended Script held the drain")
	}
	r.srv.Sweep(time.Now().Add(EarlyStopRetain + time.Minute))
	if status, state := r.script("GET", "s", nil); status != 404 || state.State != wire.StateUnknown {
		t.Fatalf("got %d %+v", status, state)
	}
	if status, _ := r.send("POST", "/scripts/new", r.openBody("another-value-012345", r.pod.Tip())); status != 503 {
		t.Fatalf("a stopping Effector took a Script: %d", status)
	}
}

// ADR-0090: when the connection to the pod ends, how a program ended is not known, and the Script ends.
func TestAScriptWhosePodIsLostEndsUnknown(t *testing.T) {
	r := newScriptRig(t)
	stopPod := r.open()
	r.run("s", 1, sh("echo one"), "")
	r.post("s", 2, sh("echo $$ > pid; sleep 60"), "")
	pid := waitPid(t, r.inClone("pid"))
	stopPod()
	if a := r.settle("s", 2); a.State != wire.StateUnknown || !strings.Contains(a.Reason, "connection to the Effector ended while the program ran") {
		t.Fatal(a)
	}
	waitGone(t, pid)
	for range 100 {
		if _, state := r.script("GET", "s", nil); state.State == wire.ScriptEnded {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, state := r.script("GET", "s", nil); state.State != wire.ScriptEnded || !strings.Contains(state.Reason, "connection to the Command pod ended") {
		t.Fatalf("got %+v", state)
	}
	r.logged("action=script-ended effect=s reason=pod-gone")
	// What was read before is there, and no call starts on a pod that dials again.
	if a := r.call("GET", "s", 1, nil); a.stdout() != "one\n" {
		t.Fatal(a)
	}
	r.startGuest(openedValue)
	if a := r.call("POST", "s", 3, headAndBytes(t, sh("touch late"), "")); a.State != wire.StateUnknown {
		t.Fatal(a)
	}
	// Another Effector, as one that started again: the pod had its start.
	r.srv.opts.Scripts = r.newRunner(r.srv.opts.Scrubber)
	r.script("POST", "again", r.openBody(openedValue, r.pod.Tip()))
	_, state := r.script("GET", "again", nil)
	if state.State != wire.ScriptEnded || !strings.Contains(state.Reason, "had a start already") {
		t.Fatalf("got %+v", state)
	}
}

// A call waits for the open. An open that fails, or that is ended, starts no call.
func TestACallThatComesDuringTheOpen(t *testing.T) {
	r := newScriptRig(t)
	const value = "a-value-of-a-pod-0123"
	r.script("POST", "s", r.openBody(value, r.pod.Tip()))
	r.post("s", 1, sh("echo waited"), "")
	r.startGuest(value)
	if a := r.settle("s", 1); a.stdout() != "waited\n" {
		t.Fatal(a)
	}
	r.script("DELETE", "s", nil)

	bad := strings.Repeat("ab", 20)
	if err := os.RemoveAll(r.dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(r.dir, 0o755); err != nil {
		t.Fatal(err)
	}
	r.script("POST", "no-commit", r.openBody(value+"-2", bad))
	r.post("no-commit", 1, sh("true"), "")
	r.startGuest(value + "-2")
	if a := r.settle("no-commit", 1); a.State != wire.StateUnknown || !strings.Contains(a.Reason, "did not start") || !strings.Contains(a.Reason, bad) {
		t.Fatal(a)
	}

	r.script("POST", "no-pod", r.openBody(value+"-3", r.pod.Tip()))
	r.post("no-pod", 1, sh("true"), "")
	if _, state := r.script("DELETE", "no-pod", nil); state.State != wire.ScriptEnded {
		t.Fatalf("got %+v", state)
	}
	if status, state := r.script("DELETE", "early", nil); status != 404 || state.State != wire.StateUnknown {
		t.Fatalf("got %d %+v", status, state)
	}
	if status, state := r.script("POST", "early", r.openBody(value+"-4", r.pod.Tip())); status != 200 || state.State != wire.ScriptEnded {
		t.Fatalf("got %d %+v", status, state)
	}
	var short map[string]any
	if err := json.Unmarshal(r.openBody(value+"-5", r.pod.Tip()), &short); err != nil {
		t.Fatal(err)
	}
	short["timeoutMs"] = 200
	raw, _ := json.Marshal(short)
	r.script("POST", "slow", raw)
	if _, state := r.script("GET", "slow", nil); state.State != wire.ScriptEnded || !strings.Contains(state.Reason, "the open of the Script's timeout passed") {
		t.Fatalf("got %+v", state)
	}
}

// ADR-0058, ADR-0068: a caller that does not prove the Orchestrator's key gets nothing of a Script, and the Effector of
// the Instance, which has no Command pod, serves none of the routes.
func TestTheRoutesOfAScriptAreTheOrchestratorsAndASandboxsOnly(t *testing.T) {
	r := newScriptRig(t)
	plain := serveBoth(t, r.srv).Plain
	for _, path := range []string{"/scripts/s", "/scripts/s/calls/1"} {
		if a := send(t, plain, "POST", path, "{}"); a.status != 401 || len(a.body) != 0 {
			t.Errorf("%s: %d %s", path, a.status, a.body)
		}
		if a := call(t, r.url, "GET", path, "", other); a.status != 0 {
			t.Errorf("%s: %d %s", path, a.status, a.body)
		}
	}
	for _, path := range []string{"/scripts/", "/scripts/a/b", "/scripts/s/calls/0", "/scripts/s/calls/01", "/scripts/s/calls/10001",
		"/scripts/s/calls/-1", "/scripts/s/calls/", "/scripts/s/calls/1/x", "/scripts/s?x=1"} {
		if status, raw := r.send("GET", path, nil); status != 404 || !strings.Contains(string(raw), "no such route") {
			t.Errorf("%s: %d %s", path, status, raw)
		}
	}
	if status, _ := r.send("PUT", "/scripts/s", nil); status != 405 {
		t.Errorf("got %d", status)
	}
	_, instance := newServer(t, &fakeRunner{})
	if a := call(t, instance.URL, "GET", "/scripts/s", "", key); a.status != 404 || !strings.Contains(string(a.body), "no such route") {
		t.Errorf("got %d %s", a.status, a.body)
	}
}
