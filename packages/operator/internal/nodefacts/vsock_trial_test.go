/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"net"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
	"time"
)

func TestVsockListenLine(t *testing.T) {
	got := VsockListenLine(VsockListenResult{Kernel: "6.6.87", Port: 41234, Control: 40001})
	want := `jr2.vsock-listen {"kernel":"6.6.87","port":41234,"control":40001}`
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	noVsock := VsockListenLine(VsockListenResult{Kernel: "6.6.87", NoVsock: true, Why: "node kernel has no AF_VSOCK"})
	wantNo := `jr2.vsock-listen {"kernel":"6.6.87","noVsock":true,"why":"node kernel has no AF_VSOCK"}`
	if noVsock != wantNo {
		t.Fatalf("got %q, want %q", noVsock, wantNo)
	}
}

func TestVsockDialLine(t *testing.T) {
	got := VsockDialLine(VsockDialResult{
		Kernel:  "6.18.56",
		Seccomp: "0",
		Outcome: DialRefused,
		Why:     "connect refused",
	})
	want := `jr2.vsock-dial {"kernel":"6.18.56","seccomp":"0","outcome":"refused","why":"connect refused"}`
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

// A refusal is an answer; it is not the proof of isolation by itself (the trial adds the control of the
// listener, ADR-0085). No answer (ETIMEDOUT) and an errno that is not of connect (EPIPE) are no result.
func TestClassifyDialErrno(t *testing.T) {
	for _, err := range []syscall.Errno{
		syscall.ECONNREFUSED,
		syscall.ECONNRESET,
		syscall.ENETUNREACH,
		syscall.EHOSTUNREACH,
	} {
		if got := classifyDialErrno(err); got != DialRefused {
			t.Errorf("classifyDialErrno(%v) = %q, want %q", err, got, DialRefused)
		}
	}
	// The socket exists, and the kernel has no transport to the CID.
	if got := classifyDialErrno(syscall.ENODEV); got != DialNoTransport {
		t.Errorf("classifyDialErrno(ENODEV) = %q, want %q", got, DialNoTransport)
	}
	for _, err := range []syscall.Errno{syscall.ETIMEDOUT, syscall.EPIPE, syscall.EPERM, syscall.EACCES, syscall.EINVAL,
		// The socket exists, so these do not say that the kernel lacks the family.
		syscall.EAFNOSUPPORT, syscall.EPROTONOSUPPORT} {
		if got := classifyDialErrno(err); got != DialError {
			t.Errorf("classifyDialErrno(%v) = %q, want %q", err, got, DialError)
		}
	}
}

// Only EAFNOSUPPORT says that the kernel has no such family, which can be a proof (ADR-0085).
func TestSocketOutcome(t *testing.T) {
	if got := socketOutcome(syscall.EAFNOSUPPORT); got != DialNoVsock {
		t.Errorf("socketOutcome(EAFNOSUPPORT) = %q, want %q", got, DialNoVsock)
	}
	for _, err := range []syscall.Errno{syscall.EPERM, syscall.EACCES, syscall.ENODEV, syscall.EPROTONOSUPPORT,
		syscall.ESOCKTNOSUPPORT, syscall.EINVAL, syscall.EMFILE, syscall.ENOMEM, syscall.ENOSYS} {
		if got := socketOutcome(err); got != DialError {
			t.Errorf("socketOutcome(%v) = %q, want %q", err, got, DialError)
		}
	}
}

// A kernel that reads the file takes modules, and an answer that a missing right can give says nothing.
func TestClassifyModules(t *testing.T) {
	const all, without = "CapEff:\t000001ffffffffff\n", "CapEff:\t000001fffffeffff\n"
	const full = "         0          0 4294967295\n"
	for _, tc := range []struct {
		name   string
		answer error
		status string
		uidMap string
		want   string
	}{
		{"no such call", syscall.ENOSYS, all, full, ModulesAbsent},
		{"no such call, with no right", syscall.ENOSYS, "", "", ModulesAbsent},
		{"refused to a process with the right", syscall.EPERM, all, full, ModulesNone},
		{"refused to a process without the right", syscall.EPERM, without, full, ModulesUnread},
		{"refused, and the rights are not known", syscall.EPERM, "", full, ModulesUnread},
		// The kernel asks for the right in its first user namespace. CapEff is of the namespace of the process.
		{"refused in a user namespace of one user", syscall.EPERM, all, "0 1000 1\n", ModulesUnread},
		{"refused in a user namespace of a range", syscall.EPERM, all, "0 100000 65536\n", ModulesUnread},
		{"refused in a user namespace of two ranges", syscall.EPERM, all, "0 0 1\n1 1 4294967294\n", ModulesUnread},
		{"refused, and the user namespace is not known", syscall.EPERM, all, "", ModulesUnread},
		{"the kernel read the file", syscall.EBADF, all, full, ModulesTaken},
		{"the kernel judged the image", syscall.ENOEXEC, all, full, ModulesUnread},
		{"another refusal", syscall.EACCES, all, full, ModulesUnread},
		{"no error", nil, all, full, ModulesUnread},
		{"no errno", os.ErrInvalid, all, full, ModulesUnread},
	} {
		if got, why := classifyModules(tc.answer, tc.status, tc.uidMap); got != tc.want || why == "" {
			t.Errorf("%s: got %q (%s), want %q", tc.name, got, why, tc.want)
		}
	}
}

// The control answers only the token, once, and then the listener ends (ADR-0085).
func TestServeControlAnswersTheTokenOnce(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skipf("no TCP loopback: %v", err)
	}
	defer func() { _ = l.Close() }()
	done := make(chan VsockControlResult, 1)
	report := func() VsockControlResult {
		return VsockControlResult{Port: 41234, Listening: true, Accepted: 1, Peers: []uint32{3}}
	}
	go serveControl(l, "tok", report, done)
	addr := l.Addr().String()

	if got := askControl(addr, "not-the-token"); got.Error == "" {
		t.Fatalf("a control with another token got an answer: %+v", got)
	}
	select {
	case r := <-done:
		t.Fatalf("a control with another token ended the listener: %+v", r)
	default:
	}
	got := askControl(addr, "tok")
	want := VsockControlResult{Port: 41234, Listening: true, Accepted: 1, Peers: []uint32{3}}
	if got.Error != "" || got.Port != want.Port || !got.Listening || got.Accepted != 1 || len(got.Peers) != 1 || got.Peers[0] != 3 {
		t.Fatalf("askControl = %+v, want %+v", got, want)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the control with the token did not end the listener")
	}
}

