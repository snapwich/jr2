/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import "testing"

// TestTheEffectorsResources: the `effector` container asks for 50m and a
// memory request of 128Mi with a limit of 1Gi, an exception to request =
// limit, because it imports a push's bundle with `git index-pack` (ADR-0060).
func TestTheEffectorsResources(t *testing.T) {
	pod, err := CustodianPod(input(t), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range pod.Spec.Containers {
		if c.Name != "effector" {
			continue
		}
		r := c.Resources
		if r.Requests.Cpu().String() != "50m" || r.Requests.Memory().String() != "128Mi" ||
			r.Limits.Memory().String() != "1Gi" || !r.Limits.Cpu().IsZero() {
			t.Fatalf("the effector's resources: %+v", r)
		}
		return
	}
	t.Fatal("no effector container")
}

// TestEachEmptyDirOfTheCustodianHasASizeLimit: no volume of a Custodian pod can fill the node's
// disk or memory. Each emptyDir has a sizeLimit that holds what it is for (ADR-0060, ADR-0068):
// the Effector's scratch holds the largest Repo that the cache keeps (MaxRepoBytes, 5 GiB) and the
// largest bundle of a push (1 GiB) with room beside them; the conversations, the two /tmp folders
// and the empty trust folder hold much less.
func TestEachEmptyDirOfTheCustodianHasASizeLimit(t *testing.T) {
	want := map[string]string{
		"harness-keys": "1Mi", "proxy-keys": "16Mi", "effector-keys": "1Mi",
		"conversations": "1Gi", "harness-tmp": "1Gi", "effector-scratch": "10Gi", "effector-tmp": "1Gi",
		volTrust: "1Mi",
	}
	withTrust, noTrust := input(t), input(t)
	noTrust.C.Trust = ""
	for _, in := range []Input{withTrust, noTrust} {
		pod, err := CustodianPod(in, []string{"jr2-git-push-acme"})
		if err != nil {
			t.Fatal(err)
		}
		for _, v := range pod.Spec.Volumes {
			if v.EmptyDir == nil {
				continue
			}
			if v.EmptyDir.SizeLimit == nil {
				t.Fatalf("the emptyDir %s has no sizeLimit", v.Name)
			}
			if got := v.EmptyDir.SizeLimit.String(); got != want[v.Name] {
				t.Errorf("the emptyDir %s: sizeLimit %s, want %s", v.Name, got, want[v.Name])
			}
		}
	}
}
