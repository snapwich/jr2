package guest

import (
	"bytes"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
)

// ADR-0076: a person's shell gets the env that an Agent's program gets: the container's env with no
// name of the guest agent's config and no proxy variable in any case, git's safe.bareRepository
// after the env's own entries, and the seat's PATH and git system level.
func TestShellEnvIsAnAgentProgramsEnv(t *testing.T) {
	got := ShellEnv([]string{
		"PATH=/usr/bin:/bin", "HOME=/home/dev", "JR2_CPUS=2", "GITHUB_TOKEN=jr2-held-GITHUB_TOKEN",
		"JR2_GUEST_HARNESS_VALUE=the-hello-value", "JR2_GUEST_HARNESS=c:7443", "JR2_GUEST_PROBE=@p",
		"https_proxy=http://x", "Http_Proxy=http://x", "NO_PROXY=*", "node_use_env_proxy=1",
		"GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=core.editor", "GIT_CONFIG_VALUE_0=vi",
	}, spawner.Seat{Bin: "/opt/jr2/bin", GitConfigSystem: "/opt/jr2/etc/gitconfig"})
	want := []string{
		"GITHUB_TOKEN=jr2-held-GITHUB_TOKEN",
		"GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=core.editor", "GIT_CONFIG_KEY_1=safe.bareRepository",
		"GIT_CONFIG_SYSTEM=/opt/jr2/etc/gitconfig", "GIT_CONFIG_VALUE_0=vi", "GIT_CONFIG_VALUE_1=explicit",
		"HOME=/home/dev", "JR2_CPUS=2", "PATH=/usr/bin:/bin:/opt/jr2/bin", "TMPDIR=/tmp",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("got  %q\nwant %q", got, want)
	}
	// An image that chose git's system level keeps its choice; no HOME gets the fallback.
	got = ShellEnv([]string{"GIT_CONFIG_NOSYSTEM=1"}, spawner.Seat{Bin: "/opt/jr2/bin", GitConfigSystem: "/x"})
	for _, e := range got {
		if strings.HasPrefix(e, "GIT_CONFIG_SYSTEM=") {
			t.Fatalf("the image's GIT_CONFIG_NOSYSTEM was overridden: %q", got)
		}
	}
	if !slices.Contains(got, "HOME="+FallbackHome) {
		t.Fatalf("no HOME: %q", got)
	}
}

func TestShellArgvIsTheShellOrTheCommandOnPath(t *testing.T) {
	env := []string{"PATH=relative:/usr/bin:/bin"}
	path, argv, err := ShellArgv([]string{"--", "sh", "-c", "pwd"}, env, "/")
	if err != nil || !strings.HasSuffix(path, "/sh") || !slices.Equal(argv, []string{"sh", "-c", "pwd"}) {
		t.Fatalf("%q %q %v", path, argv, err)
	}
	if path, argv, err = ShellArgv(nil, env, "/"); err != nil || !strings.HasSuffix(path, "/sh") || !slices.Equal(argv, []string{"sh"}) {
		t.Fatalf("no SHELL: %q %q %v", path, argv, err)
	}
	if path, _, err = ShellArgv(nil, append(env, "SHELL="+path), "/"); err != nil || !strings.HasSuffix(path, "/sh") {
		t.Fatalf("SHELL: %q %v", path, err)
	}
	for _, args := range [][]string{{"sh"}, {"--"}, {"-c", "x"}} {
		if _, _, err := ShellArgv(args, env, "/"); err == nil {
			t.Errorf("%q was taken", args)
		}
	}
	if _, _, err := ShellArgv([]string{"--", "no-such-program-jr2"}, env, "/"); err == nil {
		t.Fatal("a program that is not on PATH was taken")
	}
}

// ADR-0009: a relative command with a `/` is a path from the Workspace's folder, where the shell
// starts, and not from the folder where the exec found the guest agent.
func TestShellArgvFindsARelativeCommandInTheStartFolder(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "build.sh"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	env := []string{"PATH=/usr/bin:/bin"}
	path, argv, err := ShellArgv([]string{"--", "./build.sh", "a"}, env, dir)
	if err != nil || path != filepath.Join(dir, "build.sh") || !slices.Equal(argv, []string{"./build.sh", "a"}) {
		t.Fatalf("%q %q %v", path, argv, err)
	}
	// A file of the current folder that is not in the start folder is not the command.
	if _, _, err := ShellArgv([]string{"--", "./person_test.go"}, env, dir); err == nil {
		t.Fatal("a file of the current folder was taken")
	}
}

// ADR-0009: the relay joins its stdin and stdout to one connection to a port of the pod's loopback.
func TestRelayJoinsStdinAndStdoutToOneLoopbackConnection(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		got, _ := io.ReadAll(c) // to the end of the relay's write half
		_, _ = c.Write(append([]byte("echo: "), got...))
		_ = c.Close()
	}()
	var out bytes.Buffer
	if err := Relay(ln.Addr().String(), strings.NewReader("hello"), &out); err != nil {
		t.Fatal(err)
	}
	if out.String() != "echo: hello" {
		t.Fatalf("got %q", out.String())
	}
	for _, addr := range []string{"10.0.0.1:80", "example.com:80", "127.0.0.1", "127.0.0.1:0"} {
		if err := Relay(addr, strings.NewReader(""), io.Discard); err == nil {
			t.Errorf("%s was taken", addr)
		}
	}
}
