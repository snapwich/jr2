/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
)

// testCapabilityKey is the operator's signing key of the tests.
var testCapabilityKey = ed25519.NewKeyFromSeed(bytes.Repeat([]byte{3}, ed25519.SeedSize))

// payloadOf reads the payload of a capability and checks its signature with the test key.
func payloadOf(t *testing.T, text string) map[string]any {
	t.Helper()
	p64, s64, ok := strings.Cut(text, ".")
	payload, err1 := base64.RawURLEncoding.DecodeString(p64)
	sig, err2 := base64.RawURLEncoding.DecodeString(s64)
	if !ok || err1 != nil || err2 != nil {
		t.Fatalf("%q is not a capability", text)
	}
	if !ed25519.Verify(testCapabilityKey.Public().(ed25519.PublicKey), append([]byte("jr2-cache-capability-v1\n"), payload...), sig) {
		t.Fatal("the signature does not verify")
	}
	var out map[string]any
	if err := json.Unmarshal(payload, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// ADR-0051: the operator signs the pair's capability for the identities of the Workspace's bound
// and per-run Repos, with the Instance's namespace and the pair's name, and writes it into `proxy`'s
// file and the Effector's file of the pair's ConfigMap alone. A Workspace with no Repo gets none.
func TestThePairsCapabilityNamesItsRepos(t *testing.T) {
	in := input(t)
	pf := contractPair
	pf.Repos = append(pf.Repos, RepoEntry{Slot: "docs", URL: "git@github.com:acme/Handbook.git", Identity: "github.com/acme/Handbook"})
	text, err := CacheCapability(in, pf, testCapabilityKey)
	if err != nil {
		t.Fatal(err)
	}
	got := payloadOf(t, text)
	want := map[string]any{"v": float64(1), "namespace": "jr2-demo", "pair": in.Pair,
		"repos": []any{"github.com/acme/Handbook", "github.com/acme/app", "github.com/acme/lib"}}
	if b1, b2 := mustJSON(t, got), mustJSON(t, want); b1 != b2 {
		t.Fatalf("payload %s, want %s", b1, b2)
	}
	pf.Capability = text
	cm, err := ProxyConfig(in, pf)
	if err != nil {
		t.Fatal(err)
	}
	var p ProxyFile
	var e EffectorFile
	if err := json.Unmarshal([]byte(cm.Data[ProxyConfigKey]), &p); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(cm.Data[EffectorConfigKey]), &e); err != nil {
		t.Fatal(err)
	}
	if p.CacheCapability != text || e.CacheCapability != text {
		t.Fatalf("proxy's file %q, the Effector's %q", p.CacheCapability, e.CacheCapability)
	}
	if strings.Contains(cm.Data[ReposKey], text) {
		t.Fatal("repos.json holds the capability")
	}

	// No Repo: no capability, also with a key.
	if text, err := CacheCapability(in, PairFacts{Address: "10.96.4.17"}, testCapabilityKey); err != nil || text != "" {
		t.Fatalf("a pair with no cache got %q %v", text, err)
	}
	// A Repo and no key: the operator names the Secret that it lacks.
	if _, err := CacheCapability(in, contractPair, nil); err == nil || !strings.Contains(err.Error(), "jr2-capability-key") {
		t.Fatalf("no key: %v", err)
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
