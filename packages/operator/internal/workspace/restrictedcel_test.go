/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/google/cel-go/cel"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/util/version"
	"k8s.io/apiserver/pkg/cel/environment"
)

// restrictedCELCases is packages/cli/testdata/restricted-cel.cases.json, which a test of packages/cli
// (docker-guard.test.ts) writes: the variables and the validations of the ValidatingAdmissionPolicy
// jr2-sandbox-privileged, and pods, each with the names of the validations that the CLI's
// TypeScript twin of the policy refuses for it (ADR-0085).
type restrictedCELCases struct {
	Variables   []struct{ Name, Expression string } `json:"variables"`
	Validations []struct{ Name, Expression string } `json:"validations"`
	Cases       []struct {
		Name    string         `json:"name"`
		Pod     map[string]any `json:"pod"`
		Refused []string       `json:"refused"`
	} `json:"cases"`
}

// TestTheRestrictedCELRefusesWhatTheTypeScriptRefuses: each case of packages/cli/testdata/restricted-cel.cases.json
// runs through the policy's CEL in the API server's CEL environment at the Kubernetes floor (1.30), as
// a ValidatingAdmissionPolicy runs it: the variables in their order, then each validation. The
// validations that fail are the ones that the CLI's TypeScript twin refuses, so the two forms of the
// policy cannot drift apart unseen (ADR-0085). The pod is untyped here: the API server also checks
// the expressions against the Pod's schema, which only the @kind tier does.
func TestTheRestrictedCELRefusesWhatTheTypeScriptRefuses(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "cli", "testdata", "restricted-cel.cases.json"))
	if err != nil {
		t.Fatalf("%v — packages/cli writes it with JR2_UPDATE_GOLDEN=1", err)
	}
	var file restrictedCELCases
	if err := json.Unmarshal(b, &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Validations) == 0 || len(file.Cases) == 0 {
		t.Fatal("the file holds no validation or no case")
	}
	envSet, err := environment.MustBaseEnvSet(version.MajorMinor(1, 30)).Extend(environment.VersionedOptions{
		IntroducedVersion: version.MajorMinor(1, 0),
		EnvOptions: []cel.EnvOption{
			cel.Variable("object", cel.DynType),
			cel.Variable("variables", cel.MapType(cel.StringType, cel.DynType)),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	env := envSet.NewExpressionsEnv()
	compile := func(name, expr string) cel.Program {
		ast, iss := env.Compile(expr)
		if iss.Err() != nil {
			t.Fatalf("%s: %v", name, iss.Err())
		}
		prg, err := env.Program(ast)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		return prg
	}
	vars := make([]cel.Program, len(file.Variables))
	for i, v := range file.Variables {
		vars[i] = compile("variable "+v.Name, v.Expression)
	}
	checks := make([]cel.Program, len(file.Validations))
	for i, v := range file.Validations {
		checks[i] = compile(v.Name, v.Expression)
	}
	for _, c := range file.Cases {
		values := map[string]any{}
		in := map[string]any{"object": c.Pod, "variables": values}
		for i, v := range file.Variables {
			out, _, err := vars[i].Eval(in)
			if err != nil {
				t.Fatalf("%s: variable %s: %v", c.Name, v.Name, err)
			}
			values[v.Name] = out
		}
		refused := []string{}
		for i, v := range file.Validations {
			out, _, err := checks[i].Eval(in)
			if err != nil {
				t.Fatalf("%s: %s: %v", c.Name, v.Name, err)
			}
			if ok, isBool := out.Value().(bool); !isBool {
				t.Fatalf("%s: %s: the value %v is not a bool", c.Name, v.Name, out)
			} else if !ok {
				refused = append(refused, v.Name)
			}
		}
		slices.Sort(refused)
		want := slices.Clone(c.Refused)
		slices.Sort(want)
		if !slices.Equal(refused, want) {
			t.Errorf("%s: the CEL refuses %v, the TypeScript refuses %v", c.Name, refused, want)
		}
	}
}

// TestTheDockerPodFile: packages/cli/testdata/sandbox-docker.pod.json is the pod that this operator
// composes for a Sandbox with Docker access. A test of packages/cli puts it into the cases of
// jr2-sandbox-privileged, so the CEL of the policy (above) admits what the operator composes: the
// node affinity to the Proof of a kernel of its own, in the form that the policy asks for (ADR-0085).
// `go test ./internal/workspace -run DockerPodFile -args -update` writes the file again.
func TestTheDockerPodFile(t *testing.T) {
	in := input(t)
	in.F.Docker = &DockerAccess{}
	in.Nodes = nodesOf(in.F, onKata)
	in.Nodes.Stale, in.Nodes.LeftOut = []string{"stale-node"}, []string{"left-out-node"}
	tm, err := SandboxTemplate(in, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	pod := corev1.Pod{ObjectMeta: tm.ObjectMeta, Spec: tm.Spec}
	pod.Name = in.WS.Name
	b, err := json.MarshalIndent(pod, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "..", "cli", "testdata", "sandbox-docker.pod.json")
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
		t.Fatalf("the pod of a Sandbox with Docker access is not the one of %s, which jr2-sandbox-privileged is tested with; write it with -args -update, "+
			"then write the policy's cases again with JR2_UPDATE_GOLDEN=1 in packages/cli:\n%s", path, b)
	}
}
