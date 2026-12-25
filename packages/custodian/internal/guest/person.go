package guest

// A person's two ways into a Sandbox (ADR-0009, ADR-0076): `jr2-guest shell [-- command]`, which
// `jr2 workspace shell` runs by `kubectl exec` in the container of the Sandbox Image, and
// `jr2-guest relay <host:port>`, which `jr2 workspace forward` runs there for each connection. Each
// is the guest agent's own program, run as a process of its own beside the guest agent: neither
// dials the Custodian, and neither reads the guest agent's config.

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
)

// WorkDir is the Workspace's folder, where a person's shell starts (ADR-0009).
const WorkDir = "/work"

// FallbackHome is the HOME of a program when the container's env has none, as the Harness gives an
// Agent's program (ADR-0037).
const FallbackHome = "/home/jr2"

// proxyEnv are the proxy variables, by their upper-case form: no program of a Sandbox gets one, in
// any ASCII case (ADR-0076, ADR-0084).
var proxyEnv = map[string]bool{
	"HTTPS_PROXY": true, "HTTP_PROXY": true, "ALL_PROXY": true, "NO_PROXY": true, "NODE_USE_ENV_PROXY": true,
}

// agentGitConfig is the git config that each program of an Agent gets after the env's own entries
// (ADR-0080): a commit can hold a bare repository whose config runs a program.
var agentGitConfig = [][2]string{{"safe.bareRepository", "explicit"}}

// ShellEnv is the env of a person's shell (ADR-0076): the container's own env, as the exec gave it,
// as the Harness gives it to an Agent's program. The guest agent's own config (each JR2_GUEST_
// name) and each proxy variable, in any ASCII case, are removed; HOME and TMPDIR are set where the
// env has none; git gets safe.bareRepository=explicit after the env's own GIT_CONFIG_* entries; and
// the seat adds /opt/jr2/bin last on PATH and git's system level (ADR-0037). The list is sorted by
// name.
func ShellEnv(environ []string, seat spawner.Seat) []string {
	env := make(map[string]string, len(environ))
	for _, e := range environ {
		name, value, ok := strings.Cut(e, "=")
		if !ok || name == "" || strings.HasPrefix(name, "JR2_GUEST_") || proxyEnv[strings.ToUpper(name)] {
			continue
		}
		env[name] = value
	}
	if env["HOME"] == "" {
		env["HOME"] = FallbackHome
	}
	if env["TMPDIR"] == "" {
		env["TMPDIR"] = "/tmp"
	}
	n := 0
	if raw, ok := env["GIT_CONFIG_COUNT"]; ok {
		if c, err := strconv.Atoi(strings.TrimSpace(raw)); err == nil && c >= 0 && c <= 999999 {
			n = c
		}
	}
	for _, kv := range agentGitConfig {
		env["GIT_CONFIG_KEY_"+strconv.Itoa(n)] = kv[0]
		env["GIT_CONFIG_VALUE_"+strconv.Itoa(n)] = kv[1]
		n++
	}
	env["GIT_CONFIG_COUNT"] = strconv.Itoa(n)
	if seat.Bin != "" {
		env["PATH"] = spawner.AppendBin(env["PATH"], seat.Bin)
	}
	if seat.GitConfigSystem != "" {
		_, system := env["GIT_CONFIG_SYSTEM"]
		_, nosystem := env["GIT_CONFIG_NOSYSTEM"]
		if !system && !nosystem {
			env["GIT_CONFIG_SYSTEM"] = seat.GitConfigSystem
		}
	}
	out := make([]string, 0, len(env))
	for k, v := range env {
		out = append(out, k+"="+v)
	}
	slices.Sort(out)
	return out
}

