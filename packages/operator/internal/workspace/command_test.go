/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"encoding/base64"
	"path"
	"reflect"
	"slices"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
)

// testTheEffector checks the `effector` container of a Custodian pod (ADR-0005, ADR-0068).
func testTheEffector(t *testing.T, in Input, pod *corev1.Pod, e corev1.Container) { //nolint:gocyclo // one assertion for each field that an ADR states
	t.Helper()
	if e.Image != in.C.Kit.Effector.Image || e.StartupProbe.Exec.Command[0] != in.C.Kit.Effector.Probe[0] {
		t.Fatalf("effector image and probe: %s %+v", e.Image, e.StartupProbe)
	}
	ee := env(e)
	if ee[EnvPlacement] != in.WS.Name || ee[EnvOrchestratorKey] != in.WS.Spec.PublicKey || ee[EnvGuestValue] != effectorGuestValue ||
		ee[EnvKeyDir] != KeyDir || ee[EnvEffectorSecrets] != EffectSecretsDir || ee[EnvEffectorGit] != EffectorGitEntries ||
		ee[EnvEffectorConfig] != EffectorConfigDir+"/"+EffectorConfigKey || ee[EnvCAFile] != TrustDir+"/ca.crt" {
		t.Fatalf("effector env: %v", ee)
	}
	if _, ok := ee[EnvOrchestratorAddr]; ok {
		t.Fatal("the Effector does not dial the Orchestrator: the Orchestrator dials it")
	}
	ports := map[int32]bool{}
	for _, p := range e.Ports {
		ports[p.ContainerPort] = true
	}
	if len(ports) != 3 || !ports[PortGuestEffector] || !ports[PortOrchEffector] || !ports[PortEffectorKeys] {
		t.Fatalf("effector ports: %+v", e.Ports)
	}
	mounts := map[string]corev1.VolumeMount{}
	for _, m := range e.VolumeMounts {
		mounts[m.Name] = m
	}
	if mounts["effector-keys"].MountPath != KeyDir || mounts["effect-secrets"].MountPath != EffectSecretsDir ||
		mounts["push-0"].MountPath != EffectorGitDir+"/@git/jr2-git-push-acme" || !mounts["push-0"].ReadOnly || !mounts["effector-config"].ReadOnly {
		t.Fatalf("effector mounts: %+v", mounts)
	}
	// The Effector reads each folder in JR2_EFFECTOR_GIT as one entry: a push Secret mounted one
	// level deeper stopped it with `open /run/jr2/git/@git/entry.json` (ADR-0068).
	if path.Dir(mounts["push-0"].MountPath) != ee[EnvEffectorGit] {
		t.Fatalf("the push Secret %s is not a folder of JR2_EFFECTOR_GIT %s", mounts["push-0"].MountPath, ee[EnvEffectorGit])
	}
	vols := map[string]corev1.Volume{}
	for _, v := range pod.Spec.Volumes {
		vols[v.Name] = v
	}
	es := vols["effect-secrets"].Projected
	if es == nil || *es.DefaultMode != 0o400 || len(es.Sources) != 2 {
		t.Fatalf("effect secrets: %+v", es)
	}
	if s := es.Sources[1].Secret; s.Name != "user-slack" || len(s.Items) != 1 || s.Items[0].Key != "webhook" || s.Items[0].Path != "slack" {
		t.Fatalf("a valueFrom is the user's own Secret, by reference, at the secret's name: %+v", s)
	}
	// The push folder: jr2's own Secret must exist, and the user's key may be absent (ADR-0051).
	ps := vols["push-0"].Projected
	if ps == nil || *ps.DefaultMode != 0o400 || len(ps.Sources) != 2 {
		t.Fatalf("push folder: %+v", vols["push-0"])
	}
	if s := ps.Sources[0].Secret; s.Name != "jr2-git-push-acme" || s.Optional != nil ||
		!slices.Equal(s.Items, []corev1.KeyToPath{{Key: "entry.json", Path: "entry.json"}}) {
		t.Fatalf("the entry of a push folder: %+v", s)
	}
	if s := ps.Sources[1].Secret; s.Name != "github" || s.Optional == nil || !*s.Optional ||
		!slices.Equal(s.Items, []corev1.KeyToPath{{Key: "token", Path: "password"}}) {
		t.Fatalf("a token of the user's Secret is that one key, by reference: %+v", s)
	}
	cfg := vols["effector-config"].ConfigMap
	if cfg == nil || len(cfg.Items) != 2 || cfg.Items[0].Key != EffectorConfigKey || cfg.Items[1].Key != ReposKey {
		t.Fatalf("the Effector mounts its own keys of the pair's ConfigMap: %+v", cfg)
	}
	pcfg := vols["proxy-config"].ConfigMap
	if pcfg == nil || slices.ContainsFunc(pcfg.Items, func(k corev1.KeyToPath) bool { return k.Key == EffectorConfigKey }) {
		t.Fatalf("proxy mounts no key of the Effector: %+v", pcfg)
	}
}

