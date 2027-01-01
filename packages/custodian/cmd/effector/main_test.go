package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/dialguard"
	"github.com/snapwich/jr2/packages/custodian/internal/identity"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
)

// The test binary doubles as the effector: re-executed with JR2_EFFECTOR_TEST_MAIN set, it runs
// main() — so these tests drive the real process, its env, its mount layout and its SIGTERM.
func TestMain(m *testing.M) {
	if os.Getenv("JR2_EFFECTOR_TEST_MAIN") == "1" {
		os.Args = os.Args[:1]
		// The tests' remotes are local paths.
		allowLocalRemotes = true
		// The tests' servers listen on loopback, which the dial guard always refuses.
		dialGuard = &dialguard.Guard{TestExempt: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}}
		// The tests' guest agent runs on the host: the Sandbox's work root is the test's.
		sandboxRoot = os.Getenv("JR2_EFFECTOR_TEST_SANDBOX_ROOT")
		// No Instance's Repo cache serves the tests' remotes.
		repoCache = ""
		// And the work folder of a Command pod, whose guest agent runs on the host too.
		commandPodRoot = os.Getenv("JR2_EFFECTOR_TEST_COMMAND_POD_ROOT")
		// Its clone of the Repo comes from the fixture's cache, by its path.
		if clone := os.Getenv("JR2_EFFECTOR_TEST_COMMAND_CLONE"); clone != "" {
			commandCloneURL = func(string) (string, error) { return clone, nil }
		}
		logger := logline.Logger(os.Stdout)
		if err := run(logger); err != nil {
			exit(logger, err)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

const jiraSecret = "jira-secret-value-0123"

// effector is the binary run as the Instance Effector (ADR-0068, ADR-0058): the `effector`
// container of the Instance Custodian, with the key that `jr2 up` gives it.
type effector struct {
	cmd *exec.Cmd
	out *lockedBuffer
	// secrets is the folder of its Effect secrets.
	secrets string
	// orch is the port of the Orchestrator's wire; health, the loopback port of /healthz.
	orch, health string
	// orchPriv is the Orchestrator's key of the placement `instance`; pub, the Effector's given key.
	orchPriv ed25519.PrivateKey
	pub      ed25519.PublicKey
	// ended is closed when the process has ended; err is then what its Wait gave. Only the rig
	// calls Wait: a second Wait on one exec.Cmd blocks for ever.
	ended chan struct{}
	err   error
}

// lockedBuffer is the process's combined output: exec's copying goroutine writes it while a test
// reads it, so each side takes the lock.
type lockedBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func startEffector(t *testing.T, upstream string, extra ...string) *effector {
	t.Helper()
	u, _ := url.Parse(upstream)
	return startEffectorFor(t, u.Scheme, u.Hostname(), u.Port(), extra...)
}

// givenKey writes an Ed25519 key in dir as `jr2 up` gives the Instance Effector its key: the file
// effector.key, PKCS#8 PEM (ADR-0058).
func givenKey(t *testing.T, dir string) ed25519.PublicKey {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	must(t, err)
	must(t, os.WriteFile(filepath.Join(dir, identity.KeyFile), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY",
		Bytes: der}), 0o400))
	return pub
}

// instanceEnv is the env of the Instance Effector over dir: its given key in dir/keys, its config
// in dir/effector.json, its secrets in dir/secrets, and four ports.
func instanceEnv(dir string, orchPub ed25519.PublicKey, ports []string) []string {
	return append(os.Environ(),
		"JR2_EFFECTOR_TEST_MAIN=1",
		"JR2_PLACEMENT=instance",
		"JR2_ORCHESTRATOR_KEY="+identity.RawKey(orchPub),
		"JR2_KEY_DIR="+filepath.Join(dir, "keys"),
		"JR2_TEST_PORTS="+strings.Join(ports, ","),
		"JR2_EFFECTOR_CONFIG="+filepath.Join(dir, "effector.json"),
		"JR2_EFFECTOR_SECRETS="+filepath.Join(dir, "secrets"),
		"POD_NAME=effector-test-0",
		"POD_IP=127.0.0.1",
	)
}

