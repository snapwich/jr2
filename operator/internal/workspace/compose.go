/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"encoding/json"
	"fmt"
	"maps"
	"net"
	"strconv"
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

	jr2v1alpha1 "github.com/snapwich/jr2/operator/api/jr2/v1alpha1"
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

// proxyPorts are the ports of `proxy` that a Sandbox reaches (ADR-0084).
func proxyPorts() []networkingv1.NetworkPolicyPort {
	return []networkingv1.NetworkPolicyPort{
		port(PortDNS, corev1.ProtocolUDP), port(PortDNS, corev1.ProtocolTCP),
		port(PortHTTP, corev1.ProtocolTCP), port(PortTLS, corev1.ProtocolTCP),
	}
}

// SandboxPolicy is the Fence of the Sandbox (ADR-0084): one peer, its own Custodian, on the ports
// of `proxy` and the two ports where a guest agent connects. No other egress and no ingress.
func SandboxPolicy(in Input) *networkingv1.NetworkPolicy {
	ports := append(proxyPorts(), port(PortGuestHarness, corev1.ProtocolTCP), port(PortGuestEffector, corev1.ProtocolTCP))
	return &networkingv1.NetworkPolicy{
		ObjectMeta: in.meta(SandboxPolicyName(in.WS.Name), RoleSandbox),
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

// CustodianPolicy is the Custodian's own policy (ADR-0084): its Sandbox to the ports of `proxy`
// and of the guest agent; the Instance's Orchestrator to the ports of the Harness and the
// Effector; the operator to the ports where it reads the public keys. Its egress is open: a
// policy cannot decide by name, and the dial guard and the Egress list do (ADR-0084).
func CustodianPolicy(in Input) *networkingv1.NetworkPolicy {
	sandboxPorts := append(proxyPorts(), port(PortGuestHarness, corev1.ProtocolTCP), port(PortGuestEffector, corev1.ProtocolTCP))
	return &networkingv1.NetworkPolicy{
		ObjectMeta: in.meta(CustodianPolicyName(in.WS.Name), RoleCustodian),
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{MatchLabels: in.selector(RoleCustodian)},
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress},
			Ingress: []networkingv1.NetworkPolicyIngressRule{
				{
					From:  []networkingv1.NetworkPolicyPeer{{PodSelector: &metav1.LabelSelector{MatchLabels: in.selector(RoleSandbox)}}},
					Ports: sandboxPorts,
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
					Ports: []networkingv1.NetworkPolicyPort{port(PortHarnessKeys, corev1.ProtocolTCP), port(PortProxyKeys, corev1.ProtocolTCP)},
				},
			},
		},
	}
}

func svcPort(name string, n int32, proto corev1.Protocol) corev1.ServicePort {
	return corev1.ServicePort{Name: name, Port: n, TargetPort: intstr.FromInt32(n), Protocol: proto}
}

// Service is the Custodian's Service (ADR-0084): one address family, and each port's port, target
// port and container port are one number. It carries the ports that a Sandbox and the
// Orchestrator reach; the operator reads the keys at the pod's own address.
func Service(in Input) *corev1.Service {
	return &corev1.Service{
		ObjectMeta: in.meta(ServiceName(in.Pair), RoleCustodian),
		Spec: corev1.ServiceSpec{
			Type:           corev1.ServiceTypeClusterIP,
			Selector:       in.selector(RoleCustodian),
			IPFamilyPolicy: ptr.To(corev1.IPFamilyPolicySingleStack),
			Ports: []corev1.ServicePort{
				svcPort("dns-udp", PortDNS, corev1.ProtocolUDP),
				svcPort("dns-tcp", PortDNS, corev1.ProtocolTCP),
				svcPort("http", PortHTTP, corev1.ProtocolTCP),
				svcPort("tls", PortTLS, corev1.ProtocolTCP),
				svcPort("guest-harness", PortGuestHarness, corev1.ProtocolTCP),
				svcPort("orch-harness", PortOrchHarness, corev1.ProtocolTCP),
				// The Effector's two ports join here with the `effector` container.
			},
		},
	}
}

