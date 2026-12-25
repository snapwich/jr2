/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bytes"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// signWith is a capability text of any payload, signed with key.
func signWith(t *testing.T, key ed25519.PrivateKey, c Capability) string {
	t.Helper()
	payload, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	sig := ed25519.Sign(key, append([]byte(capabilityContext), payload...))
	return base64.RawURLEncoding.EncodeToString(payload) + "." + base64.RawURLEncoding.EncodeToString(sig)
}

// ADR-0051: the cache serves a Repo only to a request whose capability, signed by the operator's
// key for the cache's own namespace, names that Repo. Each refusal is 403, names the step that
// failed, never holds the capability's text, and reaches no remote.
func TestTheCacheServesOnlyTheReposOfTheCapability(t *testing.T) {
	w := newWorld(t)
	w.route("org/app")
	w.route("org/other")
	path := "/org/app.git/info/refs?service=git-upload-pack"
	u := w.remote.url("org/app")
	app := w.repoOf("org/app").Identity
	other := w.repoOf("org/other").Identity
	stranger := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{9}, ed25519.SeedSize))
	good := Capability{V: 1, Namespace: testNamespace, Pair: "pair-test", Repos: []string{app}}
	changed := func() string {
		// The payload of a capability of another Repo, with the signature of this one's.
		p, _, _ := strings.Cut(testCapability(other), ".")
		_, sig, _ := strings.Cut(testCapability(app), ".")
		return p + "." + sig
	}
	cases := []struct {
		name, capability, want string
	}{
		{"another pair's Repos", testCapability(other), "does not name the Repo " + app},
		{"another namespace", signWith(t, testCapabilityKey, Capability{V: 1, Namespace: "jr2-elsewhere",
			Pair: "pair-test", Repos: []string{app}}), "another namespace"},
		{"a changed payload", changed(), "signature does not verify"},
		{"another key", signWith(t, stranger, good), "signature does not verify"},
		{"another version", signWith(t, testCapabilityKey, Capability{V: 2, Namespace: testNamespace,
			Pair: "pair-test", Repos: []string{app}}), "version 2 is not 1"},
		{"a text that does not read", "not-a-capability", "does not read as a capability"},
		{"a signature that does not read", strings.Split(testCapability(app), ".")[0] + ".!!", "does not read as a capability"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			before := w.remote.total()
			code, body := w.direct("GET", path, map[string]string{HeaderRepo: u, HeaderCapability: c.capability,
				"Git-Protocol": "version=2"}, nil)
			if code != 403 || !strings.Contains(body, "capability: ") || !strings.Contains(body, c.want) {
				t.Fatalf("got %d %q, want 403 with %q", code, body, c.want)
			}
			if strings.Contains(body, c.capability) {
				t.Fatalf("the reason holds the capability's text: %q", body)
			}
			if w.remote.total() != before {
				t.Fatal("a refused request reached the remote")
			}
		})
	}
	t.Run("no header", func(t *testing.T) {
		req, _ := http.NewRequest("GET", w.srv.URL+path, nil)
		req.Header.Set(HeaderRepo, u)
		req.Header.Set("Git-Protocol", "version=2")
		res, err := rawCaller.RoundTrip(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != 403 || !strings.Contains(string(b), "carries no "+HeaderCapability) {
			t.Fatalf("got %d %q", res.StatusCode, b)
		}
	})
	t.Run("the capability of both Repos", func(t *testing.T) {
		commitFile(t, w.remote.repo("org/app"), "a.txt", []byte("a\n"))
		code, body := w.direct("GET", path, map[string]string{HeaderRepo: u,
			HeaderCapability: testCapability(other, app), "Git-Protocol": "version=2"}, nil)
		if code != 200 {
			t.Fatalf("got %d %q", code, body)
		}
	})
}

// ADR-0051: a cache whose config has no capabilityKey serves no request (fail closed).
func TestACacheWithNoCapabilityKeyServesNothing(t *testing.T) {
	w := newWorld(t, func(o *Options) { o.Config.Namespace = testNamespace })
	w.route("org/app")
	code, body := w.direct("GET", "/org/app.git/info/refs?service=git-upload-pack", map[string]string{
		HeaderRepo: w.remote.url("org/app"), "Git-Protocol": "version=2"}, nil)
	if code != 403 || !strings.Contains(body, "no capabilityKey") {
		t.Fatalf("got %d %q", code, body)
	}
	if w.remote.total() != 0 {
		t.Fatal("the request reached the remote")
	}
}

