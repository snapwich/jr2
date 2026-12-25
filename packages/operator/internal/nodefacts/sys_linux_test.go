//go:build linux

/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestShmSize(t *testing.T) {
	size, err := shmSize(t.TempDir())
	if err != nil || size == 0 {
		t.Fatalf("size=%d err=%v", size, err)
	}
	if _, err := shmSize(filepath.Join(t.TempDir(), "absent")); err == nil || !strings.Contains(err.Error(), "/dev/shm") {
		t.Fatalf("an absent folder: %v", err)
	}
}

func TestMainWritesTheSizeOfShm(t *testing.T) {
	dev := t.TempDir()
	if err := os.Mkdir(filepath.Join(dev, "shm"), 0o755); err != nil {
		t.Fatal(err)
	}
	result := filepath.Join(t.TempDir(), "result")
	Main([]string{"--dev", dev, "--result", result})
	b, err := os.ReadFile(result)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"shmBytes":`) || !strings.Contains(string(b), `"kvm":"no"`) {
		t.Fatalf("%s", b)
	}
}
