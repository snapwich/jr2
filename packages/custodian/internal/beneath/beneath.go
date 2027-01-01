// Package beneath checks a relative path before the Sandbox's guest agent opens it beneath a root by the
// safe open (ADR-0076): one that the Agent named (Clean, for ADR-0067's file-body `http`), and one in a frame of
// the guest protocol (Parts). The Agent owns every byte under the root, so the path is hostile.
package beneath

import (
	"fmt"
	"strings"
)

// MaxPath is the longest path beneath a root: Linux's PATH_MAX.
const MaxPath = 4096

// Refused is a path that jr2 will not read. Its text names why, never the file's content; the
// path is the Agent's own, so it may be shown to it.
type Refused struct{ Reason string }

func (r *Refused) Error() string { return r.Reason }

func refuse(format string, args ...any) error { return &Refused{Reason: fmt.Sprintf(format, args...)} }

// Clean checks a relative path the Agent named before the kernel sees it: not empty, not
// absolute, no NUL, no `..` component. The kernel refuses these too; checking first gives the
// Agent a reason in words. The reason does not repeat the path, which has no bound here: the caller
// names it.
func Clean(rel string) error {
	switch {
	case rel == "":
		return refuse("the path is empty")
	case strings.HasPrefix(rel, "/"):
		return refuse("the path is absolute; name a path inside the Worktree")
	case strings.ContainsRune(rel, 0):
		return refuse("the path holds a NUL byte")
	}
	for seg := range strings.SplitSeq(rel, "/") {
		if seg == ".." {
			return refuse("the path holds a `..` component")
		}
	}
	return nil
}

// Parts checks a path beneath a root as the guest protocol takes it (guest.proto, TEXT_KIND_RELATIVE_PATH), and gives
// its parts. It refuses in words an empty path, an absolute one, a NUL, more than MaxPath bytes, and a part that is
// empty, `.` or `..`.
func Parts(rel string) ([]string, error) {
	switch {
	case rel == "":
		return nil, refuse("the path is empty")
	case len(rel) > MaxPath || strings.ContainsRune(rel, 0):
		return nil, refuse("the path is longer than %d bytes or holds a NUL", MaxPath)
	case strings.HasPrefix(rel, "/"):
		return nil, refuse("the path %q is absolute: a path beneath a root is relative to it", rel)
	}
	parts := strings.Split(rel, "/")
	for _, p := range parts {
		switch p {
		case "":
			return nil, refuse("the path %q has an empty part", rel)
		case ".":
			return nil, refuse("the path %q has a part `.`", rel)
		case "..":
			return nil, refuse("the path %q has a part `..`, which could leave the root", rel)
		}
	}
	return parts, nil
}