// startEffectorFor runs the binary with one target, the jira secret allowed on it; again with new
// ports when another process took one of the four free ports that it chose.
func startEffectorFor(t *testing.T, scheme, host, port string, extra ...string) *effector {
	t.Helper()
	for range 4 {
		if e := tryEffector(t, scheme, host, port, extra...); e != nil {
			return e
		}
	}
	t.Fatal("the effector found no four free ports")
	return nil
}

func tryEffector(t *testing.T, scheme, host, port string, extra ...string) *effector {
	t.Helper()
	dir := t.TempDir()
	must(t, os.MkdirAll(filepath.Join(dir, "secrets"), 0o700))
	must(t, os.MkdirAll(filepath.Join(dir, "keys"), 0o700))
	must(t, os.WriteFile(filepath.Join(dir, "secrets", "jira"), []byte(jiraSecret+"\n"), 0o400))
	must(t, os.WriteFile(filepath.Join(dir, "effector.json"), fmt.Appendf(nil,
		`{"version":1,"placement":"instance","targets":[{"scheme":%q,"host":%q,"port":%s,"secrets":["jira"]}]}`,
		scheme, host, port), 0o400))
	orchPub, orchPriv, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	e := &effector{out: &lockedBuffer{}, secrets: filepath.Join(dir, "secrets"), orch: freePort(t), health: freePort(t), orchPriv: orchPriv,
		pub: givenKey(t, filepath.Join(dir, "keys"))}
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(instanceEnv(dir, orchPub, []string{freePort(t), e.health, e.orch, freePort(t)}), extra...)
	cmd.Stdout, cmd.Stderr = e.out, e.out
	must(t, cmd.Start())
	e.cmd = cmd
	ended := make(chan struct{})
	e.ended = ended
	go func() { e.err = cmd.Wait(); close(ended) }()
	t.Cleanup(func() { _ = cmd.Process.Kill(); <-ended })
	deadline := time.Now().Add(10 * time.Second)
	for {
		if resp, err := http.Get("http://127.0.0.1:" + e.health + "/healthz"); err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == 200 {
				return e
			}
		}
		select {
		case <-ended:
			if strings.Contains(e.out.String(), "address already in use") {
				return nil
			}
			t.Fatalf("the effector ended: %s", e.out.String())
		default:
		}
		if time.Now().After(deadline) {
			t.Fatalf("the effector never served: %s", e.out.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// call sends one request as the Orchestrator does: mutual TLS, with the Orchestrator's key of the
// placement, and the Effector's given key pinned.
func (e *effector) call(t *testing.T, method, path, body string) (int, string) {
	t.Helper()
	cert, err := identity.Certificate(e.orchPriv)
	must(t, err)
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
		MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{cert},
		InsecureSkipVerify: true, //nolint:gosec // the key is pinned below
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			c, err := x509.ParseCertificate(raw[0])
			if err != nil || !identity.SameKey(c, e.pub) {
				return errors.New("not the Effector's given key")
			}
			return nil
		}}}}
	defer client.CloseIdleConnections()
	req, _ := http.NewRequest(method, "https://127.0.0.1:"+e.orch+path, strings.NewReader(body))
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(raw)
}

func TestTheBinaryRunsAnHttpEffectAndScrubsItsAnswer(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "you sent "+r.Header.Get("Authorization"))
	}))
	defer upstream.Close()
	e := startEffector(t, upstream.URL)
	body := fmt.Sprintf(`{"kind":"http","method":"GET","url":[{"text":%q}],"auth":{"bearer":{"secret":"jira"}},"timeoutMs":5000,"maxBody":1000}`, upstream.URL)
	if status, raw := e.call(t, "POST", "/effects/one", body); status != 202 || !strings.Contains(raw, `"name":"effector-test-0"`) {
		t.Fatalf("got %d %s", status, raw)
	}
	status, raw := e.call(t, "GET", "/effects/one", "")
	if status != 200 || !strings.Contains(raw, `"body":"you sent [secret:jira]"`) || strings.Contains(raw, jiraSecret) {
		t.Fatalf("got %d %s", status, raw)
	}
	if strings.Contains(e.out.String(), jiraSecret) {
		t.Fatalf("the log holds the secret: %s", e.out.String())
	}
	// The ready line, in the log form (ADR-0068, ADR-0087).
	ready := regexp.MustCompile(`(?m)^jr2\.effector action=ready placement=[a-z]+ replica=\S+ secrets=\S*\bjira\b\S* targets=\d+$`)
	if !ready.MatchString(e.out.String()) {
		t.Fatalf("no ready line in the log form: %s", e.out.String())
	}
}

