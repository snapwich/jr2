package gitclean

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/gittest"
)

func newRepo(t *testing.T, p *gittest.Pod) *Repo {
	t.Helper()
	r, err := New(context.Background(), Options{Scratch: filepath.Join(p.Root, "scratch"), Protocols: "file"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(r.Close)
	return r
}

func TestTheCleanRepositoryTakesNoConfigFromTheEnvironment(t *testing.T) {
	p := gittest.NewPod(t, "work")
	t.Setenv("GIT_CONFIG_PARAMETERS", "'core.hooksPath'='/planted'")
	t.Setenv("GIT_DIR", p.GitDir)
	r := newRepo(t, p)
	got, err := r.Line(context.Background(), "config", "--get", "core.hooksPath")
	if err != nil || !strings.HasPrefix(got, r.Work) {
		t.Fatalf("core.hooksPath = %q, %v", got, err)
	}
	for _, kv := range r.Env() {
		if strings.HasPrefix(kv, "GIT_CONFIG_PARAMETERS=") || strings.HasPrefix(kv, "GIT_DIR=") {
			t.Fatalf("the clean env carries %s", kv)
		}
	}
}

// Hardening: jr2's own programs run by absolute path from Path, never by the PATH the Effector's
// image set. A PATH whose first directory holds a fake git, ssh-keygen and gpg runs none of them.
func TestJr2sProgramsRunFromPathNeverFromTheInheritedPATH(t *testing.T) {
	fake := t.TempDir()
	marker := filepath.Join(t.TempDir(), "ran")
	for _, name := range []string{"git", "ssh-keygen", "gpg"} {
		script := "#!/bin/sh\necho " + name + " >> '" + marker + "'\nexit 0\n"
		if err := os.WriteFile(filepath.Join(fake, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", fake+":"+os.Getenv("PATH"))

	for _, name := range []string{"git", "ssh-keygen", "gpg"} {
		path, err := Look(name)
		if err != nil {
			t.Skipf("%s is not in %s on this host: %v", name, Path, err)
		}
		if !filepath.IsAbs(path) || strings.HasPrefix(path, fake) {
			t.Fatalf("Look(%q) = %q, not a program of Path", name, path)
		}
	}
	r, err := New(context.Background(), Options{Scratch: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	if _, err := r.Line(context.Background(), "rev-parse", "--is-bare-repository"); err != nil {
		t.Fatal(err)
	}
	_, _ = Exec(context.Background(), r, nil, "ssh-keygen", "-l", "-f", "/dev/null")
	_, _ = Exec(context.Background(), r, nil, "gpg", "--version")
	if raw, err := os.ReadFile(marker); err == nil {
		t.Fatalf("a program from the inherited PATH ran: %q", raw)
	}
}

func TestIsShaTakesASha1OrASha256ObjectID(t *testing.T) {
	for s, want := range map[string]bool{
		strings.Repeat("a", 40): true, strings.Repeat("a", 64): true, strings.Repeat("a", 39): false,
		strings.Repeat("a", 50): false, strings.Repeat("a", 65): false, strings.Repeat("A", 40): false, "": false,
	} {
		if IsSha(s) != want {
			t.Fatalf("IsSha(%q) = %v", s, !want)
		}
	}
}

// What a git call answers is bounded: the objects of a push are the Sandbox's, and one commit or
// blob can inflate far past its packed size. A call whose stdout passes MaxOutput fails, holds no
// more than the bound, and its stderr keeps its last bytes.
func TestAGitCallsOutputIsBounded(t *testing.T) {
	ctx := context.Background()
	r, err := New(ctx, Options{Scratch: t.TempDir(), MaxOutput: 1024})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	blob, err := r.Git(ctx, strings.NewReader(strings.Repeat("z", 4096)), "hash-object", "-w", "--stdin")
	if err != nil {
		t.Fatal(err)
	}
	out, err := r.Git(ctx, nil, "cat-file", "blob", strings.TrimSpace(string(blob)))
	if !errors.Is(err, ErrTooLarge) || len(out) > 1024 {
		t.Fatalf("got %d bytes, %v", len(out), err)
	}
	small, err := r.Git(ctx, strings.NewReader("small\n"), "hash-object", "-w", "--stdin")
	if err != nil {
		t.Fatal(err)
	}
	if out, err := r.Git(ctx, nil, "cat-file", "blob", strings.TrimSpace(string(small))); err != nil || string(out) != "small\n" {
		t.Fatalf("got %q, %v", out, err)
	}
}
