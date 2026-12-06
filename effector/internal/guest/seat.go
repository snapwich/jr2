package guest

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/snapwich/jr2/effector/internal/spawner"
)

// The files of `/opt/jr2` that the seat names (ADR-0037). The init container copies them from the
// guest image; the volume is read-only in each container that mounts it.
const (
	// OptBin is the folder of jr2's programs: the guest agent, jr2-probe, git-lfs and rg.
	OptBin = "/opt/jr2/bin"
	// OptGitConfig is jr2's default git identity, which includes the image's /etc/gitconfig after
	// its own lines, so the image's values win key by key.
	OptGitConfig = "/opt/jr2/etc/gitconfig"
)

// imageGitConfig is the one system file that jr2's file includes: git's default where git was
// built with prefix /usr.
const imageGitConfig = "/etc/gitconfig"

// prefixUsrExecPaths are where a git built with prefix /usr keeps its programs (Debian, Alpine and
// others). Such a git reads /etc/gitconfig as its system file.
var prefixUsrExecPaths = []string{"/usr/lib/git-core", "/usr/libexec/git-core"}

// GitRun runs the image's git with args, and gives its stdout and exit code. ok is false when no
// git ran: there is none on PATH, or it did not end in time.
type GitRun func(args ...string) (stdout string, code int, ok bool)

// SeatOf is the seat of the programs that the guest agent starts for the Harness (ADR-0037):
// /opt/jr2/bin last on PATH, and GIT_CONFIG_SYSTEM at jr2's file, except where the ADR says that
// the guest agent sets nothing:
//
//   - the image sets GIT_CONFIG_SYSTEM or GIT_CONFIG_NOSYSTEM, to any value, even empty: it chose
//     about git's system level itself;
//   - jr2's file is not there (configThere): git reads a missing system file as empty, which would
//     drop the image's /etc/gitconfig;
//   - the image's git reads another system file than /etc/gitconfig, or the guest agent cannot tell
//     which one (no git, a git that does not answer). git 2.42 and later name the file (`git var
//     GIT_CONFIG_SYSTEM`); for an older git only an exec path of prefix /usr passes.
//
// env is the image's env: the guest agent's own start env, as the kubelet gave it.
func SeatOf(env map[string]string, configThere func(string) bool, git GitRun) spawner.Seat {
	seat := spawner.Seat{Bin: OptBin}
	if _, ok := env["GIT_CONFIG_SYSTEM"]; ok {
		return seat
	}
	if _, ok := env["GIT_CONFIG_NOSYSTEM"]; ok {
		return seat
	}
	if !configThere(OptGitConfig) {
		return seat
	}
	if systemFile(git) == imageGitConfig {
		seat.GitConfigSystem = OptGitConfig
	}
	return seat
}

// systemFile is the system file that the image's git reads, or "" when it cannot be told.
func systemFile(git GitRun) string {
	out, code, ok := git("var", "GIT_CONFIG_SYSTEM")
	if !ok {
		return ""
	}
	if code == 0 {
		return strings.TrimSpace(out)
	}
	out, code, ok = git("--exec-path")
	if ok && code == 0 {
		for _, p := range prefixUsrExecPaths {
			if strings.TrimSpace(out) == p {
				return imageGitConfig
			}
		}
	}
	return ""
}

// RegularFile says whether path is a regular file, through links: jr2's gitconfig as the init
// container wrote it.
func RegularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

// gitTimeout bounds each run of the image's git at the start.
const gitTimeout = 10 * time.Second

// maxGitOut bounds what the guest agent keeps of git's stdout: a path, or an exec path.
const maxGitOut = 4096

// ImageGit is the GitRun of the image's git: the first `git` on the image's PATH (an absolute
// entry only), run with the image's env, in /, with no stdin and stderr. The guest agent runs it
// at its start, before it dials, so no Workspace code has run in this container yet; a folder of
// an emptyDir on PATH can still hold a program from an earlier life of the container, and what that
// program answers decides only whether git gets jr2's identity.
func ImageGit(env map[string]string) GitRun {
	list := make([]string, 0, len(env))
	for k, v := range env {
		if strings.HasPrefix(k, "JR2_GUEST_") {
			continue
		}
		list = append(list, k+"="+v)
	}
	return func(args ...string) (string, int, bool) {
		path := findGit(env["PATH"])
		if path == "" {
			return "", 0, false
		}
		ctx, cancel := context.WithTimeout(context.Background(), gitTimeout)
		defer cancel()
		var out bytes.Buffer
		cmd := exec.CommandContext(ctx, path, args...)
		cmd.Env, cmd.Dir, cmd.Stdout = list, "/", &limited{buf: &out, left: maxGitOut}
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		// The whole group ends at the timeout, so a git that started a child does not hold the start.
		cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
		cmd.WaitDelay = time.Second
		err := cmd.Run()
		if ctx.Err() != nil {
			return "", 0, false
		}
		if err != nil {
			if exit, ok := err.(*exec.ExitError); ok {
				return out.String(), exit.ExitCode(), true
			}
			return "", 0, false
		}
		return out.String(), 0, true
	}
}

// findGit is the first executable `git` in an absolute entry of path, or "".
func findGit(path string) string {
	for _, dir := range filepath.SplitList(path) {
		if !filepath.IsAbs(dir) {
			continue
		}
		candidate := filepath.Join(dir, "git")
		info, err := os.Stat(candidate)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		if syscall.Access(candidate, 1) == nil { // X_OK
			return candidate
		}
	}
	return ""
}

// limited keeps the first left bytes and drops the rest, so a git that writes without end costs
// nothing but its time.
type limited struct {
	buf  *bytes.Buffer
	left int
}

func (l *limited) Write(p []byte) (int, error) {
	if l.left > 0 {
		n := min(len(p), l.left)
		l.buf.Write(p[:n])
		l.left -= n
	}
	return len(p), nil
}
