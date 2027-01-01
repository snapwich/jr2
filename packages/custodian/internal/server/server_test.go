package server

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/identity"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// key is the Orchestrator's key of the placement, which the tests' client proves on each
// connection; other is a key that is not it (ADR-0058).
var (
	orchestratorPub, key = mustKey()
	_, other             = mustKey()
)

// always is the scrubber of secrets that do not change.
func always(s *scrub.Scrubber) func() *scrub.Scrubber { return func() *scrub.Scrubber { return s } }

func mustKey() (ed25519.PublicKey, ed25519.PrivateKey) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	return pub, priv
}

// replicaAddress is the replica the tests' server is: the address each request is signed for.
const replicaAddress = "10.0.0.1:8082"

const startBody = `{"kind":"http","method":"GET","url":[{"text":"https://api.example.com"}],"timeoutMs":1000,"maxBody":100}`

// fakeRunner settles each Effect when release is closed, and counts runs.
type fakeRunner struct {
	runs    atomic.Int32
	release chan struct{}
	output  wire.Output
	missing string
}

func (f *fakeRunner) Missing(*wire.StartRequest) string { return f.missing }
func (f *fakeRunner) Pin(*wire.StartRequest) string     { return "" }
func (f *fakeRunner) Run(context.Context, *wire.StartRequest) wire.Output {
	f.runs.Add(1)
	<-f.release
	return f.output
}

// rig is one Server on its two listeners, as the `effector` container serves it: URL, mutual TLS
// that accepts only the Orchestrator's key (identity.OrchestratorTLS), and Plain, a listener with
// no TLS, as the loopback listener of `/healthz` is.
type rig struct{ URL, Plain string }

func serveBoth(t *testing.T, h http.Handler) *rig {
	t.Helper()
	_, priv := mustKey()
	cert, err := identity.Certificate(priv)
	if err != nil {
		t.Fatal(err)
	}
	tlsSrv := httptest.NewUnstartedServer(h)
	tlsSrv.TLS = identity.OrchestratorTLS(cert, orchestratorPub)
	tlsSrv.StartTLS()
	t.Cleanup(tlsSrv.Close)
	plain := httptest.NewServer(h)
	t.Cleanup(plain.Close)
	return &rig{URL: tlsSrv.URL, Plain: plain.URL}
}

func newServer(t *testing.T, runner Runner) (*Server, *rig) {
	t.Helper()
	s := New(Options{
		Runner:   runner,
		Scrubber: always(scrub.New(map[string]string{"jira": "the-jira-secret-value"})),
		Replica:  wire.Replica{Name: "effector-a", Address: replicaAddress},
		Hold:     100 * time.Millisecond,
	})
	return s, serveBoth(t, s)
}

// answer is a status and a body; status 0 is a handshake that the Effector ended, with no answer.
type answer struct {
	status int
	body   []byte
}

// call sends a request on a TLS connection whose client proves k.
func call(t *testing.T, base, method, path, body string, k ed25519.PrivateKey) answer {
	t.Helper()
	cert, err := identity.Certificate(k)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
		MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{cert},
		InsecureSkipVerify: true, //nolint:gosec // the tests do not check the Effector's key
	}}}
	defer client.CloseIdleConnections()
	return do(t, client, base, method, path, body)
}

// send sends a request with the default client: no certificate, and no TLS on the Plain listener.
func send(t *testing.T, base, method, path, body string) answer {
	t.Helper()
	return do(t, http.DefaultClient, base, method, path, body)
}

