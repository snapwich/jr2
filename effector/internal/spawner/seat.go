package spawner

import (
	"maps"
	"path/filepath"
	"strings"
)

// Seat is what the guest agent adds to the env of each program that it starts (ADR-0037). jr2's
// files arrive in the user's image at pod time, on the `/opt/jr2` volume, so no `ENV` line of the
// image can carry these: only the process that starts each program can.
//
// The zero Seat changes nothing: the spawner of the Harness's old confined child, and each test.
type Seat struct {
	// Bin is appended to PATH, never prepended, so the image's own programs win and jr2's
	// (`rg`, `git-lfs`) are the fallback (ADR-0037). Empty: PATH stays as the frame gives it.
	Bin string
	// GitConfigSystem is set as GIT_CONFIG_SYSTEM: jr2's default git identity at the lowest rung
	// (ADR-0037). The guest agent decides it once, at its start, from the image's env and the
	// image's git (package guest). Empty: the guest agent sets nothing. A frame whose env sets
	// GIT_CONFIG_SYSTEM or GIT_CONFIG_NOSYSTEM keeps its own choice: jr2's own git calls (a sync, a
	// push's read of the Sandbox) set GIT_CONFIG_NOSYSTEM so that they read no config of the image.
	GitConfigSystem string
}

// DefaultPath is the PATH under Bin when the frame gives no usable entry: appending Bin to
// nothing would leave jr2's folder ALONE on PATH, which deletes the image's toolchain, the exact
// failure that appending exists to prevent.
const DefaultPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

// apply is env as the seat gives it to the program: a new map, so the frame stays as it came.
//
// PATH keeps each absolute entry of the frame, in its order, then Bin. An empty or relative entry
// is dropped: it means a folder relative to the current folder, which is the Agent's `/work`, and
// lookPath skips such an entry already. An entry equal to Bin is dropped before Bin goes last, so
// Bin is never in front of the image's own folders, and never twice.
func (s Seat) apply(env map[string]string) map[string]string {
	if s.Bin == "" && s.GitConfigSystem == "" {
		return env
	}
	out := maps.Clone(env)
	if out == nil {
		out = map[string]string{}
	}
	if s.Bin != "" {
		out["PATH"] = AppendBin(out["PATH"], s.Bin)
	}
	if s.GitConfigSystem != "" {
		_, system := out["GIT_CONFIG_SYSTEM"]
		_, nosystem := out["GIT_CONFIG_NOSYSTEM"]
		if !system && !nosystem {
			out["GIT_CONFIG_SYSTEM"] = s.GitConfigSystem
		}
	}
	return out
}

// AppendBin is path with bin as its last entry (Seat.apply).
func AppendBin(path, bin string) string {
	entries := make([]string, 0, strings.Count(path, ":")+2)
	for _, e := range filepath.SplitList(path) {
		if e == "" || !filepath.IsAbs(e) || e == bin {
			continue
		}
		entries = append(entries, e)
	}
	if len(entries) == 0 {
		entries = append(entries, filepath.SplitList(DefaultPath)...)
	}
	return strings.Join(append(entries, bin), ":")
}
