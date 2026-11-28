/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package repoview

import (
	"errors"
	"strings"
	"testing"
)

const base = `22 1 0:21 / / rw,relatime shared:1 - overlay overlay rw
30 22 0:40 / /host rw,relatime shared:2 - ext4 /dev/sda1 rw
`

// fake is a node whose mounts the test scripts: each bind adds a line, each unmount takes the last.
type fake struct {
	lines  []string
	calls  []string
	failRO bool
}

func (f *fake) ops() ops {
	return ops{
		mountinfo: func() (string, error) { return base + strings.Join(f.lines, ""), nil },
		mkdirAll:  func(dir string) error { f.calls = append(f.calls, "mkdir "+dir); return nil },
		bind: func(source, target string) error {
			f.calls = append(f.calls, "bind "+source+" "+target)
			// A bind copies the flags of the mount of its source.
			flags := "rw"
			if _, ro, _ := mountAt(base+strings.Join(f.lines, ""), source); ro {
				flags = "ro"
			}
			f.lines = append(f.lines, "40 30 0:40 /repos "+target+" "+flags+",relatime shared:2 - ext4 /dev/sda1 rw\n")
			return nil
		},
		readOnly: func(target string) error {
			f.calls = append(f.calls, "ro "+target)
			if f.failRO {
				return errors.New("EPERM")
			}
			for i := len(f.lines) - 1; i >= 0; i-- {
				if strings.Contains(f.lines[i], " "+target+" ") {
					f.lines[i] = strings.Replace(f.lines[i], " rw,relatime", " ro,nosuid,nodev,relatime", 1)
					return nil
				}
			}
			return errors.New("EINVAL")
		},
		unmount: func(target string) error {
			f.calls = append(f.calls, "umount "+target)
			for i := len(f.lines) - 1; i >= 0; i-- {
				if strings.Contains(f.lines[i], " "+target+" ") {
					f.lines = append(f.lines[:i], f.lines[i+1:]...)
					return nil
				}
			}
			return errNotMounted
		},
		rmdir: func(dir string) error { f.calls = append(f.calls, "rmdir "+dir); return nil },
	}
}

func TestMakeViewBindsOnceAndReadOnly(t *testing.T) {
	f := &fake{}
	state, err := makeView(f.ops(), "/host/repos", "/stage", "/host/view")
	if err != nil || state != "made" {
		t.Fatalf("first start: %q %v", state, err)
	}
	if mounted, ro, n := mountAt(base+strings.Join(f.lines, ""), "/host/view"); !mounted || !ro || n != 1 {
		t.Fatalf("after the first start: mounted=%v ro=%v count=%d", mounted, ro, n)
	}
	// A second start finds the view and makes no second mount on top of it.
	state, err = makeView(f.ops(), "/host/repos", "/stage", "/host/view")
	if err != nil || state != "present" {
		t.Fatalf("second start: %q %v", state, err)
	}
	if _, _, n := mountAt(base+strings.Join(f.lines, ""), "/host/view"); n != 1 {
		t.Fatalf("a second start made a second mount: %d", n)
	}
}

func TestMakeViewMakesAWritableViewAgain(t *testing.T) {
	f := &fake{lines: []string{"40 30 0:40 /repos /host/view rw,relatime shared:2 - ext4 /dev/sda1 rw\n"}}
	state, err := makeView(f.ops(), "/host/repos", "/stage", "/host/view")
	if err != nil || state != "remade" {
		t.Fatalf("%q %v", state, err)
	}
	if mounted, ro, n := mountAt(base+strings.Join(f.lines, ""), "/host/view"); !mounted || !ro || n != 1 {
		t.Fatalf("mounted=%v ro=%v count=%d: %v", mounted, ro, n, f.calls)
	}
}

// The view is never remounted: a remount does not reach the node. It is a bind of a stage that is read-only already,
// and the stage goes after.
func TestMakeViewBindsAReadOnlyStage(t *testing.T) {
	f := &fake{}
	if _, err := makeView(f.ops(), "/host/repos", "/stage", "/host/view"); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"mkdir /host/repos", "mkdir /stage", "mkdir /host/view",
		"bind /host/repos /stage", "ro /stage", "bind /stage /host/view", "umount /stage", "umount /stage",
	}
	if strings.Join(f.calls, "|") != strings.Join(want, "|") {
		t.Fatalf("%v", f.calls)
	}
	if mounted, _, _ := mountAt(base+strings.Join(f.lines, ""), "/stage"); mounted {
		t.Fatal("the stage stayed")
	}
}

func TestMakeViewThatCannotBeReadOnlyLeavesNoView(t *testing.T) {
	f := &fake{failRO: true}
	if _, err := makeView(f.ops(), "/host/repos", "/stage", "/host/view"); err == nil {
		t.Fatal("a view that stays writable must fail")
	}
	if mounted, _, _ := mountAt(base+strings.Join(f.lines, ""), "/host/view"); mounted {
		t.Fatalf("a writable view stayed: %v", f.calls)
	}
}

func TestRemoveView(t *testing.T) {
	f := &fake{}
	if _, err := makeView(f.ops(), "/host/repos", "/stage", "/host/view"); err != nil {
		t.Fatal(err)
	}
	state, err := removeView(f.ops(), "/host/view")
	if err != nil || state != "removed" {
		t.Fatalf("%q %v", state, err)
	}
	if mounted, _, _ := mountAt(base+strings.Join(f.lines, ""), "/host/view"); mounted {
		t.Fatal("the view is still mounted")
	}
	state, err = removeView(f.ops(), "/host/view")
	if err != nil || state != "absent" {
		t.Fatalf("a second removal: %q %v", state, err)
	}
}

func TestMountAtReadsEscapedPaths(t *testing.T) {
	info := "40 30 0:40 /x /host/a\\040b ro,relatime - ext4 /dev/sda1 rw\n"
	if mounted, ro, _ := mountAt(info, "/host/a b"); !mounted || !ro {
		t.Fatalf("mounted=%v ro=%v", mounted, ro)
	}
}
