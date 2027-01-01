/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"encoding/json"
	"maps"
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

// keyRef is an entry that `jr2 up` writes for one key of an `envFrom` source: kind is
// `secretKeyRef` or `configMapKeyRef`.
func keyRef(name, kind, source, key string) map[string]any {
	return map[string]any{"name": name, "valueFrom": map[string]any{kind: map[string]any{"name": source, "key": key}}}
}

// `harness.env` and `harness.envFrom` reach the `harness` container of a Workspace's Custodian, and
// no other container of the pair (ADR-0059, ADR-0076). jr2's own env comes after the user's, so a
// name of both is jr2's. Each key of `harness.envFrom` is an entry of its own, and no container
// gets an `envFrom`.
func TestTheHarnessEnvReachesTheHarnessContainerAlone(t *testing.T) {
	data := withHarnessEnv(t,
		[]any{literal("E2E_HARNESS_MARK"), map[string]any{"name": "TEAM_REGION", "valueFrom": map[string]any{
			"configMapKeyRef": map[string]any{"name": "team", "key": "region"},
		}}, keyRef("TEAM_KEY", "secretKeyRef", "team-env", "TEAM_KEY"), keyRef("GW_URL", "configMapKeyRef", "gw", "URL")},
		nil)
	c, err := ParseConverged(data, "0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	in := input(t)
	in.C = c
	pod, err := CustodianPod(in, []PushFolder{*in.C.GitCredentials[0].Push})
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
		if len(ctr.EnvFrom) != 0 {
			t.Fatalf("the harness container has an envFrom: %+v", ctr.EnvFrom)
		}
	}
	if len(harness) < 5 || !slices.Equal(harness[:4], []string{"E2E_HARNESS_MARK", "TEAM_REGION", "TEAM_KEY", "GW_URL"}) {
		t.Fatalf("the user's env is not first in the harness container: %v", harness)
	}
	// Each of jr2's own names is an `env` entry after the user's: it wins over an earlier entry of
	// the same name.
	for _, own := range []string{EnvPlacement, EnvOrchestratorKey, EnvGuestValue, EnvKeyDir, EnvHarnessJSON} {
		if i := slices.Index(harness, own); i < 4 {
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
		if len(ctr.EnvFrom) != 0 {
			t.Errorf("the Sandbox's container %s has an envFrom: %+v", ctr.Name, ctr.EnvFrom)
		}
	}
}

// The converged facts carry no `envFrom`: `jr2 up` writes each key of a source as an entry of its
// own, so an edit of the source after `jr2 up` cannot add a name that no one checked, such as
// NODE_OPTIONS or a model key, to a container (ADR-0059, ADR-0076).
func TestARawEnvFromIsRefused(t *testing.T) {
	for _, with := range []func(*testing.T, []any, []any) string{withHarnessEnv, withSandboxEnv} {
		_, err := ParseConverged(with(t, nil, []any{map[string]any{"secretRef": map[string]any{"name": "team-env"}}}), "0123456789ab")
		if err == nil || !strings.Contains(err.Error(), `unknown field "envFrom"`) {
			t.Errorf("a raw envFrom: %v", err)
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
		"a git.credentials Secret": {[]any{keyRef("A", "secretKeyRef", "gitlab-deploy-key", "identity")}, nil, `reads Secret "gitlab-deploy-key"`},
		"a Held secret's name":     {[]any{keyRef("LINEAR_TOKEN", "secretKeyRef", "team-env", "LINEAR_TOKEN")}, nil, "harnessEnv.env[0].name LINEAR_TOKEN is a Held secret's"},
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
// (ADR-0059, ADR-0076). jr2's own env comes after the user's, so a name of both is jr2's. Each key
// of `sandbox.envFrom` is an entry of its own, and no container gets an `envFrom`.
func TestTheSandboxEnvReachesTheSandboxContainerAlone(t *testing.T) {
	data := withSandboxEnv(t,
		[]any{sandboxLiteral("E2E_SANDBOX_MARK"), map[string]any{"name": "TEAM_REGISTRY", "valueFrom": map[string]any{
			"configMapKeyRef": map[string]any{"name": "team", "key": "registry"},
		}}, keyRef("BUILD_KEY", "secretKeyRef", "build-env", "BUILD_KEY")},
		nil)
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
		if len(ctr.EnvFrom) != 0 {
			t.Fatalf("the sandbox container has an envFrom: %+v", ctr.EnvFrom)
		}
	}
	if len(sandbox) < 4 || !slices.Equal(sandbox[:3], []string{"E2E_SANDBOX_MARK", "TEAM_REGISTRY", "BUILD_KEY"}) {
		t.Fatalf("the user's env is not first in the sandbox container: %v", sandbox)
	}
	// Each of jr2's own names is an `env` entry after the user's: it wins over an earlier entry of
	// the same name.
	for _, own := range []string{EnvGuestHarness, EnvGuestHarnessValue, "SSL_CERT_FILE", "OMP_NUM_THREADS"} {
		if i := slices.Index(sandbox, own); i < 3 {
			t.Errorf("%s is not after the user's env: %v", own, sandbox)
		}
	}
	pod, err := CustodianPod(in, []PushFolder{*in.C.GitCredentials[0].Push})
	if err != nil {
		t.Fatal(err)
	}
	for _, ctr := range append(pod.Spec.Containers, pod.Spec.InitContainers...) {
		for _, e := range ctr.Env {
			if e.Name == "E2E_SANDBOX_MARK" || e.Name == "TEAM_REGISTRY" {
				t.Errorf("the Custodian's container %s gets sandbox.env %s", ctr.Name, e.Name)
			}
		}
		if len(ctr.EnvFrom) != 0 {
			t.Errorf("the Custodian's container %s has an envFrom: %+v", ctr.Name, ctr.EnvFrom)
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
		"a git.credentials Secret": {[]any{keyRef("A", "secretKeyRef", "gitlab-deploy-key", "identity")}, nil, `reads Secret "gitlab-deploy-key"`},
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

// kitSecretsTable is testdata/kit-secrets.json: the one table of the kit's Secrets and ConfigMaps,
// which packages/orchestrator checks its values against too (ADR-0059, ADR-0076).
type kitSecretsTable struct {
	Prefix          string            `json:"prefix"`
	OwnLiterals     map[string]string `json:"ownLiterals"`
	SandboxSuffixes []string          `json:"sandboxSuffixes"`
}

// modelKeysTable is packages/orchestrator/testdata/model-keys.json: the names of the known model keys, which
// packages/orchestrator checks its MODEL_KEYS against too (ADR-0059).
type modelKeysTable struct {
	Names []string `json:"names"`
}

func readTestdata(t *testing.T, path string, into any) {
	t.Helper()
	raw, err := os.ReadFile(path)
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
	readTestdata(t, filepath.Join("..", "..", "testdata", "kit-secrets.json"), &kit)
	if kitPrefix != kit.Prefix {
		t.Errorf("kitPrefix is %q, the table's is %q", kitPrefix, kit.Prefix)
	}
	if want := map[string]string{"harness": HarnessEnvSecret, "sandbox": SandboxEnvSecret}; !maps.Equal(kit.OwnLiterals, want) {
		t.Errorf("the table's ownLiterals are %v, the operator's are %v", kit.OwnLiterals, want)
	}
	if got, want := sortedStrings(kitSandboxSecretSuffixes), sortedStrings(kit.SandboxSuffixes); !slices.Equal(got, want) {
		t.Errorf("kitSandboxSecretSuffixes is %v, the table's is %v", got, want)
	}
	var mk modelKeysTable
	readTestdata(t, filepath.Join("..", "..", "..", "orchestrator", "testdata", "model-keys.json"), &mk)
	if got, want := sortedKeys(modelKeys), sortedStrings(mk.Names); !slices.Equal(got, want) {
		t.Errorf("modelKeys is %v, the table's is %v", got, want)
	}
}

// Neither tier reads a Secret or a ConfigMap of the kit's: each name with the kit's prefix (a
// Caller's token, a check pod's Secret, the digests, a `proxy`'s config with its signed capability)
// and a Sandbox's own Secret. A tier reads its own literal Secret by an entry's own name alone
// (ADR-0059, ADR-0068, ADR-0076).
func TestNeitherTierReadsASecretOfTheKit(t *testing.T) {
	var kit kitSecretsTable
	readTestdata(t, filepath.Join("..", "..", "testdata", "kit-secrets.json"), &kit)
	kitNamed := []string{"caller-ci", "caller-digests", "hook-digests", "capability-key", "provider-preflight-ab12cd34-0",
		"provider-preflight-ab12cd34-0-held", "instance", "held-ca", "git-push-acme", "custodian-x", "anything"}
	secrets := make([]string, 0, len(kitNamed)+3)
	secrets = append(secrets, "ws-0123456789abcdef-effector", "ws-0123456789abcdef-standins", "ws-0123456789abcdef-token")
	for _, n := range kitNamed {
		secrets = append(secrets, kit.Prefix+n)
	}
	tiers := map[string]func(*testing.T, []any, []any) string{"harnessEnv": withHarnessEnv, "sandboxEnv": withSandboxEnv}
	for field, with := range tiers {
		for _, secret := range secrets {
			_, err := ParseConverged(with(t, []any{keyRef("A", "secretKeyRef", secret, "k")}, nil), "0123456789ab")
			if err == nil || !strings.Contains(err.Error(), field+`.env[0] reads Secret "`+secret+`"`) {
				t.Errorf("%s.env reads %s: %v", field, secret, err)
			}
		}
		for _, cm := range []string{kit.Prefix + "proxy-abcdefghijkl", kit.Prefix + "ca", kit.Prefix + "images", kit.Prefix + "anything"} {
			_, err := ParseConverged(with(t, []any{keyRef("A", "configMapKeyRef", cm, "k")}, nil), "0123456789ab")
			if err == nil || !strings.Contains(err.Error(), field+`.env[0] reads ConfigMap "`+cm+`", which is the kit's`) {
				t.Errorf("%s.env reads the ConfigMap %s: %v", field, cm, err)
			}
		}
		// A ConfigMap of the user's, whatever its name holds after the start.
		if _, err := ParseConverged(with(t, []any{keyRef("A", "configMapKeyRef", "team-jr2-", "k")}, nil), "0123456789ab"); err != nil {
			t.Errorf("%s.env reads a ConfigMap of the user's: %v", field, err)
		}
	}
	// A tier's own literal Secret, by the entry's own name: what `jr2 up` writes. By another key: a
	// value of another entry.
	for field, with := range tiers {
		own := kit.OwnLiterals[strings.TrimSuffix(field, "Env")]
		if _, err := ParseConverged(with(t, []any{keyRef("A", "secretKeyRef", own, "A")}, nil), "0123456789ab"); err != nil {
			t.Errorf("%s.env reads its own literal: %v", field, err)
		}
		_, err := ParseConverged(with(t, []any{keyRef("A", "secretKeyRef", own, "B")}, nil), "0123456789ab")
		if err == nil || !strings.Contains(err.Error(), field+`.env[0] reads key "B" of Secret "`+own+`"`) {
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

// A Secret that is held whole (a git.credentials Secret) stays whole when another
// rule holds one key of it one by one: each of its keys stays held. A Secret of which keys alone
// are held gives its other keys to a tier.
func TestAWholeHeldSecretStaysWholeBesideAHeldKey(t *testing.T) {
	c := Converged{
		GitCredentials: []GitCredential{
			{Match: "gitlab.example.com/", Secrets: []string{"deploy"}},
			{Match: "github.com/", Token: &SecretKey{Secret: "clone", Key: "token"},
				Push: &PushFolder{Name: "push", Files: []SecretFile{{Name: "password", Secret: "push", Key: "password"}}}},
		},
		Workspaces: map[string]WorkspaceFacts{"w": {
			Proxy: ProxyFacts{Held: []HeldSecret{
				{Name: "TOKEN", Secret: "deploy", Key: "TOKEN"},
				{Name: "PUSHED", Secret: "push", Key: "TOKEN"},
				{Name: "TEAM", Secret: "team", Key: "TOKEN"},
			}},
			Secrets: ContainerSecrets{Push: []string{"push"}},
		}},
	}
	h := c.heldRefs()
	for _, ref := range [][2]string{{"deploy", "identity"}, {"deploy", "TOKEN"}, {"push", "password"}, {"clone", "token"}, {"team", "TOKEN"}} {
		if !h.readsHeld(ref[0], ref[1]) {
			t.Errorf("key %q of Secret %q is not held", ref[1], ref[0])
		}
	}
	for _, secret := range []string{"team", "clone"} {
		if h.readsHeld(secret, "OTHER") {
			t.Errorf("key \"OTHER\" of Secret %q is held, and no rule holds it", secret)
		}
	}
}

// An entry of either tier reads a Secret's key, a ConfigMap's key, a field of the pod or a resource
// of the container, and no other kind of valueFrom: a fileKeyRef reads a volume of the pod, and each
// volume of the pod is jr2's.
func TestAUserEnvValueFromTakesFourKinds(t *testing.T) {
	fileKeyRef := map[string]any{"name": "A", "valueFrom": map[string]any{
		"fileKeyRef": map[string]any{"volumeName": "proxy-keys", "path": "keys.env", "key": "A"},
	}}
	two := map[string]any{"name": "A", "valueFrom": map[string]any{
		"fieldRef":     map[string]any{"fieldPath": "status.podIP"},
		"secretKeyRef": map[string]any{"name": "team-env", "key": "A"},
	}}
	for name, entry := range map[string]map[string]any{"a fileKeyRef": fileKeyRef, "two kinds": two} {
		for tier, with := range map[string]func(*testing.T, []any, []any) string{"harnessEnv": withHarnessEnv, "sandboxEnv": withSandboxEnv} {
			_, err := ParseConverged(with(t, []any{entry}, nil), "0123456789ab")
			if err == nil || !strings.Contains(err.Error(), tier+".env[0].valueFrom is not exactly one of") {
				t.Errorf("%s in %s: %v", name, tier, err)
			}
		}
	}
	for name, entry := range map[string]map[string]any{
		"a fieldRef":         {"name": "POD_IP", "valueFrom": map[string]any{"fieldRef": map[string]any{"fieldPath": "status.podIP"}}},
		"a resourceFieldRef": {"name": "CPUS", "valueFrom": map[string]any{"resourceFieldRef": map[string]any{"resource": "limits.cpu"}}},
		"a configMapKeyRef":  keyRef("ZONE", "configMapKeyRef", "team", "ZONE"),
	} {
		if _, err := ParseConverged(withSandboxEnv(t, []any{entry}, nil), "0123456789ab"); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}
