package beneath

import (
	"errors"
	"testing"
)

// The path of a file body is checked in words before the guest agent sees it: an empty, an absolute
// path, a NUL and a `..` component are each refused; a plain relative path passes.
func TestCleanRefusesAPathThatIsNotPlainAndRelative(t *testing.T) {
	for _, ok := range []string{"dist/report.pdf", "a", "a/b..c/d", "./a"} {
		if err := Clean(ok); err != nil {
			t.Errorf("%q: %v", ok, err)
		}
	}
	for _, bad := range []string{"", "/etc/passwd", "a\x00b", "..", "a/../b", "../../etc/passwd"} {
		var refused *Refused
		if err := Clean(bad); !errors.As(err, &refused) {
			t.Errorf("%q: got %v", bad, err)
		}
	}
}
