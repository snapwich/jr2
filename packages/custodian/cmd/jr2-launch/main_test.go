package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"unsafe"

	"github.com/snapwich/jr2/packages/custodian/internal/syscallfilter"
)

const (
	// callsWord makes the test binary the program that jr2-launch starts: it makes each call and prints what it got.
	callsWord = "calls"
	childWord = "child"
	// withoutWord makes the test binary refuse seccomp(2) to itself, and then become the command after it.
	withoutWord = "without-seccomp"
)

type report struct {
	Calls []syscallfilter.Call
	// Status is the part of /proc/self/status that tells of the filter: of the program, and of a process that it started.
	Status []string
}

func TestMain(m *testing.M) {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case callsWord:
			own, _ := os.ReadFile("/proc/self/status")
			child := exec.Command("/proc/self/exe", "status")
			childs, _ := child.Output()
			_ = json.NewEncoder(os.Stdout).Encode(report{syscallfilter.Calls("/proc/self/exe", childWord),
				[]string{string(own), string(childs)}})
			os.Exit(0)
		case "status":
			own, _ := os.ReadFile("/proc/self/status")
			_, _ = os.Stdout.Write(own)
			os.Exit(0)
		case childWord:
			os.Exit(syscallfilter.RunChild(os.Args[2], os.Stdout))
		case withoutWord:
			becomeWithoutSeccomp(os.Args[2:])
		}
	}
	os.Exit(m.Run())
}

// becomeWithoutSeccomp stands for a node whose container runtime refuses a process a filter of its own.
func becomeWithoutSeccomp(args []string) {
	number := map[string]uint32{"amd64": 317, "arm64": 277}[runtime.GOARCH]
	f := []syscall.SockFilter{{Code: 0x20}, {Code: 0x15, K: number, Jf: 1},
		{Code: 0x06, K: 0x00050000 | uint32(syscall.EPERM)}, {Code: 0x06, K: 0x7fff0000}}
	prog := syscall.SockFprog{Len: uint16(len(f)), Filter: &f[0]}
	runtime.LockOSThread()
	const setNoNewPrivs, setSeccomp, filterMode = 38, 22, 2
	_, _, first := syscall.RawSyscall6(syscall.SYS_PRCTL, setNoNewPrivs, 1, 0, 0, 0, 0)
	_, _, second := syscall.RawSyscall(syscall.SYS_PRCTL, setSeccomp, filterMode, uintptr(unsafe.Pointer(&prog)))
	panic(errors.Join(errnoOrNil(first), errnoOrNil(second), syscall.Exec(args[0], args, os.Environ())))
}

func errnoOrNil(e syscall.Errno) error {
	if e == 0 {
		return nil
	}
	return e
}

// built gives the static program, as the image has it.
func built(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "jr2-launch")
	cmd := exec.Command("go", "build", "-o", bin, ".")
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	return bin
}

func self(t *testing.T) string {
	t.Helper()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return bin
}

func reportOf(t *testing.T, argv ...string) report {
	t.Helper()
	cmd := exec.Command(argv[0], argv[1:]...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("%q: %v\n%s", argv, err, stderr.String())
	}
	var r report
	if err := json.Unmarshal(out, &r); err != nil {
		t.Fatalf("%s: %v", out, err)
	}
	return r
}

func checkClosed(t *testing.T, r report) {
	t.Helper()
	if len(r.Calls) != 10 {
		t.Errorf("the calls: %+v", r.Calls)
	}
	foreign := []string{syscallfilter.CallSocketcall32, syscallfilter.CallSocket32, syscallfilter.CallX32}
	for _, c := range r.Calls {
		want := syscallfilter.Refused
		switch {
		case c.Call == syscallfilter.CallIPv4:
			want = syscallfilter.Allowed
		case runtime.GOARCH != "amd64" && slices.Contains(foreign, c.Call):
			want = syscallfilter.Untried
		}
		if c.Result != want {
			t.Errorf("%s: %s (%s), want %s", c.Call, c.Result, c.Why, want)
		}
	}
	for i, status := range r.Status {
		for _, want := range []string{`(?m)^NoNewPrivs:\t1$`, `(?m)^Seccomp:\t2$`} {
			if !regexp.MustCompile(want).MatchString(status) {
				t.Errorf("the process %d has no %s in its status:\n%s", i, want, status)
			}
		}
	}
}

