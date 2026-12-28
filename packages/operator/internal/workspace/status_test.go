/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import "testing"

func TestTellsSandboxReadsTheVersionsThatVendorsWrite(t *testing.T) {
	for v, want := range map[string]bool{
		"v1.36.0":              true,
		"v1.36.2+k3s1":         true,
		"v1.36.1-gke.1234000":  true,
		"v1.36.0-eks-1a2b3c4":  true,
		"v1.37.0-alpha.1":      true,
		"v2.0.0":               true,
		"v1.36.0-beta.0":       true,
		"v1.36.0-alpha.2":      false,
		"v1.35.9":              false,
		"v1.35.9+k3s1":         false,
		"v1.35.9-eks-1a2b3c4":  false,
		"v1.33.0":              false,
		"":                     false,
		"unknown":              false,
		"v1.36":                false,
		"v1.36.x":              false,
		"kubelet v1.36.1 fork": false,
	} {
		if got := TellsSandbox(v); got != want {
			t.Errorf("TellsSandbox(%q) = %v, want %v", v, got, want)
		}
	}
}
