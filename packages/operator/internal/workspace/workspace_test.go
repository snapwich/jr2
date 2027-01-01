/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
)

func example(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("../../testdata/converged.json")
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestTheExampleParses(t *testing.T) {
	c, err := ParseConverged(example(t), "0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	f := c.Workspaces["ticket/coder"]
	if f.Size.Memory.String() != "3Gi" || f.User == nil || len(f.Proxy.Held) != 3 {
		t.Fatalf("parsed %+v", c)
	}
	// Two Held secrets share one Secret: proxy mounts each Secret one time.
	if got := ProxySecrets(&f); strings.Join(got, ",") != "jr2-held-ticket-coder,user-linear" {
		t.Fatalf("the Secrets of proxy: %v", got)
	}
	var spec map[string]any
	if err := json.Unmarshal(c.HarnessConfig, &spec); err != nil || spec["catalog"] == nil {
		t.Fatalf("the harness config is carried as it is: %s", c.HarnessConfig)
	}
}

// edit changes the example by a function over its JSON form.
func edit(t *testing.T, f func(m map[string]any)) string {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(example(t)), &m); err != nil {
		t.Fatal(err)
	}
	f(m)
	b, _ := json.Marshal(m)
	return string(b)
}

func coder(m map[string]any) map[string]any {
	return m["workspaces"].(map[string]any)["ticket/coder"].(map[string]any)
}

func TestTheConvergedRefusals(t *testing.T) {
	cases := map[string]struct {
		edit func(m map[string]any)
		want string
	}{
		"an unknown field":      {func(m map[string]any) { m["docker"] = true }, `unknown field "docker"`},
		"another version":       {func(m map[string]any) { m["version"] = 1 }, "version is 1"},
		"another assembly":      {func(m map[string]any) { m["assembly"] = "ffffffffffff" }, "assembly is"},
		"an image with a space": {func(m map[string]any) { coder(m)["image"] = "a b" }, "is not an image ref"},
		"a JR2_ env": {func(m map[string]any) {
			coder(m)["env"] = []any{map[string]any{"name": "JR2_GUEST_VALUE", "value": "x"}}
		}, "jr2's own"},
		"a trust env": {func(m map[string]any) {
			coder(m)["env"] = []any{map[string]any{"name": "SSL_CERT_FILE", "value": "/x"}}
		}, "jr2's own"},
		"an env name with a dash": {func(m map[string]any) { coder(m)["env"] = []any{map[string]any{"name": "A-B", "value": "x"}} }, "not a variable name"},
		"a split that leaves no room": {func(m map[string]any) {
			coder(m)["user"].(map[string]any)["split"] = map[string]any{"memory": "2900Mi"}
		}, "below its floor"},
		"a split above the cpu":            {func(m map[string]any) { coder(m)["user"].(map[string]any)["split"] = map[string]any{"cpu": "2"} }, "no cpu"},
		"a proxy config not object":        {func(m map[string]any) { coder(m)["proxy"] = []any{} }, "cannot unmarshal array"},
		"a field that the operator writes": {func(m map[string]any) { coder(m)["proxy"].(map[string]any)["cache"] = "x:8080" }, `unknown field "cache"`},
		"a Secret name with a slash": {func(m map[string]any) {
			coder(m)["proxy"].(map[string]any)["held"].([]any)[0].(map[string]any)["secret"] = "a/b"
		}, "not a Secret name"},
		"a target's secret that is not held": {func(m map[string]any) {
			coder(m)["proxy"].(map[string]any)["targets"].([]any)[0].(map[string]any)["secrets"] = []any{"OTHER"}
		}, "not in held"},
		"a Harness secret that is not held": {func(m map[string]any) {
			coder(m)["harness"].(map[string]any)["heldSecrets"] = []any{"OTHER"}
		}, "not in proxy.held"},
		"a grant of a secret that the Sandbox may not spend": {func(m map[string]any) {
			coder(m)["harness"].(map[string]any)["grantedSecrets"] = []any{"ANTHROPIC_API_KEY"}
		}, "does not grant to the Sandbox"},
		"another project context":     {func(m map[string]any) { coder(m)["harness"].(map[string]any)["projectContext"] = "home" }, "not worktree or workspace"},
		"no cluster ranges":           {func(m map[string]any) { delete(m, "clusterCidrs") }, "clusterCidrs must hold"},
		"a harness config not object": {func(m map[string]any) { m["harnessConfig"] = "x" }, "harnessConfig is not a JSON object"},
		"an effector target with no port": {func(m map[string]any) {
			coder(m)["effector"].(map[string]any)["targets"].([]any)[0].(map[string]any)["port"] = 0
		}, "is not { scheme"},
		"no orchestrator labels": {func(m map[string]any) { m["orchestrator"].(map[string]any)["podLabels"] = map[string]any{} }, "podLabels is empty"},
		"a relative probe":       {func(m map[string]any) { m["kit"].(map[string]any)["proxy"].(map[string]any)["probe"] = []any{"probe"} }, "absolute path"},
		// The converged ConfigMap states no RuntimeClass and no Level: they are facts of the cluster (ADR-0089).
		"an isolation case":       {func(m map[string]any) { m["isolation"] = map[string]any{"case": "node"} }, `unknown field "isolation"`},
		"a RuntimeClass":          {func(m map[string]any) { m["runtimeClass"] = "runc" }, `unknown field "runtimeClass"`},
		"a Level of a Workspace":  {func(m map[string]any) { coder(m)["accepted"] = map[string]any{"kernel": "node"} }, `unknown field "accepted"`},
		"the version with a case": {func(m map[string]any) { m["version"] = 2 }, "this operator reads version 4"},
		"a size below the floor":  {func(m map[string]any) { coder(m)["size"] = map[string]any{"cpu": "1", "memory": "100Mi"} }, "below the floor"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := ParseConverged(edit(t, tc.edit), "0123456789ab")
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
	if _, err := ParseConverged(strings.Repeat(" ", MaxConverged+1), "x"); err == nil {
		t.Fatal("a content above the bound must be refused")
	}
	if _, err := ParseConverged(example(t)+" {}", "0123456789ab"); err == nil {
		t.Fatal("a second JSON value must be refused")
	}
}

// The vectors are the TypeScript functions' own answers (packages/orchestrator/src/config/names.ts and
// repo-identity.ts, node 24), so the two ports give one label and one identity.
func TestWorkspaceLabelMatchesTheOrchestrator(t *testing.T) {
	for in, want := range map[string]string{
		"coder":                        "coder",
		"ticket/coder":                 "ticket-coder",
		"pool%2Fa/w😀x":                 "pool-2Fa-w--x",
		strings.Repeat("a", 70) + "/b": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-83i8hf",
		"--x--":                        "x",
		strings.Repeat("é", 80):        "",
	} {
		if got := WorkspaceLabel(in); got != want {
			t.Errorf("WorkspaceLabel(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestRepoIdentityMatchesTheOrchestrator(t *testing.T) {
	for in, want := range map[string]string{
		"https://GitHub.com/acme/app.git":         "github.com/acme/app",
		"git@github.com:acme/app.git":             "github.com/acme/app",
		"ssh://git@github.com:22/acme/app/":       "github.com/acme/app",
		"https://github.com:8443/acme/./x/../app": "github.com:8443/acme/app",
		"http://h/a/.git":                         "h/a",
		"/srv/repos/app.git":                      "/srv/repos/app",
		"https://[::1]:8080/a/b":                  "[::1]:8080/a/b",
	} {
		got, err := RepoIdentity(in)
		if err != nil || got != want {
			t.Errorf("RepoIdentity(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "-uupload-pack=x", "https://a b/c", "https://h\\x/y", "ftp://h/x", "https://h/", "relative/path", "https://h%2e/x", "https://user@/x"} {
		if id, err := RepoIdentity(bad); err == nil {
			t.Errorf("RepoIdentity(%q) = %q, want an error", bad, id)
		}
	}
	list := []GitCredential{{Match: "github.com/acme/"}}
	if !MatchCredential("github.com/acme/app", list) || MatchCredential("github.com/acmex/app", list) || MatchCredential("evil.com/github.com/acme/", list) {
		t.Fatal("a match is a prefix on the identity")
	}
	if !MatchCredential("anything", []GitCredential{{Match: "*"}}) {
		t.Fatal("* matches each identity")
	}
}

func input(t *testing.T) Input {
	t.Helper()
	c, err := ParseConverged(example(t), "0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	f := c.Workspaces["ticket/coder"]
	w := &jr2v1alpha1.Workspace{
		ObjectMeta: metav1.ObjectMeta{Name: "ws-run1-coder-0123456789ab", Namespace: "jr2-demo"},
		Spec: jr2v1alpha1.WorkspaceSpec{
			Assembly: "0123456789ab", Workspace: "ticket/coder", Run: "run1", Path: "ticket/coder",
			ShutdownTime: metav1.NewTime(time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)),
			PublicKey:    base64.StdEncoding.EncodeToString(make([]byte, 32)), Value: "value-0123456789abcdef",
		},
	}
	return Input{WS: w, Pair: "abcdefghijkl", C: c, F: &f, Operator: Peer{Namespace: "jr2-system", Labels: map[string]string{"control-plane": "controller-manager"}}, Nodes: nodesOf(&f, onKata)}
}

func env(c corev1.Container) map[string]string {
	m := map[string]string{}
	for _, e := range c.Env {
		m[e.Name] = e.Value
	}
	return m
}

func TestTheCustodianPod(t *testing.T) { //nolint:gocyclo // one assertion for each field that an ADR states
	in := input(t)
	pod, err := CustodianPod(in, []PushFolder{*in.C.GitCredentials[0].Push})
	if err != nil {
		t.Fatal(err)
	}
	if len(pod.Spec.Containers) != 3 || pod.Spec.Containers[0].Name != "harness" || pod.Spec.Containers[1].Name != "proxy" ||
		pod.Spec.Containers[2].Name != "effector" {
		t.Fatalf("containers: %+v", pod.Spec.Containers)
	}
	h, p, e := pod.Spec.Containers[0], pod.Spec.Containers[1], pod.Spec.Containers[2]
	he := env(h)
	if he[EnvPlacement] != in.WS.Name || he[EnvOrchestratorKey] != in.WS.Spec.PublicKey || he[EnvGuestValue] != harnessGuestValue ||
		he[EnvOrchestratorAddr] != in.C.Orchestrator.Address || he[EnvKeyDir] != KeyDir {
		t.Fatalf("harness env: %v", he)
	}
	// Its conversations are in the emptyDir mounted at ConversationsDir: the Harness's default is a
	// folder of the Sandbox placement, and its first Turn stopped with ENOENT there (ADR-0005).
	if he[EnvConversations] != ConversationsDir {
		t.Fatalf("harness conversations env: %v", he)
	}
	mounted := false
	for _, m := range h.VolumeMounts {
		mounted = mounted || m.MountPath == ConversationsDir
	}
	if !mounted {
		t.Fatalf("no mount at %s: %+v", ConversationsDir, h.VolumeMounts)
	}
	// The sandbox container's share: 2 cpu less 500m is 1.5, rounded up; 3Gi less 512Mi.
	if he[EnvSandboxCPUs] != "2" || he[EnvSandboxMemory] != strconv.FormatInt(3<<30-512<<20, 10) {
		t.Fatalf("harness size env: %v", he)
	}
	// Names of Stand-ins, never a value, and proxy's loopback listener (ADR-0059).
	if he[EnvHeldSecrets] != "ANTHROPIC_API_KEY,LINEAR_TOKEN" || he[EnvProxyLoopback] != "http://127.0.0.1:9080" ||
		he[EnvGrantedSecrets] != "GITHUB_TOKEN" || he[EnvProjectContext] != "worktree" || he[EnvHarnessJSON] != string(in.C.HarnessConfig) {
		t.Fatalf("harness env of its reach: %v", he)
	}
	// jr2's own env is in the pod spec; only `harness.env` comes from another object (ADR-0059).
	for _, e := range h.Env[len(in.C.HarnessEnv.Env):] {
		if e.ValueFrom != nil {
			t.Fatalf("the harness's env %s comes from another object: %+v", e.Name, e.ValueFrom)
		}
	}
	for _, c := range pod.Spec.Containers {
		sc := c.SecurityContext
		if !*sc.RunAsNonRoot || *sc.AllowPrivilegeEscalation || !*sc.ReadOnlyRootFilesystem || sc.Capabilities.Drop[0] != "ALL" ||
			sc.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
			t.Fatalf("%s: not restricted: %+v", c.Name, sc)
		}
		if c.TerminationMessagePolicy != corev1.TerminationMessageFallbackToLogsOnError || c.StartupProbe.Exec == nil || c.ReadinessProbe.Exec == nil {
			t.Fatalf("%s: probes and termination message", c.Name)
		}
		// `proxy` and `effector` are the exceptions to request = limit (ADR-0060,
		// TestTheCustodianAsksForItsMeasuredRequests).
		if _, ok := c.Resources.Limits[corev1.ResourceCPU]; ok || (c.Name == "harness" && !c.Resources.Requests.Memory().Equal(*c.Resources.Limits.Memory())) {
			t.Fatalf("%s: memory request = limit and no cpu limit: %+v", c.Name, c.Resources)
		}
	}
	// Each container only its own mounts: the Held secrets in proxy alone, and no volume in both
	// but the trust file.
	mounts := func(c corev1.Container) map[string]bool {
		m := map[string]bool{}
		for _, v := range c.VolumeMounts {
			m[v.Name] = true
		}
		return m
	}
	hm, pm, em := mounts(h), mounts(p), mounts(e)
	for _, pair := range [][2]map[string]bool{{hm, pm}, {hm, em}, {pm, em}} {
		for v := range pair[0] {
			if pair[1][v] && v != "trust" {
				t.Fatalf("two containers share the volume %s", v)
			}
		}
	}
	if !pm["held-0"] || !pm["held-1"] || pm["held-2"] || hm["held-0"] || em["held-0"] || hm["held-1"] || em["held-1"] {
		t.Fatal("the Secret of each Held secret is in proxy alone, each one time")
	}
	// The Harness holds Stand-ins only: no Secret, no CA, no trust file (ADR-0059).
	if len(hm) != 3 || !hm["harness-keys"] || !hm["conversations"] || !hm["harness-tmp"] {
		t.Fatalf("the harness's mounts are its key, its conversations and its /tmp alone: %v", hm)
	}
	if !em["effect-secrets"] || !em["push-0"] || hm["effect-secrets"] || pm["push-0"] {
		t.Fatal("the Effect secrets and the push Secret are in effector alone")
	}
	for _, v := range pod.Spec.Volumes {
		if (v.Name == "harness-keys" || v.Name == "proxy-keys" || v.Name == "effector-keys") && v.EmptyDir.Medium != corev1.StorageMediumMemory {
			t.Fatalf("%s is not in memory", v.Name)
		}
	}
	if env(p)[EnvProxyConfig] != ProxyConfigDir+"/"+ProxyConfigKey {
		t.Fatal("proxy reads its config at JR2_PROXY_CONFIG")
	}
	testTheEffector(t, in, pod, e)
	ps := pod.Spec
	if *ps.AutomountServiceAccountToken || *ps.EnableServiceLinks || ps.PriorityClassName != "jr2-sandbox" || ps.RuntimeClassName != nil ||
		ps.NodeSelector != nil || ps.Tolerations != nil || len(ps.SecurityContext.Sysctls) != 1 ||
		ps.SecurityContext.Sysctls[0] != (corev1.Sysctl{Name: "net.ipv4.ip_unprivileged_port_start", Value: "0"}) {
		t.Fatalf("pod spec: %+v", ps)
	}
	if pod.Labels[LabelPair] != in.Pair || pod.Labels[LabelRole] != RoleCustodian || pod.Annotations["karpenter.sh/do-not-disrupt"] != "true" {
		t.Fatalf("labels %v annotations %v", pod.Labels, pod.Annotations)
	}
}

func TestTheSandboxTemplate(t *testing.T) { //nolint:gocyclo // one assertion for each field that an ADR states
	in := input(t)
	k := SandboxKeys{Address: "10.96.0.12", Harness: base64.StdEncoding.EncodeToString(make([]byte, 32)),
		Effector: base64.StdEncoding.EncodeToString([]byte(strings.Repeat("e", 32))), CA: "PEM"}
	tm, err := SandboxTemplate(in, k)
	if err != nil {
		t.Fatal(err)
	}
	s := tm.Spec
	if len(s.InitContainers) != 2 || s.InitContainers[0].Image != in.C.Kit.Guest.Image ||
		strings.Join(s.InitContainers[0].Command, " ") != "/jr2-install /opt/jr2" || env(s.InitContainers[0])[EnvSandboxCA] != "PEM" {
		t.Fatalf("init container: %+v", s.InitContainers)
	}
	sb := s.Containers[0]
	if sb.Name != "sandbox" || sb.Image != in.F.Image || sb.Command[0] != GuestBinary || len(sb.Args) != 0 {
		t.Fatalf("sandbox container: %+v", sb)
	}
	e := env(sb)
	if e[EnvGuestEffector] != "10.96.0.12:7444" || e[EnvGuestEffectorKey] != k.Effector {
		t.Fatalf("the guest agent's second connection, to the Effector: %v", e)
	}
	if e[EnvGuestHarness] != "10.96.0.12:7443" || e[EnvGuestHarnessKey] != k.Harness || e[EnvGuestHarnessValue] != harnessGuestValue || e[EnvGuestEffectorValue] != effectorGuestValue ||
		e["SSL_CERT_FILE"] != SystemBundle || e["NODE_EXTRA_CA_CERTS"] != ExtraCerts || e["GITHUB_TOKEN"] != "jr2-held-GITHUB_TOKEN" || e["HOME"] != FallbackHome {
		t.Fatalf("sandbox env: %v", e)
	}
	if *sb.SecurityContext.RunAsUser != FallbackUID || sb.SecurityContext.ReadOnlyRootFilesystem != nil {
		t.Fatal("a built image with no user runs as uid 1000, on its own root filesystem")
	}
	if !sb.Resources.Requests.Cpu().Equal(*sb.Resources.Limits.Cpu()) || sb.Resources.Limits.Cpu().String() != "1500m" ||
		sb.Resources.Limits.Memory().String() != "2560Mi" || sb.Resources.Requests.StorageEphemeral().String() != "10Gi" {
		t.Fatalf("sandbox resources: %+v", sb.Resources)
	}
	for _, v := range s.Volumes {
		if v.Name == "shm" && (v.EmptyDir.Medium != corev1.StorageMediumMemory || v.EmptyDir.SizeLimit.String() != "640Mi") {
			t.Fatalf("shm: %+v", v.EmptyDir)
		}
		if v.Name == "opt-jr2" && v.EmptyDir.Medium != corev1.StorageMediumMemory {
			t.Fatal("/opt/jr2 is in memory")
		}
		if v.Secret != nil {
			t.Fatal("the Sandbox pod mounts no Secret")
		}
	}
	for _, m := range sb.VolumeMounts {
		if m.MountPath == OptJr2 && !m.ReadOnly {
			t.Fatal("/opt/jr2 is read-only in the sandbox container")
		}
	}
	if s.Containers[1].Name != "user" || len(s.Containers[1].Env) != 0 || s.Containers[1].Command != nil || s.Containers[1].ReadinessProbe != nil {
		t.Fatal("jr2 puts nothing into the User Container")
	}
	if s.Resources != nil {
		t.Fatal("a User Container with a whole split needs no pod-level resources")
	}
	// Guaranteed: each container, the init container too, has request = limit for cpu and memory.
	for _, c := range append(append([]corev1.Container{}, s.InitContainers...), s.Containers...) {
		for _, res := range []corev1.ResourceName{corev1.ResourceCPU, corev1.ResourceMemory} {
			req, lim := c.Resources.Requests[res], c.Resources.Limits[res]
			if req.IsZero() || !req.Equal(lim) {
				t.Fatalf("%s: %s request %s and limit %s: the pod is not Guaranteed", c.Name, res, req.String(), lim.String())
			}
		}
	}
	if s.DNSPolicy != corev1.DNSNone || s.DNSConfig.Nameservers[0] != "10.96.0.12" || len(s.DNSConfig.Searches) != 0 {
		t.Fatalf("dns: %+v", s.DNSConfig)
	}
	if *s.AutomountServiceAccountToken || *s.ShareProcessNamespace || *s.EnableServiceLinks || *s.SecurityContext.FSGroup != 2000 ||
		s.SecurityContext.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault || *s.RuntimeClassName != "kata-jr2" ||
		s.PriorityClassName != "jr2-sandbox" || s.NodeSelector["kubernetes.io/arch"] != "amd64" || len(s.Tolerations) != 1 {
		t.Fatalf("pod spec: %+v", s)
	}
	if na := s.Affinity.NodeAffinity; na == nil || !strings.Contains(nodeTerms(na), "kernel.proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2 In [own]") {
		t.Fatalf("the Sandbox lands only on a node with its Proofs (ADR-0089): %+v", na)
	}
	term := s.Affinity.PodAffinity.PreferredDuringSchedulingIgnoredDuringExecution[0].PodAffinityTerm
	if term.TopologyKey != "kubernetes.io/hostname" || term.LabelSelector.MatchLabels[LabelPair] != in.Pair || term.LabelSelector.MatchLabels[LabelRole] != RoleCustodian {
		t.Fatalf("affinity: %+v", term)
	}
	if s.Affinity.PodAffinity.RequiredDuringSchedulingIgnoredDuringExecution != nil {
		t.Fatal("the affinity is a preference only (ADR-0052)")
	}

	// IPv6: the guest agent's address is host:port with brackets.
	k.Address = "fd00::12"
	tm, _ = SandboxTemplate(in, k)
	if env(tm.Spec.Containers[0])[EnvGuestHarness] != "[fd00::12]:7443" || env(tm.Spec.Containers[0])[EnvGuestEffector] != "[fd00::12]:7444" {
		t.Fatal("an IPv6 address needs brackets")
	}
	// A User Container with no split shares the pod's budget.
	in.F.User.Split = nil
	tm, _ = SandboxTemplate(in, k)
	if tm.Spec.Resources == nil || tm.Spec.Resources.Limits.Memory().String() != "3Gi" || tm.Spec.Containers[0].Resources.Limits.Memory().String() != "3Gi" {
		t.Fatalf("pod-level resources: %+v", tm.Spec.Resources)
	}
}

func TestTheSandboxCR(t *testing.T) {
	in := input(t)
	u, err := SandboxCR(in, SandboxKeys{Address: "10.0.0.1", Harness: "k", CA: "c"})
	if err != nil {
		t.Fatal(err)
	}
	spec := u.Object["spec"].(map[string]any)
	if spec["service"] != false || spec["shutdownPolicy"] != "Delete" || spec["shutdownTime"] != "2026-12-05T12:00:00Z" || spec["failedPodPolicy"] != "Retain" {
		t.Fatalf("spec: %v", spec)
	}
	if u.GetName() != in.WS.Name || u.GetLabels()[LabelPair] != in.Pair {
		t.Fatal("name and labels")
	}
}

func TestThePolicies(t *testing.T) {
	in := input(t)
	sp, cp, svc := SandboxPolicy(in), CustodianPolicy(in), Service(in)
	if len(sp.Spec.Ingress) != 0 || len(sp.Spec.PolicyTypes) != 2 || len(sp.Spec.Egress) != 1 || len(sp.Spec.Egress[0].To) != 1 {
		t.Fatalf("the Sandbox's policy has one peer and no ingress: %+v", sp.Spec)
	}
	if to := sp.Spec.Egress[0].To[0]; to.IPBlock != nil || to.NamespaceSelector != nil || to.PodSelector.MatchLabels[LabelPair] != in.Pair {
		t.Fatalf("the peer is the pair's Custodian by label: %+v", to)
	}
	// The Service's selector and the policy's peer are one selector.
	for k, v := range svc.Spec.Selector {
		if sp.Spec.Egress[0].To[0].PodSelector.MatchLabels[k] != v {
			t.Fatal("the Service's selector and the policy's peer differ")
		}
	}
	for _, p := range svc.Spec.Ports {
		if p.TargetPort.IntVal != p.Port {
			t.Fatalf("port %d targets %v", p.Port, p.TargetPort)
		}
	}
	allowed := map[int32]bool{}
	for _, p := range sp.Spec.Egress[0].Ports {
		allowed[p.Port.IntVal] = true
	}
	if allowed[PortOrchHarness] || allowed[PortHarnessKeys] || !allowed[PortGuestHarness] || !allowed[PortDNS] {
		t.Fatalf("the Sandbox reaches the ports of proxy and of the guest agent alone: %v", allowed)
	}
	if len(cp.Spec.PolicyTypes) != 1 || len(cp.Spec.Ingress) != 4 {
		t.Fatalf("custodian policy: %+v", cp.Spec)
	}
	if cp.Spec.Ingress[3].From[0].NamespaceSelector.MatchLabels["kubernetes.io/metadata.name"] != "jr2-system" {
		t.Fatal("the operator is admitted from its own namespace")
	}
	testCommandPolicies(t, in, sp, cp, svc)
}

func TestJudge(t *testing.T) {
	now := metav1.Now()
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "p", UID: "u1"}, Status: corev1.PodStatus{Phase: corev1.PodRunning}}
	if Judge("sandbox", "p", "u1", pod, nil, now) != nil {
		t.Fatal("the recorded pod that lives is not lost")
	}
	if l := Judge("sandbox", "p", "u0", pod, nil, now); l == nil || l.Reason != "PodReplaced" {
		t.Fatalf("another UID: %+v", l)
	}
	last := &jr2v1alpha1.PodState{Containers: []jr2v1alpha1.ContainerState{{Name: "sandbox", LastEnd: &jr2v1alpha1.ContainerEnd{Reason: "OOMKilled", Message: "out"}}}}
	if l := Judge("sandbox", "p", "u1", nil, last, now); l == nil || l.Reason != "PodDeleted" || !strings.Contains(l.Message, "OOMKilled") {
		t.Fatalf("gone: %+v", l)
	}
	failed := pod.DeepCopy()
	failed.Status = corev1.PodStatus{Phase: corev1.PodFailed, Reason: "Evicted", Message: "The node was low on resource: memory."}
	if l := Judge("sandbox", "p", "u1", failed, nil, now); l == nil || l.Reason != "Evicted" || l.Message != "The node was low on resource: memory." {
		t.Fatalf("failed with the pod's own reason and message: %+v", l)
	}
	failed.Status.Reason = ""
	if l := Judge("sandbox", "p", "u1", failed, nil, now); l == nil || l.Reason != "PodFailed" {
		t.Fatalf("failed with no reason of its own: %+v", l)
	}
	done := pod.DeepCopy()
	done.Status = corev1.PodStatus{Phase: corev1.PodSucceeded, Reason: "Terminated", Message: "the node shut down"}
	if l := Judge("custodian", "p", "u1", done, nil, now); l == nil || l.Reason != "Terminated" || l.Message != "the node shut down" {
		t.Fatalf("succeeded with the pod's own reason and message: %+v", l)
	}
	del := pod.DeepCopy()
	del.DeletionTimestamp = &now
	del.Status.Conditions = []corev1.PodCondition{{Type: corev1.DisruptionTarget, Status: corev1.ConditionTrue, Reason: "DeletionByTaintManager", Message: "taint"}}
	if l := Judge("custodian", "p", "u1", del, nil, now); l == nil || l.Reason != "DeletionByTaintManager" {
		t.Fatalf("terminating: %+v", l)
	}
}

func TestCopyPodBoundsWhatWorkspaceCodeWrites(t *testing.T) {
	huge := strings.Repeat("x", 100<<10) + "\xff"
	pod := &corev1.Pod{Status: corev1.PodStatus{ContainerStatuses: make([]corev1.ContainerStatus, 40)}}
	for i := range pod.Status.ContainerStatuses {
		pod.Status.ContainerStatuses[i] = corev1.ContainerStatus{Name: "c", LastTerminationState: corev1.ContainerState{
			Terminated: &corev1.ContainerStateTerminated{Reason: "Error", ExitCode: 1, Message: huge}}}
	}
	s := CopyPod(pod)
	if len(s.Containers) != maxContainers || len(s.Containers[0].LastEnd.Message) > MaxMessage {
		t.Fatalf("not bounded: %d containers, %d bytes", len(s.Containers), len(s.Containers[0].LastEnd.Message))
	}
	if Bound("a\xffb") != "a�b" {
		t.Fatal("invalid UTF-8 is made valid")
	}
}

// A termination message is Workspace code's text, and `jr2 status` prints it to a person's
// terminal: no control character of it reaches the status, except a newline and a tab.
func TestBoundReplacesControlCharacters(t *testing.T) {
	in := "ok\x1b]52;c;ZXZpbA==\x07\x1b[2J\rfake line\x00\x7f\u0085\u009b31m\nnext\tcol"
	got := Bound(in)
	want := "ok�]52;c;ZXZpbA==��[2J�fake line����31m\nnext\tcol"
	if got != want {
		t.Fatalf("Bound(%q) = %q, want %q", in, got, want)
	}
	// The replacement is longer than the byte it replaces: the bound holds after it.
	if b := Bound(strings.Repeat("\x1b", MaxMessage)); len(b) > MaxMessage || !utf8.ValidString(b) {
		t.Fatalf("not bounded: %d bytes", len(b))
	}
}

func caPEM(t *testing.T, isCA bool) string {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "sandbox"}, NotBefore: time.Now(),
		NotAfter: time.Now().Add(time.Hour), IsCA: isCA, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

// The reader of the keys bounds and checks each answer, and follows no redirect.
func TestHTTPKeyReader(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	epub, _, _ := ed25519.GenerateKey(rand.Reader)
	good := CustodianPublished{Harness: base64.StdEncoding.EncodeToString(pub), Effector: base64.StdEncoding.EncodeToString(epub), CA: caPEM(t, true)}
	if err := CheckPublished(good); err != nil {
		t.Fatal(err)
	}
	for name, bad := range map[string]CustodianPublished{
		"a short key":          {Harness: base64.StdEncoding.EncodeToString(pub[:31]), Effector: good.Effector, CA: good.CA},
		"not a CA":             {Harness: good.Harness, Effector: good.Effector, CA: caPEM(t, false)},
		"two PEM blocks":       {Harness: good.Harness, Effector: good.Effector, CA: good.CA + good.CA},
		"not PEM":              {Harness: good.Harness, Effector: good.Effector, CA: "hello"},
		"a key with junk":      {Harness: good.Harness + "AA", Effector: good.Effector, CA: good.CA},
		"no Effector key":      {Harness: good.Harness, CA: good.CA},
		"a short Effector key": {Harness: good.Harness, Effector: base64.StdEncoding.EncodeToString(epub[:16]), CA: good.CA},
		"one key for both":     {Harness: good.Harness, Effector: good.Harness, CA: good.CA},
	} {
		if CheckPublished(bad) == nil {
			t.Errorf("%s is accepted", name)
		}
	}

	serve := func(body string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/keys" {
				http.NotFound(w, r)
				return
			}
			_, _ = w.Write([]byte(body))
		}))
	}
	r := NewHTTPKeyReader()
	// The reader dials fixed ports; a test cannot bind them, so it checks get alone, against an
	// ephemeral port.
	hb, _ := json.Marshal(map[string]string{"harness": good.Harness})
	s := serve(string(hb))
	defer s.Close()
	host, port, _ := net.SplitHostPort(strings.TrimPrefix(s.URL, "http://"))
	p, _ := strconv.Atoi(port)
	var h struct {
		Harness string `json:"harness"`
	}
	if err := r.get(context.Background(), host, p, &h); err != nil || h.Harness != good.Harness {
		t.Fatalf("get: %v %q", err, h.Harness)
	}
	for name, body := range map[string]string{
		"a body above the bound": `{"harness":"` + strings.Repeat("A", maxKeysBody) + `"}`,
		"an unknown field":       `{"harness":"x","other":1}`,
		"not JSON":               `<html>`,
	} {
		s := serve(body)
		_, port, _ := net.SplitHostPort(strings.TrimPrefix(s.URL, "http://"))
		p, _ := strconv.Atoi(port)
		if err := r.get(context.Background(), host, p, &h); err == nil {
			t.Errorf("%s is accepted", name)
		}
		s.Close()
	}
	redirect := httptest.NewServer(http.RedirectHandler("http://169.254.169.254/", http.StatusFound))
	defer redirect.Close()
	_, port, _ = net.SplitHostPort(strings.TrimPrefix(redirect.URL, "http://"))
	p, _ = strconv.Atoi(port)
	if err := r.get(context.Background(), host, p, &h); err == nil {
		t.Error("a redirect is followed")
	}
	if _, err := r.Read(context.Background(), "not-an-ip"); err == nil {
		t.Error("a pod address that is not an IP is accepted")
	}
}
