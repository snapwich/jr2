// Package beneath checks a relative path that the Agent named (ADR-0067's file-body `http`), before
// the Sandbox's guest agent opens it beneath the Worktree by the safe stream read (ADR-0076). The
// Agent owns every byte under that directory, so the path is hostile.
package beneath

import (
	"fmt"
	"strings"
)

// Refused is a path that jr2 will not read. Its text names why, never the file's content; the
// path is the Agent's own, so it may be shown to it.
type Refused struct{ Reason string }

func (r *Refused) Error() string { return r.Reason }

func refuse(format string, args ...any) error { return &Refused{Reason: fmt.Sprintf(format, args...)} }

// Clean checks a relative path the Agent named before the kernel sees it: not empty, not
// absolute, no NUL, no `..` component. The kernel refuses these too; checking first gives the
// Agent a reason in words.
func Clean(rel string) error {
	switch {
	case rel == "":
		return refuse("the path is empty")
	case strings.HasPrefix(rel, "/"):
		return refuse("the path %q is absolute; name a path inside the Worktree", rel)
	case strings.ContainsRune(rel, 0):
		return refuse("the path holds a NUL byte")
	}
	for seg := range strings.SplitSeq(rel, "/") {
		if seg == ".." {
			return refuse("the path %q holds a `..` component", rel)
		}
	}
	return nil
}
