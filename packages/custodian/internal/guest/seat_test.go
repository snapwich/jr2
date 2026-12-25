package guest

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
)

// fakeGit answers `git var GIT_CONFIG_SYSTEM` and `git --exec-path` as a git of one build would.
type fakeGit struct {
	varOut           string
	varCode          int
	execOut          string
	execCode         int
	noGit            bool
	calledWithAnyArg bool
}

func (g *fakeGit) run(args ...string) (string, int, bool) {
	g.calledWithAnyArg = true
	if g.noGit {
		return "", 0, false
	}
	if len(args) == 2 && args[0] == "var" && args[1] == "GIT_CONFIG_SYSTEM" {
		return g.varOut, g.varCode, true
	}
	if len(args) == 1 && args[0] == "--exec-path" {
		return g.execOut, g.execCode, true
	}
	return "", 129, true
}

func there(string) bool    { return true }
func notThere(string) bool { return false }

// ADR-0037, each case: the guest agent appends /opt/jr2/bin in every case, and sets
// GIT_CONFIG_SYSTEM to jr2's file only when the image chose nothing about git's system level,
// jr2's file is there, and the image's git reads /etc/gitconfig.
func TestTheSeatOfEachCaseOfADR0037(t *testing.T) {
	newGit := &fakeGit{varOut: "/etc/gitconfig\n"}
	cases := []struct {
		name  string
		env   map[string]string
		there func(string) bool
		git   *fakeGit
		want  string
	}{
		{"a git 2.42 or later that reads /etc/gitconfig", map[string]string{}, there, newGit, OptGitConfig},
		{"the image sets GIT_CONFIG_SYSTEM", map[string]string{"GIT_CONFIG_SYSTEM": "/etc/gitconfig"}, there,
			&fakeGit{varOut: "/etc/gitconfig\n"}, ""},
		{"the image sets GIT_CONFIG_SYSTEM empty", map[string]string{"GIT_CONFIG_SYSTEM": ""}, there,
			&fakeGit{varOut: "/etc/gitconfig\n"}, ""},
		{"the image sets GIT_CONFIG_NOSYSTEM", map[string]string{"GIT_CONFIG_NOSYSTEM": "0"}, there,
			&fakeGit{varOut: "/etc/gitconfig\n"}, ""},
		{"jr2's file is not there", map[string]string{}, notThere, &fakeGit{varOut: "/etc/gitconfig\n"}, ""},
		{"a git of another prefix", map[string]string{}, there, &fakeGit{varOut: "/usr/local/etc/gitconfig\n"}, ""},
		{"a git that names no file", map[string]string{}, there, &fakeGit{varOut: "\n"}, ""},
		{"an older git of prefix /usr (lib)", map[string]string{}, there,
			&fakeGit{varCode: 1, execOut: "/usr/lib/git-core\n"}, OptGitConfig},
		{"an older git of prefix /usr (libexec)", map[string]string{}, there,
			&fakeGit{varCode: 1, execOut: "/usr/libexec/git-core\n"}, OptGitConfig},
		{"an older git of another prefix", map[string]string{}, there,
			&fakeGit{varCode: 1, execOut: "/usr/local/libexec/git-core\n"}, ""},
		{"an older git whose exec path fails", map[string]string{}, there,
			&fakeGit{varCode: 1, execOut: "/usr/lib/git-core\n", execCode: 1}, ""},
		{"no git on PATH", map[string]string{}, there, &fakeGit{noGit: true}, ""},
	}
	for _, c := range cases {
		got := SeatOf(c.env, c.there, c.git.run)
		want := spawner.Seat{Bin: OptBin, GitConfigSystem: c.want}
		if got != want {
			t.Errorf("%s: got %+v, want %+v", c.name, got, want)
		}
	}
	// The image's own choice is read first: its git is not asked at all.
	g := &fakeGit{varOut: "/etc/gitconfig\n"}
	SeatOf(map[string]string{"GIT_CONFIG_NOSYSTEM": "1"}, there, g.run)
	if g.calledWithAnyArg {
		t.Fatal("the image's git ran although the image chose about git's system level")
	}
}

// ImageGit runs the first git on the image's PATH, in /, with the image's env less the guest
// agent's own config, and tells a git that is not there from one that failed.
func TestImageGitRunsTheImagesGit(t *testing.T) {
	dir := t.TempDir()
	script := "#!/bin/sh\n" +
		"if [ \"$1\" = var ]; then echo \"/etc/gitconfig $(pwd) ${JR2_GUEST_VALUE:-none} ${MARK}\"; exit 0; fi\n" +
		"exit 3\n"
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"PATH": ".:" + dir, "MARK": "image", "JR2_GUEST_VALUE": "secret-ish"}
	out, code, ok := ImageGit(env)("var", "GIT_CONFIG_SYSTEM")
	if !ok || code != 0 || out != "/etc/gitconfig / none image\n" {
		t.Fatalf("got %q %d %v", out, code, ok)
	}
	if _, code, ok := ImageGit(env)("--exec-path"); !ok || code != 3 {
		t.Fatalf("a failed git: code %d ok %v", code, ok)
	}
	if _, _, ok := ImageGit(map[string]string{"PATH": t.TempDir()})("--version"); ok {
		t.Fatal("no git on PATH, and ok")
	}
	// A git on a relative entry of PATH is never run: the current folder is not the image's.
	rel := t.TempDir()
	if err := os.WriteFile(filepath.Join(rel, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Chdir(rel)
	if _, _, ok := ImageGit(map[string]string{"PATH": "."})("var", "GIT_CONFIG_SYSTEM"); ok {
		t.Fatal("a git on a relative PATH entry ran")
	}
}

// RegularFile is true for a file, also through a link, and false for a folder or nothing.
func TestRegularFile(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "gitconfig")
	if err := os.WriteFile(file, []byte("[user]\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(file, link); err != nil {
		t.Fatal(err)
	}
	if !RegularFile(file) || !RegularFile(link) || RegularFile(dir) || RegularFile(filepath.Join(dir, "none")) {
		t.Fatal("RegularFile is wrong")
	}
}

// ADR-0037: the guest image's etc/gitconfig holds `[user] name = jr2 Agent`, `email =
// agent@jr2.invalid`, then `[include] path = /etc/gitconfig`, in that order, so the image's system
// file is read after jr2's lines and its values win key by key.
func TestTheShippedGitconfigIsTheADRs(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "deploy", "guest", "gitconfig"))
	if err != nil {
		t.Fatal(err)
	}
	var lines []string
	for l := range strings.SplitSeq(string(raw), "\n") {
		l = strings.TrimSpace(l)
		if l != "" && !strings.HasPrefix(l, "#") {
			lines = append(lines, l)
		}
	}
	want := []string{"[user]", "name = jr2 Agent", "email = agent@jr2.invalid", "[include]", "path = /etc/gitconfig"}
	if strings.Join(lines, "|") != strings.Join(want, "|") {
		t.Fatalf("the shipped gitconfig is %q, want %q", lines, want)
	}
}
