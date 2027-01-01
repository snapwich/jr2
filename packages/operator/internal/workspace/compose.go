/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"errors"
	"fmt"
	"maps"
	"net"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/utils/ptr"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
)

// SandboxGVK is agent-sandbox's Sandbox (ADR-0001). The module has no typed client for it, so the
// operator writes it as an unstructured object.
var SandboxGVK = schema.GroupVersionKind{Group: "agents.x-k8s.io", Version: "v1beta1", Kind: "Sandbox"}

// Peer is a pod that the Custodian's NetworkPolicy admits from another namespace: the operator,
// which reads the public keys (ADR-0084).
type Peer struct {
	// Namespace is the peer's namespace.
	Namespace string
	// Labels are the labels of the peer's pods.
	Labels map[string]string
}

// Input is what the composition of a pair reads.
type Input struct {
	// WS is the Workspace object.
	WS *jr2v1alpha1.Workspace
	// Pair is the pair's random id.
	Pair string
	// C is the converged ConfigMap's content.
	C *Converged
	// F is the Workspace's facts in it.
	F *WorkspaceFacts
	// Operator is the operator's own pods, for the Custodian's policy.
	Operator Peer
	// Nodes is where the pods that run Workspace code land, from SelectNodes. A Sandbox and a
	// Command pod need it; each other object of the pair does not read it.
	Nodes *SandboxNodes
}

// Labels are the labels of each object of the pair with the given role.
func (in Input) Labels(role string) map[string]string {
	return map[string]string{
		LabelPair:      in.Pair,
		LabelRole:      role,
		LabelRun:       in.WS.Spec.Run,
		LabelWorkspace: WorkspaceLabel(in.WS.Spec.Path),
		LabelManagedBy: ManagedBy,
	}
}

func (in Input) annotations() map[string]string {
	return map[string]string{AnnotationWorkspacePath: in.WS.Spec.Path}
}

func (in Input) meta(name, role string) metav1.ObjectMeta {
	return metav1.ObjectMeta{Name: name, Namespace: in.WS.Namespace, Labels: in.Labels(role), Annotations: in.annotations()}
}

// selector is the selector of the pair's pod with the given role.
func (in Input) selector(role string) map[string]string {
	return map[string]string{LabelPair: in.Pair, LabelRole: role}
}

func port(n int32, proto corev1.Protocol) networkingv1.NetworkPolicyPort {
	p := intstr.FromInt32(n)
	return networkingv1.NetworkPolicyPort{Protocol: ptr.To(proto), Port: &p}
}

// SandboxPorts are the TCP ports where `proxy` serves the Sandbox and the Command pods of the
// Workspace, sorted (ADR-0084): 80 and 443, the port of each entry of the Egress list (an entry
// with no port: 443 and 80), the port of each host that a granted Held secret binds (none: 443),
// and the port where the Sandbox fetches each bound Repo (repoSandboxPort). These are the ports
// that `proxy` listens on (packages/custodian/internal/proxy, config.go); a per-run Repo adds none, because
// `proxy` refuses one on another port. The check of the facts refuses each port of the
// Custodian's own (CustodianPorts).
func SandboxPorts(f *WorkspaceFacts) []int32 {
	set := map[int32]bool{PortHTTP: true, PortTLS: true}
	for _, e := range f.Proxy.Egress {
		if e.Port != 0 {
			set[int32(e.Port)] = true
		}
	}
	for _, h := range f.Proxy.Held {
		if !h.Sandbox {
			continue
		}
		for _, host := range h.Hosts {
			set[heldHostPort(host)] = true
		}
	}
	for _, r := range f.Proxy.Repos {
		set[repoSandboxPort(r.URL)] = true
	}
	out := make([]int32, 0, len(set))
	for p := range set {
		out = append(out, p)
	}
	slices.Sort(out)
	return out
}

// heldHostPort is the port of a bound host of a Held secret, `host` or `host:port`: 443 when it
// names none, as `proxy` reads it.
func heldHostPort(hostPort string) int32 {
	n, err := heldPort(hostPort)
	if err != nil {
		return PortTLS // The check of the facts has refused it (ProxyFacts.checkPorts).
	}
	return int32(n)
}

// repoSandboxPort is the port where the Sandbox fetches a Repo through `proxy` (ADR-0053): the
// url's port for an `https` url that names one, else 443. The cache, not the Sandbox, dials an
// `ssh` or `http` remote at its own port, so that port is no port of `proxy` (parseRepo of
// packages/custodian/internal/proxy, repos.go).
func repoSandboxPort(raw string) int32 {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || !strings.EqualFold(u.Scheme, schemeHTTPS) || u.Port() == "" {
		return PortTLS
	}
	n, err := strconv.ParseInt(u.Port(), 10, 32)
	if err != nil {
		return PortTLS
	}
	return int32(n)
}

// proxyPorts are the ports of `proxy` that a Sandbox reaches (ADR-0084): DNS on UDP and TCP, and
// each port of SandboxPorts.
func proxyPorts(f *WorkspaceFacts) []networkingv1.NetworkPolicyPort {
	ports := SandboxPorts(f)
	out := make([]networkingv1.NetworkPolicyPort, 0, len(ports)+2)
	out = append(out, port(PortDNS, corev1.ProtocolUDP), port(PortDNS, corev1.ProtocolTCP))
	for _, p := range ports {
		out = append(out, port(p, corev1.ProtocolTCP))
	}
	return out
}

// commandPorts are the ports of the Custodian that a Command pod reaches: the ports of `proxy` and
// the Effector's port for a guest agent, and not the Harness's (ADR-0084).
func commandPorts(f *WorkspaceFacts) []networkingv1.NetworkPolicyPort {
	return append(proxyPorts(f), port(PortGuestEffector, corev1.ProtocolTCP))
}

// SandboxPolicy is the Fence of the Sandbox (ADR-0084): one peer, its own Custodian, on the ports
// of `proxy` and the two ports where a guest agent connects. No other egress and no ingress.
func SandboxPolicy(in Input) *networkingv1.NetworkPolicy {
	ports := append(proxyPorts(in.F), port(PortGuestHarness, corev1.ProtocolTCP), port(PortGuestEffector, corev1.ProtocolTCP))
	return &networkingv1.NetworkPolicy{
		ObjectMeta: in.meta(SandboxPolicyName(in.Pair), RoleSandbox),
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{MatchLabels: in.selector(RoleSandbox)},
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress, networkingv1.PolicyTypeEgress},
			Ingress:     []networkingv1.NetworkPolicyIngressRule{},
			Egress: []networkingv1.NetworkPolicyEgressRule{{
				To:    []networkingv1.NetworkPolicyPeer{{PodSelector: &metav1.LabelSelector{MatchLabels: in.selector(RoleCustodian)}}},
				Ports: ports,
			}},
		},
	}
}

// CommandPolicy is the Fence of each Command pod of the pair (ADR-0068, ADR-0084): one peer, the
// pair's Custodian, on the ports of `proxy` and the Effector's port for a guest agent. No other
// egress and no ingress, so a Command pod and the Sandbox cannot reach each other. It selects by
// the pair's label and the role, as the Sandbox's policy does, so it is there before the first
// Command pod.
func CommandPolicy(in Input) *networkingv1.NetworkPolicy {
	return &networkingv1.NetworkPolicy{
		ObjectMeta: in.meta(CommandPolicyName(in.Pair), RoleCommand),
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{MatchLabels: in.selector(RoleCommand)},
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress, networkingv1.PolicyTypeEgress},
			Ingress:     []networkingv1.NetworkPolicyIngressRule{},
			Egress: []networkingv1.NetworkPolicyEgressRule{{
				To:    []networkingv1.NetworkPolicyPeer{{PodSelector: &metav1.LabelSelector{MatchLabels: in.selector(RoleCustodian)}}},
				Ports: commandPorts(in.F),
			}},
		},
	}
}

