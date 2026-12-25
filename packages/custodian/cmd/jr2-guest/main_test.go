package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/guest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/guestwire"
	"github.com/snapwich/jr2/packages/custodian/internal/identity"
	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
)

const value = "a-guest-value-0123456789"

func envOf(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

// ADR-0068: the guest agent of a Sandbox (both pairs set) reads no secret file on the Effector's
// connection; the guest agent of a Command pod (the Effector pair alone) reads the pod's.
func TestOnlyACommandPodsGuestAgentReadsSecretFiles(t *testing.T) {
	key := base64.StdEncoding.EncodeToString(make([]byte, ed25519.PublicKeySize))
	sandbox, err := guest.ConfigFromEnv(envOf(map[string]string{
		guest.EnvHarness: "harness:7443", guest.EnvKey: key, guest.EnvHarnessValue: "harness-" + value,
		guest.EnvEffector: "effector:7444", guest.EnvEffectorKey: key, guest.EnvEffectorValue: value}))
	if err != nil {
		t.Fatal(err)
	}
	if got := effectorOptions(sandbox, spawner.Options{}).SecretsDir; got != "" {
		t.Fatalf("a Sandbox's guest agent reads secret files from %q", got)
	}
	pod, err := guest.ConfigFromEnv(envOf(map[string]string{
		guest.EnvEffector: "effector:7444", guest.EnvEffectorKey: key, guest.EnvEffectorValue: value}))
	if err != nil {
		t.Fatal(err)
	}
	if got := effectorOptions(pod, spawner.Options{}).SecretsDir; got != guest.SecretsDir {
		t.Fatalf("a Command pod's guest agent reads secret files from %q", got)
	}
	// Only the Harness's spawns can be a guest harness's own process, which the guard spares
	// (ADR-0061): on the Effector's connection a spawn with `guestHarness` is refused.
	spared := guest.NewSpared()
	if effectorOptions(sandbox, spawner.Options{GuestHarness: spared.Mark}).GuestHarness != nil {
		t.Fatal("the Effector's connection can mark a process that the guard spares")
	}
	// One key of a pair alone is a config error, never a guest agent with less.
	if _, err := guest.ConfigFromEnv(envOf(map[string]string{
		guest.EnvHarness: "harness:7443", guest.EnvKey: key, guest.EnvHarnessValue: "harness-" + value,
		guest.EnvEffector: "effector:7444", guest.EnvEffectorValue: value})); err == nil {
		t.Fatal("an Effector address with no key was taken")
	}
}

// ADR-0068: end to end, a Sandbox's guest agent with both pairs set refuses a spawn on the
// Effector's connection that names a `secret_env`.
func TestTheSandboxsGuestAgentRefusesASecretEnvOnTheEffectorsConnection(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := identity.Certificate(priv)
	if err != nil {
		t.Fatal(err)
	}
	l := guestwire.NewListener(identity.GuestTLS(cert), nil)
	if err := l.Expect(value); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = l.Serve(ln) }()
	t.Cleanup(func() { _ = ln.Close(); l.Close() })
	raw := base64.StdEncoding.EncodeToString(pub)
	cfg, err := guest.ConfigFromEnv(envOf(map[string]string{
		guest.EnvHarness: "127.0.0.1:1", guest.EnvKey: raw, guest.EnvHarnessValue: "harness-" + value,
		guest.EnvEffector: ln.Addr().String(), guest.EnvEffectorKey: raw, guest.EnvEffectorValue: value}))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { guest.RunEffector(ctx, cfg, effectorOptions(cfg, spawner.Options{}), io.Discard); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	wait, stop := context.WithTimeout(context.Background(), 10*time.Second)
	defer stop()
	conn, err := l.Peer(wait, value)
	if err != nil {
		t.Fatal(err)
	}
	_, err = conn.Start(wait, guestwire.Spawn{Argv: []string{"/bin/true"}, Cwd: "/",
		Env:       map[string]string{"PATH": "/usr/bin:/bin"},
		SecretEnv: map[string]*guestpb.SecretRef{"TOKEN": {Give: &guestpb.SecretRef_ValueOf{ValueOf: "token"}}}},
		func(guestpb.OutputStream, []byte) {})
	if err == nil || !strings.Contains(err.Error(), "holds no secret file") {
		t.Fatalf("got %v", err)
	}
}