// ProxyConfigKey is the key of `proxy`'s config in the pair's ConfigMap.
const ProxyConfigKey = "proxy.json"

// ReposKey is the key of the run's Repo Slots in the pair's ConfigMap: the host of each Repo of
// the Workspace is an Intercepted host (ADR-0084), and a per-run Repo is not in the converged
// ConfigMap.
const ReposKey = "repos.json"

// RepoEntry is one per-run Repo of the Workspace, as `proxy` reads it.
type RepoEntry struct {
	Slot     string `json:"slot"`
	URL      string `json:"url"`
	Identity string `json:"identity"`
}

// ProxyConfig is the pair's ConfigMap: `proxy`'s config, carried as the converged ConfigMap holds
// it, and the per-run Repos.
func ProxyConfig(in Input, repos []RepoEntry) (*corev1.ConfigMap, error) {
	if repos == nil {
		repos = []RepoEntry{}
	}
	r, err := json.Marshal(repos)
	if err != nil {
		return nil, err
	}
	return &corev1.ConfigMap{
		ObjectMeta: in.meta(ProxyConfigName(in.WS.Name), RoleCustodian),
		Immutable:  ptr.To(true),
		Data:       map[string]string{ProxyConfigKey: string(in.F.Proxy), ReposKey: string(r)},
	}, nil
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
	EnvProxyConfig      = "JR2_PROXY_CONFIG"
	EnvGuestHarness     = "JR2_GUEST_HARNESS"
	EnvGuestHarnessKey  = "JR2_GUEST_HARNESS_KEY"
	EnvSandboxCA        = "JR2_SANDBOX_CA"
)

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