// The text of a capability: its identities sorted, each one time, and the payload's fields in
// their fixed order; the operator's signature verifies with the public half.
func TestSignCapability(t *testing.T) {
	text, err := SignCapability(testCapabilityKey, "jr2-demo", "p1", []string{"github.com/b/x", "github.com/a/y", "github.com/b/x"})
	if err != nil {
		t.Fatal(err)
	}
	p64, s64, _ := strings.Cut(text, ".")
	payload, _ := base64.RawURLEncoding.DecodeString(p64)
	sig, _ := base64.RawURLEncoding.DecodeString(s64)
	if string(payload) != `{"v":1,"namespace":"jr2-demo","pair":"p1","repos":["github.com/a/y","github.com/b/x"]}` {
		t.Fatalf("payload %s", payload)
	}
	if !ed25519.Verify(testCapabilityKey.Public().(ed25519.PublicKey), append([]byte("jr2-cache-capability-v1\n"), payload...), sig) {
		t.Fatal("the signature does not verify")
	}
	if strings.ContainsAny(text, "=+/") {
		t.Fatalf("not base64url with no padding: %s", text)
	}
	if _, err := SignCapability(testCapabilityKey, "jr2-demo", "p1", nil); err == nil {
		t.Fatal("a capability of no Repo is signed")
	}
}

// The operator never signs a capability that the cache and the Custodian refuse to read: a text
// longer than maxCapability, or more identities than maxCapabilityRepos, is an error that names
// the bound, so the Workspace is refused at compose and its Custodian never fails late.
func TestSignCapabilityRefusesWhatTheReadersRefuse(t *testing.T) {
	long := make([]string, 0, 32)
	for i := range 32 {
		repo, err := ParseRepo(fmt.Sprintf("https://github.com/acme/%02d-%s", i, strings.Repeat("a", 300)))
		if err != nil {
			t.Fatal(err)
		}
		long = append(long, repo.Identity)
	}
	if text, err := SignCapability(testCapabilityKey, "jr2-demo", "p1", long); err == nil {
		t.Fatalf("a capability of %d bytes is signed, above the bound of %d", len(text), maxCapability)
	} else if !errors.Is(err, ErrCapabilityTooLarge) {
		t.Fatalf("the error is not ErrCapabilityTooLarge: %v", err)
	}
	many := make([]string, 0, maxCapabilityRepos+1)
	for i := range maxCapabilityRepos + 1 {
		many = append(many, fmt.Sprintf("g.io/a/%d", i))
	}
	if _, err := SignCapability(testCapabilityKey, "jr2-demo", "p1", many); !errors.Is(err, ErrCapabilityTooLarge) {
		t.Fatalf("a capability of %d Repos: %v", len(many), err)
	}
}

// The config's capabilityKey is the base64 of 32 bytes, and it needs the namespace.
func TestTheConfigReadsTheCapabilityKey(t *testing.T) {
	pub := base64.StdEncoding.EncodeToString(testCapabilityKey.Public().(ed25519.PublicKey))
	for body, ok := range map[string]bool{
		`{"credentials":[],"clusterCidrs":["10.0.0.0/8"],"capabilityKey":"` + pub + `","namespace":"jr2-demo"}`: true,
		`{"credentials":[],"clusterCidrs":["10.0.0.0/8"]}`:                                                      true,
		`{"credentials":[],"clusterCidrs":["10.0.0.0/8"],"capabilityKey":"` + pub + `"}`:                        false,
		`{"credentials":[],"clusterCidrs":["10.0.0.0/8"],"capabilityKey":"AAAA","namespace":"jr2-demo"}`:        false,
	} {
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadConfig(path); (err == nil) != ok {
			t.Errorf("%s: %v", body, err)
		}
	}
}

// The operator reads its signing key from the PEM file of a PKCS #8 Ed25519 private key.
func TestReadCapabilityKey(t *testing.T) {
	der, err := x509.MarshalPKCS8PrivateKey(testCapabilityKey)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "private.pem")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	key, err := ReadCapabilityKey(path)
	if err != nil || !key.Equal(testCapabilityKey) {
		t.Fatalf("%v", err)
	}
	if err := os.WriteFile(path, []byte("not a key"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadCapabilityKey(path); err == nil {
		t.Fatal("a file with no key reads")
	}
}