// ShellArgv is the program and the argv of `jr2-guest shell` with args (what follows `shell`): no
// args is the person's shell, and `--` and a command is that command. The program is found on the
// PATH of env; a name with a `/` that is relative is a path from dir, the folder where the program
// starts. The shell is SHELL when it is an absolute path to a program, else `sh` on PATH.
func ShellArgv(args, env []string, dir string) (string, []string, error) {
	var argv []string
	switch {
	case len(args) == 0:
		shell := lookupEnv(env, "SHELL")
		if filepath.IsAbs(shell) && executable(shell) {
			return shell, []string{shell}, nil
		}
		argv = []string{"sh"}
	case args[0] == "--" && len(args) > 1 && args[1] != "":
		argv = args[1:]
	default:
		return "", nil, errors.New("usage: jr2-guest shell [-- command [arg...]]")
	}
	path, err := lookPath(argv[0], lookupEnv(env, "PATH"), dir)
	if err != nil {
		return "", nil, err
	}
	return path, argv, nil
}

// Shell becomes the person's shell, or the command, in WorkDir with ShellEnv and umask 002, as the
// guest agent starts an Agent's program (ADR-0009, ADR-0076). It returns only on an error.
func Shell(args []string) error {
	start := map[string]string{}
	for _, e := range os.Environ() {
		if name, value, ok := strings.Cut(e, "="); ok && name != "" && !strings.HasPrefix(name, "JR2_GUEST_") {
			start[name] = value
		}
	}
	env := ShellEnv(os.Environ(), SeatOf(start, RegularFile, ImageGit(start)))
	path, argv, err := ShellArgv(args, env, WorkDir)
	if err != nil {
		return err
	}
	if err := os.Chdir(WorkDir); err != nil {
		return fmt.Errorf("the Workspace's folder: %w", err)
	}
	syscall.Umask(0o002)
	if err := syscall.Exec(path, argv, env); err != nil {
		return fmt.Errorf("exec %s: %w", path, err)
	}
	return nil
}

func lookupEnv(env []string, name string) string {
	for _, e := range env {
		if v, ok := strings.CutPrefix(e, name+"="); ok {
			return v
		}
	}
	return ""
}

func executable(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && syscall.Access(path, 1) == nil // X_OK
}

// lookPath finds file on path, as a shell does: a name with a `/` is a path, and a relative one is
// from dir, where the program starts; an empty or relative entry of path is skipped, because the
// current folder is the Workspace's (ADR-0037).
func lookPath(file, path, dir string) (string, error) {
	if strings.Contains(file, "/") {
		if !filepath.IsAbs(file) {
			file = filepath.Join(dir, file)
		}
		if executable(file) {
			return file, nil
		}
		return "", fmt.Errorf("%s: no program there", file)
	}
	for _, dir := range filepath.SplitList(path) {
		if !filepath.IsAbs(dir) {
			continue
		}
		if candidate := filepath.Join(dir, file); executable(candidate) {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("%s: not found on PATH", file)
}

// RelayAddr checks the address of `jr2-guest relay`: a port on the pod's loopback (ADR-0009). The
// relay reaches a server of the pod, never another host: the Fence decides those.
func RelayAddr(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("%q is not host:port", addr)
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("%q is not a loopback address: the relay reaches a port of the pod alone (ADR-0009)", host)
	}
	if p, err := strconv.Atoi(port); err != nil || p < 1 || p > 65535 {
		return fmt.Errorf("%q is not a port", port)
	}
	return nil
}

// Relay joins in and out to one TCP connection to addr (ADR-0009): what in gives goes to the
// server, and the end of in ends the connection's write half; what the server sends goes to out.
// It returns when the server ends its half, or a side fails.
func Relay(addr string, in io.Reader, out io.Writer) error {
	if err := RelayAddr(addr); err != nil {
		return err
	}
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }()
	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		return errors.New("the connection is not TCP")
	}
	go func() {
		_, _ = io.Copy(tcp, in)
		_ = tcp.CloseWrite()
	}()
	_, err = io.Copy(out, tcp)
	return err
}
