/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"
	"syscall"
)

// GuestPrefix starts the result line of `/manager guest-read`. `jr2 up` matches it
// (packages/cli/src/converge/guest-trial.ts), and packages/cli/testdata/trial-lines.cases.json holds the two sides equal.
const GuestPrefix = "jr2.guest-read "

// KernelPrefix starts the result line of `/manager kernel-read`. The CLI matches it, as GuestPrefix.
const KernelPrefix = "jr2.kernel-read "

// The kernel's own files that tell which kernel a process runs on.
const (
	releaseFile = "/proc/sys/kernel/osrelease"
	bootIDFile  = "/proc/sys/kernel/random/boot_id"
)

// Kernel is which kernel a process runs on: its release, and its boot_id, which the kernel makes at each
// boot, so two kernels of one release differ in it. A fact that the process cannot read is "", with its
// cause in Why.
type Kernel struct {
	Kernel string `json:"kernel"`
	BootID string `json:"bootId"`
	Why    string `json:"kernelWhy,omitempty"`
}

// The results of the call that the seccomp profile `RuntimeDefault` blocks.
const (
	// CallBlocked: the call failed with EPERM, the answer of the profile.
	CallBlocked = "blocked"
	// CallAllowed: the call succeeded, so the profile does not hold, whatever the seccomp mode is.
	CallAllowed = "allowed"
	// CallUnread: the call failed for another cause, or the control call before it failed, so it says
	// nothing of the profile.
	CallUnread = "unread"
)

// Guest is what the Trial pod on the RuntimeClass of a Sandbox reads in its own kernel (ADR-0089): which
// kernel that is (another than the node's, or the pod has no kernel of its own), the seccomp mode of
// its process and one call that the profile blocks (mode 2 and CallBlocked: the pod's profile holds
// there). It reads no Landlock: no code of jr2's confines with it in a
// Sandbox, whose kernel is the boundary (ADR-0085).
type Guest struct {
	Kernel
	Seccomp        string `json:"seccomp"`
	SeccompWhy     string `json:"seccompWhy,omitempty"`
	BlockedCall    string `json:"blockedCall"`
	BlockedCallWhy string `json:"blockedCallWhy,omitempty"`
}

// kernelRelease reads the release of the kernel that this process runs on, or "" when it cannot.
func kernelRelease() string {
	b, err := os.ReadFile(releaseFile)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// readKernel reads the two files of a Kernel.
func readKernel(release, bootID string) Kernel {
	var k Kernel
	var why []string
	for _, f := range []struct {
		path string
		to   *string
	}{{release, &k.Kernel}, {bootID, &k.BootID}} {
		b, err := os.ReadFile(f.path)
		if *f.to = strings.TrimSpace(string(b)); err != nil {
			*f.to = ""
			why = append(why, err.Error())
		} else if *f.to == "" {
			why = append(why, f.path+" is empty")
		}
	}
	k.Why = strings.Join(why, "; ")
	return k
}

// KernelLine is the result line of a kernel read.
func KernelLine(k Kernel) string {
	b, _ := json.Marshal(k)
	return KernelPrefix + string(b)
}

// KernelMain runs `/manager kernel-read [--result <file>]`, the control of the Trial of a kernel of its
// own: a pod on the node's own runtime reads which kernel runs there at that moment, because the version
// that the node's API object holds can be of the boot before. It ends with 0 whatever it read.
func KernelMain(args []string) int {
	fs := flag.NewFlagSet("kernel-read", flag.ContinueOnError)
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	return write(KernelLine(readKernel(releaseFile, bootIDFile)), *result, os.Stdout)
}

// The arguments of personality(2) in the blocked call. RuntimeDefault permits the call with a few
// arguments, the one that only asks (personalityAsk) among them, and blocks each other one. With no
// profile, each user can turn off the randomization of its own addresses, and the kernel has no other
// refusal for it, so EPERM is the answer of a profile.
const (
	personalityAsk         = 0xffffffff
	personalityNoRandomize = 0x0040000
)

// blockedCall makes the call that RuntimeDefault blocks, after the control: the same call with the
// argument that the profile permits. call is personality(2).
func blockedCall(call func(uint32) (uint32, error)) (result, why string) {
	was, err := call(personalityAsk)
	if err != nil {
		return CallUnread, fmt.Sprintf("the control, personality(0xffffffff), failed: %v", err)
	}
	_, err = call(was | personalityNoRandomize)
	switch {
	case err == nil:
		_, _ = call(was)
		return CallAllowed, ""
	case errors.Is(err, syscall.EPERM):
		return CallBlocked, ""
	default:
		return CallUnread, fmt.Sprintf("personality(ADDR_NO_RANDOMIZE) failed, and not with EPERM: %v", err)
	}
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

// GuestLine is the result line of a guest read.
func GuestLine(g Guest) string {
	b, _ := json.Marshal(g)
	return GuestPrefix + string(b)
}

// GuestMain runs `/manager guest-read [--result <file>]`, the program of the Trial
// pod on the RuntimeClass of a Sandbox. It needs no privilege. It ends with 0 whatever it read: the CLI
// judges the line, and a fact that is "" or CallUnread proves nothing.
func GuestMain(args []string) int {
	fs := flag.NewFlagSet("guest-read", flag.ContinueOnError)
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	g := Guest{Kernel: readKernel(releaseFile, bootIDFile)}
	if b, err := os.ReadFile("/proc/self/status"); err != nil {
		g.SeccompWhy = err.Error()
	} else if g.Seccomp = seccompMode(string(b)); g.Seccomp == "" {
		g.SeccompWhy = "/proc/self/status has no line `Seccomp:`"
	}
	g.BlockedCall, g.BlockedCallWhy = blockedCall(personality)
	return write(GuestLine(g), *result, os.Stdout)
}
