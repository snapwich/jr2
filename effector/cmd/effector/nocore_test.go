package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

// The Harness starts with no core file (ADR-0076): a dumping signal that a confined child sends it
// writes nothing a child can read, and no process it starts can raise the limit again.
func TestNoCoreStartsItsProgramWithACoreLimitOfZero(t *testing.T) {
	sh, err := exec.LookPath("sh")
	must(t, err)
	out, err := exec.Command(os.Args[0], "nocore", "--", sh, "-c", "ulimit -c; ulimit -H -c; (ulimit -c 1) 2>/dev/null && echo raised; true").CombinedOutput()
	if err != nil {
		t.Fatalf("nocore: %v: %s", err, out)
	}
	if got := strings.Fields(string(out)); strings.Join(got, " ") != "0 0" {
		t.Fatalf("the program's core limit: %q, want soft 0, hard 0 and no raise", out)
	}
}

func TestNoCoreRefusesAStartWithNoProgram(t *testing.T) {
	cmd := exec.Command(os.Args[0], "nocore", "--")
	out, err := cmd.CombinedOutput()
	if err == nil || !strings.Contains(string(out), "usage: effector nocore") {
		t.Fatalf("want the usage refusal, got %v: %s", err, out)
	}
}
