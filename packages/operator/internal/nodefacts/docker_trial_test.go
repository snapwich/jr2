//go:build linux

/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"encoding/binary"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

const rooted = "CapEff:\t000001ffffffffff\n"

// Mounts that stand for a kernel's: none of them is an overlay, so none can be `works`.
func TestDockerJudge(t *testing.T) {
	none := overlayMounts{mount: func(string, string) error { return nil }, unmount: func(string) error { return nil }}
	fails := func(err error) overlayMounts {
		return overlayMounts{mount: func(string, string) error { return err }, unmount: func(string) error { return nil }}
	}
	// A folder that has the lower files and no more: a write goes to neither folder below it.
	shows := overlayMounts{mount: func(target, _ string) error {
		return errors.Join(os.WriteFile(filepath.Join(target, "changed"), []byte("lower\n"), 0o600),
			os.WriteFile(filepath.Join(target, "deleted"), []byte("lower\n"), 0o600))
	}, unmount: func(string) error { return nil }}
	for _, tc := range []struct {
		name      string
		status    string
		statusErr error
		data      string
		m         overlayMounts
		want, why string
	}{
		{"a kernel with no overlay", rooted, nil, t.TempDir(), fails(syscall.ENODEV), Broken, "was not mounted"},
		{"a file system that no overlay can use", rooted, nil, t.TempDir(), fails(syscall.EINVAL), Broken, "was not mounted"},
		{"a refusal with each right", rooted, nil, t.TempDir(), fails(syscall.EPERM), Broken, "was not mounted"},
		{"a mount that does nothing", rooted, nil, t.TempDir(), none, Broken, "does not show"},
		{"a mount that is no overlay", rooted, nil, t.TempDir(), shows, Broken, "did not go to its upper folder"},
		{"a container that is not privileged", "CapEff:\t0000000000000000\n", nil, t.TempDir(), fails(syscall.EPERM), Unread, "not privileged"},
		{"capabilities that were not read", "", nil, t.TempDir(), none, Unread, "CapEff"},
		{"a status that was not read", "", errors.New("no /proc"), t.TempDir(), none, Unread, "no /proc"},
		{"no data folder", rooted, nil, filepath.Join(t.TempDir(), "none"), none, Unread, "took no folder"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := dockerJudge(tc.status, tc.statusErr, tc.data, tc.m, packetFilters{}); got.Result != tc.want || !strings.Contains(got.Why, tc.why) {
				t.Fatalf("got %+v, want %s with %q", got, tc.want, tc.why)
			}
			if left, _ := os.ReadDir(tc.data); len(left) != 0 {
				t.Fatalf("the Trial left %v", left)
			}
		})
	}
}

// One packet filter is enough, and a kernel that answers for none cannot run the daemon.
func TestPacketFilterFault(t *testing.T) {
	has := func() error { return nil }
	lacks := func() error { return syscall.EPROTONOSUPPORT }
	for _, f := range []packetFilters{{has, has}, {has, lacks}, {lacks, has}} {
		if got := packetFilterFault(f); got != nil {
			t.Errorf("got %+v", got)
		}
	}
	got := packetFilterFault(packetFilters{lacks, func() error { return syscall.ENOENT }})
	if got == nil || got.Result != Broken || !strings.Contains(got.Why, "nf_tables: protocol not supported") ||
		!strings.Contains(got.Why, "ip_tables: no such file or directory") {
		t.Fatalf("got %+v", got)
	}
}

func TestNFTAnswer(t *testing.T) {
	message := func(kind uint16, code int32) []byte {
		b := make([]byte, 36)
		binary.NativeEndian.PutUint32(b, uint32(len(b)))
		binary.NativeEndian.PutUint16(b[4:], kind)
		binary.NativeEndian.PutUint32(b[16:], uint32(code))
		return b
	}
	if err := nftAnswer(message(0x0a0f, 0)); err != nil {
		t.Errorf("a generation: %v", err)
	}
	if err := nftAnswer(message(2, -int32(syscall.EINVAL))); !errors.Is(err, syscall.EINVAL) {
		t.Errorf("an error: %v", err)
	}
	for name, b := range map[string][]byte{"no answer": nil, "an error of 0": message(2, 0), "another type": message(3, 0)} {
		if nftAnswer(b) == nil {
			t.Errorf("%s counts as an answer of nf_tables", name)
		}
	}
}

// The real calls, in a user namespace of the test: its root has CAP_SYS_ADMIN there, and a kernel from
// 5.11 mounts an overlay for it. The network namespace is its own too, so the root there has its packet filter.
func TestDockerReadOnARealOverlay(t *testing.T) {
	const env = "JR2_TEST_DOCKER_READ"
	if data := os.Getenv(env); data != "" {
		os.Exit(DockerMain([]string{"--data", data, "--result", filepath.Join(data, "result")}))
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestDockerReadOnARealOverlay$")
	cmd.Env = append(os.Environ(), env+"="+t.TempDir())
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags:  syscall.CLONE_NEWUSER | syscall.CLONE_NEWNS | syscall.CLONE_NEWNET,
		UidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getuid(), Size: 1}},
		GidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getgid(), Size: 1}},
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Skipf("this machine makes no user namespace for the test: %v %s", err, out)
	}
	line := strings.TrimSpace(string(out))
	if strings.Contains(line, "was not mounted") {
		t.Skipf("this kernel mounts no overlay in a user namespace: %s", line)
	}
	if strings.Contains(line, "answers for no packet filter") {
		t.Skipf("this kernel answers for no packet filter: %s", line)
	}
	if line != DockerLine(FunctionResult{Result: Works}) {
		t.Fatalf("got %s", line)
	}
}
