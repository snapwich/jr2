package spawner

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

func valueOf(secret string) *guestpb.SecretRef {
	return &guestpb.SecretRef{Give: &guestpb.SecretRef_ValueOf{ValueOf: secret}}
}

func withSecrets(refs map[string]*guestpb.SecretRef) *guestpb.Spawn {
	s := frametest.Spawn("env")
	s.SecretEnv = refs
	return s
}

// ADR-0068: the guest agent of a Command pod reads each secret's value from its file, with one
// trailing newline off, or gives the file's path: the caller sends only the names.
func TestASpawnsSecretEnvIsReadFromThePodsSecretFiles(t *testing.T) {
	dir := t.TempDir()
	for name, value := range map[string]string{
		"token": "a-token-value\r\n", "kube": "kube-config\n\n", "nul": "a\x00b", "large": strings.Repeat("a", maxSecretFile+1),
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0o400); err != nil {
			t.Fatal(err)
		}
	}
	h := serve(t, Options{SecretsDir: dir})
	r := h.Run(withSecrets(map[string]*guestpb.SecretRef{"TOKEN": valueOf("token"), "KUBE": valueOf("kube"),
		"KUBE_FILE": {Give: &guestpb.SecretRef_PathOf{PathOf: "kube"}}}))
	if !r.Good() {
		t.Fatalf("got %+v", r)
	}
	for _, want := range []string{"TOKEN=a-token-value\n", "KUBE=kube-config\n\n", "KUBE_FILE=" + filepath.Join(dir, "kube") + "\n"} {
		if !strings.Contains(r.Stdout, want) {
			t.Fatalf("%q is not in the env %q", want, r.Stdout)
		}
	}
	for _, c := range []struct {
		what, name, secret, code string
	}{
		{"a secret that is not in the pod", "A", "nothere", "ENOENT"},
		{"a name that is not a secret's", "A", "../token", "EINVAL"},
		{"a name with a dot first", "A", "..data", "EINVAL"},
		{"a name that env sets too", "PATH", "token", "EINVAL"},
		{"a value with a NUL", "A", "nul", "EINVAL"},
		{"a value above 1 MiB", "A", "large", "EINVAL"},
	} {
		m := h.Ask(withSecrets(map[string]*guestpb.SecretRef{c.name: valueOf(c.secret)}))
		frametest.WantError(t, c.what, m, c.code, "")
	}
}

// ADR-0068: a spawner with no secret folder (a Sandbox's guest agent) refuses a
// spawn that names a secret.
func TestASpawnerWithNoSecretsDirRefusesSecretEnv(t *testing.T) {
	m := serve(t, Options{}).Ask(withSecrets(map[string]*guestpb.SecretRef{"TOKEN": valueOf("token")}))
	frametest.WantError(t, "no secret folder", m, "EINVAL", "holds no secret file")
}
