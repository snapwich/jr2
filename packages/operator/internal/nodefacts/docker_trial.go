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
	"path/filepath"
	"strconv"
	"strings"
)

// DockerPrefix starts the result line of `/manager docker-read`. The CLI matches it.
// packages/cli/testdata/trial-lines.cases.json holds the two sides equal.
const DockerPrefix = "jr2.docker-read "

// capSysAdmin is the number of CAP_SYS_ADMIN, which a mount needs.
const capSysAdmin = 21

// overlayMounts are the calls of the Trial of `docker` on the folder of Docker's data.
type overlayMounts struct {
	// mount puts an overlay of the folders in options on target.
	mount   func(target, options string) error
	unmount func(target string) error
}

// capEff reads the effective capabilities in the text of /proc/self/status.
func capEff(status string) (uint64, error) {
	for line := range strings.SplitSeq(status, "\n") {
		if v, ok := strings.CutPrefix(line, "CapEff:"); ok {
			return strconv.ParseUint(strings.TrimSpace(v), 16, 64)
		}
	}
	return 0, errors.New("/proc/self/status has no line `CapEff:`")
}

// dockerRead mounts an overlay on the data folder, as the daemon's storage driver does for each image and
// container, and reads, writes, changes and deletes a file through it. A mount that succeeds and does
// nothing is Broken.
func dockerRead(data string, m overlayMounts) (res FunctionResult) {
	const changed, lowerText, upperText = "changed", "lower\n", "upper\n"
	base, err := os.MkdirTemp(data, "jr2-docker-trial-")
	if err != nil {
		return unread("the data folder took no folder of the Trial: %v", err)
	}
	defer func() { _ = os.RemoveAll(base) }()
	at := func(parts ...string) string { return filepath.Join(append([]string{base}, parts...)...) }
	for _, d := range []string{"lower", "upper", "work", "merged"} {
		if err := os.Mkdir(at(d), 0o755); err != nil {
			return unread("the data folder took no folder of the Trial: %v", err)
		}
	}
	for _, f := range []string{changed, "deleted"} {
		if err := os.WriteFile(at("lower", f), []byte(lowerText), 0o644); err != nil {
			return unread("the data folder took no file of the Trial: %v", err)
		}
	}
	options := fmt.Sprintf("lowerdir=%s,upperdir=%s,workdir=%s", at("lower"), at("upper"), at("work"))
	if err := m.mount(at("merged"), options); err != nil {
		return broken("an overlay on the folder of Docker's data was not mounted: %v", err)
	}
	mounted := true
	defer func() {
		if mounted {
			_ = m.unmount(at("merged"))
		}
	}()
	if b, err := os.ReadFile(at("merged", changed)); err != nil || string(b) != lowerText {
		return broken("the overlay does not show the file of its lower folder (%v)", err)
	}
	for _, f := range []string{"made", changed} {
		if err := os.WriteFile(at("merged", f), []byte(upperText), 0o644); err != nil {
			return broken("the overlay takes no write: %v", err)
		}
	}
	if err := os.Remove(at("merged", "deleted")); err != nil {
		return broken("the overlay takes no delete: %v", err)
	}
	for _, f := range []string{"made", changed} {
		if b, err := os.ReadFile(at("upper", f)); err != nil || string(b) != upperText {
			return broken("a write through the overlay did not go to its upper folder (%v)", err)
		}
	}
	if b, err := os.ReadFile(at("lower", changed)); err != nil || string(b) != lowerText {
		return broken("a write through the overlay changed its lower folder (%v)", err)
	}
	if _, err := os.Lstat(at("lower", "deleted")); err != nil {
		return broken("a delete through the overlay changed its lower folder (%v)", err)
	}
	if _, err := os.Lstat(at("merged", "deleted")); !errors.Is(err, os.ErrNotExist) {
		return broken("the overlay still shows a file that was deleted through it (%v)", err)
	}
	mounted = false
	if err := m.unmount(at("merged")); err != nil {
		return broken("the overlay was not unmounted: %v", err)
	}
	return FunctionResult{Result: Works}
}

// packetFilters ask the kernel for each packet filter that Docker's daemon can write its network's rules in.
// Each one gives nil when the kernel answered for it.
type packetFilters struct {
	nfTables func() error
	ipTables func() error
}

// packetFilterFault is why the daemon would have no network there, or nil when the kernel answers for one of the
// two filters. The daemon writes the rules of its network before it answers, and it ends when it can not.
func packetFilterFault(f packetFilters) *FunctionResult {
	nft := f.nfTables()
	if nft == nil {
		return nil
	}
	ipt := f.ipTables()
	if ipt == nil {
		return nil
	}
	r := broken("the kernel answers for no packet filter that Docker's network can use, so the daemon cannot start (nf_tables: %v; ip_tables: %v)", nft, ipt)
	return &r
}

// DockerLine is the result line of the Trial of `docker`.
func DockerLine(r FunctionResult) string {
	b, _ := json.Marshal(r)
	return DockerPrefix + string(b)
}

// dockerJudge reads first that the process has the right to mount: without it, a refusal is of the pod,
// not of the kernel.
func dockerJudge(status string, statusErr error, data string, m overlayMounts, f packetFilters) FunctionResult {
	if statusErr != nil {
		return unread("the capabilities of the process were not read: %v", statusErr)
	}
	caps, err := capEff(status)
	if err != nil {
		return unread("the capabilities of the process were not read: %v", err)
	}
	if caps&(1<<capSysAdmin) == 0 {
		return unread("the container is not privileged: it has no CAP_SYS_ADMIN")
	}
	if r := dockerRead(data, m); r.Result != Works {
		return r
	}
	if fault := packetFilterFault(f); fault != nil {
		return *fault
	}
	return FunctionResult{Result: Works}
}

// DockerMain runs `/manager docker-read [--data <folder>] [--result <file>]` in a privileged container on
// the RuntimeClass of a Sandbox, whose folder --data is a volume of the kind that holds Docker's data
// (ADR-0085). That the container started is one part of the Trial. It ends with 0 whatever it found.
func DockerMain(args []string) int {
	fs := flag.NewFlagSet("docker-read", flag.ContinueOnError)
	data := fs.String("data", "/var/lib/docker", "the mount of the volume of Docker's data")
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	status, err := os.ReadFile("/proc/self/status")
	return write(DockerLine(dockerJudge(string(status), err, *data, overlay, filters)), *result, os.Stdout)
}