// CustodianPolicy is the Custodian's own policy (ADR-0084): its Sandbox to the ports of `proxy`
// and of the guest agent; the Command pods of its Workspace to the ports of `proxy` and the
// Effector's port for a guest agent; the Instance's Orchestrator to the ports of the Harness and
// the Effector; the operator to the ports where it reads the public keys. Its egress is open: a
// policy cannot decide by name, and the dial guard and the Egress list do (ADR-0084).
func CustodianPolicy(in Input) *networkingv1.NetworkPolicy {
	sandboxPorts := append(proxyPorts(in.F), port(PortGuestHarness, corev1.ProtocolTCP), port(PortGuestEffector, corev1.ProtocolTCP))
	return &networkingv1.NetworkPolicy{
		ObjectMeta: in.meta(CustodianPolicyName(in.Pair), RoleCustodian),
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{MatchLabels: in.selector(RoleCustodian)},
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress},
			Ingress: []networkingv1.NetworkPolicyIngressRule{
				{
					From:  []networkingv1.NetworkPolicyPeer{{PodSelector: &metav1.LabelSelector{MatchLabels: in.selector(RoleSandbox)}}},
					Ports: sandboxPorts,
				},
				{
					From:  []networkingv1.NetworkPolicyPeer{{PodSelector: &metav1.LabelSelector{MatchLabels: in.selector(RoleCommand)}}},
					Ports: commandPorts(in.F),
				},
				{
					From:  []networkingv1.NetworkPolicyPeer{{PodSelector: &metav1.LabelSelector{MatchLabels: in.C.Orchestrator.PodLabels}}},
					Ports: []networkingv1.NetworkPolicyPort{port(PortOrchHarness, corev1.ProtocolTCP), port(PortOrchEffector, corev1.ProtocolTCP)},
				},
				{
					From: []networkingv1.NetworkPolicyPeer{{
						NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": in.Operator.Namespace}},
						PodSelector:       &metav1.LabelSelector{MatchLabels: in.Operator.Labels},
					}},
					Ports: []networkingv1.NetworkPolicyPort{port(PortHarnessKeys, corev1.ProtocolTCP), port(PortProxyKeys, corev1.ProtocolTCP),
						port(PortEffectorKeys, corev1.ProtocolTCP)},
				},
			},
		},
	}
}

func svcPort(name string, n int32, proto corev1.Protocol) corev1.ServicePort {
	return corev1.ServicePort{Name: name, Port: n, TargetPort: intstr.FromInt32(n), Protocol: proto}
}

// Service is the Custodian's Service (ADR-0084): one address family, and each port's port, target
// port and container port are one number. It carries the ports that a Sandbox, a Command pod and
// the Orchestrator reach, each port of SandboxPorts included: the Orchestrator dials the Harness and the Effector at the Service's
// address (ADR-0058). The operator reads the keys at the pod's own address.
func Service(in Input) *corev1.Service {
	return &corev1.Service{
		ObjectMeta: in.meta(ServiceName(in.Pair), RoleCustodian),
		Spec: corev1.ServiceSpec{
			Type:           corev1.ServiceTypeClusterIP,
			Selector:       in.selector(RoleCustodian),
			IPFamilyPolicy: ptr.To(corev1.IPFamilyPolicySingleStack),
			Ports: append([]corev1.ServicePort{
				svcPort("dns-udp", PortDNS, corev1.ProtocolUDP),
				svcPort("dns-tcp", PortDNS, corev1.ProtocolTCP),
				svcPort("http", PortHTTP, corev1.ProtocolTCP),
				svcPort("tls", PortTLS, corev1.ProtocolTCP),
				svcPort("guest-harness", PortGuestHarness, corev1.ProtocolTCP),
				svcPort("orch-harness", PortOrchHarness, corev1.ProtocolTCP),
				svcPort("guest-effector", PortGuestEffector, corev1.ProtocolTCP),
				svcPort("orch-effector", PortOrchEffector, corev1.ProtocolTCP),
			}, otherProxyPorts(in.F, svcPort)...),
		},
	}
}

// otherProxyPorts are the ports of SandboxPorts other than 80 and 443, each made by mk with the
// name `egress-<port>`: the Service and the `proxy` container carry each one (ADR-0084).
func otherProxyPorts[T any](f *WorkspaceFacts, mk func(name string, n int32, proto corev1.Protocol) T) []T {
	var out []T
	for _, p := range SandboxPorts(f) {
		if p != PortHTTP && p != PortTLS {
			out = append(out, mk("egress-"+strconv.Itoa(int(p)), p, corev1.ProtocolTCP))
		}
	}
	return out
}

// configItems is a volume of the pair's ConfigMap with only the given keys.
func configItems(name, configMap string, keys ...string) corev1.Volume {
	items := make([]corev1.KeyToPath, 0, len(keys))
	for _, k := range keys {
		items = append(items, corev1.KeyToPath{Key: k, Path: k})
	}
	return corev1.Volume{Name: name, VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{
		LocalObjectReference: corev1.LocalObjectReference{Name: configMap}, Items: items,
	}}}
}

// secretFiles is one volume of the given secrets, each one key of one Secret at the path of its
// name, of mode 0400 (ADR-0068). A projected volume, so the operator reads no Secret: the kubelet
// does.
func secretFiles(name string, files []SecretFile) corev1.Volume {
	sources := make([]corev1.VolumeProjection, 0, len(files))
	for _, f := range files {
		sources = append(sources, corev1.VolumeProjection{Secret: secretFile(f)})
	}
	return projected(name, sources)
}

// pushFiles is the volume of one push folder (ADR-0051). The Secret of jr2's, which has the folder's
// name, must exist. A key of a Secret of the user's may be absent: the pod starts, a push that needs
// the key is refused, and the kubelet writes the file when the Secret exists.
func pushFiles(name string, p PushFolder) corev1.Volume {
	sources := make([]corev1.VolumeProjection, 0, len(p.Files))
	for _, f := range p.Files {
		s := secretFile(f)
		if f.Secret != p.Name {
			s.Optional = ptr.To(true)
		}
		sources = append(sources, corev1.VolumeProjection{Secret: s})
	}
	return projected(name, sources)
}

func secretFile(f SecretFile) *corev1.SecretProjection {
	return &corev1.SecretProjection{
		LocalObjectReference: corev1.LocalObjectReference{Name: f.Secret},
		Items:                []corev1.KeyToPath{{Key: f.Key, Path: f.Name}},
	}
}

func projected(name string, sources []corev1.VolumeProjection) corev1.Volume {
	return corev1.Volume{Name: name, VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{
		Sources: sources, DefaultMode: ptr.To(int32(0o400)),
	}}}
}

// restricted is the security context of the Pod Security level `restricted` on a container
// (ADR-0005).
func restricted(readOnlyRoot bool) *corev1.SecurityContext {
	sc := &corev1.SecurityContext{
		RunAsNonRoot:             ptr.To(true),
		AllowPrivilegeEscalation: ptr.To(false),
		Capabilities:             &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}},
		SeccompProfile:           &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
	}
	if readOnlyRoot {
		sc.ReadOnlyRootFilesystem = ptr.To(true)
	}
	return sc
}

// probes are the startup and readiness probes of a container: an exec probe, every second until
// the program first answers, then every 10 s (ADR-0063).
func probes(c *corev1.Container, argv []string) {
	h := corev1.ProbeHandler{Exec: &corev1.ExecAction{Command: append([]string(nil), argv...)}}
	c.StartupProbe = &corev1.Probe{ProbeHandler: h, PeriodSeconds: 1, TimeoutSeconds: 1, FailureThreshold: 300}
	c.ReadinessProbe = &corev1.Probe{ProbeHandler: h, PeriodSeconds: 10, TimeoutSeconds: 1, FailureThreshold: 3}
}

