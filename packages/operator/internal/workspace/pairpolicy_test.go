/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/util/validation"
)

// pairPolicyFile is testdata/pair-policy.json: the contract of ADR-0089 for a controller of another
// owner, and the form that the Trial of the Fence uses (ADR-0084).
type pairPolicyFile struct {
	About  string `json:"about"`
	Labels struct {
		Pair  string `json:"pair"`
		Role  string `json:"role"`
		Trial string `json:"trial"`
	} `json:"labels"`
	Roles struct {
		Sandbox   string `json:"sandbox"`
		Command   string `json:"command"`
		Custodian string `json:"custodian"`
		// Script and Query are the pods of a function: of no pair, and behind one policy of the namespace that `jr2 up`
		// writes (ADR-0084).
		Script string `json:"script"`
		Query  string `json:"query"`
	} `json:"roles"`
	// Pair is the pair's id in the policies below.
	Pair string `json:"pair"`
	// Orchestrator and Operator are the labels of the other peers of the Custodian there.
	Orchestrator map[string]string `json:"orchestrator"`
	Operator     struct {
		Namespace string            `json:"namespace"`
		Labels    map[string]string `json:"labels"`
	} `json:"operator"`
	Policies struct {
		Sandbox   networkingv1.NetworkPolicySpec `json:"sandbox"`
		Command   networkingv1.NetworkPolicySpec `json:"command"`
		Custodian networkingv1.NetworkPolicySpec `json:"custodian"`
	} `json:"policies"`
}

const pairPolicyAbout = "The label keys of a pair and the form of its NetworkPolicies (ADR-0084, ADR-0089): what a controller of another " +
	"owner can build on, and what the Trial of the Fence uses, so that the Trial and a live pair cannot drift apart. The operator owns the form: " +
	"a test of packages/operator writes this file from the policies that it makes for a Workspace with an empty Egress list, no Held secret and no " +
	"Repo, whose pair has the id `pair` (go test ./internal/workspace -run PairPolicy -args -update). A Workspace with more of these adds " +
	"TCP ports to each rule that has port 443, and changes nothing else. `labels.trial` marks each object of the Trial, which the operator then " +
	"does not read as a pair's; no object of a live pair has it. `roles.script` and `roles.query` are the pods of a function, which are of no pair: the one policy of the namespace that closes " +
	"them selects these two (ADR-0084). A test of packages/cli reads this file."

// The form of a pair's policies is testdata/pair-policy.json. `-args -update` writes the file again: it
// is a contract, so a change of it is a decision (ADR-0089).
func TestThePairPolicyFile(t *testing.T) {
	in := input(t)
	in.Pair = "abcdefghijkl"
	in.F = &WorkspaceFacts{}
	if !ValidPairID(in.Pair) {
		t.Fatal("the file's pair is no id of a pair")
	}
	want := pairPolicyFile{About: pairPolicyAbout, Pair: in.Pair, Orchestrator: in.C.Orchestrator.PodLabels}
	want.Labels.Pair, want.Labels.Role, want.Labels.Trial = LabelPair, LabelRole, LabelTrial
	want.Roles.Sandbox, want.Roles.Command, want.Roles.Custodian = RoleSandbox, RoleCommand, RoleCustodian
	want.Roles.Script, want.Roles.Query = RoleScript, RoleQuery
	want.Operator.Namespace, want.Operator.Labels = in.Operator.Namespace, in.Operator.Labels
	want.Policies.Sandbox, want.Policies.Command, want.Policies.Custodian =
		SandboxPolicy(in).Spec, CommandPolicy(in).Spec, CustodianPolicy(in).Spec
	b, err := json.MarshalIndent(want, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "testdata", "pair-policy.json")
	if *update {
		if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	have, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (write it with -args -update)", err)
	}
	if !sameJSON(t, b, have) {
		t.Fatalf("the policies of a pair are not those of %s, which is a contract (ADR-0089); if the change is meant, write it with -args -update:\n%s", path, b)
	}
	for _, k := range []string{LabelPair, LabelRole, LabelTrial} {
		if errs := validation.IsQualifiedName(k); len(errs) > 0 {
			t.Errorf("%q is no label key: %v", k, errs)
		}
	}
	// The mark is on no object of a live pair, or the operator would not read its own.
	if _, ok := in.Labels(RoleSandbox)[LabelTrial]; ok {
		t.Error("a live pair has the mark of a Trial")
	}
}
