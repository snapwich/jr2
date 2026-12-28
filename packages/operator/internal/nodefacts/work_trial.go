/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"syscall"
)

// WorkPrefix starts the result line of `/manager work-trial --step read`. The CLI matches it.
// packages/cli/testdata/trial-lines.cases.json holds the two sides equal.
const WorkPrefix = "jr2.work-trial "

// The results of the Trials of a function, `work` and `docker` (ADR-0089).
const (
	// Works: the function works there.
	Works = "works"
	// WorksForGroup is a result of the Trial of `work` alone: the volume is shared by the pod's fsGroup, and a default
	// ACL does not work there, with the cause in Why. A Workspace with no Repo Slot
	// needs no ACL (ADR-0005).
	WorksForGroup = "group"
	// Broken: it does not.
	Broken = "broken"
	// Unread: the Trial could not find out, with its cause in Why. It proves nothing.
	Unread = "unread"
)

// FunctionResult is what the Trial of a function found.
type FunctionResult struct {
	Result string `json:"result"`
	Why    string `json:"why,omitempty"`
}

func broken(format string, args ...any) FunctionResult {
	return FunctionResult{Broken, fmt.Sprintf(format, args...)}
}

func unread(format string, args ...any) FunctionResult {
	return FunctionResult{Unread, fmt.Sprintf(format, args...)}
}

// The steps of the Trial of `work`, each one a container of one pod on the RuntimeClass of a Sandbox,
// in this order. The containers share the emptyDir that stands for /work, and one group, the pod's fsGroup,
// which is the primary group of none. `acl` and `read` have one uid and one primary group, and `file` has
// others, as the seats of a Workspace do. So a file is of the shared group only when the runtime gives the
// fsGroup to the volume, with the setgid bit that each new folder and file takes the group from.
//
// The Trial asks two things, and gives a result for each: the group shares the volume, and a default ACL
// works there. The second uid makes one file for each. The one at the root of the volume, with the umask
// that the guest agent gives each program, asks for the group alone. The one in the folder with the ACL
// asks for the ACL.
const (
	// workStepACL makes a folder with the default ACL of /work (ADR-0005).
	workStepACL = "acl"
	// workStepFile makes the two files as the second uid: the one in the folder with the umask that gives
	// the group nothing.
	workStepFile = "file"
	// workStepRead writes to each file as the first uid, whose one right to it is the group's, and
	// writes the result line.
	workStepRead = "read"
)

// workACL is the default ACL of /work, `u::rwx,g::rwx,o::r-x`, as the kernel's value of
// system.posix_acl_default. The guest agent sets the same one (packages/custodian/internal/spawner).
var workACL = []byte{
	2, 0, 0, 0,
	0x01, 0, 7, 0, 0xff, 0xff, 0xff, 0xff,
	0x04, 0, 7, 0, 0xff, 0xff, 0xff, 0xff,
	0x20, 0, 5, 0, 0xff, 0xff, 0xff, 0xff,
}

// The names in the emptyDir: the folder with the ACL, the file of the second uid in it, its file at the root,
// and what each step left for the last one.
const (
	workFolder    = "jr2-work-trial"
	workFile      = "file"
	workGroupFile = "jr2-work-trial-group"
	workNote      = ".jr2-work-trial-"
)

// workNoteOf is what a step leaves for the last one: nothing went wrong, or its result.
type workNoteOf struct {
	UID   int             `json:"uid"`
	Fault *FunctionResult `json:"fault,omitempty"`
}