// ADR-0068: a value that rotates while the Effector runs is spent by the next Effect, and the value before it is
// scrubbed still. A value that the Effector refuses stops each Effect that names it, and the old one is not spent.
func TestTheBinarySpendsARotatedSecretWithNoNewStart(t *testing.T) {
	const next = "jira-rotated-value-4567"
	asked := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked++
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")+" after "+jiraSecret)
	}))
	defer upstream.Close()
	e := startEffector(t, upstream.URL)
	body := fmt.Sprintf(`{"kind":"http","method":"GET","url":[{"text":%q}],"auth":{"bearer":{"secret":"jira"}},"timeoutMs":5000,"maxBody":1000}`, upstream.URL)
	rotate := func(value string) {
		t.Helper()
		file := filepath.Join(e.secrets, ".next")
		must(t, os.WriteFile(file, []byte(value), 0o400))
		must(t, os.Rename(file, filepath.Join(e.secrets, "jira")))
	}
	rotate(next)
	if status, raw := e.call(t, "POST", "/effects/two", body); status != 202 {
		t.Fatalf("got %d %s", status, raw)
	}
	if _, raw := e.call(t, "GET", "/effects/two", ""); !strings.Contains(raw, `"body":"[secret:jira] after [secret:jira]"`) {
		t.Fatalf("got %s", raw)
	}
	rotate("short")
	if status, raw := e.call(t, "POST", "/effects/three", body); status != 202 {
		t.Fatalf("got %d %s", status, raw)
	}
	_, raw := e.call(t, "GET", "/effects/three", "")
	if !strings.Contains(raw, `"outcome":"refused"`) || !strings.Contains(raw, "secret jira is shorter than 8 characters") {
		t.Fatalf("got %s", raw)
	}
	if asked != 1 {
		t.Fatalf("the upstream was asked %d times", asked)
	}
	out := e.out.String()
	if !strings.Contains(out, "jr2.effector action=reload secrets=jira\n") ||
		!strings.Contains(out, "jr2.effector action=reload-refused secret=jira reason=") {
		t.Fatalf("the log does not say the change: %s", out)
	}
	if strings.Contains(out, next) || strings.Contains(out, jiraSecret) {
		t.Fatalf("the log holds a value: %s", out)
	}
}

func TestSigtermFinishesTheEffectInFlightAndRefusesNewOnes(t *testing.T) {
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		<-release
		_, _ = io.WriteString(w, "done")
	}))
	// Cleanups run last-registered first: the upstream's handlers are released before it closes, so
	// a failed assertion below ends the test instead of hanging it.
	t.Cleanup(upstream.Close)
	releaseAll := sync.OnceFunc(func() { close(release) })
	t.Cleanup(releaseAll)
	e := startEffector(t, upstream.URL)
	body := fmt.Sprintf(`{"kind":"http","method":"POST","url":[{"text":%q}],"timeoutMs":10000,"maxBody":100}`, upstream.URL)
	if status, raw := e.call(t, "POST", "/effects/inflight", body); status != 202 {
		t.Fatalf("got %d %s", status, raw)
	}
	must(t, e.cmd.Process.Signal(syscall.SIGTERM))
	// A new id each time: a POST that lands before the signal is handled starts its Effect, and a
	// second POST with that id would only attach to it, never get the refusal this waits for.
	// An Effect started that way is in flight too; its outcome is read below.
	var started []string
	deadline := time.Now().Add(5 * time.Second)
	for i := 0; ; i++ {
		id := "late-" + strconv.Itoa(i)
		status, raw := e.call(t, "POST", "/effects/"+id, body)
		if status == 503 && strings.Contains(raw, "stopping") {
			break
		}
		if status == 202 {
			started = append(started, id)
		}
		if time.Now().After(deadline) {
			t.Fatalf("a new Effect is still taken: %d %s", status, raw)
		}
		time.Sleep(20 * time.Millisecond)
	}
	releaseAll()
	for _, id := range append([]string{"inflight"}, started...) {
		status, raw := e.call(t, "GET", "/effects/"+id, "")
		if status != 200 || !strings.Contains(raw, `"body":"done"`) {
			t.Fatalf("%s: got %d %s", id, status, raw)
		}
	}
	select {
	case <-e.ended:
		if e.err != nil {
			t.Fatalf("exit: %v\n%s", e.err, e.out.String())
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the effector did not exit once its outcome was read")
	}
}

