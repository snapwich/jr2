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
		for _, f := range ctr.EnvFrom {
			if f.SecretRef != nil && f.SecretRef.Name == "team-env" {
				t.Errorf("the Sandbox's container %s gets harness.envFrom: %+v", ctr.Name, ctr.EnvFrom)
			}
		}
	}
}

// The operator checks the names of `harness.env` and the refs of both lists at converge, as `jr2 up`
// does first: it trusts no value of the converged config that it can check (ADR-0059, ADR-0076).
func TestTheHarnessEnvRefusals(t *testing.T) {
	tab := readReservedEnvTable(t)
	refused := append(tab.names("trust", "proxy", "loader"), "HOME", "PATH", "JR2_MENU_ONLY", "https_proxy")
	for _, name := range refused {
		_, err := ParseConverged(withHarnessEnv(t, []any{literal(name)}, nil), "0123456789ab")
		if err == nil || !strings.Contains(err.Error(), "harnessEnv.env[0].name "+name) {
			t.Errorf("harness.env %s: %v", name, err)
		}
	}
	for _, name := range append(tab.names("container", "domain"), "E2E_HARNESS_MARK") {
		if name == "HOME" || name == "PATH" || strings.HasPrefix(name, "JR2_") {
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

// harness.env refuses the roles trust, proxy and loader, HOME and PATH: reservedHarnessEnv is the
// table's.
func TestTheHarnessEnvNamesAreTheTable(t *testing.T) {
	tab := readReservedEnvTable(t)
	if got, want := sortedKeys(reservedHarnessEnv), sortedStrings(append(tab.names("trust", "proxy", "loader"), "HOME", "PATH")); !slices.Equal(got, want) {
		t.Errorf("reservedHarnessEnv is %v, the table's is %v", got, want)
	}
}

func sortedStrings(s []string) []string {
	out := slices.Clone(s)
	slices.Sort(out)
	return out
}

// withSandboxEnv puts a `sandboxEnv` in the example.
func withSandboxEnv(t *testing.T, env []any, envFrom []any) string {
	t.Helper()
	return edit(t, func(m map[string]any) {
		se := map[string]any{}
		if env != nil {
			se["env"] = env
		}
		if envFrom != nil {
			se["envFrom"] = envFrom
		}
		m["sandboxEnv"] = se
	})
}

func sandboxLiteral(name string) map[string]any {
	return map[string]any{"name": name, "valueFrom": map[string]any{
		"secretKeyRef": map[string]any{"name": SandboxEnvSecret, "key": name},
	}}
}

// `sandbox.env` and `sandbox.envFrom` reach the `sandbox` container of a Sandbox's pod, and no other
// container of the pair: not `user`, `dockerd`, an init container, or a container of the Custodian
// (ADR-0059, ADR-0076). jr2's own env comes after the user's, so a name of both is jr2's, and
// Kubernetes gives each `env` entry the higher place over an `envFrom` key of the same name.
func TestTheSandboxEnvReachesTheSandboxContainerAlone(t *testing.T) {
	data := withSandboxEnv(t,
		[]any{sandboxLiteral("E2E_SANDBOX_MARK"), map[string]any{"name": "TEAM_REGISTRY", "valueFrom": map[string]any{
			"configMapKeyRef": map[string]any{"name": "team", "key": "registry"},
		}}},
		[]any{map[string]any{"secretRef": map[string]any{"name": "build-env"}}})
	c, err := ParseConverged(data, "0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	in := input(t)
	in.C = c
	in.F.User = &UserContainer{Image: "example.com/user@sha256:" + strings.Repeat("a", 64)}
	tm, err := SandboxTemplate(in, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	var sandbox []string
	for _, ctr := range append(tm.Spec.Containers, tm.Spec.InitContainers...) {
		names := []string{}
		for _, e := range ctr.Env {
			names = append(names, e.Name)
		}
		has := slices.Contains(names, "E2E_SANDBOX_MARK") || slices.Contains(names, "TEAM_REGISTRY") || len(ctr.EnvFrom) > 0
		if ctr.Name != "sandbox" {
			if has {
				t.Errorf("the container %s gets sandbox.env: %v %+v", ctr.Name, names, ctr.EnvFrom)
			}
			continue
		}
		sandbox = names
		if len(ctr.EnvFrom) != 1 || ctr.EnvFrom[0].SecretRef.Name != "build-env" {
			t.Fatalf("the sandbox container's envFrom: %+v", ctr.EnvFrom)
		}
	}
	if len(sandbox) < 3 || sandbox[0] != "E2E_SANDBOX_MARK" || sandbox[1] != "TEAM_REGISTRY" {
		t.Fatalf("the user's env is not first in the sandbox container: %v", sandbox)
	}
	// Each of jr2's own names is an `env` entry after the user's: it wins over an `envFrom` key and
	// over an earlier entry of the same name.
	for _, own := range []string{EnvGuestHarness, EnvGuestHarnessValue, "SSL_CERT_FILE", "OMP_NUM_THREADS"} {
		if i := slices.Index(sandbox, own); i < 2 {
			t.Errorf("%s is not after the user's env: %v", own, sandbox)
		}
	}
	pod, err := CustodianPod(in, []string{"jr2-git-push-acme"})
	if err != nil {
		t.Fatal(err)
	}
	for _, ctr := range append(pod.Spec.Containers, pod.Spec.InitContainers...) {
		for _, e := range ctr.Env {
			if e.Name == "E2E_SANDBOX_MARK" || e.Name == "TEAM_REGISTRY" {
				t.Errorf("the Custodian's container %s gets sandbox.env %s", ctr.Name, e.Name)
			}
		}
		for _, f := range ctr.EnvFrom {
			if f.SecretRef != nil && f.SecretRef.Name == "build-env" {
				t.Errorf("the Custodian's container %s gets sandbox.envFrom: %+v", ctr.Name, ctr.EnvFrom)
			}
		}
	}
}

// The operator checks `sandbox.env` at converge as it checks a Workspace's env: JR2_ and the roles
// trust, proxy, loader and container, a Held secret's name, a held value, and the other tier's
// Secret (ADR-0059, ADR-0076).
func TestTheSandboxEnvRefusals(t *testing.T) {
	tab := readReservedEnvTable(t)
	for _, name := range append(tab.names("trust", "proxy", "loader", "container"), "JR2_MENU_ONLY", "https_proxy", "LINEAR_TOKEN") {
		_, err := ParseConverged(withSandboxEnv(t, []any{sandboxLiteral(name)}, nil), "0123456789ab")
		if err == nil || !strings.Contains(err.Error(), "sandboxEnv.env[0].name "+name) {
			t.Errorf("sandbox.env %s: %v", name, err)
		}
	}
	for _, name := range append(tab.names("domain"), "E2E_SANDBOX_MARK") {
		if strings.HasPrefix(name, "JR2_") {
			continue
		}
		if _, err := ParseConverged(withSandboxEnv(t, []any{sandboxLiteral(name)}, nil), "0123456789ab"); err != nil {
			t.Errorf("sandbox.env %s is refused: %v", name, err)
		}
	}
	cases := map[string]struct {
		env, envFrom []any
		want         string
	}{
		"a value in the ConfigMap": {[]any{map[string]any{"name": "A", "value": "x"}}, nil, "sandboxEnv.env[0] has a value"},
		"no valueFrom":             {[]any{map[string]any{"name": "A"}}, nil, "sandboxEnv.env[0] has no valueFrom"},
		"a held key": {[]any{map[string]any{"name": "A", "valueFrom": map[string]any{
			"secretKeyRef": map[string]any{"name": "user-linear", "key": "token"},
		}}}, nil, `reads Secret "user-linear"`},
		"the Harness's literals": {[]any{map[string]any{"name": "A", "valueFrom": map[string]any{
			"secretKeyRef": map[string]any{"name": HarnessEnvSecret, "key": "A"},
		}}}, nil, `reads Secret "jr2-harness-env"`},
		"a held Secret by envFrom":          {nil, []any{map[string]any{"secretRef": map[string]any{"name": "user-linear"}}}, `sandboxEnv.envFrom[0] loads Secret "user-linear"`},
		"the Harness's literals by envFrom": {nil, []any{map[string]any{"secretRef": map[string]any{"name": HarnessEnvSecret}}}, `sandboxEnv.envFrom[0] loads Secret "jr2-harness-env"`},
		"a JR2_ prefix":                     {nil, []any{map[string]any{"prefix": "JR2_", "configMapRef": map[string]any{"name": "x"}}}, "sandboxEnv.envFrom[0].prefix JR2_"},
	}
	for name, tc := range cases {
		_, err := ParseConverged(withSandboxEnv(t, tc.env, tc.envFrom), "0123456789ab")
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: %v, want %q", name, err, tc.want)
		}
	}
	// harness.env reads no literal of the Sandbox's tier.
	_, err := ParseConverged(withHarnessEnv(t, []any{map[string]any{"name": "A", "valueFrom": map[string]any{
		"secretKeyRef": map[string]any{"name": SandboxEnvSecret, "key": "A"},
	}}}, nil), "0123456789ab")
	if err == nil || !strings.Contains(err.Error(), `reads Secret "jr2-sandbox-env"`) {
		t.Errorf("harness.env reads the Sandbox's literals: %v", err)
	}
}

// kitSecretsTable is testdata/kit-secrets.json: the one table of the kit's Secrets, which
// packages/orchestrator checks its lists against too (ADR-0059, ADR-0076).
type kitSecretsTable struct {
	Names           []string `json:"names"`
	Prefixes        []string `json:"prefixes"`
	SandboxSuffixes []string `json:"sandboxSuffixes"`
}

// modelKeysTable is testdata/model-keys.json: the names of the known model keys, which
// packages/orchestrator checks its MODEL_KEYS against too (ADR-0059).
type modelKeysTable struct {
	Names []string `json:"names"`
}

func readTestdata(t *testing.T, file string, into any) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", file))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatal(err)
	}
}

// The kit's Secrets and the known model keys of the operator are the tables'.
func TestTheKitSecretsAndModelKeysAreTheTables(t *testing.T) {
	var kit kitSecretsTable
	readTestdata(t, "kit-secrets.json", &kit)
	if got, want := sortedStrings(kitSecrets), sortedStrings(kit.Names); !slices.Equal(got, want) {
		t.Errorf("kitSecrets is %v, the table's is %v", got, want)
	}
	if got, want := sortedStrings(kitSecretPrefixes), sortedStrings(kit.Prefixes); !slices.Equal(got, want) {
		t.Errorf("kitSecretPrefixes is %v, the table's is %v", got, want)
	}
	if got, want := sortedStrings(kitSandboxSecretSuffixes), sortedStrings(kit.SandboxSuffixes); !slices.Equal(got, want) {
		t.Errorf("kitSandboxSecretSuffixes is %v, the table's is %v", got, want)
	}
	var mk modelKeysTable
	readTestdata(t, "model-keys.json", &mk)
	if got, want := sortedKeys(modelKeys), sortedStrings(mk.Names); !slices.Equal(got, want) {
		t.Errorf("modelKeys is %v, the table's is %v", got, want)
	}
}

// Neither tier reads a Secret of the kit's, by a `secretKeyRef` or by `envFrom`; a tier reads its own
// literal Secret by an entry's own name alone (ADR-0059, ADR-0068, ADR-0076).
func TestNeitherTierReadsASecretOfTheKit(t *testing.T) {
	var kit kitSecretsTable
	readTestdata(t, "kit-secrets.json", &kit)
	secrets := []string{"ws-0123456789abcdef-effector", "ws-0123456789abcdef-standins", "ws-0123456789abcdef-token"}
	for _, n := range kit.Names {
		if n != HarnessEnvSecret && n != SandboxEnvSecret {
			secrets = append(secrets, n)
		}
	}
	for _, p := range kit.Prefixes {
		secrets = append(secrets, p+"x")
	}
	tiers := map[string]func(*testing.T, []any, []any) string{"harnessEnv": withHarnessEnv, "sandboxEnv": withSandboxEnv}
	for field, with := range tiers {
		for _, secret := range secrets {
			_, err := ParseConverged(with(t, []any{map[string]any{"name": "A", "valueFrom": map[string]any{
				"secretKeyRef": map[string]any{"name": secret, "key": "k"},
			}}}, nil), "0123456789ab")
			if err == nil || !strings.Contains(err.Error(), field+`.env[0] reads Secret "`+secret+`"`) {
				t.Errorf("%s.env reads %s: %v", field, secret, err)
			}
			_, err = ParseConverged(with(t, nil, []any{map[string]any{"secretRef": map[string]any{"name": secret}}}), "0123456789ab")
			if err == nil || !strings.Contains(err.Error(), field+`.envFrom[0] loads Secret "`+secret+`"`) {
				t.Errorf("%s.envFrom loads %s: %v", field, secret, err)
			}
		}
	}
	// A tier's own literal Secret, by a key that is not the entry's name: a value of another entry.
	own := map[string]string{"harnessEnv": HarnessEnvSecret, "sandboxEnv": SandboxEnvSecret}
	for field, with := range tiers {
		_, err := ParseConverged(with(t, []any{map[string]any{"name": "A", "valueFrom": map[string]any{
			"secretKeyRef": map[string]any{"name": own[field], "key": "B"},
		}}}, nil), "0123456789ab")
		if err == nil || !strings.Contains(err.Error(), field+`.env[0] reads key "B" of Secret "`+own[field]+`"`) {
			t.Errorf("%s.env reads another key of its own Secret: %v", field, err)
		}
	}
}

// Neither tier sets a known model key: the Harness holds Stand-ins only, and the Agent reads each
// value of the Sandbox, so the key is held instead (ADR-0059).
func TestNeitherTierSetsAModelKey(t *testing.T) {
	for _, name := range []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AWS_BEARER_TOKEN_BEDROCK"} {
		_, err := ParseConverged(withHarnessEnv(t, []any{literal(name)}, nil), "0123456789ab")
		if err == nil || !strings.Contains(err.Error(), "harnessEnv.env[0].name "+name+" is a model key") {
			t.Errorf("harness.env %s: %v", name, err)
		}
		_, err = ParseConverged(withSandboxEnv(t, []any{sandboxLiteral(name)}, nil), "0123456789ab")
		if err == nil || !strings.Contains(err.Error(), "sandboxEnv.env[0].name "+name+" is a model key") {
			t.Errorf("sandbox.env %s: %v", name, err)
		}
	}
}
