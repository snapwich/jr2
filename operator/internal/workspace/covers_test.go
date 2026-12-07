package workspace

import "testing"

// A match covers an identity only where a path segment ends (ADR-0051): a bare prefix let
// `github.com/org` take the credential of `github.com/org-evil/repo`.
func TestAMatchEndsOnASegment(t *testing.T) {
	for _, c := range []struct {
		identity, match string
		want            bool
	}{
		{"github.com/org/repo", "github.com/org", true},
		{"github.com/org/repo", "github.com/org/", true},
		{"github.com/org/repo", "github.com/org/repo", true},
		{"github.com/org/repo", "github.com", true},
		{"github.com/org-evil/repo", "github.com/org", false},
		{"git.example.com.attacker.tld/x", "git.example.com", false},
		{"git.example.com:2222/x", "git.example.com", false},
		{"github.com/org/repo", "", false},
	} {
		if got := Covers(c.identity, c.match); got != c.want {
			t.Errorf("Covers(%q, %q) = %v, want %v", c.identity, c.match, got, c.want)
		}
		list := []GitCredential{{Match: c.match}}
		if got := MatchCredential(c.identity, list); got != c.want {
			t.Errorf("MatchCredential(%q, %q) = %v, want %v", c.identity, c.match, got, c.want)
		}
		if got := LongestMatch(c.identity, list) != nil; got != c.want {
			t.Errorf("LongestMatch(%q, %q) = %v, want %v", c.identity, c.match, got, c.want)
		}
	}
}
