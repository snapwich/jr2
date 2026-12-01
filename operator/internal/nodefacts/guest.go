/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"encoding/json"
	"flag"
	"os"
	"strconv"
	"strings"

	"github.com/snapwich/jr2/operator/internal/repocache"
)

// GuestPrefix starts the result line of `/manager guest-read`. `jr2 up` matches it
// (packages/cli/src/kata-install.ts); the two change together.
const GuestPrefix = "jr2.kata-trial "

// Guest is what the trial pod on jr2's RuntimeClass reads in its own kernel (ADR-0085): the kernel's
// release (another than the node's, or the pod is not in a VM), the seccomp mode of its process (2:
// the pod's profile holds in the guest), the Landlock ABI (ADR-0077: Workspace code runs on this
// kernel), and the mount of an emptyDir (a block device of the guest, not a share of the node).
type Guest struct {
	Kernel      string `json:"kernel"`
	Seccomp     string `json:"seccomp"`
	Landlock    int    `json:"landlock"`
	LandlockWhy string `json:"landlockWhy,omitempty"`
	EmptyDirFS  string `json:"emptyDirFs,omitempty"`
	EmptyDirSrc string `json:"emptyDirSource,omitempty"`
}

// seccompMode reads the `Seccomp:` line of /proc/self/status.
func seccompMode(status string) string {
	for line := range strings.SplitSeq(status, "\n") {
		if v, ok := strings.CutPrefix(line, "Seccomp:"); ok {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// mountOf reads /proc/self/mountinfo for the mount on `path`: its file system type and its source.
// The last mount on a path is the one that the path shows.
func mountOf(mountinfo, path string) (fsType, source string) {
	for line := range strings.SplitSeq(mountinfo, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 10 || unescapeMount(fields[4]) != path {
			continue
		}
		// The fields after the separator " - " are the type, the source and the super options.
		for i := 6; i+2 < len(fields); i++ {
			if fields[i] == "-" {
				fsType, source = fields[i+1], fields[i+2]
				break
			}
		}
	}
	return fsType, source
}

// unescapeMount reads the octal escapes of mountinfo (a space is `\040`).
func unescapeMount(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+4 <= len(s) {
			if n, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// GuestLine is the result line of a guest read.
func GuestLine(g Guest) string {
	b, _ := json.Marshal(g)
	return GuestPrefix + string(b)
}

// GuestMain runs `/manager guest-read [--emptydir <path>] [--result <file>]`, the program of the trial
// pod on jr2's RuntimeClass. It needs no privilege. It ends with 0 whatever it read: `jr2 up` judges
// the line.
func GuestMain(args []string) int {
	fs := flag.NewFlagSet("guest-read", flag.ContinueOnError)
	emptyDir := fs.String("emptydir", "/scratch", "the mount of an emptyDir of the pod")
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	g := Guest{}
	if b, err := os.ReadFile("/proc/sys/kernel/osrelease"); err == nil {
		g.Kernel = strings.TrimSpace(string(b))
	}
	if b, err := os.ReadFile("/proc/self/status"); err == nil {
		g.Seccomp = seccompMode(string(b))
	}
	abi, err := repocache.LandlockABI()
	if err == nil && abi >= repocache.MinLandlockABI {
		g.Landlock = abi
	} else {
		g.Landlock = abi
		g.LandlockWhy = repocache.LandlockReason(abi, err)
	}
	if b, err := os.ReadFile("/proc/self/mountinfo"); err == nil {
		g.EmptyDirFS, g.EmptyDirSrc = mountOf(string(b), *emptyDir)
	}
	return write(GuestLine(g), *result, os.Stdout)
}
