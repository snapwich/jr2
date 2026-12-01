/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"strings"
	"testing"
)

func TestSeccompMode(t *testing.T) {
	status := "Name:\tguest-read\nNoNewPrivs:\t1\nSeccomp:\t2\nSeccomp_filters:\t1\n"
	if got := seccompMode(status); got != "2" {
		t.Fatalf("want 2, got %q", got)
	}
	if got := seccompMode("Name:\tx\n"); got != "" {
		t.Fatalf("no line, no mode: got %q", got)
	}
}

func TestMountOf(t *testing.T) {
	info := strings.Join([]string{
		"30 25 0:27 / / rw,relatime - overlay overlay rw",
		"41 30 8:0 / /scratch rw,relatime - ext4 /dev/sda rw,discard",
		"42 30 0:40 / /opt/jr2 ro,relatime - virtiofs none ro",
		`43 30 0:41 / /a\040b rw - tmpfs tmpfs rw`,
	}, "\n")
	if fs, src := mountOf(info, "/scratch"); fs != "ext4" || src != "/dev/sda" {
		t.Fatalf("want ext4 /dev/sda, got %q %q", fs, src)
	}
	if fs, _ := mountOf(info, "/opt/jr2"); fs != "virtiofs" {
		t.Fatalf("want virtiofs, got %q", fs)
	}
	if fs, _ := mountOf(info, "/a b"); fs != "tmpfs" {
		t.Fatalf("an escaped path: want tmpfs, got %q", fs)
	}
	if fs, src := mountOf(info, "/none"); fs != "" || src != "" {
		t.Fatalf("no mount: got %q %q", fs, src)
	}
}

func TestGuestLine(t *testing.T) {
	line := GuestLine(Guest{Kernel: "6.18.56", Seccomp: "2", Landlock: 7, EmptyDirFS: "ext4", EmptyDirSrc: "/dev/sda"})
	want := `jr2.kata-trial {"kernel":"6.18.56","seccomp":"2","landlock":7,"emptyDirFs":"ext4","emptyDirSource":"/dev/sda"}`
	if line != want {
		t.Fatalf("got %s", line)
	}
}
