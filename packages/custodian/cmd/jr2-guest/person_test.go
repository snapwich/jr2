package main

import (
	"io"
	"net"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// guestBinary builds this program once for the test.
func guestBinary(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "jr2-guest")
	out, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput()
	if err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	return bin
}

// ADR-0009: `jr2 workspace forward` runs `jr2-guest relay 127.0.0.1:<port>` for each connection,
// and `jr2 workspace shell` runs `jr2-guest shell [-- command]`. Neither needs the guest agent's
// config.
func TestTheVerbsOfAPersonRunWithNoConfig(t *testing.T) {
	bin := guestBinary(t)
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
		got, _ := io.ReadAll(c)
		_, _ = c.Write([]byte(strings.ToUpper(string(got))))
		_ = c.Close()
	}()
	relay := exec.Command(bin, "relay", ln.Addr().String())
	relay.Env = []string{}
	relay.Stdin = strings.NewReader("through the relay")
	out, err := relay.Output()
	if err != nil {
		t.Fatalf("relay: %v: %s", err, stderrOf(err))
	}
	if string(out) != "THROUGH THE RELAY" {
		t.Fatalf("relay: got %q", out)
	}

	// A command that is not on PATH fails in words before any exec; the usage is checked first.
	shell := exec.Command(bin, "shell", "--", "no-such-program-jr2")
	shell.Env = []string{"PATH=/usr/bin:/bin"}
	if _, err := shell.Output(); err == nil || !strings.Contains(stderrOf(err), "not found on PATH") {
		t.Fatalf("shell: %v: %s", err, stderrOf(err))
	}
	usage := exec.Command(bin, "shell", "sh")
	if _, err := usage.Output(); err == nil || !strings.Contains(stderrOf(err), "usage: jr2-guest shell") {
		t.Fatalf("shell usage: %v: %s", err, stderrOf(err))
	}
}

func stderrOf(err error) string {
	if e, ok := err.(*exec.ExitError); ok {
		return string(e.Stderr)
	}
	return ""
}
