//go:build !linux

/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import "errors"

var errLinuxOnly = errors.New("the Trial runs on Linux only")

func setDefaultACL(string, []byte) error   { return errLinuxOnly }
func getDefaultACL(string) ([]byte, error) { return nil, errLinuxOnly }
func personality(uint32) (uint32, error)   { return 0, errLinuxOnly }

var filters = packetFilters{
	nfTables: func() error { return errLinuxOnly },
	ipTables: func() error { return errLinuxOnly },
}

var overlay = overlayMounts{
	mount:   func(string, string) error { return errLinuxOnly },
	unmount: func(string) error { return errLinuxOnly },
}
