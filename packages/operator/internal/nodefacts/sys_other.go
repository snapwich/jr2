//go:build !linux

/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import "errors"

func statKVM(string) (string, string) { return "unknown", "the read runs on Linux only" }

func vsockListeners() ([]Listener, error) { return nil, errors.New("the read runs on Linux only") }

func shmSize(string) (uint64, error) { return 0, errors.New("the read runs on Linux only") }
