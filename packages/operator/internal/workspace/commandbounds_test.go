package workspace

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// testdata/command-bounds.json holds the bounds of the Command pods of one Workspace, which `jr2 up` refuses
// before it writes a converged ConfigMap (ADR-0068). The check takes a value at the bound and refuses the next one.
func TestTheCommandBoundsAreTheTable(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "command-bounds.json"))
	if err != nil {
		t.Fatal(err)
	}
	var bounds struct {
		MaxCommands        int   `json:"maxCommands"`
		MaxDeadlineSeconds int64 `json:"maxDeadlineSeconds"`
	}
	if err := json.Unmarshal(raw, &bounds); err != nil {
		t.Fatal(err)
	}
	image := "registry.local/tools@sha256:" + strings.Repeat("5", 64)
	commands := func(n int, deadline int64) map[string]CommandFacts {
		out := map[string]CommandFacts{}
		for i := range n {
			out[fmt.Sprintf("cmd-%016x", i)] = CommandFacts{Slot: "deploy", Image: image, DeadlineSeconds: deadline}
		}
		return out
	}
	if err := checkCommands(commands(bounds.MaxCommands, bounds.MaxDeadlineSeconds)); err != nil {
		t.Errorf("at the bounds: %v", err)
	}
	if err := checkCommands(commands(bounds.MaxCommands+1, 60)); err == nil {
		t.Errorf("%d commands: no refusal", bounds.MaxCommands+1)
	}
	if err := checkCommands(commands(1, bounds.MaxDeadlineSeconds+1)); err == nil {
		t.Errorf("a deadline of %d s: no refusal", bounds.MaxDeadlineSeconds+1)
	}
}
