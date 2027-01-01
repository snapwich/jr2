package commandkind

// REDTEAM G-5 (validation, 2026-12-20; decision 7.10). ADR-0068's first claim for a credentialed
// command, that the Agent never reads the secret, holds only for a command whose argv runs no file
// of the commit. The Agent writes the commit, so a script of the commit that the author's argv runs
// (`npm publish`, `make release`, `./scripts/deploy.sh`) can print the secret in a form that no
// scrubber knows, and the tail carries it to the Machine, which can give it to the Agent. These
// tests use the real PodRunner, the real guest agents and the real scrubber. The first states the
// limit as it is: with the default tail, the transformed secret is in the tail. The second tests the
// author's option for such a command: `tail: 0` keeps no tail, so the output holds how the command
// ended alone, and the Agent reads the exit code alone.

import (
	"strings"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// release is the Agent's commit: a script that the author's command runs. It prints the secret
// reversed, which the scrubber does not know, writes to stderr too, and exits 3.
const release = "printf '%s\\n' \"$TOKEN\" | rev\necho to-stderr >&2\nexit 3\n"

func reversed(s string) string {
	r := []rune(s)
	for i, j := 0, len(r)-1; i < j; i, j = i+1, j-1 {
		r[i], r[j] = r[j], r[i]
	}
	return string(r)
}

// The limit of the claim, stated: a command whose argv runs a file of the commit gives that file
// its secrets, and the default tail gives its output, transformed secret and all, to the Machine.
func TestRedteamACommandThatRunsAFileOfTheCommitGivesItsTailTheTransformedSecret(t *testing.T) {
	r := newPodRig(t, "")
	r.pod.Commit("work", map[string]string{"release.sh": release})
	r.pod.Plant()
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "sh", "release.sh"))
	if out.Outcome != wire.OutcomeExited || code(out) != 3 {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	tail := stdout(out)
	if strings.Contains(tail, tokenValue) {
		t.Fatalf("the tail holds the secret as it is, which the scrubber knows: %q", tail)
	}
	if !strings.Contains(tail, reversed(tokenValue)) {
		t.Fatalf("the tail does not hold the reversed secret, so this test shows nothing of the limit: %q", tail)
	}
}

// The author's option: `tail: 0` keeps no tail of what the command wrote. The outcome and the exit
// code still come, and nothing of the output.
func TestRedteamATailOfZeroKeepsTheOutputFromTheAgent(t *testing.T) {
	r := newPodRig(t, "")
	r.pod.Commit("work", map[string]string{"release.sh": release})
	r.pod.Plant()
	value := newValue()
	r.startCommandPod(r.addr, value)
	req := r.start(value, time.Minute, "sh", "release.sh")
	req.Command.Tail = 0
	if err := req.Validate(); err != nil {
		t.Fatalf("the wire refuses a tail of 0: %v", err)
	}
	out := r.run(req)
	if out.Outcome != wire.OutcomeExited || code(out) != 3 {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	if stdout(out) != "" || stderr(out) != "" {
		t.Fatalf("a tail of 0 kept %q and %q", stdout(out), stderr(out))
	}
	// Out of range is still refused.
	req.Command.Tail = -1
	if err := req.Validate(); err == nil || !strings.Contains(err.Error(), "command.tail is not 0 to") {
		t.Fatalf("a tail of -1 gave %v", err)
	}
}