// workACLStep makes the folder and its default ACL. setACL and getACL are the two calls on it.
func workACLStep(dir string, setACL func(string, []byte) error, getACL func(string) ([]byte, error)) *FunctionResult {
	folder := filepath.Join(dir, workFolder)
	fail := func(r FunctionResult) *FunctionResult { return &r }
	if err := os.Mkdir(folder, 0o775); err != nil {
		return fail(unread("the folder of the Trial was not made: %v", err))
	}
	info, err := os.Lstat(folder)
	if err != nil {
		return fail(unread("the folder of the Trial was not made: %v", err))
	}
	// The umask of the image took the group's right to write. The setgid bit stays as the folder got it.
	if err := os.Chmod(folder, info.Mode()&os.ModeSetgid|0o775); err != nil {
		return fail(unread("the folder of the Trial was not made: %v", err))
	}
	if err := setACL(folder, workACL); err != nil {
		if errors.Is(err, syscall.ENOTSUP) {
			return fail(broken("the file system of an emptyDir takes no default ACL: %v", err))
		}
		return fail(unread("the default ACL was not set: %v", err))
	}
	got, err := getACL(folder)
	if err != nil {
		return fail(unread("the default ACL that was set was not read: %v", err))
	}
	if !bytes.Equal(got, workACL) {
		return fail(broken("the file system of an emptyDir did not keep the default ACL that was set"))
	}
	return nil
}

// workFileStep makes the two files. In the folder, the mode and the umask of the process give the group
// nothing by themselves, so only the default ACL can give it a right. At the root, the umask is the one of
// each program of a Sandbox (ADR-0037), which gives the group its right with no ACL.
func workFileStep(dir string) *FunctionResult {
	was := syscall.Umask(0o077)
	defer syscall.Umask(was)
	fail := func(where string, err error) *FunctionResult {
		r := unread("the second uid made no file %s: %v", where, err)
		return &r
	}
	if err := makeWorkFile(filepath.Join(dir, workFolder, workFile)); err != nil {
		return fail("in the folder", err)
	}
	syscall.Umask(0o002)
	if err := makeWorkFile(filepath.Join(dir, workGroupFile)); err != nil {
		return fail("at the root of the volume", err)
	}
	return nil
}

func makeWorkFile(path string) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o666)
	if err != nil {
		return err
	}
	_, err = f.WriteString("one\n")
	return errors.Join(err, f.Close())
}

// workReadStep judges the Trial. uid is the uid of this process, groups its groups, and group the fsGroup of
// the pod. The group comes first: where it does not share the volume, no result of the ACL counts.
func workReadStep(dir string, uid int, groups []int, group int) FunctionResult {
	if uid == 0 {
		return unread("the step `read` runs as root, which each file lets in, so it says nothing of the group's rights")
	}
	var noACL *FunctionResult
	for _, step := range []string{workStepACL, workStepFile} {
		b, err := os.ReadFile(filepath.Join(dir, workNote+step))
		if err != nil {
			return unread("the step `%s` left no result: %v", step, err)
		}
		var n workNoteOf
		if err := json.Unmarshal(b, &n); err != nil {
			return unread("the result of the step `%s` is not of the format: %v", step, err)
		}
		if step == workStepACL && n.Fault != nil && n.Fault.Result == Broken {
			noACL = n.Fault
		} else if n.Fault != nil {
			return *n.Fault
		}
	}
	inFolder, atRoot := filepath.Join(dir, workFolder, workFile), filepath.Join(dir, workGroupFile)
	for _, path := range []string{atRoot, inFolder} {
		if fault := workFileGroup(path, uid, groups, group); fault != nil {
			return *fault
		}
	}
	if fault := workGroupWrites(atRoot, "a file that a second uid made for its group on the volume"); fault != nil {
		return *fault
	}
	if noACL == nil {
		noACL = workGroupWrites(inFolder, "a file that a second uid made in a folder with a default ACL")
	}
	switch {
	case noACL == nil:
		return FunctionResult{Result: Works}
	case noACL.Result == Broken:
		return FunctionResult{Result: WorksForGroup, Why: noACL.Why}
	default:
		return *noACL
	}
}

