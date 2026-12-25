/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// ADR-0001: `jr2 up` applies packages/cli/manifests/operator.yaml, the render of config/default
// (`just operator-manifest`). When config/ changes (a CRD, a role) and the file is not rendered
// again, `jr2 up` installs an operator of another design: for example one with no right on the
// Workspace objects that it must compose.
func TestThePackagedManifestIsTheRenderOfConfig(t *testing.T) {
	kubectl, err := exec.LookPath("kubectl")
	if err != nil {
		t.Skip("no kubectl to render config/default with")
	}
	want, err := exec.Command(kubectl, "kustomize", filepath.Join("..", "config", "default")).Output()
	if err != nil {
		t.Fatalf("kubectl kustomize: %v", err)
	}
	got, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "cli", "manifests", "operator.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(want) {
		t.Fatal("packages/cli/manifests/operator.yaml is not the render of packages/operator/config/default: " +
			"run `just operator-manifest` and commit the result")
	}
}