func TestPushFolders(t *testing.T) {
	in := input(t)
	creds := in.C.GitCredentials
	if e := LongestMatch("github.com/acme/app", creds); e == nil || e.Push.Name != "jr2-git-push-acme-app" {
		t.Fatalf("the longest match: %+v", e)
	}
	if e := LongestMatch("github.com/acme/lib", creds); e == nil || e.Push.Name != "jr2-git-push-acme" {
		t.Fatalf("the shorter match: %+v", e)
	}
	if LongestMatch("evil.example/github.com/acme/", creds) != nil {
		t.Fatal("a match is a prefix")
	}
	star := []GitCredential{{Match: "*", Push: &PushFolder{Name: "star"}}, {Match: "h/", Push: &PushFolder{Name: "h"}}}
	if LongestMatch("h/x", star).Push.Name != "h" || LongestMatch("g/x", star).Push.Name != "star" {
		t.Fatal("* is below each other match")
	}
	folders := PushFolders(in.F, creds, []RepoEntry{
		{Identity: "github.com/acme/app"}, {Identity: "github.com/acme/lib"}, {Identity: "gitlab.example.com/x/y"},
		{Identity: "git.example.org/x/y"},
	})
	got := make([]string, 0, len(folders))
	for _, p := range folders {
		got = append(got, p.Name)
	}
	// The static Repo's folder first, then each matched entry's one time; an entry that cannot push
	// adds none.
	if strings.Join(got, ",") != "jr2-git-push-gitlab,jr2-git-push-acme-app,jr2-git-push-acme" {
		t.Fatalf("push folders: %v", got)
	}
}

// pushFolder is a push folder in the converged ConfigMap, each file a key of the folder's own Secret.
func pushFolder(name string, files ...string) map[string]any {
	list := make([]any, 0, len(files))
	for _, f := range files {
		list = append(list, map[string]any{"name": f, "secret": name, "key": f})
	}
	return map[string]any{"name": name, "files": list}
}

