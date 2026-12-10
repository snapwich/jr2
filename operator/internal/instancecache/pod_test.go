/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"slices"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
)

// TestThePodIsNotRootNotPrivilegedAndMountsNothingOfTheNode: the cache is
// one pod with a volume, which runs jr2's code and git with no privilege
// (ADR-0051), and its policy admits the Custodians alone (ADR-0084).
func TestThePodIsNotRootNotPrivilegedAndMountsNothingOfTheNode(t *testing.T) { //nolint:gocyclo // one assertion for each field that an ADR states
	sts, svc, np := Objects(Shape{Namespace: "jr2-x", Image: "img", ConfigMap: "jr2-repo-cache",
		CredentialSecrets: []string{"jr2-git-0a1b2c3d", "jr2-git-ssh"}})
	pod := sts.Spec.Template.Spec
	if *pod.AutomountServiceAccountToken || pod.HostNetwork || pod.HostPID || pod.HostIPC {
		t.Fatal("the pod reaches the API server or the node")
	}
	for _, v := range pod.Volumes {
		if v.HostPath != nil {
			t.Fatalf("the volume %s is a folder of the node", v.Name)
		}
	}
	// The cache needs no caller token: its NetworkPolicy is the gate
	// (ADR-0051, ADR-0084). It mounts the clone Secrets alone.
	for _, v := range pod.Volumes {
		if v.Secret != nil && !strings.HasPrefix(v.Secret.SecretName, "jr2-git-") {
			t.Fatalf("the pod mounts the Secret %s, which is not a clone Secret", v.Secret.SecretName)
		}
	}
	if slices.ContainsFunc(pod.Containers[0].Args, func(a string) bool { return strings.Contains(a, "token") }) {
		t.Fatalf("the cache's arguments name a token: %v", pod.Containers[0].Args)
	}
	if len(pod.InitContainers) != 0 || len(pod.Containers) != 1 {
		t.Fatal("the pod has a container beside the cache")
	}
	sc := pod.Containers[0].SecurityContext
	if !*sc.RunAsNonRoot || *sc.RunAsUser == 0 || *sc.Privileged || *sc.AllowPrivilegeEscalation ||
		!*sc.ReadOnlyRootFilesystem || !slices.Equal(sc.Capabilities.Drop, []corev1.Capability{"ALL"}) ||
		len(sc.Capabilities.Add) != 0 {
		t.Fatalf("the container's security context is %+v", sc)
	}
	if svc.Spec.Ports[0].Port != Port || svc.Spec.Ports[0].TargetPort.IntVal != Port ||
		pod.Containers[0].Ports[0].ContainerPort != Port {
		t.Fatal("the Service's port, its target port and the container's port are not one number")
	}
	in := np.Spec.Ingress
	if len(in) != 1 || len(in[0].From) != 1 || in[0].From[0].PodSelector == nil ||
		in[0].From[0].PodSelector.MatchLabels[CallerLabel] != CallerRole || in[0].From[0].NamespaceSelector != nil ||
		in[0].From[0].IPBlock != nil || len(in[0].Ports) != 1 || in[0].Ports[0].Port.IntVal != Port {
		t.Fatalf("the ingress admits more than the Custodians of the Instance: %+v", in)
	}
	// No egress rule: the cache's egress is open, as a Custodian's is, and its
	// dial guard decides each address (ADR-0051, ADR-0084). A rule for an
	// address range does not mean the same on each CNI.
	if len(np.Spec.Egress) != 0 || !slices.Equal(np.Spec.PolicyTypes, []networkingv1.PolicyType{networkingv1.PolicyTypeIngress}) {
		t.Fatalf("the policy governs the cache's egress: %v %+v", np.Spec.PolicyTypes, np.Spec.Egress)
	}
}

// TestThePodHasTheControlClass: the cache is needed by every run, so its pod
// is in the Instance's control class, `jr2-control` unless the Instance names
// its own (ADR-0060).
func TestThePodHasTheControlClass(t *testing.T) {
	sts, _, _ := Objects(Shape{Namespace: "jr2-x", Image: "img", ConfigMap: "jr2-repo-cache"})
	if got := sts.Spec.Template.Spec.PriorityClassName; got != "jr2-control" {
		t.Fatalf("the default class: %q", got)
	}
	sts, _, _ = Objects(Shape{Namespace: "jr2-x", Image: "img", ConfigMap: "jr2-repo-cache", PriorityClass: "corp-control"})
	if got := sts.Spec.Template.Spec.PriorityClassName; got != "corp-control" {
		t.Fatalf("the Instance's class: %q", got)
	}
}
