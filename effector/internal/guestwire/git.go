package guestwire

import (
	"context"
	"io"
	"path"
	"strings"
)

// WorkRoot is the work root of a Sandbox: the folder of its Worktrees and of their git dirs
// (ADR-0004, ADR-0051). A start names each one relative to it.
const WorkRoot = "/work"

// defaultPath is the PATH of a git that the Effector spawns when the pod's start env names none.
const defaultPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

// clean are the `-c` keys of each git that the Effector spawns in a Sandbox: no hook, no fsmonitor,
// no command of the Agent's config that a read would run, no auxiliary file that git trusts, and
// any owner of the repository (the cut's CLEAN, packages/harness/src/cut.ts). This keeps the
// Agent's config from making a read of the Effector's slow or strange; what the git answers is
// still the Sandbox's word, and the Effector checks it.
var clean = []string{
	"-c", "core.hooksPath=/dev/null",
	"-c", "core.fsmonitor=false",
	"-c", "core.alternateRefsCommand=true",
	"-c", "core.commitGraph=false",
	"-c", "core.multiPackIndex=false",
	"-c", "pack.useBitmaps=false",
	"-c", "gc.auto=0",
	"-c", "maintenance.auto=false",
	"-c", "safe.directory=*",
}

// Git is one git of the Sandbox, against its git dir (absolute, beneath WorkRoot), with a cleared
// environment: the PATH of the pod's start env, and nothing of a user's or a system's config.
type Git struct {
	GitDir string
	Args   []string
	Stdin  []byte
	// Stdout takes at most MaxStdout bytes of the output.
	Stdout    io.Writer
	MaxStdout int64
}

// In is the absolute path in the Sandbox of a path that a start names relative to the work root
// (root; "" is WorkRoot). The wire checked that rel is relative and has no `..`.
func In(root, rel string) string {
	if root == "" {
		root = WorkRoot
	}
	return path.Join(root, rel)
}

// RunGit runs g in the guest agent's pod.
func (c *Conn) RunGit(ctx context.Context, g Git) (Exit, error) {
	pathEnv := defaultPath
	if env, err := c.Env(ctx); err == nil {
		if p := env["PATH"]; p != "" && len(p) <= 4096 && !strings.ContainsRune(p, 0) {
			pathEnv = p
		}
	}
	argv := append([]string{"git", "--git-dir=" + g.GitDir}, clean...)
	argv = append(argv, g.Args...)
	return c.Run(ctx, Spawn{
		Argv: argv,
		Env: map[string]string{
			"PATH": pathEnv, "HOME": "/nonexistent", "LC_ALL": "C",
			"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
			"GIT_TERMINAL_PROMPT": "0", "GIT_NO_REPLACE_OBJECTS": "1", "GIT_OPTIONAL_LOCKS": "0",
		},
		Cwd:       "/",
		Stdin:     g.Stdin,
		Stdout:    g.Stdout,
		MaxStdout: g.MaxStdout,
	})
}

// LastLine is the last line of a git's stderr, as words fit for an outcome.
func LastLine(stderr string) string {
	lines := strings.Split(strings.TrimSpace(stderr), "\n")
	return Words(strings.TrimSpace(lines[len(lines)-1]), 300)
}