func memoryDir(name string, limit string) corev1.Volume {
	q := resource.MustParse(limit)
	return corev1.Volume{Name: name, VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{Medium: corev1.StorageMediumMemory, SizeLimit: &q}}}
}

// diskDir is an emptyDir on the node's disk with a sizeLimit: past it the kubelet evicts the pod,
// so the limit holds what the volume is for and bounds what a fault can take of the node's disk.
func diskDir(name string, limit string) corev1.Volume {
	q := resource.MustParse(limit)
	return corev1.Volume{Name: name, VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{SizeLimit: &q}}}
}

// The sizeLimits of the volumes on disk of the Custodian and of the pod of a function (ADR-0060, ADR-0068).
const (
	// conversationsLimit holds the conversations of the Workspace's Agents: text, far below 1Gi.
	conversationsLimit = "1Gi"
	// tmpDir is where a program of jr2's writes its temporary files: the one folder of a pod of a function that it writes.
	tmpDir = "/tmp"
	// tmpLimit is the /tmp of `harness`, of `effector` and of the pod of a function: temporary files of their programs.
	tmpLimit = "1Gi"
	// effectorScratchLimit holds a push's new bare repository: the commits that it fetches from
	// the cache (one Repo of the cache is at most 5 GiB, instancecache MaxRepoBytes), the
	// Sandbox's bundle (at most 1 GiB, pushkind DefaultMaxPack) and its index, with room for a
	// second push. The LFS objects that a push stages there are at most 1 GiB too: the Effector
	// refuses a push whose objects are more than DefaultMaxPack before it reads one (pushkind
	// lfsPastBound). It also holds the file bodies of `http` calls while they are hashed and sent: at
	// most 1 GiB for all of them at one time (httpkind).
	effectorScratchLimit = "10Gi"
)

// emptyTrust is the trust folder when the Instance has no trust ConfigMap: an empty folder that
// nothing writes.
func emptyTrust() corev1.Volume {
	return memoryDir(volTrust, "1Mi")
}

func trustVolume(name string) corev1.Volume {
	return corev1.Volume{Name: volTrust, VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{
		LocalObjectReference: corev1.LocalObjectReference{Name: name}, Optional: ptr.To(true),
	}}}
}

// The names of volumes that more than one container mounts.
const (
	volTrust  = "trust"
	volWork   = "work"
	volOptJr2 = "opt-jr2"
	volHome   = "home"
	envHome   = "HOME"
)

// Paths in the Custodian's containers.
const (
	KeyDir           = "/var/run/jr2/keys"
	TrustDir         = "/etc/jr2/ca"
	ProxyConfigDir   = "/etc/jr2/proxy"
	SecretsDir       = "/var/run/jr2/secrets"
	ConversationsDir = "/var/lib/jr2/conversations"
)

// The env names of a Harness in a Custodian, shared with packages/harness.
const (
	EnvPlacement        = "JR2_PLACEMENT"
	EnvOrchestratorKey  = "JR2_ORCHESTRATOR_KEY"
	EnvOrchestratorAddr = "JR2_ORCHESTRATOR_ADDR"
	EnvGuestValue       = "JR2_GUEST_VALUE"
	EnvKeyDir           = "JR2_KEY_DIR"
	EnvSandboxCPUs      = "JR2_SANDBOX_CPUS"
	EnvSandboxMemory    = "JR2_SANDBOX_MEMORY"
	EnvHeldSecrets      = "JR2_HELD_SECRETS"
	EnvProxyLoopback    = "JR2_PROXY_LOOPBACK"
	EnvHarnessJSON      = "JR2_HARNESS_JSON"
	EnvGrantedSecrets   = "JR2_GRANTED_SECRETS"
	EnvProjectContext   = "JR2_PROJECT_CONTEXT"
	EnvProxyConfig      = "JR2_PROXY_CONFIG"
	EnvConversations    = "JR2_CONVERSATIONS_DIR"
	EnvGuestHarness     = "JR2_GUEST_HARNESS"
	EnvGuestHarnessKey  = "JR2_GUEST_HARNESS_KEY"
	EnvGuestEffector    = "JR2_GUEST_EFFECTOR"
	EnvGuestEffectorKey = "JR2_GUEST_EFFECTOR_KEY"
	// The guest agent's value for each listener (GuestValues, ADR-0084).
	EnvGuestHarnessValue  = "JR2_GUEST_HARNESS_VALUE"
	EnvGuestEffectorValue = "JR2_GUEST_EFFECTOR_VALUE"
	EnvSandboxCA          = "JR2_SANDBOX_CA"
	// The env of the `effector` container that names where its own mounts hold things (ADR-0068).
	EnvEffectorConfig  = "JR2_EFFECTOR_CONFIG"
	EnvEffectorSecrets = "JR2_EFFECTOR_SECRETS"
	EnvEffectorGit     = "JR2_EFFECTOR_GIT"
	EnvEffectorScratch = "JR2_EFFECTOR_SCRATCH"
	EnvCAFile          = "JR2_CA_FILE"
)

// Paths in the `effector` container (ADR-0068).
const (
	EffectorConfigDir = "/run/jr2/effector"
	EffectSecretsDir  = "/run/jr2/secrets"
	EffectorGitDir    = "/run/jr2/git"
	EffectorScratch   = "/var/lib/jr2/scratch"
)

// EffectorGitEntries is the folder that JR2_EFFECTOR_GIT names: the Effector reads each folder in
// it as one entry (packages/custodian/internal/secrets.ReadGitEntries). `@` is no character of a
// secret's name, so no secret's file can take it (ADR-0068).
const EffectorGitEntries = EffectorGitDir + "/@git"

// GitFolder is the path of a push folder: `<name>` in JR2_EFFECTOR_GIT.
func GitFolder(name string) string { return EffectorGitEntries + "/" + name }

func tcp(name string, n int32) corev1.ContainerPort {
	return corev1.ContainerPort{Name: name, ContainerPort: n, Protocol: corev1.ProtocolTCP}
}

func kitResources(cpu, memory string) corev1.ResourceRequirements {
	// jr2's own pods: memory request = limit, a CPU request and no CPU limit (ADR-0060).
	return corev1.ResourceRequirements{
		Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse(cpu), corev1.ResourceMemory: resource.MustParse(memory)},
		Limits:   corev1.ResourceList{corev1.ResourceMemory: resource.MustParse(memory)},
	}
}

func guaranteed(cpu, memory string) corev1.ResourceRequirements {
	r := corev1.ResourceList{corev1.ResourceCPU: resource.MustParse(cpu), corev1.ResourceMemory: resource.MustParse(memory)}
	return corev1.ResourceRequirements{Requests: r, Limits: r.DeepCopy()}
}

