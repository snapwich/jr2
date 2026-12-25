package guestprobe

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// The test binary doubles as a process that serves the socket, so a test can make a server of
// another pid, and of another uid when the test runs as root.
func TestMain(m *testing.M) {
	if name := os.Getenv("JR2_TEST_SERVE"); name != "" {
		ln, err := Listen(name)
		if err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		_, _ = fmt.Println("bound")
		Serve(context.Background(), ln, func() string { return Ready })
		os.Exit(0)
	}
	if name := os.Getenv("JR2_TEST_ASK"); name != "" {
		if err := Ask(name, GuestAgent(os.Getuid()), 2*time.Second); err != nil {
			_, _ = fmt.Println(err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	if name := os.Getenv("JR2_TEST_PID1"); name != "" {
		os.Exit(asPid1(name))
	}
	os.Exit(m.Run())
}

// asPid1 is the guest agent's place in a pid namespace of its own: it serves name as pid 1, and
// says what a probe in its namespace finds of it and of an imposter that is not pid 1.
func asPid1(name string) int {
	if os.Getpid() != 1 {
		_, _ = fmt.Println("not pid 1")
		return 3
	}
	ln, err := Listen(name)
	if err != nil {
		_, _ = fmt.Println(err)
		return 3
	}
	go Serve(context.Background(), ln, func() string { return Ready })
	ask := func(n string) string {
		cmd := exec.Command(os.Args[0])
		cmd.Env = append(os.Environ(), "JR2_TEST_PID1=", "JR2_TEST_ASK="+n)
		out, err := cmd.CombinedOutput()
		if err != nil {
			return "refused: " + strings.TrimSpace(string(out))
		}
		return "passed"
	}
	_, _ = fmt.Println("guest agent:", ask(name))
	imposter := exec.Command(os.Args[0])
	imposter.Env = append(os.Environ(), "JR2_TEST_PID1=", "JR2_TEST_SERVE="+name+"/imposter")
	out, err := imposter.StdoutPipe()
	if err != nil || imposter.Start() != nil {
		return 3
	}
	defer func() { _ = imposter.Process.Kill(); _ = imposter.Wait() }()
	buf := make([]byte, 6)
	if _, err := out.Read(buf); err != nil {
		return 3
	}
	_, _ = fmt.Println("imposter:", ask(name+"/imposter"))
	return 0
}

func uniqueName(t *testing.T) string {
	return "@jr2-test/" + strconv.Itoa(os.Getpid()) + "/" + t.Name()
}

func serve(t *testing.T, name string, state func() string) {
	t.Helper()
	ln, err := Listen(name)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { Serve(ctx, ln, state); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
}

// self is the Peer of this process: the guest agent's place, in a test.
func self() Peer { return Peer{PID: int32(os.Getpid()), UID: uint32(os.Getuid())} }

// ADR-0063: the probe passes when the socket's owner is the guest agent and it answers ready, and
// fails while it waits for a connection.
func TestTheProbePassesOnlyOnTheGuestAgentsReady(t *testing.T) {
	name := uniqueName(t)
	// Serve reads the state in its own goroutine.
	var state atomic.Value
	state.Store("waiting: the Harness's connection")
	serve(t, name, func() string { return state.Load().(string) })
	if err := Ask(name, self(), time.Second); err == nil || !strings.Contains(err.Error(), "not ready") {
		t.Fatalf("a waiting guest agent: got %v", err)
	}
	state.Store(Ready)
	if err := Ask(name, self(), time.Second); err != nil {
		t.Fatalf("a ready guest agent: %v", err)
	}
}

// ADR-0063: a socket whose owner is not pid 1 of the probe's namespace is not the guest agent's,
// whatever it answers: Workspace code, which runs as the guest agent's uid, cannot answer for it.
func TestAProcessThatIsNotPid1CannotAnswer(t *testing.T) {
	name := uniqueName(t)
	serve(t, name, func() string { return Ready })
	err := Ask(name, GuestAgent(os.Getuid()), time.Second)
	if !errors.Is(err, ErrNotTheGuestAgent) {
		t.Fatalf("got %v", err)
	}
}

// ADR-0063: a socket of another uid is not the guest agent's, also when its pid is the one wanted.
// The check: a Peer whose uid is not the owner's is refused. As root, a real server of uid 65534
// in a child process is refused too.
func TestAProcessOfAnotherUidCannotAnswer(t *testing.T) {
	name := uniqueName(t)
	serve(t, name, func() string { return Ready })
	other := self()
	other.UID++
	if err := Ask(name, other, time.Second); !errors.Is(err, ErrNotTheGuestAgent) ||
		!strings.Contains(err.Error(), "uid") {
		t.Fatalf("got %v", err)
	}
	if os.Getuid() != 0 {
		t.Log("not root: the server of another uid in a child process is not run")
		return
	}
	child := uniqueName(t) + "/child"
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(os.Environ(), "JR2_TEST_SERVE="+child)
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 65534, Gid: 65534}}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	buf := make([]byte, 6)
	if _, err := out.Read(buf); err != nil || string(buf) != "bound\n" {
		t.Fatalf("the child did not bind: %q %v", buf, err)
	}
	want := Peer{PID: int32(cmd.Process.Pid), UID: 0}
	if err := Ask(child, want, time.Second); !errors.Is(err, ErrNotTheGuestAgent) {
		t.Fatalf("a server of uid 65534 answered for uid 0: %v", err)
	}
}

// ADR-0063, for real: in a pid namespace of its own, where the server is pid 1 as the guest agent
// is in its container, a probe there passes; a process of the same uid that is not pid 1 (as
// Workspace code is) serves the same answer and is refused.
func TestInItsOwnPidNamespaceOnlyPid1Answers(t *testing.T) {
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(os.Environ(), "JR2_TEST_PID1="+uniqueName(t))
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Cloneflags:  syscall.CLONE_NEWUSER | syscall.CLONE_NEWPID,
		UidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getuid(), Size: 1}},
		GidMappings: []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getgid(), Size: 1}},
	}
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if err != nil && !errors.As(err, &exit) {
		t.Skipf("no user and pid namespace for this test: %v", err)
	}
	got := string(out)
	if err != nil || !strings.Contains(got, "guest agent: passed") ||
		!strings.Contains(got, "imposter: refused: the socket is not the guest agent's: its owner is pid ") {
		t.Fatalf("%v:\n%s", err, got)
	}
}