func TestTheCommandConvergedRefusals(t *testing.T) {
	deploy := func(m map[string]any) map[string]any {
		return coder(m)["commands"].(map[string]any)[deployID].(map[string]any)
	}
	cases := map[string]struct {
		edit func(m map[string]any)
		want string
	}{
		"no effector image":            {func(m map[string]any) { delete(m["kit"].(map[string]any), "effector") }, "kit.effector.image"},
		"a command image with a space": {func(m map[string]any) { deploy(m)["image"] = "a b" }, "is not an image ref"},
		"a JR2_ env of a command": {func(m map[string]any) {
			deploy(m)["env"] = []any{map[string]any{"name": "JR2_GUEST_VALUE", "value": "x"}}
		}, "jr2's own"},
		"a proxy env of a command": {func(m map[string]any) {
			deploy(m)["env"] = []any{map[string]any{"name": "HTTPS_PROXY", "value": "x"}}
		}, "jr2's own"},
		"no deadline":      {func(m map[string]any) { delete(deploy(m), "deadlineSeconds") }, "deadlineSeconds 0"},
		"a deadline above": {func(m map[string]any) { deploy(m)["deadlineSeconds"] = 1 << 40 }, "deadlineSeconds"},
		"a secret file in a folder": {func(m map[string]any) {
			deploy(m)["secrets"] = []any{map[string]any{"name": "../x", "secret": "s", "key": "k"}}
		}, "is not a secret's name"},
		"a secret file named @git": {func(m map[string]any) {
			deploy(m)["secrets"] = []any{map[string]any{"name": "@git", "secret": "s", "key": "k"}}
		}, "is not a secret's name"},
		"a secret named two times": {func(m map[string]any) {
			f := map[string]any{"name": "a", "secret": "s", "key": "k"}
			deploy(m)["secrets"] = []any{f, f}
		}, "named two times"},
		"a Secret name with a slash": {func(m map[string]any) {
			deploy(m)["secrets"] = []any{map[string]any{"name": "a", "secret": "a/b", "key": "k"}}
		}, "is not a Secret name"},
		"a key with a slash": {func(m map[string]any) {
			deploy(m)["secrets"] = []any{map[string]any{"name": "a", "secret": "s", "key": "a/b"}}
		}, "is not a key"},
		"an unknown field of a command": {func(m map[string]any) { deploy(m)["privileged"] = true }, `unknown field "privileged"`},
		"an effector config not object": {func(m map[string]any) { coder(m)["effector"] = []any{} }, "cannot unmarshal array"},
		"a push folder with no Secret name": {func(m map[string]any) {
			m["gitCredentials"] = []any{map[string]any{"match": "x/", "push": pushFolder("A_B", "entry.json")}}
		}, `gitCredentials[0].push.name "A_B" is not a Secret name`},
		"a push folder with another file": {func(m map[string]any) {
			m["gitCredentials"] = []any{map[string]any{"match": "x/", "push": pushFolder("p", "entry.json", "config")}}
		}, `gitCredentials[0].push.files[1].name "config" is no file of a push folder`},
		"a push folder with no entry": {func(m map[string]any) {
			m["gitCredentials"] = []any{map[string]any{"match": "x/", "push": pushFolder("p", "password")}}
		}, `gitCredentials[0].push.files has no entry.json of the Secret "p"`},
		"a push folder that no entry has": {func(m map[string]any) {
			coder(m)["secrets"].(map[string]any)["push"] = []any{"other"}
		}, `"other" is the push folder of no entry of gitCredentials`},
		"a clone token with no key": {func(m map[string]any) {
			m["gitCredentials"] = []any{map[string]any{"match": "x/", "token": map[string]any{"secret": "s", "key": "a/b"}}}
		}, "gitCredentials[0].token.key"},
		"a slot with a control character": {func(m map[string]any) {
			deploy(m)["slot"] = "a\x01"
		}, "is not a slot name"},
		"a command with no slot": {func(m map[string]any) { delete(deploy(m), "slot") }, "is not a slot name"},
		"a command by its bare slot": {func(m map[string]any) {
			coder(m)["commands"] = map[string]any{"deploy": deploy(m)}
		}, "is not the id of a command"},
		"a pinned Script with a secret": {func(m map[string]any) { deploy(m)["script"] = true }, "the Command pod of a pinned Script has none"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := ParseConverged(edit(t, tc.edit), "0123456789ab")
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
}

// The ids of the commands of testdata/converged.json, as `assemblyCommandId` of packages/orchestrator makes them:
// `deploy` and the pinned Script `verify` of the Workspace coder, and `lint` of review.
const (
	deployID = "cmd-208cccb5dad21a62"
	verifyID = "cmd-c45a88df8a7fef21"
	lintID   = "cmd-c789a9d24beb2cee"
)

func command(name, value string) *jr2v1alpha1.Command {
	return &jr2v1alpha1.Command{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "jr2-demo", UID: "cmd-uid-1"},
		Spec:       jr2v1alpha1.CommandSpec{Workspace: "ws-run1-coder-0123456789ab", Command: deployID, Value: value},
	}
}

func TestTheCommandPod(t *testing.T) { //nolint:gocyclo // one assertion for each field that an ADR states
	in := input(t)
	cf := in.F.Commands[deployID]
	k := SandboxKeys{Address: "10.96.0.12", Harness: "harness-key", Effector: base64.StdEncoding.EncodeToString([]byte(strings.Repeat("e", 32))), CA: "PEM"}
	cmd := command("cmd-deploy", "value-cmd-0123456789abcdef")
	pod, err := CommandPod(in, cmd, &cf, k)
	if err != nil {
		t.Fatal(err)
	}
	if pod.Name != CommandPodName("cmd-uid-1") || pod.Namespace != "jr2-demo" || !strings.HasPrefix(pod.Name, "jr2-command-") {
		t.Fatalf("name: %s/%s", pod.Namespace, pod.Name)
	}
	if pod.Labels[LabelPair] != in.Pair || pod.Labels[LabelRole] != RoleCommand || pod.Labels[LabelCommand] != "cmd-deploy" ||
		pod.Labels[LabelRun] != "run1" || pod.Annotations["karpenter.sh/do-not-disrupt"] != "true" {
		t.Fatalf("labels %v annotations %v", pod.Labels, pod.Annotations)
	}
	s := pod.Spec
	if len(s.Containers) != 1 || len(s.InitContainers) != 1 {
		t.Fatalf("one container and the guest agent's init container: %+v", s)
	}
	c := s.Containers[0]
	if c.Name != "command" || c.Image != cf.Image || len(c.Command) != 1 || c.Command[0] != GuestBinary || len(c.Args) != 0 {
		t.Fatalf("command container: %+v", c)
	}
	// ADR-0063: the probe of a Command pod asks its guest agent, as a Sandbox's does.
	if c.StartupProbe == nil || c.ReadinessProbe == nil ||
		strings.Join(c.StartupProbe.Exec.Command, " ") != strings.Join(in.C.Kit.Guest.Probe, " ") ||
		strings.Join(c.ReadinessProbe.Exec.Command, " ") != strings.Join(in.C.Kit.Guest.Probe, " ") {
		t.Fatalf("the command container's probes: %+v %+v", c.StartupProbe, c.ReadinessProbe)
	}
	if ic := s.InitContainers[0]; ic.Image != in.C.Kit.Guest.Image || env(ic)[EnvSandboxCA] != "PEM" {
		t.Fatalf("the guest agent is copied in as in a Sandbox: %+v", ic)
	}
	e := env(c)
	if e[EnvGuestEffector] != "10.96.0.12:7444" || e[EnvGuestEffectorKey] != k.Effector || e[EnvGuestEffectorValue] != cmd.Spec.Value {
		t.Fatalf("the guest agent dials the Effector with the Command's value: %v", e)
	}
	if _, ok := e[EnvGuestHarness]; ok {
		t.Fatal("a Command pod's guest agent has no Harness: only the Effector drives it")
	}
	if _, ok := e[EnvGuestHarnessKey]; ok {
		t.Fatal("a Command pod's guest agent has no Harness key")
	}
	if e["AWS_REGION"] != "eu-west-1" || e["SSL_CERT_FILE"] != SystemBundle || e["HOME"] != FallbackHome {
		t.Fatalf("command env: %v", e)
	}
	for _, v := range c.Env {
		if v.ValueFrom != nil && v.ValueFrom.SecretKeyRef != nil {
			t.Fatal("no secret is in the env of the pod: each one is a file (ADR-0068)")
		}
		if v.Value == in.WS.Spec.Value || v.Value == in.WS.Spec.PublicKey {
			t.Fatalf("the Workspace's value or the Orchestrator's key is in the pod: %s", v.Name)
		}
	}
	if *c.SecurityContext.RunAsUser != FallbackUID || !*c.SecurityContext.RunAsNonRoot || *c.SecurityContext.AllowPrivilegeEscalation ||
		c.SecurityContext.Capabilities.Drop[0] != "ALL" {
		t.Fatalf("security context: %+v", c.SecurityContext)
	}
	// The Workspace's Size, whole, request = limit: Guaranteed.
	if c.Resources.Limits.Cpu().String() != "2" || c.Resources.Limits.Memory().String() != "3Gi" ||
		!c.Resources.Requests.Cpu().Equal(*c.Resources.Limits.Cpu()) || !c.Resources.Requests.Memory().Equal(*c.Resources.Limits.Memory()) ||
		c.Resources.Requests.StorageEphemeral().String() != WorkEphemeralStorage {
		t.Fatalf("resources: %+v", c.Resources)
	}
	vols := map[string]corev1.Volume{}
	for _, v := range s.Volumes {
		vols[v.Name] = v
		if v.Secret != nil {
			t.Fatalf("a whole Secret is mounted: %s", v.Secret.SecretName)
		}
	}
	sec := vols["command-secrets"].Projected
	if sec == nil || len(sec.Sources) != 1 || *sec.DefaultMode != 0o400 {
		t.Fatalf("the secrets of the command: %+v", sec)
	}
	if src := sec.Sources[0].Secret; src.Name != "jr2-effector-ticket-coder" || len(src.Items) != 1 || src.Items[0] != (corev1.KeyToPath{Key: "aws", Path: "aws"}) {
		t.Fatalf("only the keys that the command names: %+v", src)
	}
	for _, m := range c.VolumeMounts {
		if m.Name == "command-secrets" && (m.MountPath != CommandSecretsDir || !m.ReadOnly) {
			t.Fatalf("secrets mount: %+v", m)
		}
	}
	if *s.AutomountServiceAccountToken || *s.EnableServiceLinks || *s.ShareProcessNamespace || s.RestartPolicy != corev1.RestartPolicyNever ||
		*s.ActiveDeadlineSeconds != 960 || s.HostNetwork || s.HostPID || s.HostIPC {
		t.Fatalf("pod spec: %+v", s)
	}
	if s.DNSPolicy != corev1.DNSNone || s.DNSConfig.Nameservers[0] != "10.96.0.12" || len(s.DNSConfig.Searches) != 0 {
		t.Fatalf("dns: %+v", s.DNSConfig)
	}
	if *s.RuntimeClassName != "kata-jr2" || s.PriorityClassName != "jr2-sandbox" || s.NodeSelector["kubernetes.io/arch"] != "amd64" ||
		len(s.Tolerations) != 1 || *s.SecurityContext.FSGroup != 2000 || s.SecurityContext.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Fatalf("the placement of a pod that runs Workspace code: %+v", s)
	}
	if na := s.Affinity.NodeAffinity; na == nil || nodeTerms(na) != nodeTerms(in.Nodes.affinity()) {
		t.Fatalf("a Command pod lands where its Sandbox does (ADR-0089): %+v", na)
	}
	if s.Affinity.PodAffinity.RequiredDuringSchedulingIgnoredDuringExecution != nil ||
		s.Affinity.PodAffinity.PreferredDuringSchedulingIgnoredDuringExecution[0].PodAffinityTerm.LabelSelector.MatchLabels[LabelRole] != RoleCustodian {
		t.Fatal("it prefers its Custodian's node")
	}

	// A command with no secret mounts none, and an image with a user is run as it.
	in2 := input(t)
	in2.F = ptrTo(in2.C.Workspaces["review"])
	in2.Nodes = nodesOf(in2.F, onKata)
	lint := in2.F.Commands[lintID]
	p2, err := CommandPod(in2, command("cmd-lint", "value-cmd-0123456789abcdef"), &lint, k)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range p2.Spec.Volumes {
		if v.Projected != nil || v.Secret != nil {
			t.Fatalf("a command that names no secret mounts one: %+v", v)
		}
	}
	if p2.Spec.Containers[0].SecurityContext.RunAsUser != nil || p2.Spec.Containers[0].Resources.Limits.Memory().String() != "2Gi" {
		t.Fatal("the review Workspace's command")
	}
}