// CustodianPod is the Custodian pod (ADR-0005): `harness`, `proxy` and `effector`, each with only
// its own mounts, on the node's own runtime and with no placement of `sandbox.*` (ADR-0052).
// push are the push folders of the Workspace's Repos (PushFolders).
func CustodianPod(in Input, push []PushFolder) (*corev1.Pod, error) {
	shareCPU, shareMem, err := SandboxShare(in.F)
	if err != nil {
		return nil, err
	}
	harness := corev1.Container{
		Name:  "harness",
		Image: in.C.Kit.Harness.Image,
		// No `envFrom`: `jr2 up` writes each key of `harness.envFrom` as an entry of
		// `harnessEnv` (UserEnv), so that a key added to the source later reaches no container.
		Env: harnessEnv(in, shareCPU, shareMem),
		Ports: []corev1.ContainerPort{
			tcp("guest-harness", PortGuestHarness), tcp("orch-harness", PortOrchHarness), tcp("harness-keys", PortHarnessKeys),
		},
		// The Harness holds Stand-ins only (ADR-0059): no Secret, no file of a secret and no CA of
		// jr2's. Its calls for a model or an MCP server go to `proxy` on the pod's loopback, as
		// plain HTTP, so it trusts no CA (packages/harness/src/provider/proxy-reach.ts).
		VolumeMounts: []corev1.VolumeMount{
			{Name: "harness-keys", MountPath: KeyDir},
			{Name: "conversations", MountPath: ConversationsDir},
			{Name: "harness-tmp", MountPath: tmpDir},
		},
		// Room for a Turn with a large conversation beside the 64 MiB of output that the Harness holds
		// for all Effects, DEFAULT_HELD_BYTES in packages/harness/src/guest/exec-calls.ts (ADR-0060).
		Resources:                kitResources("100m", "768Mi"),
		SecurityContext:          restricted(true),
		TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
	}
	probes(&harness, in.C.Kit.Harness.Probe)

	proxy := corev1.Container{
		Name:  "proxy",
		Image: in.C.Kit.Proxy.Image,
		Env: []corev1.EnvVar{
			{Name: EnvProxyConfig, Value: ProxyConfigDir + "/" + ProxyConfigKey},
			{Name: EnvKeyDir, Value: KeyDir},
		},
		Ports: append([]corev1.ContainerPort{
			{Name: "dns-udp", ContainerPort: PortDNS, Protocol: corev1.ProtocolUDP},
			tcp("dns-tcp", PortDNS), tcp("http", PortHTTP), tcp("tls", PortTLS), tcp("proxy-keys", PortProxyKeys),
		}, otherProxyPorts(in.F, func(name string, n int32, proto corev1.Protocol) corev1.ContainerPort {
			return corev1.ContainerPort{Name: name, ContainerPort: n, Protocol: proto}
		})...),
		VolumeMounts: []corev1.VolumeMount{
			{Name: "proxy-keys", MountPath: KeyDir},
			{Name: "proxy-config", MountPath: ProxyConfigDir, ReadOnly: true},
			{Name: volTrust, MountPath: TrustDir, ReadOnly: true},
		},
		// An exception to request = limit (ADR-0060): a stream whose client stops reading holds
		// several MiB in the buffers of its sockets, which the kernel counts to this container, and
		// a kill of `proxy` cuts each connection of the Sandbox and of the Harness.
		Resources: corev1.ResourceRequirements{
			Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("25m"), corev1.ResourceMemory: resource.MustParse("128Mi")},
			Limits:   corev1.ResourceList{corev1.ResourceMemory: resource.MustParse("1Gi")},
		},
		SecurityContext:          restricted(true),
		TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
	}
	probes(&proxy, in.C.Kit.Proxy.Probe)

	volumes := []corev1.Volume{
		memoryDir("harness-keys", "1Mi"),
		memoryDir("proxy-keys", "16Mi"),
		diskDir("conversations", conversationsLimit),
		diskDir("harness-tmp", tmpLimit),
		configItems("proxy-config", ProxyConfigName(in.Pair), ProxyConfigKey, ReposKey),
		trustVolume(in.C.Trust),
	}
	if in.C.Trust == "" {
		volumes[len(volumes)-1] = emptyTrust()
	}
	// Each Held secret's Secret, in `proxy` alone (ADR-0005, ADR-0059).
	for i, s := range ProxySecrets(in.F) {
		v := fmt.Sprintf("held-%d", i)
		volumes = append(volumes, corev1.Volume{Name: v, VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{
			SecretName: s, DefaultMode: ptr.To(int32(0o400))}}})
		proxy.VolumeMounts = append(proxy.VolumeMounts, corev1.VolumeMount{Name: v, MountPath: SecretsDir + "/" + s, ReadOnly: true})
	}

	effector, evols := effectorContainer(in, push)
	volumes = append(volumes, evols...)

	pod := &corev1.Pod{
		ObjectMeta: in.meta(CustodianPodName(in.Pair), RoleCustodian),
		Spec: corev1.PodSpec{
			Containers:                   []corev1.Container{harness, proxy, effector},
			Volumes:                      volumes,
			AutomountServiceAccountToken: ptr.To(false),
			EnableServiceLinks:           ptr.To(false),
			PriorityClassName:            in.C.PriorityClass,
			RestartPolicy:                corev1.RestartPolicyAlways,
			SecurityContext: &corev1.PodSecurityContext{
				RunAsNonRoot:   ptr.To(true),
				RunAsUser:      ptr.To(int64(CustodianUID)),
				RunAsGroup:     ptr.To(int64(CustodianUID)),
				FSGroup:        ptr.To(int64(CustodianUID)),
				SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
				// `proxy` binds ports below 1024 with no capability (ADR-0084).
				Sysctls: []corev1.Sysctl{{Name: "net.ipv4.ip_unprivileged_port_start", Value: "0"}},
			},
		},
	}
	maps.Copy(pod.Annotations, NoDisrupt)
	return pod, nil
}

// effectorContainer is the `effector` container and the volumes that it alone mounts (ADR-0005,
// ADR-0068): its key in a memory volume of its own, the Effect secrets of the Workspace as files,
// each push folder, its config, and a scratch folder.
func effectorContainer(in Input, push []PushFolder) (corev1.Container, []corev1.Volume) {
	_, effectorValue := GuestValues(in.WS.Spec.Value)
	c := corev1.Container{
		Name:  "effector",
		Image: in.C.Kit.Effector.Image,
		Env: []corev1.EnvVar{
			{Name: EnvPlacement, Value: in.WS.Name},
			{Name: EnvOrchestratorKey, Value: in.WS.Spec.PublicKey},
			// The Effector's own value, never the Harness's (GuestValues, ADR-0084).
			{Name: EnvGuestValue, Value: effectorValue},
			{Name: EnvKeyDir, Value: KeyDir},
			{Name: EnvEffectorConfig, Value: EffectorConfigDir + "/" + EffectorConfigKey},
			{Name: EnvEffectorSecrets, Value: EffectSecretsDir},
			{Name: EnvEffectorGit, Value: EffectorGitEntries},
			{Name: EnvEffectorScratch, Value: EffectorScratch},
			{Name: envHome, Value: EffectorScratch},
		},
		Ports: []corev1.ContainerPort{
			tcp("guest-effector", PortGuestEffector), tcp("orch-effector", PortOrchEffector), tcp("effector-keys", PortEffectorKeys),
		},
		VolumeMounts: []corev1.VolumeMount{
			{Name: "effector-keys", MountPath: KeyDir},
			{Name: "effector-config", MountPath: EffectorConfigDir, ReadOnly: true},
			{Name: "effector-scratch", MountPath: EffectorScratch},
			{Name: "effector-tmp", MountPath: tmpDir},
			{Name: volTrust, MountPath: TrustDir, ReadOnly: true},
		},
		// An exception to request = limit (ADR-0060): a push imports its bundle with
		// `git index-pack` in its scratch (ADR-0067, ADR-0080), and an OOM there costs the Effects in
		// flight, which the ledger settles.
		Resources: corev1.ResourceRequirements{
			Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("25m"), corev1.ResourceMemory: resource.MustParse("128Mi")},
			Limits:   corev1.ResourceList{corev1.ResourceMemory: resource.MustParse("1Gi")},
		},
		SecurityContext:          restricted(true),
		TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
	}
	if in.C.Trust != "" {
		c.Env = append(c.Env, corev1.EnvVar{Name: EnvCAFile, Value: TrustDir + "/ca.crt"})
	}
	probes(&c, in.C.Kit.Effector.Probe)
	volumes := []corev1.Volume{
		memoryDir("effector-keys", "1Mi"),
		configItems("effector-config", ProxyConfigName(in.Pair), EffectorConfigKey, ReposKey),
		diskDir("effector-scratch", effectorScratchLimit),
		diskDir("effector-tmp", tmpLimit),
	}
	if len(in.F.Secrets.Effector) > 0 {
		volumes = append(volumes, secretFiles("effect-secrets", in.F.Secrets.Effector))
		c.VolumeMounts = append(c.VolumeMounts, corev1.VolumeMount{Name: "effect-secrets", MountPath: EffectSecretsDir, ReadOnly: true})
	}
	for i, p := range push {
		v := fmt.Sprintf("push-%d", i)
		volumes = append(volumes, pushFiles(v, p))
		c.VolumeMounts = append(c.VolumeMounts, corev1.VolumeMount{Name: v, MountPath: GitFolder(p.Name), ReadOnly: true})
	}
	return c, volumes
}

