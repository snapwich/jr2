package spawner

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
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

func fill(root, rel string, parts ...*guestpb.FillPart) *guestpb.FillFile {
	return &guestpb.FillFile{Root: &root, Path: &rel, Parts: parts}
}

func textPart(text string) *guestpb.FillPart {
	return &guestpb.FillPart{Part: &guestpb.FillPart_Text{Text: text}}
}

func secretPart(name string) *guestpb.FillPart {
	return &guestpb.FillPart{Part: &guestpb.FillPart_Secret{Secret: name}}
}

// ADR-0068: the guest agent of a Command pod fills a `{ to, text }` file. It reads each secret from its own file, and
// the caller gives and gets no value. A fill that fails leaves no file, and its words hold no value.
func TestAFillFileWritesTheTextWithTheSecretsOfThePod(t *testing.T) {
	secrets, dir := t.TempDir(), realTemp(t)
	const value = "a-token-value"
	for name, v := range map[string]string{"token": value + "\n", "nul": value + "\x00", "large": strings.Repeat("a", maxSecretFile+1)} {
		if err := os.WriteFile(filepath.Join(secrets, name), []byte(v), 0o400); err != nil {
			t.Fatal(err)
		}
	}
	h := serve(t, Options{SecretsDir: secrets})
	// The mode is 0644, whatever the umask is.
	old := syscall.Umask(0o077)
	m := h.Ask(fill(dir, "config.json", textPart(`{"auth":"`), secretPart("token"), textPart(`"}`), secretPart("token")))
	syscall.Umask(old)
	if m.GetDone() == nil {
		t.Fatalf("got %v", m)
	}
	made := filepath.Join(dir, "config.json")
	if got, err := os.ReadFile(made); err != nil || string(got) != `{"auth":"`+value+`"}`+value {
		t.Fatalf("got %q %v", got, err)
	}
	if st, err := os.Stat(made); err != nil || st.Mode() != 0o644 {
		t.Fatalf("the mode is %v (%v)", st.Mode(), err)
	}
	if m := h.Ask(fill(dir, "empty")); m.GetDone() == nil {
		t.Fatalf("a file with no part: %v", m)
	}

	if err := os.Symlink(t.TempDir(), filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		what, path, code string
		parts            []*guestpb.FillPart
	}{
		{"a name that is there", "config.json", "EEXIST", nil},
		{"a name that is a link", "link", "EEXIST", nil},
		{"a folder that is a link", "link/a", "ELOOP", nil},
		{"a folder that is not there", "none/a", "ENOENT", nil},
		{"a path out of the root", "../a", "EINVAL", nil},
		{"a secret that is not there", "bad", "ENOENT", []*guestpb.FillPart{secretPart("token"), secretPart("nothere")}},
		{"a secret with a NUL", "bad", "EINVAL", []*guestpb.FillPart{secretPart("token"), secretPart("nul")}},
		{"a secret above 1 MiB", "bad", "EINVAL", []*guestpb.FillPart{secretPart("token"), secretPart("large")}},
		{"a name that is not a secret's", "bad", "EINVAL", []*guestpb.FillPart{secretPart("../token")}},
		{"more than 1 MiB of text", "bad", "EINVAL", []*guestpb.FillPart{textPart(strings.Repeat("a", maxFillText)), textPart("a")}},
	} {
		m := h.Ask(fill(dir, c.path, c.parts...))
		frametest.WantError(t, c.what, m, c.code, "")
		if strings.Contains(m.GetError().GetMessage(), value) {
			t.Fatalf("%s: the error holds the value: %v", c.what, m)
		}
		if _, err := os.Lstat(filepath.Join(dir, "bad")); !os.IsNotExist(err) {
			t.Fatalf("%s: a file is left: %v", c.what, err)
		}
	}
	if got, _ := os.ReadFile(made); string(got) != `{"auth":"`+value+`"}`+value {
		t.Fatalf("a refused fill changed the file: %q", got)
	}
}

// ADR-0068: the guest agent of a Sandbox fills no file.
func TestASpawnerWithNoSecretsDirRefusesAFillFile(t *testing.T) {
	dir := realTemp(t)
	m := serve(t, Options{}).Ask(fill(dir, "a", textPart("a")))
	frametest.WantError(t, "no secret folder", m, "EINVAL", "holds no secret file")
	if _, err := os.Lstat(filepath.Join(dir, "a")); !os.IsNotExist(err) {
		t.Fatalf("a file is made: %v", err)
	}
}