// CustodianPod is the Custodian pod (ADR-0005): `harness` and `proxy`, each with only its own
// mounts, on the node's own runtime and with no placement of `sandbox.*` (ADR-0052).
func CustodianPod(in Input) (*corev1.Pod, error) {
	// The Harness tells each Agent the Sandbox's CPUs and memory (ADR-0062). Its own cgroup is the
	// Custodian's, so it reads them from here: the `sandbox` container's share, the CPUs rounded
	// up as the Downward API rounds `JR2_CPUS`, the memory in bytes.
	shareCPU, shareMem, err := SandboxShare(in.F)
	if err != nil {
		return nil, err
	}
	harness := corev1.Container{
		Name:  "harness",
		Image: in.C.Kit.Harness.Image,
		Env: []corev1.EnvVar{
			{Name: EnvPlacement, Value: in.WS.Name},
			{Name: EnvOrchestratorKey, Value: in.WS.Spec.PublicKey},
			{Name: EnvOrchestratorAddr, Value: in.C.Orchestrator.Address},
			{Name: EnvGuestValue, Value: in.WS.Spec.Value},
			{Name: EnvKeyDir, Value: KeyDir},
			{Name: EnvSandboxCPUs, Value: strconv.FormatInt(shareCPU.MilliValue()/1000+boolInt(shareCPU.MilliValue()%1000 != 0), 10)},
			{Name: EnvSandboxMemory, Value: strconv.FormatInt(shareMem.Value(), 10)},
		},
		Ports: []corev1.ContainerPort{
			tcp("guest-harness", PortGuestHarness), tcp("orch-harness", PortOrchHarness), tcp("harness-keys", PortHarnessKeys),
		},
		VolumeMounts: []corev1.VolumeMount{
			{Name: "harness-keys", MountPath: KeyDir},
			{Name: "conversations", MountPath: ConversationsDir},
			{Name: "harness-tmp", MountPath: "/tmp"},
			{Name: volTrust, MountPath: TrustDir, ReadOnly: true},
		},
		Resources:                kitResources("250m", "1Gi"),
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
		Ports: []corev1.ContainerPort{
			{Name: "dns-udp", ContainerPort: PortDNS, Protocol: corev1.ProtocolUDP},
			tcp("dns-tcp", PortDNS), tcp("http", PortHTTP), tcp("tls", PortTLS), tcp("proxy-keys", PortProxyKeys),
		},
		VolumeMounts: []corev1.VolumeMount{
			{Name: "proxy-keys", MountPath: KeyDir},
			{Name: "proxy-config", MountPath: ProxyConfigDir, ReadOnly: true},
			{Name: volTrust, MountPath: TrustDir, ReadOnly: true},
		},
		Resources:                kitResources("50m", "128Mi"),
		SecurityContext:          restricted(true),
		TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
	}
	probes(&proxy, in.C.Kit.Proxy.Probe)

	volumes := []corev1.Volume{
		memoryDir("harness-keys", "1Mi"),
		memoryDir("proxy-keys", "16Mi"),
		{Name: "conversations", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}},
		{Name: "harness-tmp", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}},
		{Name: "proxy-config", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{
			LocalObjectReference: corev1.LocalObjectReference{Name: ProxyConfigName(in.WS.Name)},
		}}},
		trustVolume(in.C.Trust),
	}
	if in.C.Trust == "" {
		volumes[len(volumes)-1] = corev1.Volume{Name: volTrust, VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}
	}
	// Each Held secret's Secret, in `proxy` alone (ADR-0005, ADR-0059).
	for i, s := range in.F.Secrets.Proxy {
		v := fmt.Sprintf("held-%d", i)
		volumes = append(volumes, corev1.Volume{Name: v, VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{SecretName: s}}})
		proxy.VolumeMounts = append(proxy.VolumeMounts, corev1.VolumeMount{Name: v, MountPath: SecretsDir + "/" + s, ReadOnly: true})
	}
	// The seam of the `effector` container (ADR-0068): its image, its Effect secrets and push
	// Secrets from in.F.Secrets.Effector, its own memory volume for its key, its ports 7444 and
	// 8444 and 8082 for its key, beside these two. It is not composed yet.

	pod := &corev1.Pod{
		ObjectMeta: in.meta(CustodianPodName(in.WS.Name), RoleCustodian),
		Spec: corev1.PodSpec{
			Containers:                   []corev1.Container{harness, proxy},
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

func boolInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}

// SandboxShare is the `sandbox` container's share of the Size: the Size less the User
// Container's split (ADR-0060). It refuses a split that leaves the `sandbox` container below its
// memory floor or with no cpu.
func SandboxShare(f *WorkspaceFacts) (resource.Quantity, resource.Quantity, error) {
	cpu, mem := f.Size.CPU.DeepCopy(), f.Size.Memory.DeepCopy()
	if f.User != nil && f.User.Split != nil {
		if s := f.User.Split.CPU; s != nil {
			if s.Sign() <= 0 {
				return cpu, mem, fmt.Errorf("user.split.cpu %s is not above 0", s.String())
			}
			cpu.Sub(*s)
		}
		if s := f.User.Split.Memory; s != nil {
			if s.Sign() <= 0 {
				return cpu, mem, fmt.Errorf("user.split.memory %s is not above 0", s.String())
			}
			mem.Sub(*s)
		}
	}
	if cpu.Sign() <= 0 {
		return cpu, mem, fmt.Errorf("user.split leaves the sandbox container no cpu of size.cpu %s", f.Size.CPU.String())
	}
	if mem.Cmp(resource.MustParse(MinSandboxMemory)) < 0 {
		return cpu, mem, fmt.Errorf("user.split leaves the sandbox container %s of memory, below its floor %s", mem.String(), MinSandboxMemory)
	}
	return cpu, mem, nil
}

// SandboxKeys is what the template of the Sandbox CR needs of the Custodian (ADR-0001).
type SandboxKeys struct {
	// Address is the Custodian Service's cluster IP.
	Address string
	// Harness is the Harness's public key, base64.
	Harness string
	// CA is the PEM certificate of the Sandbox's CA.
	CA string
}

// Paths in the Sandbox pod (ADR-0005, ADR-0037, ADR-0059).
const (
	OptJr2       = "/opt/jr2"
	GuestBinary  = "/opt/jr2/bin/jr2-guest"
	ExtraCerts   = "/opt/jr2/etc/ssl/extra.crt"
	BundleCerts  = "/opt/jr2/etc/ssl/bundle.crt"
	WorkDir      = "/work"
	FallbackHome = "/home/jr2"
)

// SandboxTemplate is the pod template of the Sandbox CR (ADR-0001, ADR-0005).
func SandboxTemplate(in Input, k SandboxKeys) (*corev1.PodTemplateSpec, error) {
	shareCPU, shareMem, err := SandboxShare(in.F)
	if err != nil {
		return nil, err
	}
	shm := shareMem.DeepCopy()
	shm.Set(shareMem.Value() / 4)
	if floor := resource.MustParse("64Mi"); shm.Cmp(floor) < 0 {
		shm = floor
	}
	cpuHint := func(name string) corev1.EnvVar {
		return corev1.EnvVar{Name: name, ValueFrom: &corev1.EnvVarSource{ResourceFieldRef: &corev1.ResourceFieldSelector{
			ContainerName: "sandbox", Resource: "limits.cpu", Divisor: resource.MustParse("1"),
		}}}
	}
	env := []corev1.EnvVar{
		{Name: EnvGuestHarness, Value: net.JoinHostPort(k.Address, strconv.Itoa(PortGuestHarness))},
		{Name: EnvGuestHarnessKey, Value: k.Harness},
		{Name: EnvGuestValue, Value: in.WS.Spec.Value},
		{Name: "NODE_EXTRA_CA_CERTS", Value: ExtraCerts},
		{Name: "SSL_CERT_FILE", Value: BundleCerts},
		{Name: "REQUESTS_CA_BUNDLE", Value: BundleCerts},
		{Name: "CURL_CA_BUNDLE", Value: BundleCerts},
		{Name: "GIT_SSL_CAINFO", Value: BundleCerts},
		cpuHint("JR2_CPUS"), cpuHint("OMP_NUM_THREADS"), cpuHint("PYTHON_CPU_COUNT"), cpuHint("GOMAXPROCS"),
	}
	mounts := []corev1.VolumeMount{
		{Name: volWork, MountPath: WorkDir},
		{Name: volOptJr2, MountPath: OptJr2, ReadOnly: true},
		{Name: "shm", MountPath: "/dev/shm"},
	}
	volumes := []corev1.Volume{
		{Name: volWork, VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}},
		memoryDir(volOptJr2, "256Mi"),
		{Name: "shm", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{Medium: corev1.StorageMediumMemory, SizeLimit: &shm}}},
	}
	sc := restricted(false)
	if in.F.FallbackUser {
		env = append(env, corev1.EnvVar{Name: "HOME", Value: FallbackHome})
		mounts = append(mounts, corev1.VolumeMount{Name: "home", MountPath: FallbackHome})
		volumes = append(volumes, corev1.Volume{Name: "home", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}})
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

	install := corev1.Container{
		Name:    "jr2-install",
		Image:   in.C.Kit.Guest.Image,
		Command: append(append([]string(nil), in.C.Kit.Guest.Install...), OptJr2),
		Env:     []corev1.EnvVar{{Name: EnvSandboxCA, Value: k.CA}},
		VolumeMounts: []corev1.VolumeMount{
			{Name: volOptJr2, MountPath: OptJr2},
			{Name: volTrust, MountPath: TrustDir, ReadOnly: true},
		},
		// Request = limit for cpu and memory too, so the pod stays Guaranteed (ADR-0060). The
		// files that it writes to the memory volume are charged to it while it runs.
		Resources:                guaranteed("100m", "128Mi"),
		SecurityContext:          restricted(true),
		TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
	}
	if in.C.Trust != "" {
		volumes = append(volumes, trustVolume(in.C.Trust))
	} else {
		volumes = append(volumes, corev1.Volume{Name: volTrust, VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}})
	}

	containers := []corev1.Container{sandbox}
	var podResources *corev1.ResourceRequirements
	if u := in.F.User; u != nil {
		user := corev1.Container{
			Name:  "user",
			Image: u.Image,
			VolumeMounts: []corev1.VolumeMount{
				{Name: volWork, MountPath: WorkDir},
				{Name: volOptJr2, MountPath: OptJr2, ReadOnly: true},
			},
			SecurityContext:          restricted(false),
			TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
		}
		whole := u.Split == nil || u.Split.CPU == nil || u.Split.Memory == nil
		if u.Split != nil {
			r := corev1.ResourceList{}
			if u.Split.CPU != nil {
				r[corev1.ResourceCPU] = *u.Split.CPU
			}
			if u.Split.Memory != nil {
				r[corev1.ResourceMemory] = *u.Split.Memory
			}
			user.Resources = corev1.ResourceRequirements{Requests: r, Limits: r}
		}
		if whole {
			// A container with no split shares the pod's budget: pod-level resources hold the
			// whole Size (ADR-0060).
			size := corev1.ResourceList{corev1.ResourceCPU: in.F.Size.CPU, corev1.ResourceMemory: in.F.Size.Memory}
			podResources = &corev1.ResourceRequirements{Requests: size, Limits: size}
		}
		containers = append(containers, user)
	}

	workGroup := int64(DefaultWorkGroup)
	if in.F.WorkGroup != nil {
		workGroup = *in.F.WorkGroup
	}
	labels := in.Labels(RoleSandbox)
	annotations := in.annotations()
	maps.Copy(annotations, NoDisrupt)
	t := &corev1.PodTemplateSpec{
		ObjectMeta: metav1.ObjectMeta{Labels: labels, Annotations: annotations},
		Spec: corev1.PodSpec{
			InitContainers:               []corev1.Container{install},
			Containers:                   containers,
			Volumes:                      volumes,
			Resources:                    podResources,
			AutomountServiceAccountToken: ptr.To(false),
			EnableServiceLinks:           ptr.To(false),
			ShareProcessNamespace:        ptr.To(false),
			RestartPolicy:                corev1.RestartPolicyAlways,
			PriorityClassName:            in.C.PriorityClass,
			NodeSelector:                 in.C.Placement.NodeSelector,
			Tolerations:                  in.C.Placement.Tolerations,
			SecurityContext: &corev1.PodSecurityContext{
				RunAsNonRoot:   ptr.To(true),
				FSGroup:        ptr.To(workGroup),
				SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
			},
			// The Custodian's Service is the Sandbox's only DNS server, with no search list
			// (ADR-0084).
			DNSPolicy: corev1.DNSNone,
			DNSConfig: &corev1.PodDNSConfig{Nameservers: []string{k.Address}, Searches: []string{},
				Options: []corev1.PodDNSConfigOption{{Name: "use-vc"}}},
			// The Sandbox prefers its Custodian's node, and never needs it (ADR-0052).
			Affinity: &corev1.Affinity{PodAffinity: &corev1.PodAffinity{
				PreferredDuringSchedulingIgnoredDuringExecution: []corev1.WeightedPodAffinityTerm{{
					Weight: 100,
					PodAffinityTerm: corev1.PodAffinityTerm{
						LabelSelector: &metav1.LabelSelector{MatchLabels: in.selector(RoleCustodian)},
						TopologyKey:   "kubernetes.io/hostname",
					},
				}},
			}},
		},
	}
	if in.C.Isolation.RuntimeClass != "" {
		t.Spec.RuntimeClassName = ptr.To(in.C.Isolation.RuntimeClass)
	}
	return t, nil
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
