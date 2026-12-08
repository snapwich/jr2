/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

// Command jr2-upload-pack is `origin`'s fetch url inside a Sandbox (ADR-0053):
//
//	jr2-upload-pack <service> <identity> [custodian-url]
//
// Git runs it through its built-in `ext::` transport and substitutes `%S` for
// the service, so nothing here is typed by a human. No image of jr2 builds it:
// the tests of the Harness's cut (packages/harness/test/cut-ext.test.ts and
// cut-lfs.test.ts) build it from this module.
//
// The logic is in internal/uploadpack; this file is the seat of os.Exit alone.
package main

import (
	"os"

	"github.com/snapwich/jr2/operator/internal/uploadpack"
)

func main() {
	os.Exit(uploadpack.Run(uploadpack.Options{Args: os.Args[1:]}))
}
