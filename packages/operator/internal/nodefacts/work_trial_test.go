/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// A test runs as one user, so it cannot make the file of a second uid. It makes the pod's three steps in
// one folder, and says to the last step that its uid is another one than the file's owner.
func workDir(t *testing.T, acl *FunctionResult, prepare func(dir string)) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, workFolder), 0o775); err != nil {
		t.Fatal(err)
	}
	leaveWorkNote(dir, workStepACL, acl)
	if prepare != nil {
		prepare(dir)
	}
	return dir
}

// fileOf makes the file in the folder with the mode, and the one at the root with the group's rights.
func fileOf(t *testing.T, dir string, mode os.FileMode) { filesOf(t, dir, mode, 0o664) }

func filesOf(t *testing.T, dir string, inFolder, atRoot os.FileMode) {
	t.Helper()
	for path, mode := range map[string]os.FileMode{filepath.Join(dir, workFolder, workFile): inFolder, filepath.Join(dir, workGroupFile): atRoot} {
		if err := os.WriteFile(path, []byte("one\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
	}
	leaveWorkNote(dir, workStepFile, nil)
}

func TestWorkReadStep(t *testing.T) {
	other, gid := os.Getuid()+1, os.Getgid()
	groups := []int{gid}
	fault, unset := broken("the file system takes no default ACL"), unread("the default ACL was not set")
	for _, tc := range []struct {
		name   string
		dir    string
		uid    int
		groups []int
		group  int
		want   string
		why    string
	}{
		{"the group can write the file", workDir(t, nil, func(d string) { fileOf(t, d, 0o664) }), other, groups, gid, Works, ""},
		{"the ACL was not applied", workDir(t, nil, func(d string) { fileOf(t, d, 0o600) }), other, groups, gid, WorksForGroup, "in a folder with a default ACL has the mode"},
		{"the group can only read", workDir(t, nil, func(d string) { fileOf(t, d, 0o644) }), other, groups, gid, WorksForGroup, "its group cannot write"},
		{"the file system takes no ACL", workDir(t, &fault, func(d string) { fileOf(t, d, 0o600) }), other, groups, gid, WorksForGroup, "takes no default ACL"},
		{"the ACL was not tried", workDir(t, &unset, func(d string) { fileOf(t, d, 0o600) }), other, groups, gid, Unread, "was not set"},
		{"no ACL, and the group cannot write a file that was made for it", workDir(t, &fault, func(d string) { filesOf(t, d, 0o600, 0o644) }), other, groups, gid, Broken, "for its group on the volume has the mode"},
		{"the ACL works, and the group cannot write a file that was made for it", workDir(t, nil, func(d string) { filesOf(t, d, 0o664, 0o644) }), other, groups, gid, Broken, "for its group on the volume has the mode"},
		{"no ACL, and the volume is not of the group", workDir(t, &fault, func(d string) { fileOf(t, d, 0o600) }), other, append(groups, gid+1), gid + 1, Broken, "not of the pod's fsGroup"},
		{"no ACL, and the process is not in the group", workDir(t, &fault, func(d string) { fileOf(t, d, 0o600) }), other, []int{gid + 1}, gid, Broken, "is not in the group"},
		{"the second uid is the first", workDir(t, nil, func(d string) { fileOf(t, d, 0o664) }), os.Getuid(), groups, gid, Unread, "also the one of the step"},
		{"root", workDir(t, nil, func(d string) { fileOf(t, d, 0o664) }), 0, groups, gid, Unread, "runs as root"},
		{"the runtime did not give the fsGroup to the volume", workDir(t, nil, func(d string) { fileOf(t, d, 0o664) }), other, []int{gid, gid + 1}, gid + 1, Broken, "not of the pod's fsGroup"},
		{"the runtime did not give the fsGroup to the process", workDir(t, nil, func(d string) { fileOf(t, d, 0o664) }), other, []int{gid + 1}, gid, Broken, "a container of the pod is not in the group"},
		{"the step `file` did not run", workDir(t, nil, nil), other, groups, gid, Unread, "the step `file` left no result"},
		{"no step ran", t.TempDir(), other, groups, gid, Unread, "the step `acl` left no result"},
		{"no file", workDir(t, nil, func(d string) { leaveWorkNote(d, workStepFile, nil) }), other, groups, gid, Unread, "was not read"},
		{"a note that is no note", workDir(t, nil, func(d string) {
			if err := os.WriteFile(filepath.Join(d, workNote+workStepFile), []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}
		}), other, groups, gid, Unread, "not of the format"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := workReadStep(tc.dir, tc.uid, tc.groups, tc.group); got.Result != tc.want || !strings.Contains(got.Why, tc.why) || (got.Why == "") != (tc.want == Works) {
				t.Fatalf("got %+v, want %s with %q", got, tc.want, tc.why)
			}
		})
	}
}

func TestWorkACLStep(t *testing.T) {
	set := func(err error) func(string, []byte) error { return func(string, []byte) error { return err } }
	get := func(v []byte, err error) func(string) ([]byte, error) {
		return func(string) ([]byte, error) { return v, err }
	}
	for _, tc := range []struct {
		name string
		set  func(string, []byte) error
		get  func(string) ([]byte, error)
		want string
	}{
		{"set and kept", set(nil), get(workACL, nil), ""},
		{"a file system with no ACL", set(syscall.ENOTSUP), get(nil, nil), Broken},
		{"set and not kept", set(nil), get(nil, nil), Broken},
		{"a refusal of another cause", set(syscall.EPERM), get(nil, nil), Unread},
		{"set and not read", set(nil), get(nil, errors.New("no")), Unread},
	} {
		got := workACLStep(t.TempDir(), tc.set, tc.get)
		if (got == nil) != (tc.want == "") || (got != nil && (got.Result != tc.want || got.Why == "")) {
			t.Errorf("%s: got %+v, want %q", tc.name, got, tc.want)
		}
	}
	if got := workACLStep(filepath.Join(t.TempDir(), "none"), set(nil), get(workACL, nil)); got == nil || got.Result != Unread {
		t.Errorf("no folder: got %+v, want %s", got, Unread)
	}
}

// The three steps on this machine's own file system, with the real calls.
func TestTheStepsOfWorkOnARealFolder(t *testing.T) {
	dir := t.TempDir()
	if fault := workACLStep(dir, setDefaultACL, getDefaultACL); fault != nil {
		t.Skipf("the file system of the test's folder takes no default ACL: %+v", fault)
	}
	leaveWorkNote(dir, workStepACL, nil)
	leaveWorkNote(dir, workStepFile, workFileStep(dir))
	if got := workReadStep(dir, os.Getuid()+1, []int{os.Getgid()}, os.Getgid()); got.Result != Works {
		t.Fatalf("got %+v", got)
	}
	// The same steps with no ACL: the umask of the second uid takes the group's rights.
	bare := workDir(t, nil, nil)
	leaveWorkNote(bare, workStepFile, workFileStep(bare))
	if got := workReadStep(bare, os.Getuid()+1, []int{os.Getgid()}, os.Getgid()); got.Result != WorksForGroup {
		t.Fatalf("with no ACL: got %+v, want %s", got, WorksForGroup)
	}
}

// The step `acl` makes no setgid bit of its own: a volume with none must stay visible to the last step.
func TestWorkACLStepKeepsTheSetgidBitThatTheVolumeGave(t *testing.T) {
	for _, bit := range []os.FileMode{0, os.ModeSetgid} {
		dir := t.TempDir()
		if err := os.Chmod(dir, 0o775|bit); err != nil {
			t.Fatal(err)
		}
		ok := func(string, []byte) error { return nil }
		if fault := workACLStep(dir, ok, func(string) ([]byte, error) { return workACL, nil }); fault != nil {
			t.Fatalf("got %+v", fault)
		}
		info, err := os.Lstat(filepath.Join(dir, workFolder))
		if err != nil || info.Mode()&os.ModeSetgid != bit || info.Mode().Perm() != 0o775 {
			t.Fatalf("volume with %v: the folder has %v (%v)", bit, info.Mode(), err)
		}
	}
}

func TestWorkMainRefusesAnUnknownStep(t *testing.T) {
	for _, args := range [][]string{nil, {"--step", "write"}, {"--step", "read"}, {"--unknown"}} {
		if code := WorkMain(args); code != 2 {
			t.Errorf("%q: exit %d, want 2", args, code)
		}
	}
}

func TestFunctionLines(t *testing.T) {
	if got, want := WorkLine(FunctionResult{Result: Works}), `jr2.work-trial {"result":"works"}`; got != want {
		t.Errorf("got %s, want %s", got, want)
	}
	if got, want := DockerLine(broken("no overlay")), `jr2.docker-read {"result":"broken","why":"no overlay"}`; got != want {
		t.Errorf("got %s, want %s", got, want)
	}
}
