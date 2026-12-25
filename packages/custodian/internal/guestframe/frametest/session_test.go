package frametest

import (
	"slices"
	"testing"
)

const sessionsFile = "../../../../../proto/jr2/guest/v1/testdata/sessions.json"

// The order rules of this package say of each frame from the guest agent what the session says of it. So a
// session cannot say a thing that guest.proto does not, and Order, which holds the tests of the guest agent, finds each
// fault that the sessions have.
func TestTheSessionsAreWhatTheOrderSays(t *testing.T) {
	sessions, err := ReadSessions(sessionsFile, "/root")
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, s := range sessions {
		if names[s.Name] {
			t.Errorf("two sessions with the name %q", s.Name)
		}
		names[s.Name] = true
		for _, at := range []string{Harness, Effector} {
			if !slices.Contains(s.Run, at) {
				continue
			}
			if err := s.Replay(at); err != nil {
				t.Errorf("%s, at the %s: %v", s.Name, at, err)
			}
		}
		for _, end := range s.Run {
			if end != Guest && end != Harness && end != Effector {
				t.Errorf("%s: %q is no end", s.Name, end)
			}
		}
	}
}