func do(t *testing.T, client *http.Client, base, method, path, body string) answer {
	t.Helper()
	req, _ := http.NewRequest(method, base+path, strings.NewReader(body))
	resp, err := client.Do(req)
	if err != nil {
		if strings.Contains(err.Error(), "tls") || strings.Contains(err.Error(), "certificate") ||
			strings.Contains(err.Error(), "EOF") || strings.Contains(err.Error(), "reset") {
			return answer{}
		}
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	return answer{resp.StatusCode, raw}
}

// health asks `/healthz` on the Plain listener.
func health(t *testing.T, r *rig) (int, string) {
	t.Helper()
	a := send(t, r.Plain, "GET", "/healthz", "")
	return a.status, string(a.body)
}

func state(t *testing.T, a answer) wire.EffectState {
	t.Helper()
	var s wire.EffectState
	if err := wire.Decode(bytes.NewReader(a.body), &s); err != nil {
		t.Fatalf("%s: %v", a.body, err)
	}
	return s
}

// ADR-0068: a caller that does not prove the Orchestrator's key learns nothing, not even whether
// an Effect exists: another key, or no certificate, ends at the handshake; a request on a listener
// with no TLS gets 401 and an empty body before routing.
func TestARefusedRequestLearnsNothing(t *testing.T) {
	runner := &fakeRunner{release: make(chan struct{})}
	_, srv := newServer(t, runner)
	for name, a := range map[string]answer{
		"another key":    call(t, srv.URL, "POST", "/effects/e1", startBody, other),
		"no certificate": send(t, srv.URL, "POST", "/effects/e1", startBody),
	} {
		if a.status != 0 {
			t.Errorf("%s: the handshake did not end it: %d %q", name, a.status, a.body)
		}
	}
	for name, a := range map[string]answer{
		"a start with no TLS": send(t, srv.Plain, "POST", "/effects/e1", startBody),
		"an unknown route":    send(t, srv.Plain, "GET", "/nothing", ""),
	} {
		if a.status != http.StatusUnauthorized || len(a.body) != 0 {
			t.Errorf("%s: got %d %q", name, a.status, a.body)
		}
	}
	if runner.runs.Load() != 0 {
		t.Fatal("a refused request ran an Effect")
	}
}

func TestARequestOver4MiBIsRefused(t *testing.T) {
	runner := &fakeRunner{release: make(chan struct{})}
	defer close(runner.release)
	_, srv := newServer(t, runner)
	// From the Orchestrator, one byte past the bound: refused before routing.
	over := strings.Repeat(" ", maxRequestBody+1-len(startBody)) + startBody
	if a := call(t, srv.URL, "POST", "/effects/over", over, key); a.status != http.StatusUnauthorized || len(a.body) != 0 {
		t.Fatalf("over the bound: got %d %q", a.status, a.body)
	}
	if runner.runs.Load() != 0 {
		t.Fatal("a request over the bound ran an Effect")
	}
	// Exactly at the bound it is read whole and started.
	at := strings.Repeat(" ", maxRequestBody-len(startBody)) + startBody
	if a := call(t, srv.URL, "POST", "/effects/at", at, key); a.status != http.StatusAccepted {
		t.Fatalf("at the bound: got %d %s", a.status, a.body)
	}
	if maxRequestBody != 4<<20 {
		t.Fatalf("the bound is %d bytes; ADR-0068 and the Orchestrator's MAX_START_BYTES say 4 MiB", maxRequestBody)
	}
}

func TestAPostStartsOnceAndASecondAttaches(t *testing.T) {
	runner := &fakeRunner{release: make(chan struct{}), output: wire.Output{Outcome: wire.OutcomeUnknown, Reason: "r"}}
	_, srv := newServer(t, runner)
	first := call(t, srv.URL, "POST", "/effects/e1", startBody, key)
	if first.status != http.StatusAccepted {
		t.Fatalf("got %d %s", first.status, first.body)
	}
	if s := state(t, first); s.State != wire.StateRunning || s.Replica.Name != "effector-a" || s.Replica.Address != "10.0.0.1:8082" {
		t.Fatalf("got %+v", s)
	}
	again := call(t, srv.URL, "POST", "/effects/e1", startBody, key)
	if again.status != http.StatusOK || state(t, again).State != wire.StateRunning {
		t.Fatalf("got %d %s", again.status, again.body)
	}
	close(runner.release)
	settled := call(t, srv.URL, "GET", "/effects/e1", "", key)
	if s := state(t, settled); s.State != wire.StateSettled || s.Output.Outcome != wire.OutcomeUnknown {
		t.Fatalf("got %s", settled.body)
	}
	if runner.runs.Load() != 1 {
		t.Fatalf("ran %d times", runner.runs.Load())
	}
}

func TestAPollHoldsThenSaysRunning(t *testing.T) {
	runner := &fakeRunner{release: make(chan struct{})}
	defer close(runner.release)
	_, srv := newServer(t, runner)
	call(t, srv.URL, "POST", "/effects/e1", startBody, key)
	began := time.Now()
	a := call(t, srv.URL, "GET", "/effects/e1", "", key)
	if a.status != http.StatusOK || state(t, a).State != wire.StateRunning || time.Since(began) < 90*time.Millisecond {
		t.Fatalf("got %d %s after %v", a.status, a.body, time.Since(began))
	}
}

func TestAPollToTheWrongReplicaSaysSo(t *testing.T) {
	_, srv := newServer(t, &fakeRunner{release: make(chan struct{})})
	a := call(t, srv.URL, "GET", "/effects/elsewhere", "", key)
	s := state(t, a)
	if a.status != http.StatusNotFound || s.State != wire.StateUnknown || s.Replica.Name != "effector-a" {
		t.Fatalf("got %d %s", a.status, a.body)
	}
}

func TestAMalformedRequestIsRefusedSignedAndRunsNothing(t *testing.T) {
	runner := &fakeRunner{release: make(chan struct{})}
	_, srv := newServer(t, runner)
	for _, body := range []string{
		`{"kind":"http","method":"GET","url":[{"text":"https://x"}],"timeoutMs":1,"maxBody":1,"extra":true}`,
		`{"kind":"push"}`,
		`{"kind":"http","method":"TRACE","url":[{"text":"https://x"}],"timeoutMs":1,"maxBody":1}`,
		`{"kind":"http","method":"GET","url":[{"text":"https://x"}],"headers":{"host":[{"text":"y"}]},"timeoutMs":1,"maxBody":1}`,
	} {
		a := call(t, srv.URL, "POST", "/effects/bad", body, key)
		if a.status != http.StatusBadRequest || !strings.Contains(string(a.body), "malformed") {
			t.Fatalf("%s: got %d %s", body, a.status, a.body)
		}
	}
	runner.missing = "absent"
	if a := call(t, srv.URL, "POST", "/effects/bad", startBody, key); a.status != http.StatusBadRequest ||
		!strings.Contains(string(a.body), "secret absent") {
		t.Fatalf("got %d %s", a.status, a.body)
	}
	if runner.runs.Load() != 0 {
		t.Fatal("a refused request ran")
	}
}

func TestTheAnswerIsScrubbedBeforeItIsSigned(t *testing.T) {
	runner := &fakeRunner{release: make(chan struct{}), output: wire.Output{
		Outcome: wire.OutcomeUnreachable, Reason: "dial https://x/the-jira-secret-value failed",
	}}
	close(runner.release)
	_, srv := newServer(t, runner)
	call(t, srv.URL, "POST", "/effects/e1", startBody, key)
	a := call(t, srv.URL, "GET", "/effects/e1", "", key)
	if strings.Contains(string(a.body), "the-jira-secret-value") || !strings.Contains(string(a.body), "[secret:jira]") {
		t.Fatalf("got %s", a.body)
	}
}

func TestADrainRefusesNewEffectsAndWaitsForTheOutcomeToBeRead(t *testing.T) {
	runner := &fakeRunner{release: make(chan struct{}), output: wire.Output{Outcome: wire.OutcomeUnknown, Reason: "r"}}
	s, srv := newServer(t, runner)
	call(t, srv.URL, "POST", "/effects/inflight", startBody, key)
	var drained sync.WaitGroup
	drained.Go(func() { s.Drain(context.Background()) })
	waitFor(t, s.isStopping)
	refused := call(t, srv.URL, "POST", "/effects/new", startBody, key)
	if refused.status != http.StatusServiceUnavailable || !strings.Contains(string(refused.body), `"stopping"`) {
		t.Fatalf("got %d %s", refused.status, refused.body)
	}
	if status, _ := health(t, srv); status != http.StatusServiceUnavailable {
		t.Fatalf("a draining replica reports ready: %d", status)
	}
	close(runner.release)
	done := make(chan struct{})
	go func() { drained.Wait(); close(done) }()
	select {
	case <-done:
		t.Fatal("the drain ended before the outcome was read")
	case <-time.After(150 * time.Millisecond):
	}
	if a := call(t, srv.URL, "GET", "/effects/inflight", "", key); state(t, a).State != wire.StateSettled {
		t.Fatalf("got %s", a.body)
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("the drain did not end once the outcome was read")
	}
}

func TestADrainEndsAtItsDeadline(t *testing.T) {
	runner := &fakeRunner{release: make(chan struct{})}
	defer close(runner.release)
	s, srv := newServer(t, runner)
	call(t, srv.URL, "POST", "/effects/stuck", startBody, key)
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	s.Drain(ctx)
}

func TestAnUnreadOutcomeIsDroppedAfterRetain(t *testing.T) {
	runner := &fakeRunner{release: make(chan struct{}), output: wire.Output{Outcome: wire.OutcomeUnknown, Reason: "r"}}
	close(runner.release)
	s, srv := newServer(t, runner)
	call(t, srv.URL, "POST", "/effects/e1", startBody, key)
	waitFor(t, func() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.effects["e1"].output != nil })
	s.Sweep(time.Now())
	if a := call(t, srv.URL, "GET", "/effects/e1", "", key); a.status != http.StatusOK {
		t.Fatalf("dropped before Retain: %d", a.status)
	}
	s.Sweep(time.Now().Add(11 * time.Minute))
	if a := call(t, srv.URL, "GET", "/effects/e1", "", key); a.status != http.StatusNotFound {
		t.Fatalf("kept past Retain: %d %s", a.status, a.body)
	}
}