// run starts an Effect and polls it to its output.
func (e *effector) run(t *testing.T, id, body string) string {
	t.Helper()
	if status, raw := e.call(t, "POST", "/effects/"+id, body); status != 202 {
		t.Fatalf("start: got %d %s", status, raw)
	}
	deadline := time.Now().Add(30 * time.Second)
	for {
		status, raw := e.call(t, "GET", "/effects/"+id, "")
		if status != 200 {
			t.Fatalf("poll: got %d %s", status, raw)
		}
		if strings.Contains(raw, `"state":"settled"`) {
			return raw
		}
		if time.Now().After(deadline) {
			t.Fatalf("never settled: %s", raw)
		}
	}
}

func TestTheInstanceCaBundleIsTrustedBesideTheSystemRoots(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "a private CA's server")
	}))
	defer upstream.Close()
	dir := t.TempDir()
	caFile := filepath.Join(dir, "ca.crt")
	must(t, os.WriteFile(caFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: upstream.Certificate().Raw}), 0o400))
	body := fmt.Sprintf(`{"kind":"http","method":"GET","url":[{"text":%q}],"timeoutMs":5000,"maxBody":1000}`, upstream.URL)

	trusted := startEffector(t, upstream.URL, "JR2_CA_FILE="+caFile)
	if raw := trusted.run(t, "trusted", body); !strings.Contains(raw, `"outcome":"response"`) ||
		!strings.Contains(raw, "a private CA's server") {
		t.Fatalf("with the caBundle: %s", raw)
	}
	// Without it the same server is not trusted: the file, not the test's roots, made the difference.
	untrusted := startEffector(t, upstream.URL)
	if raw := untrusted.run(t, "untrusted", body); !strings.Contains(raw, `"outcome":"unreachable"`) {
		t.Fatalf("without the caBundle: %s", raw)
	}

	// A caBundle that holds no certificate stops the start, naming the file.
	notPem := filepath.Join(dir, "empty.crt")
	must(t, os.WriteFile(notPem, []byte("not a certificate\n"), 0o400))
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(instanceDir(t, nil), "JR2_CA_FILE="+notPem)
	if out, err := cmd.CombinedOutput(); err == nil || !strings.Contains(string(out), "holds no PEM certificate") {
		t.Fatalf("got %v: %s", err, out)
	}
}

func TestNoProxyIsReadFromTheEnvironment(t *testing.T) {
	var proxied atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxied.Add(1)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "through the proxy")
	}))
	defer proxy.Close()
	// A name that resolves nowhere: called directly it is not answered; read through the proxy the
	// env names, the proxy would answer it.
	e := startEffectorFor(t, "http", "upstream.invalid", "80",
		"HTTP_PROXY="+proxy.URL, "http_proxy="+proxy.URL, "HTTPS_PROXY="+proxy.URL, "https_proxy="+proxy.URL,
		"NO_PROXY=", "no_proxy=")
	raw := e.run(t, "direct", `{"kind":"http","method":"GET","url":[{"text":"http://upstream.invalid"}],"timeoutMs":3000,"maxBody":1000}`)
	if strings.Contains(raw, `"outcome":"response"`) || proxied.Load() != 0 {
		t.Fatalf("the call went through the proxy (%d): %s", proxied.Load(), raw)
	}
}