// PushFolders are the push folders that the Workspace's Effector mounts (ADR-0051): those that the
// converged ConfigMap names for the Workspace's static Repos, and for each url of the Workspace
// object, the push folder of the entry of `git.credentials` with the longest match. Each one time,
// in a fixed order. ParseConverged refused a name that no entry has.
func PushFolders(f *WorkspaceFacts, creds []GitCredential, repos []RepoEntry) []PushFolder {
	seen := map[string]bool{}
	out := []PushFolder{}
	add := func(p *PushFolder) {
		if p != nil && !seen[p.Name] {
			seen[p.Name] = true
			out = append(out, *p)
		}
	}
	for _, s := range f.Secrets.Push {
		for i := range creds {
			if p := creds[i].Push; p != nil && p.Name == s {
				add(p)
			}
		}
	}
	for _, r := range repos {
		if e := LongestMatch(r.Identity, creds); e != nil {
			add(e.Push)
		}
	}
	return out
}

// harnessEnv is the env of the `harness` container (ADR-0058, ADR-0059, ADR-0062): first the
// Instance's `harness.env` (ADR-0076), then jr2's own, so a name of both is jr2's: its placement,
// the Orchestrator's key and address, the value that its listener for the guest agent accepts, its key folder, the Sandbox's CPUs
// and memory, the harness config, the names of the Held secrets whose Stand-ins it holds, those
// that the `workspace()` grants, the project context, and `proxy`'s loopback listener.
func harnessEnv(in Input, shareCPU, shareMem resource.Quantity) []corev1.EnvVar {
	// The Harness tells each Agent the Sandbox's CPUs and memory (ADR-0062). Its own cgroup is the
	// Custodian's, so it reads them from here: the `sandbox` container's share, the CPUs rounded
	// up as the Downward API rounds `JR2_CPUS`, the memory in bytes.
	harnessValue, _ := GuestValues(in.WS.Spec.Value)
	env := append([]corev1.EnvVar{}, in.C.HarnessEnv.Env...)
	env = append(env, []corev1.EnvVar{
		{Name: EnvPlacement, Value: in.WS.Name},
		{Name: EnvOrchestratorKey, Value: in.WS.Spec.PublicKey},
		{Name: EnvOrchestratorAddr, Value: in.C.Orchestrator.Address},
		// The Harness's own value, never the Effector's (GuestValues, ADR-0084).
		{Name: EnvGuestValue, Value: harnessValue},
		{Name: EnvKeyDir, Value: KeyDir},
		{Name: EnvSandboxCPUs, Value: strconv.FormatInt(shareCPU.MilliValue()/1000+boolInt(shareCPU.MilliValue()%1000 != 0), 10)},
		{Name: EnvSandboxMemory, Value: strconv.FormatInt(shareMem.Value(), 10)},
		{Name: EnvHeldSecrets, Value: strings.Join(in.F.Harness.HeldSecrets, ",")},
		{Name: EnvProxyLoopback, Value: ProxyLoopback},
		// The emptyDir of its conversations (ADR-0005): the Harness's default is a folder of the
		// Sandbox placement, which this container does not have.
		{Name: EnvConversations, Value: ConversationsDir},
	}...)
	if len(in.C.HarnessConfig) > 0 {
		env = append(env, corev1.EnvVar{Name: EnvHarnessJSON, Value: string(in.C.HarnessConfig)})
	}
	if len(in.F.Harness.GrantedSecrets) > 0 {
		env = append(env, corev1.EnvVar{Name: EnvGrantedSecrets, Value: strings.Join(in.F.Harness.GrantedSecrets, ",")})
	}
	if in.F.Harness.ProjectContext != "" {
		env = append(env, corev1.EnvVar{Name: EnvProjectContext, Value: in.F.Harness.ProjectContext})
	}
	return env
}

func boolInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}

// SandboxShare is the `sandbox` container's share of the Size: the Size less the split of the
// User Container and the split of the Docker daemon (ADR-0060, ADR-0085). It refuses a split that
// is not above 0, and splits that leave the `sandbox` container below its memory floor or with no
// cpu.
func SandboxShare(f *WorkspaceFacts) (resource.Quantity, resource.Quantity, error) {
	cpu, mem := f.Size.CPU.DeepCopy(), f.Size.Memory.DeepCopy()
	splits := []struct {
		field string
		split *Split
	}{}
	if f.User != nil {
		splits = append(splits, struct {
			field string
			split *Split
		}{"user.split", f.User.Split})
	}
	if f.Docker != nil {
		splits = append(splits, struct {
			field string
			split *Split
		}{"docker.split", f.Docker.Split})
	}
	for _, sp := range splits {
		if sp.split == nil {
			continue
		}
		if s := sp.split.CPU; s != nil {
			if s.Sign() <= 0 {
				return cpu, mem, fmt.Errorf("%s.cpu %s is not above 0", sp.field, s.String())
			}
			cpu.Sub(*s)
		}
		if s := sp.split.Memory; s != nil {
			if s.Sign() <= 0 {
				return cpu, mem, fmt.Errorf("%s.memory %s is not above 0", sp.field, s.String())
			}
			mem.Sub(*s)
		}
	}
	if cpu.Sign() <= 0 {
		return cpu, mem, fmt.Errorf("the splits leave the sandbox container no cpu of size.cpu %s", f.Size.CPU.String())
	}
	if mem.Cmp(resource.MustParse(MinSandboxMemory)) < 0 {
		return cpu, mem, fmt.Errorf("the splits leave the sandbox container %s of memory, below its floor %s", mem.String(), MinSandboxMemory)
	}
	return cpu, mem, nil
}

// splitResources is the resources of a container with a split: request = limit for each part
// that the split states (ADR-0060). A container with no split states none.
func splitResources(sp *Split) corev1.ResourceRequirements {
	if sp == nil {
		return corev1.ResourceRequirements{}
	}
	r := corev1.ResourceList{}
	if sp.CPU != nil {
		r[corev1.ResourceCPU] = sp.CPU.DeepCopy()
	}
	if sp.Memory != nil {
		r[corev1.ResourceMemory] = sp.Memory.DeepCopy()
	}
	return corev1.ResourceRequirements{Requests: r, Limits: r.DeepCopy()}
}

// whole is true for a split that does not state both cpu and memory: the container shares the
// pod's budget for what it does not state (ADR-0060).
func whole(sp *Split) bool { return sp == nil || sp.CPU == nil || sp.Memory == nil }

// SandboxKeys is what the template of the Sandbox CR needs of the Custodian (ADR-0001).
type SandboxKeys struct {
	// Address is the Custodian Service's cluster IP.
	Address string
	// Harness is the Harness's public key, base64.
	Harness string
	// Effector is the Effector's public key, base64.
	Effector string
	// CA is the PEM certificate of the Sandbox's CA.
	CA string
}