// lockedLog is a log's writer that a test reads while the server writes it.
type lockedLog struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}
func (l *lockedLog) String() string { l.mu.Lock(); defer l.mu.Unlock(); return l.b.String() }

// Each decision is one line in the log form, with no date: a start, a settle with its status, a
// drop of an outcome that no poll read, a drain and its end (ADR-0068, ADR-0087).
func TestTheLogLinesOfAnEffect(t *testing.T) {
	runner := &fakeRunner{release: make(chan struct{}),
		output: wire.Output{Outcome: wire.OutcomeResponse, Response: &wire.Response{Status: 201}}}
	close(runner.release)
	out := &lockedLog{}
	s := New(Options{Runner: runner, Scrubber: always(scrub.New(nil)), Replica: wire.Replica{Name: "effector-a"},
		Log: logline.Logger(out)})
	srv := serveBoth(t, s)
	call(t, srv.URL, "POST", "/effects/e1", startBody, key)
	waitFor(t, func() bool { return strings.Contains(out.String(), "action=settle") })
	s.Sweep(time.Now().Add(11 * time.Minute))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	s.Drain(ctx)
	want := "jr2.effector action=start effect=e1 effect_kind=http method=GET host=api.example.com\n" +
		"jr2.effector action=settle effect=e1 outcome=response status=201\n" +
		"jr2.effector action=drop effect=e1 reason=unread\n" +
		"jr2.effector action=drain\n"
	if got := out.String(); got != want {
		t.Fatalf("log:\n%s\nwant:\n%s", got, want)
	}
}

