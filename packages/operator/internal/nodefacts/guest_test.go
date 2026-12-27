/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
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

func TestGuestLine(t *testing.T) {
	line := GuestLine(Guest{Kernel: Kernel{Kernel: "6.18.56", BootID: "b-1"}, Seccomp: "2", BlockedCall: CallBlocked})
	want := `jr2.guest-read {"kernel":"6.18.56","bootId":"b-1","seccomp":"2","blockedCall":"blocked"}`
	if line != want {
		t.Fatalf("got %s", line)
	}
}

func TestReadKernel(t *testing.T) {
	dir := t.TempDir()
	release, boot, empty := filepath.Join(dir, "release"), filepath.Join(dir, "boot"), filepath.Join(dir, "empty")
	for path, text := range map[string]string{release: "6.18.56\n", boot: "b-1\n", empty: "\n"} {
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if k := readKernel(release, boot); k != (Kernel{Kernel: "6.18.56", BootID: "b-1"}) {
		t.Fatalf("got %+v", k)
	}
	// A fact that was not read is empty and has its cause; the other one stays.
	for _, path := range []string{filepath.Join(dir, "none"), empty} {
		if k := readKernel(release, path); k.Kernel != "6.18.56" || k.BootID != "" || !strings.Contains(k.Why, path) {
			t.Fatalf("no boot_id at %s: got %+v", path, k)
		}
		if k := readKernel(path, boot); k.Kernel != "" || k.BootID != "b-1" || !strings.Contains(k.Why, path) {
			t.Fatalf("no release at %s: got %+v", path, k)
		}
	}
	if got, want := KernelLine(Kernel{Kernel: "6.6.87", BootID: "b-2"}), `jr2.kernel-read {"kernel":"6.6.87","bootId":"b-2"}`; got != want {
		t.Fatalf("got %s, want %s", got, want)
	}
}

// The call that RuntimeDefault blocks: EPERM alone is the profile's answer, a success is a profile that
// does not hold, and each other end says nothing.
func TestBlockedCall(t *testing.T) {
	for _, tc := range []struct {
		name          string
		control, call error
		want          string
	}{
		{"the profile holds", nil, syscall.EPERM, CallBlocked},
		{"the profile does not hold", nil, nil, CallAllowed},
		{"another refusal", nil, syscall.ENOSYS, CallUnread},
		{"a control that fails with EPERM", syscall.EPERM, syscall.EPERM, CallUnread},
		{"a control that fails", syscall.ENOSYS, nil, CallUnread},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var last uint32
			got, why := blockedCall(func(p uint32) (uint32, error) {
				if p == personalityAsk {
					return 8, tc.control
				}
				if last = p; p == 8 {
					return 0, nil
				}
				return 8, tc.call
			})
			if got != tc.want || (why != "") != (tc.want == CallUnread) {
				t.Fatalf("got %q %q, want %q", got, why, tc.want)
			}
			if tc.want == CallAllowed && last != 8 {
				t.Fatalf("the personality stays %#x, want what it was", last)
			}
		})
	}
}