// Paths in the Sandbox pod (ADR-0005, ADR-0037, ADR-0059).
const (
	OptJr2      = "/opt/jr2"
	GuestBinary = "/opt/jr2/bin/jr2-guest"
	ExtraCerts  = "/opt/jr2/etc/ssl/extra.crt"
	BundleCerts = "/opt/jr2/etc/ssl/bundle.crt"
	// SystemCerts is the folder of a Linux system's CA store, and SystemBundle its bundle. Each
	// container of a Sandbox pod and of a Command pod mounts a whole volume there, so a program
	// that reads only the system store trusts the Sandbox's CA (ADR-0059). No `subPath`: a Kata
	// guest resolves one on the node, and the container then sees an empty folder (ADR-0085).
	SystemCerts  = "/etc/ssl/certs"
	SystemBundle = SystemCerts + "/ca-certificates.crt"
	WorkDir      = "/work"
	FallbackHome = "/home/jr2"
	// DockerSocketDir is the folder of Docker's own socket, `/var/run/docker.sock`, which the
	// `sandbox` and `dockerd` containers both mount, so each tool finds the daemon where it looks
	// for it, with no DOCKER_HOST (ADR-0085). It is a volume in memory: the Sandbox has no disk
	// volume but `/work`, the fallback HOME and Docker's data (ADR-0005).
	DockerSocketDir = "/var/run"
	// DockerDataDir is Docker's default data folder, on an emptyDir of `dockerd` alone, a block
	// device of the guest (ADR-0085).
	DockerDataDir = "/var/lib/docker"
	// DockerdContainer is the name of the Docker daemon's container (ADR-0005).
	DockerdContainer = "dockerd"
)

// The volumes of the system store (ADR-0059), each in memory and mounted whole on SystemCerts.
const (
	// volSandboxCerts holds the Sandbox Image's own store folder, with the Sandbox's CA and the
	// `caBundle` added to its bundle. The preflight writes it; the `sandbox` container mounts it.
	volSandboxCerts = "sandbox-certs"
	// volKitCerts holds `bundle.crt` under the names of a system store. jr2-install writes it; a
	// container that does not run the Sandbox Image's preflight mounts it.
	volKitCerts = "jr2-certs"
	// kitCertsLimit holds two copies of jr2's bundle: jr2-install writes it (at most 4 MiB of
	// roots and the CA) to a temporary file and renames it, so a restart of it holds both for a
	// time. The Sandbox Image's store has the same limit.
	kitCertsLimit = "16Mi"
	// sandboxCertsDir and kitCertsDir are where the two init containers mount them.
	sandboxCertsDir = "/run/jr2-ca"
	kitCertsDir     = "/run/jr2-certs"
	// EnvSystemCerts tells jr2-install the folder of volKitCerts (packages/custodian/cmd/jr2-install).
	EnvSystemCerts = "JR2_SYSTEM_CERTS"
)

// PreflightContainer is the init container that proves the floor of ADR-0037 in the user's own
// image, after jr2-install and before the guest agent starts.
const PreflightContainer = "preflight"

// preflightScript is the preflight's probe (ADR-0037): a POSIX shell, git on the image's PATH, a
// HOME that git can write (`git config --global safe.directory "*"`), and jr2's `rg` from
// /opt/jr2/bin, which goes last on PATH as the guest agent puts it. Each failure says the fix on
// stderr, which is the container's termination message. It names no field of the Workspace object.
const preflightScript = `PATH="${PATH:-` + spawnerDefaultPath + `}:` + OptJr2 + `/bin"
command -v git >/dev/null 2>&1 || { echo "jr2 preflight: no git on the PATH of the Sandbox Image: install git in it (ADR-0037)" >&2; exit 1; }
git config --global safe.directory "*" || { echo "jr2 preflight: 'git config --global' failed: give the image's user a HOME that it can write (ADR-0037)" >&2; exit 1; }
rg --version >/dev/null || { echo "jr2 preflight: jr2's rg in ` + OptJr2 + `/bin does not run in the Sandbox Image (ADR-0037)" >&2; exit 1; }
`

// preflightTrust is the preflight's last part (ADR-0059): it fills the volume that the `sandbox`
// container mounts on /etc/ssl/certs. It copies the image's own folder, with its links and its
// folders (OpenSSL's hash links, Debian's `java/cacerts`), then writes the bundle: the image's own
// bundle (Debian's and Alpine's path, else the RHEL family's) with `extra.crt` after it, so a CA
// that the image's owner put there stays trusted; an image with no bundle gets jr2's `bundle.crt`.
// The bundle has the name `ca-certificates.crt`. Where the image's folder has the RHEL family's
// name, `ca-bundle.crt`, that name becomes a link to the bundle: on such an image
// /etc/ssl/certs is a link to /etc/pki/tls/certs, so the mount is on that folder. The script
// reads that name in the image's folder, not in the copy, so a copy that failed does not lose
// the link. A copy of the folder that fails in part is not an error; a bundle that cannot be
// written is, because the mount hides the image's folder.
const preflightTrust = `ca=` + sandboxCertsDir + `
if [ -d ` + SystemCerts + ` ]; then cp -a ` + SystemCerts + `/. "$ca"/ 2>/dev/null || true; fi
own=
for f in ` + SystemBundle + ` /etc/pki/tls/certs/ca-bundle.crt; do if [ -s "$f" ]; then own=$f; break; fi; done
if [ -n "$own" ]; then { cat "$own" && echo && cat ` + ExtraCerts + `; } > "$ca/.jr2-merged"; else cat ` + BundleCerts + ` > "$ca/.jr2-merged"; fi || { echo "jr2 preflight: cannot write the Sandbox's CA bundle in $ca (ADR-0059)" >&2; exit 1; }
rhel=
if [ -e ` + SystemCerts + `/ca-bundle.crt ] || [ -L ` + SystemCerts + `/ca-bundle.crt ]; then rhel=1; fi
rm -f "$ca/ca-certificates.crt" "$ca/ca-bundle.crt" && mv "$ca/.jr2-merged" "$ca/ca-certificates.crt" && chmod 644 "$ca/ca-certificates.crt" || { echo "jr2 preflight: cannot write $ca/ca-certificates.crt (ADR-0059)" >&2; exit 1; }
if [ -n "$rhel" ]; then ln -s ca-certificates.crt "$ca/ca-bundle.crt" || { echo "jr2 preflight: cannot write $ca/ca-bundle.crt (ADR-0059)" >&2; exit 1; }; fi
`

// preflightDocker is the preflight's added line for a Workspace with Docker access (ADR-0085): jr2
// vendors no Docker client, so the Sandbox Image brings `docker`.
const preflightDocker = `command -v docker >/dev/null 2>&1 || { echo "jr2 preflight: this workspace() has Docker access, and there is no docker on the PATH of the Sandbox Image: install the docker CLI in it, because jr2 vendors none (ADR-0085)" >&2; exit 1; }
`

// spawnerDefaultPath is the PATH under /opt/jr2/bin when the image sets none: the guest agent's
// own (packages/custodian/internal/spawner.DefaultPath).
const spawnerDefaultPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

// preflight is the `preflight` init container (ADR-0037): the Sandbox Image, as the `sandbox`
// container's user, with its HOME and the Workspace's env, and /opt/jr2 read-only.
func preflight(in Input, sb *corev1.Container) corev1.Container {
	script := preflightScript
	if in.F.Docker != nil {
		script += preflightDocker
	}
	script += preflightTrust
	var env []corev1.EnvVar
	for _, e := range sb.Env {
		if e.Name == envHome || slices.ContainsFunc(in.F.Env, func(f EnvVar) bool { return f.Name == e.Name }) {
			env = append(env, e)
		}
	}
	var mounts []corev1.VolumeMount
	for _, m := range sb.VolumeMounts {
		if m.Name == volOptJr2 || m.Name == volHome {
			mounts = append(mounts, m)
		}
	}
	// The image's own /etc/ssl/certs is in view here, and the volume is beside it, to write.
	mounts = append(mounts, corev1.VolumeMount{Name: volSandboxCerts, MountPath: sandboxCertsDir})
	return corev1.Container{
		Name:         PreflightContainer,
		Image:        in.F.Image,
		Command:      []string{"/bin/sh", "-c", script},
		Env:          env,
		VolumeMounts: mounts,
		// Request = limit, so the pod stays Guaranteed (ADR-0060); an init container borrows the
		// pod's budget while it runs.
		Resources:                guaranteed("100m", "128Mi"),
		SecurityContext:          sb.SecurityContext.DeepCopy(),
		TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
	}
}