// The Command pod of a pinned Script (ADR-0068, ADR-0090): no secret, the image of its Workspace's Command pods, and the
// Size and the Fence of its Workspace, as for each other Command pod there. So its Egress list is that of the Workspace.
func TestTheCommandPodOfAPinnedScript(t *testing.T) {
	in := input(t)
	script, deploy := in.F.Commands[verifyID], in.F.Commands[deployID]
	if !script.Script || script.Slot != "verify" || len(script.Secrets) != 0 {
		t.Fatalf("the facts: %+v", script)
	}
	pod, err := CommandPod(in, command("cmd-verify", "value-cmd-0123456789abcdef"), &script, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	other, err := CommandPod(in, command("cmd-deploy", "value-cmd-0123456789abcdef"), &deploy, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range pod.Spec.Volumes {
		if v.Secret != nil || v.Projected != nil {
			t.Fatalf("it has a secret: %+v", v)
		}
	}
	c, o := pod.Spec.Containers[0], other.Spec.Containers[0]
	if c.Image != o.Image || !reflect.DeepEqual(c.Resources, o.Resources) || *pod.Spec.ActiveDeadlineSeconds != 3900 {
		t.Fatalf("the image, the Size and the deadline: %s %+v %d", c.Image, c.Resources, *pod.Spec.ActiveDeadlineSeconds)
	}
	sel, err := metav1.LabelSelectorAsSelector(&CommandPolicy(in).Spec.PodSelector)
	if err != nil || !sel.Matches(labels.Set(pod.Labels)) || !reflect.DeepEqual(pod.Spec.DNSConfig, other.Spec.DNSConfig) {
		t.Fatalf("it is behind the Fence of its Workspace: %v %v", pod.Labels, err)
	}
}

func ptrTo[T any](v T) *T { return &v }

// testCommandPolicies checks the Fence of the Command pods: their own policy, and the Custodian's
// rule for them (ADR-0084).
func testCommandPolicies(t *testing.T, in Input, sp, cp *networkingv1.NetworkPolicy, svc *corev1.Service) { //nolint:gocyclo // one assertion for each rule that ADR-0084 states
	t.Helper()
	pol := CommandPolicy(in)
	if pol.Name != CommandPolicyName(in.Pair) || pol.Spec.PodSelector.MatchLabels[LabelRole] != RoleCommand || pol.Spec.PodSelector.MatchLabels[LabelPair] != in.Pair ||
		len(pol.Spec.PodSelector.MatchLabels) != 2 {
		t.Fatalf("command policy selector: %+v", pol.Spec.PodSelector)
	}
	if len(pol.Spec.PolicyTypes) != 2 || len(pol.Spec.Ingress) != 0 || len(pol.Spec.Egress) != 1 || len(pol.Spec.Egress[0].To) != 1 {
		t.Fatalf("one peer and no ingress: %+v", pol.Spec)
	}
	to := pol.Spec.Egress[0].To[0]
	if to.IPBlock != nil || to.NamespaceSelector != nil || to.PodSelector.MatchLabels[LabelRole] != RoleCustodian || to.PodSelector.MatchLabels[LabelPair] != in.Pair {
		t.Fatalf("the peer is the pair's Custodian: %+v", to)
	}
	ports := func(ps []networkingv1.NetworkPolicyPort) map[string]bool {
		m := map[string]bool{}
		for _, p := range ps {
			m[string(*p.Protocol)+"/"+p.Port.String()] = true
		}
		return m
	}
	want := map[string]bool{"UDP/53": true, "TCP/53": true, "TCP/80": true, "TCP/443": true, "TCP/7444": true}
	if got := ports(pol.Spec.Egress[0].Ports); len(got) != len(want) || got["TCP/7443"] {
		t.Fatalf("the ports of proxy and the Effector's guest port, not the Harness's: %v", got)
	}
	for k := range want {
		if !ports(pol.Spec.Egress[0].Ports)[k] {
			t.Fatalf("command policy lacks %s", k)
		}
	}
	// The Custodian admits the Command pods on those ports and no other.
	rule := cp.Spec.Ingress[1]
	if rule.From[0].PodSelector.MatchLabels[LabelRole] != RoleCommand || len(rule.From) != 1 || rule.From[0].NamespaceSelector != nil {
		t.Fatalf("the Custodian's rule for its Command pods: %+v", rule)
	}
	if got := ports(rule.Ports); len(got) != len(want) || got["TCP/7443"] || got["TCP/8444"] {
		t.Fatalf("Custodian admits the Command pods to: %v", got)
	}
	// The Sandbox's policy does not select a Command pod, nor the Command policy a Sandbox.
	if sp.Spec.PodSelector.MatchLabels[LabelRole] == RoleCommand {
		t.Fatal("the Sandbox's policy selects Command pods")
	}
	if op := ports(cp.Spec.Ingress[3].Ports); !op["TCP/8082"] || !op["TCP/8080"] || !op["TCP/8081"] || len(op) != 3 {
		t.Fatalf("the operator reads the three keys: %v", op)
	}
	if orch := ports(cp.Spec.Ingress[2].Ports); !orch["TCP/8443"] || !orch["TCP/8444"] || len(orch) != 2 {
		t.Fatalf("the Orchestrator dials the Harness and the Effector: %v", orch)
	}
	svcPorts := map[int32]bool{}
	for _, p := range svc.Spec.Ports {
		svcPorts[p.Port] = true
	}
	if !svcPorts[PortGuestEffector] || !svcPorts[PortOrchEffector] || svcPorts[PortEffectorKeys] {
		t.Fatalf("the Service carries the Effector's two wire ports, and no key port: %v", svcPorts)
	}
}
