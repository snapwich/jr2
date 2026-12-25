package main

import (
	"crypto/ed25519"
	"strings"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/secrets"
)

// The scrubber of a Custodian's Effector holds the pair's capability at the Instance's Repo cache
// beside each secret and its own private key: a reason or a log line that carries the capability
// shows `[secret:cache-capability]` (ADR-0051, ADR-0068).
func TestTheScrubberOfACustodianHoldsTheCacheCapability(t *testing.T) {
	_, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	capability := "eyJ2IjoxLCJwYWlyIjoid3MtMSJ9.c2lnbmF0dXJlLW9mLXRoZS1vcGVyYXRvcg"
	s := scrubberOf(map[string]string{"API_TOKEN": "api-token-value"}, map[string]string{"git:push/token": "git-token-value"},
		&secrets.Config{CacheCapability: capability}, priv)
	got := s.String("fetch failed: X-Jr2-Capability: " + capability + "; api-token-value git-token-value")
	if strings.Contains(got, capability) || !strings.Contains(got, "[secret:"+cacheCapabilityName+"]") {
		t.Fatalf("the capability is not scrubbed: %q", got)
	}
	if !strings.Contains(got, "[secret:API_TOKEN]") || !strings.Contains(got, "[secret:git:push/token]") {
		t.Fatalf("a secret is not scrubbed: %q", got)
	}
	// A Custodian with no Repo cache has no capability, and its scrubber is as before.
	if got := scrubberOf(nil, nil, &secrets.Config{}, priv).String("plain text"); got != "plain text" {
		t.Fatalf("got %q", got)
	}
}
