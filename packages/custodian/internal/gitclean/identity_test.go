package gitclean

import "testing"

// A match is a prefix of the identity that ends where a path segment ends: an entry for an org or
// a host does not cover another org or host whose name begins with the same letters (ADR-0051).
func TestAMatchEndsOnASegment(t *testing.T) {
	for _, c := range []struct {
		url, match string
		want       bool
	}{
		{"https://github.com/org/repo.git", "*", true},
		{"https://github.com/org/repo.git", "github.com/org/", true},
		{"https://github.com/org/repo.git", "github.com/org", true},
		{"https://github.com/org/repo.git", "github.com/org/repo", true},
		{"https://github.com/org/repo.git", "github.com", true},
		{"git@github.com:org/repo.git", "github.com/org", true},
		{"https://github.com/org-evil/repo.git", "github.com/org", false},
		{"https://github.com/org/repo-evil.git", "github.com/org/repo", false},
		{"https://git.example.com.attacker.tld/x.git", "git.example.com", false},
		{"https://git.example.com:2222/x.git", "git.example.com", false},
		{"https://github.com/org/repo.git", "", false},
	} {
		if got := Matches(c.url, c.match); got != c.want {
			t.Errorf("Matches(%q, %q) = %v, want %v", c.url, c.match, got, c.want)
		}
	}
}
