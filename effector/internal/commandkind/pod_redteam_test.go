package commandkind

// REDTEAM G-5 (validation, 2026-12-20). ADR-0068 states three claims for a credentialed command; the
// first is that "the Agent never reads or spends the secret". It also states that a file of the
// commit that the argv runs reads the secret, and that a transformed secret is not a goal of the
// scrubber. This test puts the two together with the real PodRunner, the real guest agents and the
// real scrubber: the author's argv runs a script of the Agent's commit (as `npm publish`, `make
// release` or `./scripts/deploy.sh` do), the script prints the secret reversed, and the tail that
// the Agent reads as the Effect's output holds it. The test FAILS today, and no scrubber can make
// it pass: it shows the limit of the claim, for the user's decision (a statement in the ADR and the
// docs, or a way to keep the tail from the Agent).

import (
	"strings"
	"testing"
	"time"

	"github.com/snapwich/jr2/effector/internal/wire"
)

func TestRedteamTheAgentsCommitPrintsTheSecretTransformedAndTheTailHoldsIt(t *testing.T) {
	r := newPodRig(t, "")
	// The Agent's commit: a script that the author's command runs.
	r.pod.Commit("work", map[string]string{"release.sh": "printf '%s\\n' \"$TOKEN\" | rev\n"})
	r.pod.Plant()
	value := newValue()
	r.startCommandPod(r.addr, value)
	out := r.run(r.start(value, time.Minute, "sh", "release.sh"))
	if out.Outcome != wire.OutcomeExited || code(out) != 0 {
		t.Fatalf("got %+v %+v", out, out.Command)
	}
	reversed := []rune(tokenValue)
	for i, j := 0, len(reversed)-1; i < j; i, j = i+1, j-1 {
		reversed[i], reversed[j] = reversed[j], reversed[i]
	}
	tail := out.Command.Tail
	t.Logf("the tail that the Agent reads: %q", tail)
	if strings.Contains(tail, tokenValue) {
		t.Fatalf("the tail holds the secret as it is: %q", tail)
	}
	if strings.Contains(tail, string(reversed)) {
		t.Fatalf("the tail holds the secret reversed, which the Agent reads and turns back: %q", tail)
	}
}