func resultOf(r report, call string) string {
	for _, c := range r.Calls {
		if c.Call == call {
			return c.Result
		}
	}
	return "none"
}

func TestTheProgramAndItsProcessesHaveTheFilter(t *testing.T) {
	checkClosed(t, reportOf(t, built(t), self(t), callsWord))
	if got := resultOf(reportOf(t, self(t), callsWord), syscallfilter.CallUnlisted); got != syscallfilter.Allowed {
		t.Errorf("without jr2-launch, the call that shows the filter is %s", got)
	}
}

// The same under the default profile of a container runtime, with no right and no user of its own. `docker run` of this
// machine: JR2_LAUNCH_DOCKER=1 go test ./cmd/jr2-launch -run Docker -v
func TestTheFilterHoldsUnderTheProfileOfDocker(t *testing.T) {
	if os.Getenv("JR2_LAUNCH_DOCKER") != "1" {
		t.Skip("set JR2_LAUNCH_DOCKER=1 on a machine with docker")
	}
	dir := t.TempDir()
	build := exec.Command("go", "test", "-c", "-o", filepath.Join(dir, "calls"), ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go test -c: %v\n%s", err, out)
	}
	docker := []string{"docker", "run", "--rm", "--user", "65532:65532", "--cap-drop", "ALL", "--read-only", "--network", "none",
		"--security-opt", "no-new-privileges", "-v", filepath.Dir(built(t)) + ":/launch:ro", "-v", dir + ":/calls:ro", "alpine:3"}
	without := reportOf(t, slices.Concat(docker, []string{"/calls/calls", callsWord})...)
	t.Logf("under the default profile alone: %+v", without.Calls)
	if got := resultOf(without, syscallfilter.CallUnlisted); got != syscallfilter.Allowed {
		t.Errorf("without jr2-launch, the call that shows the filter is %s", got)
	}
	checkClosed(t, reportOf(t, slices.Concat(docker, []string{"/launch/jr2-launch", "/calls/calls", callsWord})...))
}

func TestNoProgramStartsWithoutTheFilter(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "started")
	cmd := exec.Command(self(t), withoutWord, built(t), "touch", marker)
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 1 {
		t.Errorf("the end: %v", err)
	}
	line := strings.TrimSpace(string(out))
	if !strings.HasPrefix(line, `jr2.function event=exit step=filter error="this pod is not closed, so touch did not start: `+
		`the seccomp filter: `) ||
		strings.Contains(line, "\n") {
		t.Errorf("the line: %q", out)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the program started: %v", err)
	}
}

func TestTheProgramIsTheOneOfTheCommand(t *testing.T) {
	bin := built(t)
	cmd := exec.Command(bin, "sh", "-c", `printf '%s ' "$0" "$@" "$JR2_X"; exit 7`, "a", "b c")
	cmd.Env = append(os.Environ(), "JR2_X=env")
	out, err := cmd.Output()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 7 {
		t.Errorf("the exit code is not that of the program: %v", err)
	}
	if got := string(out); got != "a b c env " {
		t.Errorf("the arguments and the env: %q", got)
	}
}

func TestAWrongCallStartsNothing(t *testing.T) {
	noStart := func(string, []string, []string) error { t.Error("a program started"); return nil }
	if code := launch(nil, io.Discard, noInstall(t), noStart); code != 2 {
		t.Errorf("no program: exit %d", code)
	}
	var line bytes.Buffer
	if code := launch([]string{"no-such-program"}, &line, noInstall(t), noStart); code != 1 || !strings.Contains(line.String(), "no-such-program") {
		t.Errorf("a program that is not there: exit %d, %q", code, line.String())
	}
}

func noInstall(t *testing.T) func() error {
	return func() error { t.Error("the filter went on"); return nil }
}