// The volumes of Docker access.
const (
	volDockerSock = "docker-sock"
	volDockerData = "docker-data"
)

// SandboxTemplate is the pod template of the Sandbox CR (ADR-0001, ADR-0005).
func SandboxTemplate(in Input, k SandboxKeys) (*corev1.PodTemplateSpec, error) {
	if in.F.Docker != nil && in.C.Kit.Dockerd == nil {
		return nil, errors.New("the Workspace has Docker access, and kit.dockerd is absent")
	}
	shareCPU, shareMem, err := SandboxShare(in.F)
	if err != nil {
		return nil, err
	}
	harnessValue, effectorValue := GuestValues(in.WS.Spec.Value)
	shm := shareMem.DeepCopy()
	shm.Set(shareMem.Value() / 4)
	if floor := resource.MustParse("64Mi"); shm.Cmp(floor) < 0 {
		shm = floor
	}
	// First the Instance's `sandbox.env` and the keys of `sandbox.envFrom`, each an entry of its own
	// (UserEnv, ADR-0059, ADR-0076), then jr2's own, so a name of both is jr2's. No `envFrom`: a key
	// added to the source after `jr2 up` reaches no container.
	env := append([]corev1.EnvVar{}, in.C.SandboxEnv.Env...)
	env = append(env, []corev1.EnvVar{
		{Name: EnvGuestHarness, Value: net.JoinHostPort(k.Address, strconv.Itoa(PortGuestHarness))},
		{Name: EnvGuestHarnessKey, Value: k.Harness},
		{Name: EnvGuestEffector, Value: net.JoinHostPort(k.Address, strconv.Itoa(PortGuestEffector))},
		{Name: EnvGuestEffectorKey, Value: k.Effector},
		{Name: EnvGuestHarnessValue, Value: harnessValue},
		{Name: EnvGuestEffectorValue, Value: effectorValue},
	}...)
	env = append(append(env, trustEnv()...), cpuHints("sandbox")...)
	mounts := []corev1.VolumeMount{
		{Name: volWork, MountPath: WorkDir},
		{Name: volOptJr2, MountPath: OptJr2, ReadOnly: true},
		{Name: volSandboxCerts, MountPath: SystemCerts, ReadOnly: true},
		{Name: "shm", MountPath: "/dev/shm"},
	}
	volumes := []corev1.Volume{
		{Name: volWork, VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}},
		memoryDir(volOptJr2, "256Mi"),
		memoryDir(volSandboxCerts, "16Mi"),
		{Name: "shm", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{Medium: corev1.StorageMediumMemory, SizeLimit: &shm}}},
	}
	sc := restricted(false)
	if in.F.FallbackUser {
		env = append(env, corev1.EnvVar{Name: envHome, Value: FallbackHome})
		mounts = append(mounts, corev1.VolumeMount{Name: volHome, MountPath: FallbackHome})
		volumes = append(volumes, corev1.Volume{Name: volHome, VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}})
		sc.RunAsUser = ptr.To(int64(FallbackUID))
	}
	for _, e := range in.F.Env {
		env = append(env, corev1.EnvVar{Name: e.Name, Value: e.Value})
	}
	sandbox := corev1.Container{
		Name:    "sandbox",
		Image:   in.F.Image,
		Command: []string{GuestBinary},
		Env:     env,
		Resources: corev1.ResourceRequirements{
			// The Size reserved whole: request = limit (ADR-0060), and the disk of /work.
			Requests: corev1.ResourceList{corev1.ResourceCPU: shareCPU, corev1.ResourceMemory: shareMem,
				corev1.ResourceEphemeralStorage: resource.MustParse(WorkEphemeralStorage)},
			Limits: corev1.ResourceList{corev1.ResourceCPU: shareCPU, corev1.ResourceMemory: shareMem},
		},
		VolumeMounts:             mounts,
		SecurityContext:          sc,
		TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
	}
	probes(&sandbox, in.C.Kit.Guest.Probe)

	// The `user` and `dockerd` containers do not run the Sandbox Image, so they get jr2's bundle.
	kitCerts := in.F.User != nil || in.F.Docker != nil
	install := guestInstall(in.C, k.CA, kitCerts)
	volumes = append(volumes, guestTrustVolume(in.C))
	if kitCerts {
		volumes = append(volumes, memoryDir(volKitCerts, kitCertsLimit))
	}

	containers := []corev1.Container{sandbox}
	// A container with no whole split shares the pod's budget: pod-level resources then hold the
	// whole Size (ADR-0060). A Sandbox of one container, or whose other containers each have a
	// whole split, states none.
	shares := false
	if u := in.F.User; u != nil {
		// The User Container (ADR-0005): its own entrypoint, untouched. jr2 puts no env, no
		// command and no probe in it, and it mounts what the checkouts need, and the system
		// store with the Sandbox's CA (ADR-0059), and nothing else: not Docker's socket, not a
		// Secret. Pod Security `restricted` holds on it as on the `sandbox`
		// container: that is the pod's business, and it puts nothing in the process.
		user := corev1.Container{
			Name:  "user",
			Image: u.Image,
			VolumeMounts: []corev1.VolumeMount{
				{Name: volWork, MountPath: WorkDir},
				{Name: volOptJr2, MountPath: OptJr2, ReadOnly: true},
				{Name: volKitCerts, MountPath: SystemCerts, ReadOnly: true},
			},
			Resources:                splitResources(u.Split),
			SecurityContext:          restricted(false),
			TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
		}
		shares = shares || whole(u.Split)
		containers = append(containers, user)
	}
	if d := in.F.Docker; d != nil {
		containers[0].VolumeMounts = append(containers[0].VolumeMounts, corev1.VolumeMount{Name: volDockerSock, MountPath: DockerSocketDir})
		volumes = append(volumes,
			memoryDir(volDockerSock, "64Mi"),
			corev1.Volume{Name: volDockerData, VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}})
		containers = append(containers, dockerdContainer(in.C.Kit.Dockerd, d))
		shares = shares || whole(d.Split)
	}
	var podResources *corev1.ResourceRequirements
	if shares {
		size := corev1.ResourceList{corev1.ResourceCPU: in.F.Size.CPU.DeepCopy(), corev1.ResourceMemory: in.F.Size.Memory.DeepCopy()}
		podResources = &corev1.ResourceRequirements{Requests: size, Limits: size.DeepCopy()}
	}

	labels := in.Labels(RoleSandbox)
	annotations := in.annotations()
	maps.Copy(annotations, NoDisrupt)
	t := &corev1.PodTemplateSpec{
		ObjectMeta: metav1.ObjectMeta{Labels: labels, Annotations: annotations},
		Spec: corev1.PodSpec{
			InitContainers:               []corev1.Container{install, preflight(in, &containers[0])},
			Containers:                   containers,
			Volumes:                      volumes,
			Resources:                    podResources,
			AutomountServiceAccountToken: ptr.To(false),
			EnableServiceLinks:           ptr.To(false),
			ShareProcessNamespace:        ptr.To(false),
			RestartPolicy:                corev1.RestartPolicyAlways,
		},
	}
	if err := behindFence(in, &t.Spec, k.Address, workGroupOf(in.F)); err != nil {
		return nil, err
	}
	return t, nil
}