// instanceDir is the env of an Instance Effector over a new folder with an empty config, its given
// key, and secrets: the files of secrets, each one's name and value.
func instanceDir(t *testing.T, secrets map[string]string) []string {
	t.Helper()
	dir := t.TempDir()
	must(t, os.MkdirAll(filepath.Join(dir, "secrets"), 0o700))
	must(t, os.MkdirAll(filepath.Join(dir, "keys"), 0o700))
	for name, value := range secrets {
		must(t, os.WriteFile(filepath.Join(dir, "secrets", name), []byte(value), 0o400))
	}
	must(t, os.WriteFile(filepath.Join(dir, "effector.json"), []byte(`{"version":1,"placement":"instance","targets":[]}`),
		0o400))
	givenKey(t, filepath.Join(dir, "keys"))
	orchPub, _, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	return instanceEnv(dir, orchPub, []string{freePort(t), freePort(t), freePort(t), freePort(t)})
}

func TestAShortSecretStopsTheStart(t *testing.T) {
	cmd := exec.Command(os.Args[0])
	cmd.Env = instanceDir(t, map[string]string{"tiny": "short"})
	out, err := cmd.CombinedOutput()
	if err == nil || !strings.Contains(string(out), "secret tiny is shorter than 8") {
		t.Fatalf("got %v: %s", err, out)
	}
}

// ADR-0058: the Instance Effector is given its key and makes none. Without it, it ends before it
// listens: it answers nothing, its probe included, so the pod is never Ready with a key that the
// Orchestrator was not given.
func TestAnInstanceEffectorWithoutItsGivenKeyEndsBeforeItListens(t *testing.T) {
	env := instanceDir(t, nil)
	var keyDir, ports string
	for _, kv := range env {
		if v, ok := strings.CutPrefix(kv, "JR2_KEY_DIR="); ok {
			keyDir = v
		}
		if v, ok := strings.CutPrefix(kv, "JR2_TEST_PORTS="); ok {
			ports = v
		}
	}
	must(t, os.Remove(filepath.Join(keyDir, identity.KeyFile)))
	cmd := exec.Command(os.Args[0])
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err == nil || !strings.Contains(string(out), "the Instance Effector is given its key, and makes none") {
		t.Fatalf("got %v: %s", err, out)
	}
	if strings.Contains(string(out), "jr2.effector action=ready") {
		t.Fatalf("an Effector without its key said it was ready: %s", out)
	}
	// The exit line of main's exit(), in the log form (ADR-0068, ADR-0087).
	if !regexp.MustCompile(`(?m)^jr2\.effector action=exit error="[^"\n]*the Instance Effector is given its key, and makes none`).Match(out) {
		t.Fatalf("no exit line in the log form: %s", out)
	}
	if entries, _ := os.ReadDir(keyDir); len(entries) != 0 {
		t.Fatalf("the Instance Effector made a key: %v", entries)
	}
	for port := range strings.SplitSeq(ports, ",") {
		if c, err := net.DialTimeout("tcp", "127.0.0.1:"+port, time.Second); err == nil {
			_ = c.Close()
			t.Fatalf("something answers on the Effector's port %s", port)
		}
	}
}

// ADR-0068: the Effector runs only as a container of a Custodian, with mutual TLS. A start with no
// JR2_PLACEMENT (the old composition, whose requests were signed) ends at once.
func TestAnEffectorWithNoPlacementDoesNotStart(t *testing.T) {
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(os.Environ(), "JR2_EFFECTOR_TEST_MAIN=1", "JR2_PLACEMENT=")
	out, err := cmd.CombinedOutput()
	if err == nil || !strings.Contains(string(out), "JR2_PLACEMENT is not set") {
		t.Fatalf("got %v: %s", err, out)
	}
}

// ADR-0068: the Hook door's mac check is the Instance Effector's: its wire serves `POST /mac`.
func TestTheInstanceEffectorServesTheMacCheck(t *testing.T) {
	e := startEffector(t, "http://127.0.0.1:9")
	status, raw := e.call(t, "POST", "/mac", `{"secret":"jira","alg":"sha256","bytes":"aGk=","signature":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}`)
	if status != 200 || raw != `{"match":false}` {
		t.Fatalf("got %d %s", status, raw)
	}
}

func freePort(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Close() }()
	_, port, _ := net.SplitHostPort(l.Addr().String())
	return port
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
