//go:build linux

/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package repoview

import (
	"errors"
	"os"
	"syscall"
)

func system() ops {
	return ops{
		mountinfo: func() (string, error) {
			b, err := os.ReadFile("/proc/self/mountinfo")
			return string(b), err
		},
		mkdirAll: func(dir string) error { return os.MkdirAll(dir, 0o755) },
		bind:     func(source, target string) error { return syscall.Mount(source, target, "", syscall.MS_BIND, "") },
		readOnly: func(target string) error {
			flags := uintptr(syscall.MS_BIND | syscall.MS_REMOUNT | syscall.MS_RDONLY | syscall.MS_NOSUID | syscall.MS_NODEV)
			return syscall.Mount("", target, "", flags, "")
		},
		unmount: func(target string) error {
			err := syscall.Unmount(target, 0)
			if errors.Is(err, syscall.EINVAL) {
				return errNotMounted
			}
			if errors.Is(err, syscall.ENOENT) {
				return errNotMounted
			}
			return err
		},
		rmdir: func(dir string) error { return syscall.Rmdir(dir) },
	}
}