// dockerdContainer is the Docker daemon's container (ADR-0005, ADR-0085): the Kit image
// `jr2-dockerd`, privileged in the guest of the Sandbox's VM, with the daemon as root there. It is
// the one container of jr2's that is not at the level `restricted`, and the operator composes it
// only where the nodes prove a kernel of its own and privilege there (SandboxNodes). A privileged container gets no seccomp profile, so its
// profile is stated as what it is. It holds no credential: no env, no Secret, no `/opt/jr2`, no
// trust file. It mounts `/work` at the same path, so a bind mount names the same files on both
// sides; the folder of Docker's socket, which the `sandbox` container mounts too; and its own
// emptyDir for Docker's data. Its exec probe asks the daemon, so the pod is Ready only when the
// daemon answers. Its last log lines are its termination message (ADR-0063).
func dockerdContainer(img *KitImage, d *DockerAccess) corev1.Container {
	c := corev1.Container{
		Name:  DockerdContainer,
		Image: img.Image,
		VolumeMounts: []corev1.VolumeMount{
			{Name: volWork, MountPath: WorkDir},
			{Name: volDockerSock, MountPath: DockerSocketDir},
			{Name: volDockerData, MountPath: DockerDataDir},
			// The daemon reads the system store for a pull: with the Sandbox's CA and the
			// `caBundle` there, it pulls from an Intercepted registry and from one with a private CA.
			{Name: volKitCerts, MountPath: SystemCerts, ReadOnly: true},
		},
		Resources: splitResources(d.Split),
		SecurityContext: &corev1.SecurityContext{
			Privileged:     ptr.To(true),
			RunAsUser:      ptr.To(int64(0)),
			RunAsNonRoot:   ptr.To(false),
			SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeUnconfined},
		},
		TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
	}
	probes(&c, img.Probe)
	return c
}

// workGroupOf is the pod's `fsGroup`: the Workspace's `workGroup`, or 2000 (ADR-0005).
func workGroupOf(f *WorkspaceFacts) int64 {
	if f.WorkGroup != nil {
		return *f.WorkGroup
	}
	return DefaultWorkGroup
}

// behindFence sets what each pod that runs Workspace code has, a Sandbox's pod and a Command pod
// alike (ADR-0052, ADR-0084, ADR-0089): the Workspace's placement, the nodes with the Proofs that it
// needs and the RuntimeClass that they name, the priority class, the pod's security context, the Custodian's Service as its
// only DNS server, and a preference for its Custodian's node.
func behindFence(in Input, s *corev1.PodSpec, address string, workGroup int64) error {
	if err := in.Nodes.check(in.F, in.WS.Spec.Repos); err != nil {
		return err
	}
	s.RuntimeClassName = in.Nodes.runtimeClassName()
	s.PriorityClassName = in.C.PriorityClass
	s.NodeSelector = in.F.Placement.NodeSelector
	s.Tolerations = in.F.Placement.Tolerations
	s.SecurityContext = &corev1.PodSecurityContext{
		RunAsNonRoot:   ptr.To(true),
		FSGroup:        ptr.To(workGroup),
		SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
	}
	// The Custodian's Service is the pod's only DNS server, with no search list (ADR-0084).
	s.DNSPolicy = corev1.DNSNone
	s.DNSConfig = &corev1.PodDNSConfig{Nameservers: []string{address}, Searches: []string{},
		Options: []corev1.PodDNSConfigOption{{Name: "use-vc"}}}
	// The pod lands only on a proven node (ADR-0089). It prefers its Custodian's node, and never
	// needs it (ADR-0052).
	s.Affinity = &corev1.Affinity{NodeAffinity: in.Nodes.affinity(), PodAffinity: &corev1.PodAffinity{
		PreferredDuringSchedulingIgnoredDuringExecution: []corev1.WeightedPodAffinityTerm{{
			Weight: 100,
			PodAffinityTerm: corev1.PodAffinityTerm{
				LabelSelector: &metav1.LabelSelector{MatchLabels: in.selector(RoleCustodian)},
				TopologyKey:   "kubernetes.io/hostname",
			},
		}},
	}}
	return nil
}

// trustEnv points the TLS clients that do not read the system store at the trust files
// (ADR-0059): Node adds `extra.crt` to its own roots, and each other client reads the system
// bundle, which in these containers holds the Sandbox's CA and the user's `caBundle`. uv reads the
// system store when it is told to.
func trustEnv() []corev1.EnvVar {
	env := []corev1.EnvVar{{Name: "NODE_EXTRA_CA_CERTS", Value: ExtraCerts}}
	for _, name := range []string{"SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO",
		"CARGO_HTTP_CAINFO", "PIP_CERT", "DENO_CERT", "AWS_CA_BUNDLE"} {
		env = append(env, corev1.EnvVar{Name: name, Value: SystemBundle})
	}
	return append(env, corev1.EnvVar{Name: "UV_NATIVE_TLS", Value: "true"})
}

// cpuHints tell the programs of the container its CPU limit (ADR-0060).
func cpuHints(container string) []corev1.EnvVar {
	hint := func(name string) corev1.EnvVar {
		return corev1.EnvVar{Name: name, ValueFrom: &corev1.EnvVarSource{ResourceFieldRef: &corev1.ResourceFieldSelector{
			ContainerName: container, Resource: "limits.cpu", Divisor: resource.MustParse("1"),
		}}}
	}
	return []corev1.EnvVar{hint("JR2_CPUS"), hint("OMP_NUM_THREADS"), hint("PYTHON_CPU_COUNT"), hint("GOMAXPROCS")}
}

// guestInstall is the init container that copies the guest agent and jr2's files into /opt/jr2
// and writes the trust files (ADR-0037, ADR-0059). With kitCerts it also writes `bundle.crt` into
// the volume volKitCerts, under the names of a system store.
func guestInstall(c *Converged, ca string, kitCerts bool) corev1.Container {
	env := []corev1.EnvVar{{Name: EnvSandboxCA, Value: ca}}
	mounts := []corev1.VolumeMount{
		{Name: volOptJr2, MountPath: OptJr2},
		{Name: volTrust, MountPath: TrustDir, ReadOnly: true},
	}
	if kitCerts {
		env = append(env, corev1.EnvVar{Name: EnvSystemCerts, Value: kitCertsDir})
		mounts = append(mounts, corev1.VolumeMount{Name: volKitCerts, MountPath: kitCertsDir})
	}
	return corev1.Container{
		Name:         "jr2-install",
		Image:        c.Kit.Guest.Image,
		Command:      append(append([]string(nil), c.Kit.Guest.Install...), OptJr2),
		Env:          env,
		VolumeMounts: mounts,
		// Request = limit for cpu and memory too, so the pod stays Guaranteed (ADR-0060). The
		// files that it writes to the memory volume are charged to it while it runs.
		Resources:                guaranteed("100m", "128Mi"),
		SecurityContext:          restricted(true),
		TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
	}
}

func guestTrustVolume(c *Converged) corev1.Volume {
	if c.Trust != "" {
		return trustVolume(c.Trust)
	}
	return emptyTrust()
}

// SandboxCR is agent-sandbox's Sandbox CR of the pair (ADR-0001). It writes `service: false`,
// `shutdownPolicy: Delete`, the shutdown time and `failedPodPolicy: Retain` explicitly, because
// agent-sandbox's defaults differ or may change: a failed pod must stay, so the operator can judge
// it `Lost`, and never be made again (ADR-0021).
func SandboxCR(in Input, k SandboxKeys) (*unstructured.Unstructured, error) {
	t, err := SandboxTemplate(in, k)
	if err != nil {
		return nil, err
	}
	tmpl, err := runtime.DefaultUnstructuredConverter.ToUnstructured(t)
	if err != nil {
		return nil, err
	}
	delete(tmpl["metadata"].(map[string]any), "creationTimestamp")
	u := &unstructured.Unstructured{}
	u.SetGroupVersionKind(SandboxGVK)
	u.SetName(in.WS.Name)
	u.SetNamespace(in.WS.Namespace)
	u.SetLabels(in.Labels(RoleSandbox))
	u.SetAnnotations(in.annotations())
	u.Object["spec"] = map[string]any{
		"podTemplate":     tmpl,
		"service":         false,
		"shutdownPolicy":  "Delete",
		"shutdownTime":    in.WS.Spec.ShutdownTime.UTC().Format(time.RFC3339),
		"failedPodPolicy": "Retain",
		"operatingMode":   "Running",
	}
	return u, nil
}