func TestHealthNeedsNoTLSAndSaysNothingElse(t *testing.T) {
	_, srv := newServer(t, &fakeRunner{release: make(chan struct{})})
	if status, body := health(t, srv); status != 200 || body != "ok" {
		t.Fatalf("got %d %q", status, body)
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// namingRunner names a dispatch's run through the start's hook, then waits, as a dispatch's wait
// does (ADR-0071).
type namingRunner struct{ release chan struct{} }

func (n *namingRunner) Missing(*wire.StartRequest) string { return "" }
func (n *namingRunner) Pin(*wire.StartRequest) string     { return "" }
func (n *namingRunner) Run(ctx context.Context, _ *wire.StartRequest) wire.Output {
	wire.Started(ctx, "run-9")
	<-n.release
	return wire.Output{Outcome: wire.OutcomeSettled, Run: "run-9", Status: "done"}
}

func TestARunningDispatchNamesItsRunBeforeItSettles(t *testing.T) {
	runner := &namingRunner{release: make(chan struct{})}
	defer close(runner.release)
	_, srv := newServer(t, runner)
	call(t, srv.URL, "POST", "/effects/e1", startBody, key)
	a := call(t, srv.URL, "GET", "/effects/e1", "", key)
	if s := state(t, a); s.State != wire.StateRunning || s.Run != "run-9" {
		t.Fatalf("the running state does not name the run: %s", a.body)
	}
}

// countingBody counts the bytes that the server reads of a request's body.
type countingBody struct{ n atomic.Int64 }

func (c *countingBody) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 'x'
	}
	c.n.Add(int64(len(p)))
	return len(p), nil
}

// A request that proves no key is refused before its body is read: a peer on the pod's loopback
// listener of /healthz holds no buffer of the Effector's, up to the 4 MiB bound, for each
// connection it opens (ADR-0068).
func TestARequestThatProvesNoKeyIsRefusedBeforeItsBodyIsRead(t *testing.T) {
	s, _ := newServer(t, &fakeRunner{release: make(chan struct{})})
	body := &countingBody{}
	req := httptest.NewRequest(http.MethodPost, "/effects/e-1", body)
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized || body.n.Load() != 0 {
		t.Fatalf("got %d, and %d bytes of the body were read", rec.Code, body.n.Load())
	}
}
