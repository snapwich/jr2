/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"slices"
	"strconv"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
)

// otherPorts is the example with a Workspace that reaches `proxy` on ports other than 80 and 443:
// a raw SSH host on 22, a granted Held secret bound to a host on 9443, an HTTPS Repo on 3443, and
// an SSH Repo on 2222, which the Sandbox fetches on 443 through the cache (ADR-0053).
func otherPorts(t *testing.T) Input {
	t.Helper()
	data := edit(t, func(m map[string]any) {
		p := coder(m)["proxy"].(map[string]any)
		p["egress"] = append(p["egress"].([]any), map[string]any{"host": "seed.jr2-e2e-seed.svc.cluster.local", "port": 22, "raw": true})
		held := p["held"].([]any)
		held[0].(map[string]any)["hosts"] = []any{"api.github.com", "api.example.com:9443"}
		p["repos"] = append(p["repos"].([]any),
			map[string]any{"slot": "lib", "url": "https://git.example.com:3443/acme/lib.git"},
			map[string]any{"slot": "ssh", "url": "ssh://git@git.example.com:2222/acme/ssh.git"})
	})
	c, err := ParseConverged(data, "0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	in := input(t)
	f := c.Workspaces["ticket/coder"]
	in.C, in.F = c, &f
	return in
}

func policyPorts(ps []networkingv1.NetworkPolicyPort) []string {
	out := make([]string, 0, len(ps))
	for _, p := range ps {
		out = append(out, string(*p.Protocol)+"/"+p.Port.String())
	}
	return out
}

// TestEachPortOfTheSandboxIsOpen: each port where `proxy` serves the Sandbox is a port of the
// Service, of the `proxy` container, of the Sandbox's policy, of the Command pods' policy and of
// the Custodian's ingress rules for both (ADR-0084): a port that one of them lacks gets no answer.
func TestEachPortOfTheSandboxIsOpen(t *testing.T) { //nolint:gocyclo // one assertion for each object that ADR-0084 states
	in := otherPorts(t)
	if got := SandboxPorts(in.F); !slices.Equal(got, []int32{22, 80, 443, 3443, 9443}) {
		t.Fatalf("the ports of proxy for the Sandbox: %v", got)
	}
	pod, err := CustodianPod(in, nil)
	if err != nil {
		t.Fatal(err)
	}
	var proxy corev1.Container
	for _, c := range pod.Spec.Containers {
		if c.Name == "proxy" {
			proxy = c
		}
	}
	svc := Service(in)
	sp, cmd, cp := SandboxPolicy(in), CommandPolicy(in), CustodianPolicy(in)
	for _, n := range []int32{22, 3443, 9443} {
		tcp := "TCP/" + strconv.Itoa(int(n))
		if !slices.ContainsFunc(svc.Spec.Ports, func(p corev1.ServicePort) bool {
			return p.Port == n && p.TargetPort.IntVal == n && p.Protocol == corev1.ProtocolTCP
		}) {
			t.Errorf("the Service lacks %d: %+v", n, svc.Spec.Ports)
		}
		if !slices.ContainsFunc(proxy.Ports, func(p corev1.ContainerPort) bool { return p.ContainerPort == n }) {
			t.Errorf("the proxy container lacks %d: %+v", n, proxy.Ports)
		}
		for name, ps := range map[string][]networkingv1.NetworkPolicyPort{
			"the Sandbox's policy": sp.Spec.Egress[0].Ports, "the Command pods' policy": cmd.Spec.Egress[0].Ports,
			"the Custodian's rule for its Sandbox": cp.Spec.Ingress[0].Ports, "the Custodian's rule for the Command pods": cp.Spec.Ingress[1].Ports,
		} {
			if !slices.Contains(policyPorts(ps), tcp) {
				t.Errorf("%s lacks %s: %v", name, tcp, policyPorts(ps))
			}
		}
	}
	// The SSH Repo's port is the remote's, which the cache dials; the Sandbox fetches on 443.
	if slices.ContainsFunc(svc.Spec.Ports, func(p corev1.ServicePort) bool { return p.Port == 2222 }) {
		t.Error("the Service carries the SSH Repo's port, which only the cache dials")
	}
	// The Service's port names are unique, as Kubernetes requires.
	names := map[string]bool{}
	for _, p := range svc.Spec.Ports {
		if names[p.Name] {
			t.Errorf("the Service has the port name %s two times", p.Name)
		}
		names[p.Name] = true
	}
}

// TestAPortOfTheCustodianIsRefused: an Egress entry, a granted host or a Repo on a port of the
// Custodian's own listeners would race that listener, so the operator refuses it, as `jr2 up` and
// `proxy` do (ADR-0084).
func TestAPortOfTheCustodianIsRefused(t *testing.T) {
	for name, f := range map[string]func(p map[string]any){
		"egress": func(p map[string]any) {
			p["egress"] = append(p["egress"].([]any), map[string]any{"host": "a.example.com", "port": PortGuestEffector})
		},
		"held": func(p map[string]any) {
			p["held"].([]any)[0].(map[string]any)["hosts"] = []any{"api.github.com:8079"}
		},
		"repo": func(p map[string]any) {
			p["repos"] = append(p["repos"].([]any), map[string]any{"slot": "lib", "url": "https://git.example.com:8443/acme/lib.git"})
		},
		"dns": func(p map[string]any) {
			p["egress"] = append(p["egress"].([]any), map[string]any{"host": "a.example.com", "port": PortDNS})
		},
	} {
		t.Run(name, func(t *testing.T) {
			data := edit(t, func(m map[string]any) { f(coder(m)["proxy"].(map[string]any)) })
			_, err := ParseConverged(data, "0123456789ab")
			if err == nil || !strings.Contains(err.Error(), "a port of the Custodian") {
				t.Fatalf("refusal: %v", err)
			}
		})
	}
}
