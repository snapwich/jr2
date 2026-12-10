/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

const (
	// errorTextLimit bounds the text of git's error that the cache keeps and
	// sends: the stale line, a state file, `jr2 status`.
	errorTextLimit = 1000
	// outputLimit bounds what the cache reads of one git command's output
	// into memory. The commands whose output can be large stream it.
	outputLimit = 4 << 20
	// waitDelay bounds the wait for an output pipe after a kill, for a
	// grandchild that left the process group.
	waitDelay = 5 * time.Second
)

// gitEnv is the environment of every git that the cache runs: no system or
// global config, so only the Repo's own config and the cache's `-c` values
// apply, no prompt, and a HOME in the pod's scratch folder.
func (s *Server) gitEnv(extra ...string) []string {
	env := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + s.opts.ScratchDir,
		"TMPDIR=" + s.opts.ScratchDir,
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=" + os.DevNull,
		"GIT_TERMINAL_PROMPT=0",
		"GIT_ASKPASS=",
		"SSH_ASKPASS=",
		"LANG=C",
		"LC_ALL=C",
	}
	// A CA bundle given to the pod applies to git-lfs (Go reads
	// SSL_CERT_FILE) and to git, whose libcurl reads GIT_SSL_CAINFO: with
	// one name for both, the two never trust different servers.
	if v := os.Getenv("SSL_CERT_FILE"); v != "" {
		env = append(env, "SSL_CERT_FILE="+v, "GIT_SSL_CAINFO="+v)
	}
	return append(env, extra...)
}

// command is a git process in its own process group, so that a kill at the
// end of its context also kills the ssh or git-remote-https that it started.
func (s *Server) command(ctx context.Context, dir string, env []string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = s.gitEnv(env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = waitDelay
	return cmd
}

// git runs one git command and gives its output, at most outputLimit bytes.
// On a failure the error is git's own words, cut to errorTextLimit.
func (s *Server) git(ctx context.Context, dir string, env []string, args ...string) (string, error) {
	cmd := s.command(ctx, dir, env, args...)
	var out limitedBuffer
	out.limit = outputLimit
	cmd.Stdout, cmd.Stderr = &out, &out
	started := time.Now()
	err := cmd.Run()
	text := strings.TrimSpace(out.String())
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			text = fmt.Sprintf("git %s stopped after %s: %s", args[0], time.Since(started).Round(time.Second), text)
		} else if text == "" {
			text = err.Error()
		}
		return text, errors.New(cut(text))
	}
	return text, nil
}

// cut is the last errorTextLimit bytes of a text on one line: git puts the
// cause at the end.
func cut(text string) string {
	// A remote writes this text, and the cache sends it to a Sandbox's
	// terminal: no control character and no escape goes through.
	text = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r < 0xa0) {
			return ' '
		}
		return r
	}, text)
	text = strings.Join(strings.Fields(text), " ")
	if len(text) > errorTextLimit {
		text = "..." + strings.ToValidUTF8(text[len(text)-errorTextLimit:], "")
	}
	return text
}

// limitedBuffer keeps at most limit bytes and drops the rest, so a command
// that writes without end cannot fill the cache's memory.
type limitedBuffer struct {
	bytes.Buffer
	limit int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := b.limit - b.Len(); room > 0 {
		if len(p) > room {
			_, _ = b.Buffer.Write(p[:room])
		} else {
			_, _ = b.Buffer.Write(p)
		}
	}
	return len(p), nil
}

var _ io.Writer = (*limitedBuffer)(nil)
