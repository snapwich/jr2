/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

// Package repoview is `/manager repo-view`: the init container of the cache agent's DaemonSet that makes the
// read-only view of an Instance's Repo cache on its node, and exits (ADR-0085, ADR-0051).
//
// A privileged container in a Kata guest can remount a read-only hostPath read-write and write the node's folder. A
// read-only bind mount on the node stops it, so a Sandbox mounts its Repo's leaf from the view, not from the folder
// that the cache agent writes. The init container sees the Instance's folder on the node (`/var/lib/jr2/<namespace>`)
// with the mount propagation `Bidirectional`, so the bind mount that it makes there is a mount of the node:
//
//	<folder>/repos  the cache, which the cache agent writes
//	<folder>/view   a read-only bind mount of <folder>/repos
//
// The view is read-only when it reaches the node. Mount propagation carries a new mount to the node, but not a later
// remount of it: a view that is bound and then made read-only in the container stays writable on the node. So the
// bind is made read-only first, at a stage in the container's own mounts (which do not propagate), and the view is a
// bind of that stage: a bind copies the flags of its source, and the node gets the copy as it is attached.
//
// A second start finds the view and makes no second mount on top of it. A view that is writable (in the container,
// which shows the flags that the node got) is unmounted and made again. With --remove, the init container of the
// removal form unmounts the view and deletes its empty folder.
package repoview

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"strconv"
	"strings"
)

// Prefix starts the result line. `jr2 up` and `jr2 down` match it (packages/cli/src/deploy.ts); the two change
// together.
const Prefix = "jr2.repo-view "

// mountAt reads /proc/self/mountinfo for the mount on `path`: whether there is one, and whether the top one is
// read-only. A path that has two mounts on top of each other gives the state of the last, which is the one that the
// path shows.
func mountAt(mountinfo, path string) (mounted, readOnly bool, count int) {
	for _, line := range strings.Split(mountinfo, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 6 || unescape(fields[4]) != path {
			continue
		}
		mounted = true
		count++
		readOnly = false
		for _, opt := range strings.Split(fields[5], ",") {
			if opt == "ro" {
				readOnly = true
			}
		}
	}
	return mounted, readOnly, count
}

// unescape reads the octal escapes of mountinfo (a space is `\040`).
func unescape(s string) string {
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

// ops is what the view does to the node: the real system calls, or a script in a test.
type ops struct {
	mountinfo func() (string, error)
	mkdirAll  func(string) error
	bind      func(source, target string) error
	readOnly  func(target string) error
	unmount   func(target string) error
	rmdir     func(string) error
}

// errNotMounted is the answer of `unmount` on a path with no mount.
var errNotMounted = errors.New("not mounted")

// makeView makes the view of `source` at `view`, through the private folder `stage`, or finds it.
func makeView(o ops, source, stage, view string) (string, error) {
	for _, dir := range []string{source, stage, view} {
		if err := o.mkdirAll(dir); err != nil {
			return "", fmt.Errorf("cannot make %s: %w", dir, err)
		}
	}
	info, err := o.mountinfo()
	if err != nil {
		return "", fmt.Errorf("cannot read the mounts: %w", err)
	}
	state := "made"
	if mounted, ro, _ := mountAt(info, view); mounted && ro {
		return "present", nil
	} else if mounted {
		// A writable view: a remount would not reach the node, so it goes, and is made again.
		if _, err := removeMounts(o, view); err != nil {
			return "", err
		}
		state = "remade"
	}
	if err := o.bind(source, stage); err != nil {
		return "", fmt.Errorf("cannot bind %s on %s: %w", source, stage, err)
	}
	defer func() { _, _ = removeMounts(o, stage) }()
	if err := o.readOnly(stage); err != nil {
		return "", fmt.Errorf("cannot make %s read-only: %w", stage, err)
	}
	if err := o.bind(stage, view); err != nil {
		return "", fmt.Errorf("cannot bind %s on %s: %w", stage, view, err)
	}
	if err := checkReadOnly(o, view); err != nil {
		// A writable view must not stay: a Sandbox would mount the cache read-write through it.
		_, _ = removeMounts(o, view)
		return "", err
	}
	return state, nil
}

func checkReadOnly(o ops, view string) error {
	info, err := o.mountinfo()
	if err != nil {
		return fmt.Errorf("cannot read the mounts after the bind: %w", err)
	}
	if mounted, ro, _ := mountAt(info, view); !mounted || !ro {
		return fmt.Errorf("the view %s is not a read-only mount after the bind", view)
	}
	return nil
}

// removeMounts unmounts each mount on `path`, the last first, and says whether there was one.
func removeMounts(o ops, path string) (bool, error) {
	removed := false
	for i := 0; i < 16; i++ {
		err := o.unmount(path)
		if errors.Is(err, errNotMounted) {
			return removed, nil
		}
		if err != nil {
			return removed, fmt.Errorf("cannot unmount %s: %w", path, err)
		}
		removed = true
	}
	return removed, fmt.Errorf("%s still has a mount after 16 unmounts", path)
}

// removeView unmounts each mount on `view` and deletes the folder when it is empty.
func removeView(o ops, view string) (string, error) {
	removed, err := removeMounts(o, view)
	if err != nil {
		return "", err
	}
	if err := o.rmdir(view); err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("cannot delete the folder %s: %w", view, err)
	}
	if removed {
		return "removed", nil
	}
	return "absent", nil
}

// Main runs `/manager repo-view --source <dir> --view <dir> [--remove] [--result <file>]`.
func Main(args []string) int {
	fs := flag.NewFlagSet("repo-view", flag.ContinueOnError)
	source := fs.String("source", "/host/repos", "the cache folder")
	view := fs.String("view", "/host/view", "where the read-only view goes")
	stage := fs.String("stage", "/stage", "a folder of the container's own mounts, where the bind is made read-only")
	remove := fs.Bool("remove", false, "unmount the view")
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	var state string
	var err error
	if *remove {
		state, err = removeView(system(), *view)
	} else {
		state, err = makeView(system(), *source, *stage, *view)
	}
	line := Prefix + "ok view=" + state
	code := 0
	if err != nil {
		line, code = Prefix+"fail "+err.Error(), 1
	}
	fmt.Println(line)
	if werr := os.WriteFile(*result, []byte(line+"\n"), 0o644); werr != nil {
		fmt.Fprintf(os.Stderr, "repo-view: cannot write %s: %v\n", *result, werr)
	}
	return code
}