// workFileGroup says why the file of the second uid is not one that the pod's fsGroup shares.
func workFileGroup(path string, uid int, groups []int, group int) *FunctionResult {
	fail := func(r FunctionResult) *FunctionResult { return &r }
	info, err := os.Lstat(path)
	if err != nil {
		return fail(unread("the file of the second uid was not read: %v", err))
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.Mode().IsRegular() {
		return fail(unread("the file of the second uid has no owner that this process can read"))
	}
	if int(st.Uid) == uid {
		return fail(unread("the file is of the uid %d, which is also the one of the step `read`, so it says nothing of the group's rights", uid))
	}
	if !slices.Contains(groups, group) {
		return fail(broken("a container of the pod is not in the group %d, the pod's fsGroup", group))
	}
	if int(st.Gid) != group {
		return fail(broken("a file that a second uid made on the volume is of the group %d, not of the pod's fsGroup %d", st.Gid, group))
	}
	return nil
}

// workGroupWrites says why the group cannot write the file, which what names.
func workGroupWrites(path, what string) *FunctionResult {
	fail := func(r FunctionResult) *FunctionResult { return &r }
	info, err := os.Lstat(path)
	if err != nil {
		return fail(unread("the file of the second uid was not read: %v", err))
	}
	if info.Mode().Perm()&0o060 != 0o060 {
		return fail(broken("%s has the mode %v: its group cannot write it", what, info.Mode().Perm()))
	}
	f, err := os.OpenFile(path, os.O_RDWR|os.O_APPEND, 0)
	if err != nil {
		if errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.EPERM) {
			return fail(broken("the group cannot write %s: %v", what, err))
		}
		return fail(unread("the file of the second uid was not opened: %v", err))
	}
	_, err = f.WriteString("two\n")
	if err = errors.Join(err, f.Close()); err != nil {
		return fail(unread("the file of the second uid was not written: %v", err))
	}
	return nil
}

// WorkLine is the result line of the Trial of `work`.
func WorkLine(r FunctionResult) string {
	b, _ := json.Marshal(r)
	return WorkPrefix + string(b)
}

// WorkMain runs `/manager work-trial --dir <folder> --step acl|file|read [--group <fsGroup>] [--result <file>]`:
// on the RuntimeClass of a Sandbox, each seat's file on /work is of the work group whatever the seat's own group
// is, and with a default ACL it is writable to the group whatever the seat's umask is (ADR-0005). Each step ends with 0 whatever it
// found: a step before the last one that ended with another code would hold the last one back, and the Trial
// would have no cause.
func WorkMain(args []string) int {
	fs := flag.NewFlagSet("work-trial", flag.ContinueOnError)
	dir := fs.String("dir", "/work", "the emptyDir that stands for /work")
	step := fs.String("step", "", "acl, file or read")
	group := fs.Int("group", -1, "the fsGroup of the pod, for the step read")
	result := fs.String("result", "/dev/termination-log", "the file of the result line, of the step read")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	var fault *FunctionResult
	switch *step {
	case workStepACL:
		fault = workACLStep(*dir, setDefaultACL, getDefaultACL)
	case workStepFile:
		fault = workFileStep(*dir)
	case workStepRead:
		groups, err := os.Getgroups()
		if err != nil {
			return write(WorkLine(unread("the groups of the process were not read: %v", err)), *result, os.Stdout)
		}
		if *group < 0 {
			_, _ = fmt.Fprintln(os.Stderr, "work-trial: the step read needs --group")
			return 2
		}
		return write(WorkLine(workReadStep(*dir, os.Geteuid(), append(groups, os.Getegid()), *group)), *result, os.Stdout)
	default:
		_, _ = fmt.Fprintf(os.Stderr, "work-trial: --step %q is not acl, file or read\n", *step)
		return 2
	}
	leaveWorkNote(*dir, *step, fault)
	return 0
}

// leaveWorkNote leaves the result of a step for the last one. The last one reads a note that is not
// there as Unread.
func leaveWorkNote(dir, step string, fault *FunctionResult) {
	b, _ := json.Marshal(workNoteOf{UID: os.Geteuid(), Fault: fault})
	path := filepath.Join(dir, workNote+step)
	err := os.WriteFile(path, b, 0o644)
	if err == nil {
		err = os.Chmod(path, 0o644)
	}
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "work-trial: the step %s left no result: %v\n", step, err)
	}
	_, _ = fmt.Fprintf(os.Stdout, "%s\n", b)
}