func TestVsockControlLine(t *testing.T) {
	got := VsockControlLine(VsockControlResult{Port: 41234, Listening: true})
	want := `jr2.vsock-control {"port":41234,"listening":true,"accepted":0}`
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func TestIsNoVsockErrno(t *testing.T) {
	for _, err := range []syscall.Errno{syscall.EAFNOSUPPORT, syscall.ENODEV, syscall.EPROTONOSUPPORT} {
		if !isNoVsockErrno(err) {
			t.Errorf("isNoVsockErrno(%v) = false, want true", err)
		}
	}
	if isNoVsockErrno(syscall.EPERM) {
		t.Errorf("isNoVsockErrno(EPERM) = true, want false")
	}
}

// One connection breaks the isolation whatever the other dials got, and a dial with no answer is never
// hidden by a refusal.
func TestWorstDial(t *testing.T) {
	dials := func(outcomes ...string) []VsockDial {
		out := make([]VsockDial, 0, len(outcomes))
		for i, o := range outcomes {
			out = append(out, VsockDial{CID: uint32(2 - i), Outcome: o})
		}
		return out
	}
	for _, tc := range []struct {
		dials []VsockDial
		want  string
		cid   uint32
	}{
		{dials(DialRefused, DialConnected), DialConnected, 1},
		{dials(DialError, DialConnected), DialConnected, 1},
		{dials(DialRefused, DialError), DialError, 1},
		{dials(DialNoTransport, DialRefused), DialRefused, 1},
		{dials(DialNoVsock, DialNoTransport), DialNoTransport, 1},
		{dials(DialRefused, DialRefused), DialRefused, 2},
		{nil, DialError, 0},
	} {
		if got := worstDial(tc.dials); got.Outcome != tc.want || got.CID != tc.cid {
			t.Errorf("worstDial(%+v) = %+v, want %s of the cid %d", tc.dials, got, tc.want, tc.cid)
		}
	}
}

func TestReadCIDs(t *testing.T) {
	if got, err := readCIDs("2,1"); err != nil || !slices.Equal(got, []uint32{2, 1}) {
		t.Fatalf("got %v, %v", got, err)
	}
	for _, bad := range []string{"", "2,", "host", "-1", "4294967296"} {
		if got, err := readCIDs(bad); err == nil {
			t.Errorf("--cid %q gave %v, want a refusal", bad, got)
		}
	}
}

func TestAllCaps(t *testing.T) {
	for _, tc := range []struct {
		status, last string
		want, ok     bool
	}{
		{"CapEff:\t000001ffffffffff\n", "40\n", true, true},
		{"CapEff:\t000001fffffffffe\n", "40\n", false, true},
		{"CapEff:\t0000000000000000\n", "40\n", false, true},
		{"CapPrm:\t000001ffffffffff\n", "40\n", false, false},
		{"CapEff:\tx\n", "40\n", false, false},
		{"CapEff:\t000001ffffffffff\n", "", false, false},
	} {
		got, err := allCaps(tc.status, tc.last)
		if got != tc.want || (err == nil) != tc.ok {
			t.Errorf("allCaps(%q, %q) = %v, %v", tc.status, tc.last, got, err)
		}
	}
	if v, why := known(allCaps("", "40")); v != nil || why == "" {
		t.Errorf("a fact that was not read has the value %v and the cause %q", v, why)
	}
}

func TestVirtioVsock(t *testing.T) {
	sysfs := func(devices map[string]string) string {
		dir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(dir, "bus"), 0o755); err != nil {
			t.Fatal(err)
		}
		for name, id := range devices {
			d := filepath.Join(dir, "bus", "virtio", "devices", name)
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
			if id != "" {
				if err := os.WriteFile(filepath.Join(d, "device"), []byte(id+"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}
		return dir
	}
	for _, tc := range []struct {
		name     string
		dir      string
		want, ok bool
	}{
		{"a vsock device", sysfs(map[string]string{"virtio0": "0x0001", "virtio1": "0x0013"}), true, true},
		{"other devices alone", sysfs(map[string]string{"virtio0": "0x0001"}), false, true},
		{"no virtio bus", sysfs(nil), false, true},
		{"no sysfs", filepath.Join(t.TempDir(), "none"), false, false},
		{"a device with no id", sysfs(map[string]string{"virtio0": ""}), false, false},
		{"an id that is no number", sysfs(map[string]string{"virtio0": "x"}), false, false},
	} {
		if got, err := virtioVsock(tc.dir); got != tc.want || (err == nil) != tc.ok {
			t.Errorf("%s: got %v, %v", tc.name, got, err)
		}
	}
}