// A second process cannot take the name while the guest agent holds it: the guest agent that
// finds it taken does not start (ADR-0063).
func TestTheNameIsTheFirstHolders(t *testing.T) {
	name := uniqueName(t)
	serve(t, name, func() string { return Ready })
	if _, err := Listen(name); err == nil || !errors.Is(err, syscall.EADDRINUSE) {
		t.Fatalf("a second bind: %v", err)
	}
}

// No guest agent: the probe fails, and says so.
func TestNoGuestAgentFailsTheProbe(t *testing.T) {
	if err := Ask(uniqueName(t), self(), time.Second); err == nil || !strings.Contains(err.Error(), "does not answer") {
		t.Fatalf("got %v", err)
	}
}

// A flood of connections that read nothing does not stop an answer for long, and costs at most
// maxOpen goroutines; an answer is one line, however long the state.
func TestAFloodDoesNotHoldTheAnswer(t *testing.T) {
	name := uniqueName(t)
	serve(t, name, func() string { return strings.Repeat("x\n", 1000) })
	held := make([]net.Conn, 0, 64)
	for range 64 {
		c, err := net.Dial("unix", name)
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, c)
	}
	t.Cleanup(func() {
		for _, c := range held {
			_ = c.Close()
		}
	})
	c, err := net.Dial("unix", name)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 2*maxAnswer)
	n, _ := c.Read(buf)
	if n != 0 && (n > maxAnswer || strings.Count(string(buf[:n]), "\n") != 1) {
		t.Fatalf("the answer is not one bounded line: %d bytes", n)
	}
}

// The guest agent's socket name is Name unless a test gives another abstract name. A name that is
// not abstract is refused, since a file could then stand for the socket.
func TestNameFrom(t *testing.T) {
	env := func(v string) func(string) string {
		return func(k string) string {
			if k == EnvName {
				return v
			}
			return ""
		}
	}
	if got, err := NameFrom(env("")); err != nil || got != Name {
		t.Fatalf("with no env: %q, %v", got, err)
	}
	if got, err := NameFrom(env("@jr2/test-1")); err != nil || got != "@jr2/test-1" {
		t.Fatalf("with an abstract name: %q, %v", got, err)
	}
	for _, bad := range []string{"@", "/tmp/guest.sock", "guest"} {
		if got, err := NameFrom(env(bad)); err == nil {
			t.Errorf("%q was taken as %q", bad, got)
		}
	}
}
