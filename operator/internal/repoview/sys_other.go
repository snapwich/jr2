//go:build !linux

/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package repoview

import "errors"

func system() ops {
	fail := errors.New("the view runs on Linux only")
	return ops{
		mountinfo: func() (string, error) { return "", fail },
		mkdirAll:  func(string) error { return fail },
		bind:      func(string, string) error { return fail },
		readOnly:  func(string) error { return fail },
		unmount:   func(string) error { return fail },
		rmdir:     func(string) error { return fail },
	}
}
