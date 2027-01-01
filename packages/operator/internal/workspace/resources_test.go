/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import "testing"

// TestTheCustodianAsksForItsMeasuredRequests: the Custodian of a Sandbox asks for 150m and 1Gi,
// the numbers that ADR-0060 sets from its measure: `harness` 100m / 768Mi, with a memory limit equal
// to its request, and `proxy` and `effector` 25m / 128Mi each, with a memory limit of 1Gi. These two
// are exceptions to request = limit: `proxy` because the socket buffers of a stream whose client
// stops reading count to it, `effector` because it imports a push's bundle with `git index-pack`.
// No container has a CPU limit.
func TestTheCustodianAsksForItsMeasuredRequests(t *testing.T) {
	pod, err := CustodianPod(input(t), nil)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string][3]string{
		"harness":  {"100m", "768Mi", "768Mi"},
		"proxy":    {"25m", "128Mi", "1Gi"},
		"effector": {"25m", "128Mi", "1Gi"},
	}
	var cpu, memory int64
	for _, c := range pod.Spec.Containers {
		w, ok := want[c.Name]
		if !ok {
			t.Fatalf("a container that the test does not know: %s", c.Name)
		}
		r := c.Resources
		if r.Requests.Cpu().String() != w[0] || r.Requests.Memory().String() != w[1] ||
			r.Limits.Memory().String() != w[2] || !r.Limits.Cpu().IsZero() {
			t.Errorf("the resources of %s: %+v, want cpu %s, memory %s, memory limit %s and no cpu limit", c.Name, r, w[0], w[1], w[2])
		}
		cpu += r.Requests.Cpu().MilliValue()
		memory += r.Requests.Memory().Value()
		delete(want, c.Name)
	}
	if len(want) != 0 {
		t.Fatalf("containers that the pod does not have: %v", want)
	}
	if cpu != 150 || memory != 1<<30 {
		t.Fatalf("the Custodian asks for %dm and %d bytes, want 150m and 1Gi", cpu, memory)
	}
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
		pod, err := CustodianPod(in, []PushFolder{*in.C.GitCredentials[0].Push})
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
