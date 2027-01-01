package wire

import (
	"bytes"
	"os"
	"strings"
	"testing"
)

// The fixtures of the routes of a pinned Script, and of the start and output of a command in a Command
// pod (ADR-0068): Go reads each request and each answer and writes it again, and it refuses each reject of a
// request. The rejects of a Script's answer are for its reader, the Orchestrator.
func TestTheScriptAndCommandPodFixturesAreWhatGoDecodesAndEncodes(t *testing.T) {
	type checked interface{ Validate() error }
	read := func(path string, v any) error {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := Decode(bytes.NewReader(raw), v); err != nil {
			return err
		}
		if c, ok := v.(checked); ok {
			if err := c.Validate(); err != nil {
				return err
			}
		}
		if !strings.Contains(path, ".reject-") {
			again, err := Encode(v)
			if err != nil {
				return err
			}
			sameJSON(t, path, again, raw)
		}
		return nil
	}
	for prefix, target := range map[string]func() any{
		"script.open":     func() any { return &ScriptOpen{} },
		"script.state-":   func() any { return &ScriptState{} },
		"script.call-":    func() any { return &ScriptCall{} },
		"script.answer":   func() any { return &ScriptCallState{} },
		"command.start-":  func() any { return &StartRequest{} },
		"command.output-": func() any { return &CommandPodOutput{} },
		"stream.answer-":  func() any { return &Stream{} },
	} {
		for _, path := range fixtureNames(t, prefix) {
			if err := read(path, target()); err != nil {
				t.Errorf("%s: %v", path, err)
			}
		}
	}
	for prefix, target := range map[string]func() any{
		"script.reject-open-":   func() any { return &ScriptOpen{} },
		"script.reject-call-":   func() any { return &ScriptCall{} },
		"command.reject-start-": func() any { return &StartRequest{} },
		// Go writes this output, so it holds itself to what its reader refuses.
		"command.reject-output-": func() any { return &CommandPodOutput{} },
		"stream.reject-":         func() any { return &Stream{} },
	} {
		for _, path := range fixtureNames(t, prefix) {
			if read(path, target()) == nil {
				t.Errorf("%s is accepted", path)
			}
		}
	}
}
