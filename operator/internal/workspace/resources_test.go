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
