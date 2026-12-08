/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"slices"
	"strings"
	"testing"
)

// withHarnessEnv puts a `harnessEnv` in the example.
func withHarnessEnv(t *testing.T, env []any, envFrom []any) string {
	t.Helper()
	return edit(t, func(m map[string]any) {
		he := map[string]any{}
		if env != nil {
			he["env"] = env
		}
		if envFrom != nil {
			he["envFrom"] = envFrom
		}
		m["harnessEnv"] = he
	})
}

func literal(name string) map[string]any {
	return map[string]any{"name": name, "valueFrom": map[string]any{
		"secretKeyRef": map[string]any{"name": HarnessEnvSecret, "key": name},
	}}
}

// `harness.env` and `harness.envFrom` reach the `harness` container of a Workspace's Custodian, and
// no other container of the pair (ADR-0059, ADR-0076). jr2's own env comes after the user's, so a
// name of both is jr2's, and Kubernetes gives each `env` entry the higher place over an `envFrom`
// key of the same name.
func TestTheHarnessEnvReachesTheHarnessContainerAlone(t *testing.T) {
	data := withHarnessEnv(t,
		[]any{literal("E2E_HARNESS_MARK"), map[string]any{"name": "TEAM_REGION", "valueFrom": map[string]any{
			"configMapKeyRef": map[string]any{"name": "team", "key": "region"},
		}}},
		[]any{map[string]any{"secretRef": map[string]any{"name": "team-env"}}, map[string]any{"prefix": "GW_", "configMapRef": map[string]any{"name": "gw"}}})
	c, err := ParseConverged(data, "0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	in := input(t)
	in.C = c
	pod, err := CustodianPod(in, []string{"jr2-git-push-acme"})
	if err != nil {
		t.Fatal(err)
	}
	var harness []string
	for _, ctr := range pod.Spec.Containers {
		names := []string{}
		for _, e := range ctr.Env {
			names = append(names, e.Name)
		}
		has := slices.Contains(names, "E2E_HARNESS_MARK") || slices.Contains(names, "TEAM_REGION") || len(ctr.EnvFrom) > 0
		if ctr.Name != "harness" {
			if has {
				t.Errorf("the container %s gets harness.env: %v %+v", ctr.Name, names, ctr.EnvFrom)
			}
			continue
		}
		harness = names
		if len(ctr.EnvFrom) != 2 || ctr.EnvFrom[0].SecretRef.Name != "team-env" || ctr.EnvFrom[1].Prefix != "GW_" {
			t.Fatalf("the harness container's envFrom: %+v", ctr.EnvFrom)
		}
	}
	if len(harness) < 3 || harness[0] != "E2E_HARNESS_MARK" || harness[1] != "TEAM_REGION" {
		t.Fatalf("the user's env is not first in the harness container: %v", harness)
	}
	// Each of jr2's own names is an `env` entry after the user's: it wins over an `envFrom` key and
	// over an earlier entry of the same name.
	for _, own := range []string{EnvPlacement, EnvOrchestratorKey, EnvGuestValue, EnvKeyDir, EnvHarnessJSON} {
		if i := slices.Index(harness, own); i < 2 {
			t.Errorf("%s is not after the user's env: %v", own, harness)
		}
	}
	tm, err := SandboxTemplate(in, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	for _, ctr := range append(tm.Spec.Containers, tm.Spec.InitContainers...) {
		for _, e := range ctr.Env {
			if e.Name == "E2E_HARNESS_MARK" || e.Name == "TEAM_REGION" {
				t.Errorf("the Sandbox's container %s gets harness.env %s", ctr.Name, e.Name)
			}
		}
		if len(ctr.EnvFrom) > 0 {
			t.Errorf("the Sandbox's container %s gets an envFrom: %+v", ctr.Name, ctr.EnvFrom)
		}
	}
}

// The operator checks the names of `harness.env` and the refs of both lists at converge, as `jr2 up`
// does first: it trusts no value of the converged config that it can check (ADR-0059, ADR-0076).
func TestTheHarnessEnvRefusals(t *testing.T) {
	tab := readReservedEnvTable(t)
	refused := append(tab.names("trust", "proxy", "loader"), "HOME", "JR2_MENU_ONLY", "https_proxy")
	for _, name := range refused {
		_, err := ParseConverged(withHarnessEnv(t, []any{literal(name)}, nil), "0123456789ab")
		if err == nil || !strings.Contains(err.Error(), "harnessEnv.env[0].name "+name) {
			t.Errorf("harness.env %s: %v", name, err)
		}
	}
	for _, name := range append(tab.names("container", "domain"), "E2E_HARNESS_MARK") {
		if name == "HOME" || strings.HasPrefix(name, "JR2_") {
			continue
		}
		if _, err := ParseConverged(withHarnessEnv(t, []any{literal(name)}, nil), "0123456789ab"); err != nil {
			t.Errorf("harness.env %s is refused: %v", name, err)
		}
	}
	cases := map[string]struct {
		env, envFrom []any
		want         string
	}{
		"a value in the ConfigMap": {[]any{map[string]any{"name": "A", "value": "x"}}, nil, "harnessEnv.env[0] has a value"},
		"no valueFrom":             {[]any{map[string]any{"name": "A"}}, nil, "harnessEnv.env[0] has no valueFrom"},
		"a name two times":         {[]any{literal("A"), literal("A")}, nil, "set two times"},
		"a held key": {[]any{map[string]any{"name": "A", "valueFrom": map[string]any{
			"secretKeyRef": map[string]any{"name": "user-linear", "key": "token"},
		}}}, nil, `reads Secret "user-linear"`},
		"a push Secret": {[]any{map[string]any{"name": "A", "valueFrom": map[string]any{
			"secretKeyRef": map[string]any{"name": "jr2-git-push-acme-app", "key": "password"},
		}}}, nil, `reads Secret "jr2-git-push-acme-app"`},
		"a held Secret by envFrom": {nil, []any{map[string]any{"secretRef": map[string]any{"name": "user-linear"}}}, `harnessEnv.envFrom[0] loads Secret "user-linear"`},
		"a JR2_ prefix":            {nil, []any{map[string]any{"prefix": "JR2_", "configMapRef": map[string]any{"name": "x"}}}, "harnessEnv.envFrom[0].prefix JR2_"},
		"no source":                {nil, []any{map[string]any{"prefix": "A_"}}, "harnessEnv.envFrom[0] names no Secret and no ConfigMap"},
	}
	for name, tc := range cases {
		_, err := ParseConverged(withHarnessEnv(t, tc.env, tc.envFrom), "0123456789ab")
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: %v, want %q", name, err, tc.want)
		}
	}
}

// harness.env refuses the roles trust, proxy and loader, and HOME: reservedHarnessEnv is the table's.
func TestTheHarnessEnvNamesAreTheTable(t *testing.T) {
	tab := readReservedEnvTable(t)
	if got, want := sortedKeys(reservedHarnessEnv), sortedStrings(append(tab.names("trust", "proxy", "loader"), "HOME")); !slices.Equal(got, want) {
		t.Errorf("reservedHarnessEnv is %v, the table's is %v", got, want)
	}
}

func sortedStrings(s []string) []string {
	out := slices.Clone(s)
	slices.Sort(out)
	return out
}
