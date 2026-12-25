package main

import (
	"bufio"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/guest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestprobe"
)

// The numbers of pidfd_open and pidfd_getfd, the same on amd64 and arm64.
const (
	sysPidfdOpen  = 434
	sysPidfdGetfd = 438
)

// ADR-0063, ADR-0058: the guest agent is not dumpable from before it binds the probe's socket. A
// process of the same uid (Workspace code) then cannot open its /proc/<pid>/mem, read its file
// descriptors, or take one with pidfd_getfd, also where Yama does not stop it. The test process is
// the guest agent's parent here, so Yama's scope 1 lets it ptrace the guest agent; only the guest
// agent's own PR_SET_DUMPABLE 0 refuses it.
func TestTheGuestAgentIsNotDumpable(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root holds CAP_SYS_PTRACE, which passes over PR_SET_DUMPABLE 0")
	}
	bin := filepath.Join(t.TempDir(), "jr2-guest")
	if out, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	key := base64.StdEncoding.EncodeToString(make([]byte, ed25519.PublicKeySize))
	cmd := exec.Command(bin)
	// The Effector pair alone, at an address where nothing listens: the guest agent dials in a loop
	// and never exits because its peer is away.
	cmd.Env = []string{
		guest.EnvEffector + "=127.0.0.1:1", guest.EnvEffectorKey + "=" + key, guest.EnvEffectorValue + "=" + value,
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	t.Cleanup(func() { _ = cmd.Process.Kill(); <-done })
	pid := cmd.Process.Pid

	// The probe's socket answers once the guest agent has passed NotDumpable and Listen.
	deadline := time.Now().Add(20 * time.Second)
	for {
		select {
		case err := <-done:
			t.Fatalf("the guest agent ended before its probe answered: %v (does another process hold %s?)",
				err, guestprobe.Name)
		default:
		}
		if c, err := net.DialTimeout("unix", guestprobe.Name, time.Second); err == nil {
			_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
			_, rerr := bufio.NewReader(c).ReadString('\n')
			_ = c.Close()
			if rerr == nil {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("the guest agent's probe never answered")
		}
		time.Sleep(50 * time.Millisecond)
	}

	proc := "/proc/" + strconv.Itoa(pid)
	if f, err := os.Open(proc + "/mem"); err == nil {
		_ = f.Close()
		t.Fatal("a process of the same uid opened the guest agent's /proc/<pid>/mem")
	} else if !errors.Is(err, os.ErrPermission) {
		t.Fatalf("open %s/mem: %v, want a refusal", proc, err)
	}
	if _, err := os.Readlink(proc + "/fd/0"); err == nil || !errors.Is(err, os.ErrPermission) {
		t.Fatalf("readlink %s/fd/0: %v, want a refusal", proc, err)
	}
	pidfd, _, errno := syscall.Syscall(sysPidfdOpen, uintptr(pid), 0, 0)
	if errno != 0 {
		t.Fatalf("pidfd_open: %v", errno)
	}
	defer func() { _ = syscall.Close(int(pidfd)) }()
	for fd := range 16 {
		got, _, errno := syscall.Syscall(sysPidfdGetfd, pidfd, uintptr(fd), 0)
		if errno == 0 {
			_ = syscall.Close(int(got))
			t.Fatalf("pidfd_getfd took the guest agent's fd %d", fd)
		}
		// The kernel asks ptrace's check before it looks for the fd, so each fd is refused alike.
		if errno != syscall.EPERM {
			t.Fatalf("pidfd_getfd of fd %d: %v, want EPERM", fd, errno)
		}
	}
}

// ADR-0009, ADR-0058: `jr2-guest relay` is not dumpable either. It runs in the Sandbox beside the
// Agent's processes and carries a person's connection, so a process of the same uid must not read
// or write its fds.
func TestTheRelayIsNotDumpable(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root holds CAP_SYS_PTRACE, which passes over PR_SET_DUMPABLE 0")
	}
	bin := guestBinary(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	accepted := make(chan net.Conn, 1)
	go func() {
		if c, err := ln.Accept(); err == nil {
			accepted <- c
		}
	}()
	relay := exec.Command(bin, "relay", ln.Addr().String())
	relay.Env = []string{}
	// The relay's stdin stays open, so the relay runs until the test ends it.
	stdin, err := relay.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := relay.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = stdin.Close(); _ = relay.Process.Kill(); _ = relay.Wait() })
	select {
	case c := <-accepted:
		defer func() { _ = c.Close() }()
	case <-time.After(20 * time.Second):
		t.Fatal("the relay never connected")
	}
	proc := "/proc/" + strconv.Itoa(relay.Process.Pid)
	if f, err := os.Open(proc + "/mem"); err == nil {
		_ = f.Close()
		t.Fatal("a process of the same uid opened the relay's /proc/<pid>/mem")
	} else if !errors.Is(err, os.ErrPermission) {
		t.Fatalf("open %s/mem: %v, want a refusal", proc, err)
	}
	if _, err := os.Readlink(proc + "/fd/0"); err == nil || !errors.Is(err, os.ErrPermission) {
		t.Fatalf("readlink %s/fd/0: %v, want a refusal", proc, err)
	}
}
