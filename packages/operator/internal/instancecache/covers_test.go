package instancecache

import "testing"

// The cache gives an entry's clone credential only to a Repo that the entry's match covers, and
// a match covers an identity only where a path segment ends (ADR-0051).
func TestAnEntryCoversAnIdentityOnlyAtASegment(t *testing.T) {
	c := Config{Credentials: []CredentialEntry{{Match: "github.com/org"}, {Match: "git.example.com"}}}
	for identity, want := range map[string]bool{
		"github.com/org/repo":            true,
		"github.com/org":                 true,
		"github.com/org-evil/repo":       false,
		"git.example.com/x":              true,
		"git.example.com.attacker.tld/x": false,
		"git.example.com:2222/x":         false,
	} {
		if _, ok := c.entryFor(identity); ok != want {
			t.Errorf("entryFor(%q) = %v, want %v", identity, ok, want)
		}
	}
}
