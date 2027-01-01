package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/gittest"
	"github.com/snapwich/jr2/packages/custodian/internal/guest"
	"github.com/snapwich/jr2/packages/custodian/internal/identity"
	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// custodianEffector is the binary run as the `effector` container of a Sandbox's Custodian.
type custodianEffector struct {
	cmd                       *exec.Cmd
	out                       *lockedBuffer
	keys, health, orch, guest string
	keyDir                    string
	orchPriv                  ed25519.PrivateKey
	pub                       ed25519.PublicKey
}

const guestValue = "pod-value-0123"

// harnessGuestValue is the value that the Harness's listener of the same Custodian accepts.
const harnessGuestValue = "pod-harness-value-0123"

// commandToken is the value of the secret `token`, which a credentialed command names.
const commandToken = "the-command-token-0042"

// startCustodianEffector starts one, again with new ports when another process took one of the
// four free ports that it chose before the binary bound it.
func startCustodianEffector(t *testing.T, p *gittest.Pod) *custodianEffector {
	t.Helper()
	for range 4 {
		if e := tryCustodianEffector(t, p); e != nil {
			return e
		}
	}
	t.Fatal("the effector found no four free ports")
	return nil
}

func tryCustodianEffector(t *testing.T, p *gittest.Pod) *custodianEffector {
	t.Helper()
	dir := t.TempDir()
	own := filepath.Join(dir, "effector")
	keyDir := filepath.Join(dir, "keys")
	must(t, os.MkdirAll(own, 0o700))
	must(t, os.MkdirAll(keyDir, 0o700))
	gitDir := filepath.Join(dir, "secrets", "@git")
	entry := filepath.Join(gitDir, "jr2-git-push-0a1b2c3d")
	must(t, os.MkdirAll(entry, 0o700))
	must(t, os.WriteFile(filepath.Join(entry, "entry.json"), []byte(`{"match":"*","order":0,"push":["token"]}`), 0o400))
	must(t, os.WriteFile(filepath.Join(entry, "password"), []byte("unused-token-value\n"), 0o400))
	// A credentialed command's secret, and a Command pod's work folder, which the tests' guest agent
	// has on the host.
	must(t, os.WriteFile(filepath.Join(dir, "secrets", "token"), []byte(commandToken+"\n"), 0o400))
	must(t, os.MkdirAll(filepath.Join(p.Root, "command-pod"), 0o755))
	// The fixture's cache serves a Command pod's filtered clone, as the Instance's cache does.
	gittest.Git(t, p.Cache, "config", "uploadpack.allowFilter", "true")
	gittest.Git(t, p.Cache, "config", "uploadpack.allowAnySHA1InWant", "true")
	must(t, os.WriteFile(filepath.Join(own, "effector.json"), []byte(`{"version":1,"placement":"sandbox","targets":[]}`), 0o400))
	orchPub, orchPriv, _ := ed25519.GenerateKey(rand.Reader)
	e := &custodianEffector{out: &lockedBuffer{}, keys: freePort(t), health: freePort(t), orch: freePort(t),
		guest: freePort(t), keyDir: keyDir, orchPriv: orchPriv}
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(os.Environ(),
		"JR2_EFFECTOR_TEST_MAIN=1",
		"JR2_EFFECTOR_TEST_SANDBOX_ROOT="+p.Work,
		"JR2_EFFECTOR_TEST_COMMAND_POD_ROOT="+filepath.Join(p.Root, "command-pod"),
		"JR2_EFFECTOR_TEST_COMMAND_CLONE=file://"+p.Cache,
		"JR2_PLACEMENT=ws-1",
		"JR2_ORCHESTRATOR_KEY="+identity.RawKey(orchPub),
		"JR2_KEY_DIR="+keyDir,
		"JR2_GUEST_VALUE="+guestValue,
		"JR2_TEST_PORTS="+strings.Join([]string{e.keys, e.health, e.orch, e.guest}, ","),
		"JR2_EFFECTOR_CONFIG="+filepath.Join(own, "effector.json"),
		"JR2_EFFECTOR_SECRETS="+filepath.Join(dir, "secrets"),
		"JR2_EFFECTOR_GIT="+gitDir,
		"JR2_EFFECTOR_SCRATCH="+filepath.Join(dir, "scratch"),
		"POD_NAME=custodian-0",
		"POD_IP=127.0.0.1",
	)
	cmd.Stdout, cmd.Stderr = e.out, e.out
	must(t, cmd.Start())
	e.cmd = cmd
	ended := make(chan struct{})
	go func() { _ = cmd.Wait(); close(ended) }()
	t.Cleanup(func() { _ = cmd.Process.Kill(); <-ended })
	deadline := time.Now().Add(10 * time.Second)
	for {
		if resp, err := http.Get("http://127.0.0.1:" + e.keys + "/keys"); err == nil {
			var keys map[string]string
			_ = json.NewDecoder(resp.Body).Decode(&keys)
			_ = resp.Body.Close()
			pub, err := identity.ParseRawKey(keys["effector"])
			if err == nil {
				e.pub = pub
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
			t.Fatalf("the effector never served its key: %s", e.out.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// client dials the Effector's wire as the Orchestrator does: with key's certificate (nil: none),
// and the Effector's key pinned.
func (e *custodianEffector) client(t *testing.T, key ed25519.PrivateKey) *http.Client {
	t.Helper()
	conf := &tls.Config{MinVersion: tls.VersionTLS13, InsecureSkipVerify: true, //nolint:gosec // the key is pinned
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			c, err := x509.ParseCertificate(raw[0])
			if err != nil || !identity.SameKey(c, e.pub) {
				return errors.New("not the Effector's key")
			}
			return nil
		}}
	if key != nil {
		cert, err := identity.Certificate(key)
		must(t, err)
		conf.Certificates = []tls.Certificate{cert}
	}
	return &http.Client{Transport: &http.Transport{TLSClientConfig: conf}, Timeout: 40 * time.Second}
}

func (e *custodianEffector) do(t *testing.T, c *http.Client, method, path, body string) (int, string, error) {
	t.Helper()
	req, _ := http.NewRequest(method, "https://127.0.0.1:"+e.orch+path, strings.NewReader(body))
	resp, err := c.Do(req)
	if err != nil {
		return 0, "", err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(raw), nil
}

// ADR-0068, ADR-0058, ADR-0084: the binary as the `effector` container of a Sandbox's Custodian.
// It makes its key and serves it on /keys; the Orchestrator's key starts a push on the TLS wire,
// and no key or another key reads nothing; the Sandbox's guest agent dials it and gives the value,
// and the push reads the Agent's repository only from that guest agent.
func TestTheEffectorOfACustodianPushesThroughTheSandboxsGuestAgent(t *testing.T) {
	p := gittest.NewPod(t, "work")
	sha := p.Commit("one", map[string]string{"a.txt": "a\n"})
	e := startCustodianEffector(t, p)
	if _, err := os.Stat(filepath.Join(e.keyDir, identity.KeyFile)); err != nil {
		t.Fatalf("the key was not kept: %v", err)
	}
	body := fmt.Sprintf(`{"kind":"push","push":{"repo":{"gitDir":"app/default/.git","worktree":"app/work"},`+
		`"url":%q,"branch":"work"},"timeoutMs":30000}`, p.Remote)

	// No key, and another key: the handshake ends; no Effect starts.
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	for name, key := range map[string]ed25519.PrivateKey{"no key": nil, "another key": other} {
		if status, raw, err := e.do(t, e.client(t, key), "POST", "/effects/push-1", body); err == nil {
			t.Fatalf("%s: got %d %s", name, status, raw)
		}
	}
	if strings.Contains(e.out.String(), "action=start") {
		t.Fatalf("a refused client started an Effect: %s", e.out.String())
	}
	// The loopback health listener answers /healthz alone.
	resp, err := http.Get("http://127.0.0.1:" + e.health + "/healthz")
	must(t, err)
	_ = resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("healthz: %d", resp.StatusCode)
	}
	resp, err = http.Post("http://127.0.0.1:"+e.health+"/effects/push-1", "application/json", strings.NewReader(body))
	must(t, err)
	_ = resp.Body.Close()
	if resp.StatusCode != 401 {
		t.Fatalf("a start on the health listener: %d", resp.StatusCode)
	}

	// The Sandbox's guest agent, which pins the Effector's key, and a second one that gives the
	// value of the Harness's listener: each listener accepts only its own value (ADR-0084).
	ctx := t.Context()
	for _, value := range []string{harnessGuestValue, guestValue} {
		go guest.RunEffector(ctx, guest.Config{Effector: "127.0.0.1:" + e.guest, EffectorKey: e.pub, EffectorValue: value},
			spawner.Options{}, io.Discard)
	}
	orch := e.client(t, e.orchPriv)
	status, raw, err := e.do(t, orch, "POST", "/effects/push-1", body)
	if err != nil || status != 202 || !strings.Contains(raw, `"pinned":"`+sha+`"`) {
		t.Fatalf("got %d %s %v\n%s", status, raw, err, e.out.String())
	}
	deadline := time.Now().Add(30 * time.Second)
	for {
		status, raw, err = e.do(t, orch, "GET", "/effects/push-1", "")
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(raw, `"settled"`) || time.Now().After(deadline) {
			break
		}
	}
	if !strings.Contains(raw, `"outcome":"pushed"`) || p.RemoteTip("refs/heads/work") != sha {
		t.Fatalf("got %d %s\n%s", status, raw, e.out.String())
	}
	if !strings.Contains(e.out.String(), "not of a pod that this Effector expects") {
		t.Fatalf("the guest agent with another value was not refused: %s", e.out.String())
	}
}

// ADR-0068, ADR-0067: the binary as the Effector of a Sandbox's Custodian runs a credentialed command
// in its Command pod: the start names the Command object's value, the pod's guest agent gives it on
// the guest listener, the commit comes from the Sandbox's guest agent, and the pod reads the secret
// from its own file. The output is scrubbed.
func TestTheEffectorOfACustodianRunsACredentialedCommandInItsCommandPod(t *testing.T) {
	p := gittest.NewPod(t, "work")
	sha := p.Commit("one", map[string]string{"a.txt": "a\n"})
	e := startCustodianEffector(t, p)
	secrets := filepath.Join(t.TempDir(), "pod-secrets")
	must(t, os.MkdirAll(secrets, 0o755))
	must(t, os.WriteFile(filepath.Join(secrets, "token"), []byte(commandToken+"\n"), 0o400))
	const commandValue = "command-value-0123456789"
	ctx := t.Context()
	addr := "127.0.0.1:" + e.guest
	go guest.RunEffector(ctx, guest.Config{Effector: addr, EffectorKey: e.pub, EffectorValue: guestValue},
		spawner.Options{}, io.Discard)
	go guest.RunEffector(ctx, guest.Config{Effector: addr, EffectorKey: e.pub, EffectorValue: commandValue},
		spawner.Options{Env: []string{"PATH=/usr/local/bin:/usr/bin:/bin"}, SecretsDir: secrets}, io.Discard)

	body := `{"kind":"command","command":{"clone":{"repo":{"gitDir":"app/default/.git","worktree":"app/work"},` +
		`"url":"https://github.com/ourorg/app.git","branch":"work"},` +
		`"argv":["sh","-c","echo \"$TOKEN\"; git rev-parse HEAD"],"secrets":{"TOKEN":{"secret":"token"}},` +
		`"tail":4096,"value":"` + commandValue + `"},"timeoutMs":30000}`
	orch := e.client(t, e.orchPriv)
	status, raw, err := e.do(t, orch, "POST", "/effects/cmd-1", body)
	if err != nil || status != 202 || !strings.Contains(raw, `"pinned":"`+sha+`"`) {
		t.Fatalf("got %d %s %v\n%s", status, raw, err, e.out.String())
	}
	deadline := time.Now().Add(30 * time.Second)
	for {
		status, raw, err = e.do(t, orch, "GET", "/effects/cmd-1", "")
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(raw, `"settled"`) || time.Now().After(deadline) {
			break
		}
	}
	if !strings.Contains(raw, `"outcome":"exited"`) || !strings.Contains(raw, `"ok":true,"code":0`) ||
		!strings.Contains(raw, `[secret:token]\n`+sha) || strings.Contains(raw, commandToken) {
		t.Fatalf("got %d %s\n%s", status, raw, e.out.String())
	}

	// A start that names no Command object's value is malformed here: nothing starts.
	noValue := strings.Replace(body, `,"value":"`+commandValue+`"`, "", 1)
	if status, raw, err := e.do(t, orch, "POST", "/effects/cmd-2", noValue); err != nil || status != 400 {
		t.Fatalf("got %d %s %v", status, raw, err)
	}
}

// ADR-0068, ADR-0090: the built Effector of a Sandbox's Custodian serves the routes of a pinned Script on its mutual TLS:
// a program and a file call run in the Command pod, on the clone of the pinned commit, and the end closes it.
func TestTheEffectorOfACustodianRunsAPinnedScriptInItsCommandPod(t *testing.T) {
	p := gittest.NewPod(t, "work")
	sha := p.Commit("one", map[string]string{"a.txt": "a\n"})
	e := startCustodianEffector(t, p)
	const scriptValue = "script-value-0123456789"
	addr := "127.0.0.1:" + e.guest
	for _, value := range []string{guestValue, scriptValue} {
		go guest.RunEffector(t.Context(), guest.Config{Effector: addr, EffectorKey: e.pub, EffectorValue: value},
			spawner.Options{Env: []string{"PATH=/usr/local/bin:/usr/bin:/bin"}}, io.Discard)
	}
	orch := e.client(t, e.orchPriv)
	poll := func(path, running string) string {
		t.Helper()
		for range 5 {
			status, raw, err := e.do(t, orch, "GET", path, "")
			if err != nil || status != 200 {
				t.Fatalf("%s: %d %q %v\n%s", path, status, raw, err, e.out.String())
			}
			if !strings.Contains(raw, running) {
				return raw
			}
		}
		t.Fatalf("%s did not end\n%s", path, e.out.String())
		return ""
	}
	open := `{"repo":{"gitDir":"app/default/.git","worktree":"app/work"},"url":"https://github.com/ourorg/app.git",` +
		`"pin":"` + sha + `","value":"` + scriptValue + `","timeoutMs":30000}`
	if status, raw, err := e.do(t, orch, "POST", "/scripts/s-1", open); err != nil || status != 202 {
		t.Fatalf("got %d %s %v", status, raw, err)
	}
	if raw := poll("/scripts/s-1", `"opening"`); !strings.Contains(raw, `"ready"`) {
		t.Fatalf("got %s\n%s", raw, e.out.String())
	}
	for path, c := range map[string][2]string{
		"/scripts/s-1/calls/1": {`{"call":"program","argv":["git","rev-parse","HEAD"],"timeoutMs":30000,"maxOutput":100}`, sha + "\n"},
		"/scripts/s-1/calls/2": {`{"call":"read","path":"a.txt","maxOutput":100}`, "a\n"},
	} {
		if status, raw, err := e.do(t, orch, "POST", path, string(wire.Head([]byte(c[0])))); err != nil || status != 202 {
			t.Fatalf("got %d %q %v", status, raw, err)
		}
		if raw := poll(path, `"running"`); !strings.Contains(raw, `"settled"`) || !strings.HasSuffix(raw, "}"+c[1]) {
			t.Fatalf("%s: got %q", path, raw)
		}
	}
	if status, raw, err := e.do(t, orch, "DELETE", "/scripts/s-1", ""); err != nil || status != 200 || !strings.Contains(raw, `"ended"`) {
		t.Fatalf("got %d %s %v", status, raw, err)
	}
	// The line comes through a pipe, so it can be later than the answer.
	for range 200 {
		if strings.Contains(e.out.String(), "action=script-ended effect=s-1") {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if log := e.out.String(); !strings.Contains(log, "action=script-ended effect=s-1") || strings.Contains(log, scriptValue) {
		t.Fatalf("log: %s", log)
	}
}

// ADR-0071, ADR-0068: a dispatch and the Hook door's mac check run in the Instance Effector alone.
// The Effector of a Sandbox's Custodian refuses a dispatch start as a defect, and serves no mac
// route.
func TestTheEffectorOfASandboxsCustodianRunsNoDispatchAndNoMac(t *testing.T) {
	p := gittest.NewPod(t, "work")
	e := startCustodianEffector(t, p)
	c := e.client(t, e.orchPriv)
	body := `{"kind":"dispatch","url":[{"text":"https://door.example"}],"workflow":"review","input":{},` +
		`"auth":{"bearer":{"secret":"token"}},"dispatchedBy":{"run":"r","slot":"review","effect":"d1","depth":1,` +
		`"instance":"caller"},"wait":false,"timeoutMs":5000}`
	status, raw, err := e.do(t, c, "POST", "/effects/d1", body)
	must(t, err)
	if status != 400 || !strings.Contains(raw, "runs in the Instance Effector") {
		t.Fatalf("a dispatch: %d %s", status, raw)
	}
	status, raw, err = e.do(t, c, "POST", "/mac",
		`{"secret":"token","alg":"sha256","bytes":"aGk=","signature":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}`)
	must(t, err)
	if status != 404 {
		t.Fatalf("a mac check: %d %s", status, raw)
	}
}
