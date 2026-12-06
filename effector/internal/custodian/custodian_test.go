package custodian

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// ADR-0058: the Effector of a Sandbox's Custodian makes its key at its first start and reads the
// same key at the next; the Instance Effector makes none.
func TestTheKeyIsMadeOnceAndTheInstanceIsGivenItsKey(t *testing.T) {
	dir := t.TempDir()
	a, err := Kept(dir, true)
	if err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(filepath.Join(dir, KeyFile))
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("the key file: %v %v", st, err)
	}
	b, err := Kept(dir, true)
	if err != nil || !a.Equal(b) {
		t.Fatalf("a second start read another key: %v", err)
	}
	if _, err := Kept(t.TempDir(), false); err == nil || !strings.Contains(err.Error(), "makes none") {
		t.Fatalf("got %v", err)
	}
	// Given by `jr2 up`: a Secret volume's key is a link, which the Instance Effector follows.
	given := t.TempDir()
	if err := os.Symlink(filepath.Join(dir, KeyFile), filepath.Join(given, KeyFile)); err != nil {
		t.Fatal(err)
	}
	if c, err := Kept(given, false); err != nil || !a.Equal(c) {
		t.Fatalf("the given key: %v", err)
	}
	// The container's own volume holds no link: a link there is refused.
	if _, err := Kept(given, true); err == nil {
		t.Fatal("a link was read as the made key")
	}
	bad := t.TempDir()
	if err := os.WriteFile(filepath.Join(bad, KeyFile), []byte("not a key"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Kept(bad, true); err == nil {
		t.Fatal("a file that is not a key was read")
	}
}

func TestTheEnvIsCheckedAndJr2PlacementSelectsTheMode(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	good := map[string]string{"JR2_PLACEMENT": "ws-1", "JR2_ORCHESTRATOR_KEY": RawKey(pub), "JR2_KEY_DIR": "/keys",
		"JR2_GUEST_VALUE": "v-1"}
	get := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	if e, err := EnvOf(get(map[string]string{})); e != nil || err != nil {
		t.Fatalf("no placement: %v %v", e, err)
	}
	e, err := EnvOf(get(good))
	if err != nil || e.Ports != (Ports{8082, 8083, 8444, 7444}) || e.GuestValue != "v-1" {
		t.Fatalf("got %+v %v", e, err)
	}
	for k, v := range map[string]string{"JR2_ORCHESTRATOR_KEY": "short", "JR2_KEY_DIR": "rel", "JR2_GUEST_VALUE": "",
		"JR2_PLACEMENT": "Bad_Name", "JR2_TEST_PORTS": "1,2,3"} {
		m := map[string]string{}
		for a, b := range good {
			m[a] = b
		}
		m[k] = v
		if _, err := EnvOf(get(m)); err == nil {
			t.Fatalf("%s=%q was taken", k, v)
		}
	}
	inst := map[string]string{"JR2_PLACEMENT": "instance", "JR2_ORCHESTRATOR_KEY": RawKey(pub), "JR2_KEY_DIR": "/k"}
	if e, err := EnvOf(get(inst)); err != nil || e.GuestValue != "" {
		t.Fatalf("instance: %+v %v", e, err)
	}
}

// pinnedClient dials as the Orchestrator does: its own certificate, and the server's key pinned.
func pinnedClient(own *tls.Certificate, server ed25519.PublicKey) *http.Client {
	conf := &tls.Config{MinVersion: tls.VersionTLS13, InsecureSkipVerify: true, //nolint:gosec // the key is pinned
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			c, err := x509.ParseCertificate(raw[0])
			if err != nil || !SameKey(c, server) {
				return errors.New("not the Effector's key")
			}
			return nil
		}}
	if own != nil {
		conf.Certificates = []tls.Certificate{*own}
	}
	return &http.Client{Transport: &http.Transport{TLSClientConfig: conf}}
}

// ADR-0058, ADR-0068: the Orchestrator's listener reads a request only from a client that proved
// the Orchestrator's key in the handshake. No certificate and another key end the handshake: the
// handler is never called, and the client reads no status.
func TestTheOrchestratorsListenerServesOnlyTheOrchestratorsKey(t *testing.T) {
	_, effPriv, _ := ed25519.GenerateKey(rand.Reader)
	effCert, err := Certificate(effPriv)
	if err != nil {
		t.Fatal(err)
	}
	orchPub, orchPriv, _ := ed25519.GenerateKey(rand.Reader)
	orchCert, _ := Certificate(orchPriv)
	_, otherPriv, _ := ed25519.GenerateKey(rand.Reader)
	otherCert, _ := Certificate(otherPriv)
	var served atomic.Int32
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		served.Add(1)
		_, _ = io.WriteString(w, "ok")
	}))
	srv.TLS = OrchestratorTLS(effCert, orchPub)
	srv.Config.ErrorLog = nil
	srv.StartTLS()
	defer srv.Close()
	effPub := effPriv.Public().(ed25519.PublicKey)

	resp, err := pinnedClient(&orchCert, effPub).Get(srv.URL + "/effects/x")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 200 || served.Load() != 1 {
		t.Fatalf("the Orchestrator's key: %d", resp.StatusCode)
	}
	for name, c := range map[string]*tls.Certificate{"no key": nil, "another key": &otherCert} {
		if resp, err := pinnedClient(c, effPub).Get(srv.URL + "/effects/x"); err == nil {
			_ = resp.Body.Close()
			t.Fatalf("%s: got a status %d", name, resp.StatusCode)
		}
	}
	if served.Load() != 1 {
		t.Fatalf("a refused client reached the handler %d times", served.Load())
	}
	// The client pins the Effector's key: a server with another key is no Effector.
	if resp, err := pinnedClient(&orchCert, orchPub).Get(srv.URL + "/effects/x"); err == nil {
		_ = resp.Body.Close()
		t.Fatal("a client that pins another key took the answer")
	}
}

func TestKeysAnswersThePublicKeyAndNothingElse(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = ServeKeys(ln, pub) }()
	defer func() { _ = ln.Close() }()
	base := "http://" + ln.Addr().String()
	resp, err := http.Get(base + "/keys")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if string(body) != `{"effector":"`+RawKey(pub)+`"}` {
		t.Fatalf("got %s", body)
	}
	for _, p := range []string{"/", "/keys?x=1", "/healthz", "/effects/a"} {
		resp, err := http.Get(base + p)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != 404 {
			t.Fatalf("%s: %d", p, resp.StatusCode)
		}
	}
	// The private key's forms are what the scrubber matches.
	for _, f := range PrivateForms(priv) {
		if f == "" || strings.Contains(string(body), f) {
			t.Fatal("a private form is empty or was served")
		}
	}
}
