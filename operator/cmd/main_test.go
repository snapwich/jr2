/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package main

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// An argument that is not a flag and not a known subcommand is a usage error (exit 2). It never
// starts the manager: a stale `jr2 up` that names a subcommand which this binary no longer has would
// otherwise run a controller manager with the ServiceAccount of the pod that asked (ADR-0001).
func TestUnknownArgumentIsAUsageError(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "manager")
	build := exec.Command("go", "build", "-o", bin, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	for _, args := range [][]string{
		{"repo-cache"},
		{"repo-view"},
		{"no-such-subcommand", "--landlock=false"},
		{"--leader-elect=false", "stray"},
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		cmd := exec.CommandContext(ctx, bin, args...)
		// No cluster: if the manager starts, it fails to load a config (exit 1), not with exit 2.
		cmd.Env = []string{"KUBECONFIG=/nonexistent", "HOME=/nonexistent"}
		out, err := cmd.CombinedOutput()
		cancel()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 2 {
			t.Fatalf("%v: want exit 2, got %v\n%s", args, err, out)
		}
		if !strings.Contains(string(out), "usage: manager") || !strings.Contains(string(out), "unknown argument") {
			t.Fatalf("%v: want a usage error, got\n%s", args, out)
		}
	}
}
