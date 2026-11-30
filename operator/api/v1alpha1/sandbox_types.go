/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package v1alpha1

import (
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
)

// SandboxSpec is the desired state of a Sandbox: pure infrastructure.
//
// Per ADR-0001 the CRD is agent-agnostic — it knows nothing about clones,
// worktrees, or Agents. Agents are injected one layer up as plain Container
// fragments in Sidecars; the operator schedules them without understanding
// them, save two names: "user" (exempt from hardening) and "effector" (the
// one container gitCredentials are projected into).
type SandboxSpec struct {
	// Image is the primary container image (the Harness).
	// +required
	// +kubebuilder:validation:MinLength=1
	Image string `json:"image"`

	// Command overrides the primary container entrypoint.
	// +optional
	Command []string `json:"command,omitempty"`

	// Args overrides the primary container args.
	// +optional
	Args []string `json:"args,omitempty"`

	// Port is the port the primary container serves on: the one the
	// Orchestrator dials at the Pod's slot address, and that the default
	// readiness probe asks.
	// +optional
	// +kubebuilder:default=8080
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=65535
	Port int32 `json:"port,omitempty"`

	// SecurityContext overrides the primary container's security context. Unset
	// takes the operator's hardened default (non-root, no privilege escalation,
	// all capabilities dropped) — the same rule sidecars follow: the operator
	// hardens what says nothing about itself and steps aside for what does.
	//
	// It exists because only the composer of a spec can know things the operator
	// cannot: whether the primary image declares a USER at all, and therefore
	// whether a uid must be supplied for it (ADR-0037). Overriding is verbatim,
	// not a merge — a half-applied security context is worse than either.
	// +optional
	SecurityContext *corev1.SecurityContext `json:"securityContext,omitempty"`

	// ReadinessProbe overrides the primary container's readiness probe. When
	// unset the operator injects `effector healthcheck` of the Harness's own
	// /healthz on Port, run inside the container (ADR-0063, ADR-0084), so phase
	// Ready means "the Harness accepts connections", not merely "the container
	// started", and a startup probe of the same command. When set, the operator
	// adds no startup probe either.
	// +optional
	ReadinessProbe *corev1.Probe `json:"readinessProbe,omitempty"`

	// Network puts the Pod on the Fence (ADR-0084): the segment is its only
	// network, and it has no interface on the cluster's own network. The
	// operator gives the Pod the attachment as its default network and the
	// nameserver as its only DNS server, and, unless ReadinessProbe is set,
	// exec startup and readiness probes, because no HTTP or TCP probe of the
	// kubelet reaches a pod there. The Sandbox is not Ready until Multus
	// reports the attachment as the Pod's default network. Both values are the
	// Orchestrator's; the operator checks neither. Unset leaves the Pod on the
	// cluster's network, where nothing reaches it: the operator makes no
	// Service for a Sandbox.
	// +optional
	Network *SandboxFence `json:"network,omitempty"`

	// Sidecars are generic Kubernetes container fragments scheduled alongside
	// the primary container. Agents live here, but the operator stays agnostic.
	//
	// One name is special, and only as an EXEMPTION: a sidecar named "user" is
	// scheduled exactly as written — no hardened securityContext default. It is
	// the User Container (ADR-0005), the seat whose identity is "what jr2 does
	// not own", so hardening it would be an opinion the operator has no standing
	// to hold. Root is allowed there; the credential boundary never depended on
	// that seat being unprivileged, only on the Agent executing nothing in it.
	// +optional
	Sidecars []corev1.Container `json:"sidecars,omitempty"`

	// InitContainers are generic Kubernetes container fragments run to
	// completion, in order, before the primary container and sidecars start.
	// Scheduled verbatim — the operator adds nothing to them, not even the
	// hardened securityContext default it gives sidecars, because an init step
	// is composed by whoever built the spec and it must be able to say exactly
	// what it needs. This is how jr2 proves a Sandbox's image (ADR-0037): one
	// step runs the primary image with the /opt/jr2 image volume mounted.
	// +optional
	InitContainers []corev1.Container `json:"initContainers,omitempty"`

	// FSGroup is the pod-level fsGroup: a supplemental group granted to every
	// container process, and the group that owns pod volumes (setgid, so it
	// propagates to everything created under them). It exists so two containers
	// running different uids can both write one shared volume — the work group
	// of ADR-0005. Unset leaves volume ownership to the images' own uids.
	// +optional
	FSGroup *int64 `json:"fsGroup,omitempty"`

	// Volumes are pod-level volumes available to the primary container and any
	// sidecars (mounted via their own volumeMounts).
	// +optional
	Volumes []corev1.Volume `json:"volumes,omitempty"`

	// VolumeMounts mounts Volumes into the primary container.
	// +optional
	VolumeMounts []corev1.VolumeMount `json:"volumeMounts,omitempty"`

	// Resources are the primary container's resources — the Harness's share
	// of the Workspace's Size (ADR-0060), copied onto the container verbatim.
	// The Orchestrator splits the Size and sets requests = limits for cpu and
	// memory, plus the `/work` disk as an ephemeral-storage request with no
	// limit (a limit would evict the pod and lose `/work`). The operator
	// computes nothing here: every number is the Orchestrator's. The other
	// containers' shares ride their own fragments — Sidecars and
	// InitContainers are whole Containers, `resources` included.
	// +optional
	Resources corev1.ResourceRequirements `json:"resources,omitempty"`

	// PodResources is the pod-level ceiling (KEP-2837's `spec.resources` on
	// the Pod): the whole Size, cpu and memory, requests = limits (ADR-0060).
	// It is what lets a container with no limit of its own — a User Container
	// the Machine gave no split — share the pod's budget, and it holds the pod
	// Guaranteed. Copied verbatim; unset leaves the Pod without one.
	// +optional
	PodResources *corev1.ResourceRequirements `json:"podResources,omitempty"`

	// ShmSize is the sizeLimit of the memory-backed emptyDir the operator
	// mounts at /dev/shm in the primary container only (ADR-0060). The
	// Orchestrator computes it from the Harness's share; shm is charged inside
	// that container's memory limit, so it reserves nothing extra, and a full
	// shm is ENOSPC or SIGBUS — a tool error, never a memory kill. Unset
	// mounts nothing and leaves the runtime's own /dev/shm: an unbounded
	// memory emptyDir is never the default, because filling it kills the
	// container.
	// +optional
	ShmSize *resource.Quantity `json:"shmSize,omitempty"`

	// PriorityClassName is the Pod's priority class, copied verbatim
	// (ADR-0060): the Instance's sandbox class, `jr2-sandbox` unless the
	// cluster names its own. Empty leaves the cluster's default.
	// +optional
	PriorityClassName string `json:"priorityClassName,omitempty"`

	// Env sets environment variables on the primary container. Use valueFrom
	// for secret/configmap references.
	// +optional
	Env []corev1.EnvVar `json:"env,omitempty"`

	// EnvFrom injects whole Secrets/ConfigMaps as env into the primary
	// container (e.g. an ANTHROPIC_API_KEY secret).
	// +optional
	EnvFrom []corev1.EnvFromSource `json:"envFrom,omitempty"`

	// IdleTimeout garbage-collects the Sandbox after this duration with no
	// owner. Empty disables idle GC. Format: a Go duration string, e.g. "30m".
	// +optional
	IdleTimeout *metav1.Duration `json:"idleTimeout,omitempty"`

	// NodeSelector places the Pod (ADR-0052): the Instance's
	// `sandbox.nodeSelector`, copied onto the Pod verbatim. Absent, the Pod
	// lands wherever an ordinary pod lands. The operator merges nothing with
	// it; its own soft affinity toward nodes holding this Sandbox's Repo caches
	// sits beside it, and a preference never conflicts with a requirement.
	// +optional
	NodeSelector map[string]string `json:"nodeSelector,omitempty"`

	// Tolerations place the Pod (ADR-0052): the Instance's
	// `sandbox.tolerations`, copied onto the Pod verbatim — no
	// tolerationSeconds is added, so a tolerated NoExecute taint keeps the
	// Sandbox through it for as long as its lease is renewed.
	// +optional
	Tolerations []corev1.Toleration `json:"tolerations,omitempty"`

	// RuntimeClassName is the Pod's RuntimeClass (ADR-0085), copied onto the
	// Pod verbatim: jr2's RuntimeClass `kata-jr2` in the Kata case, so that
	// the Pod is one VM with a kernel of its own. Absent in the node's-kernel
	// case: the Pod runs on the cluster's default runtime. The RuntimeClass's
	// own scheduling and overhead apply with no code of the operator's.
	// +optional
	RuntimeClassName string `json:"runtimeClassName,omitempty"`

	// Repos are the Repos this Sandbox attaches, named by cache key
	// (ADR-0051). For each entry the operator adds a pod volume named
	// `repo-<key>` — the key's folder in the read-only view of the node's
	// cache (hostPath `/var/lib/jr2/<namespace>/view/<key>`, `Directory`,
	// ADR-0085) — mounted
	// read-only at `/repos/<key>` in the primary container; a sidecar that
	// needs it mounts the same volume by name. Scheduling prefers nodes whose
	// `Repo` status reports the key present; `Ready` waits for every key to be
	// present on the pod's node and fetched since this Sandbox was created.
	// With gitCredentials, this is the whole of what the CRD knows about git:
	// clone and worktree stay the Orchestrator's post-Ready step (ADR-0004).
	// +listType=map
	// +listMapKey=key
	// +optional
	Repos []SandboxRepo `json:"repos,omitempty"`

	// GitCredentials are the push Secrets of the `git.credentials` entries
	// this Sandbox's pushes spend (ADR-0051, ADR-0068): one per entry the
	// Orchestrator matched to a pushed Repo Slot's url at provision, named
	// as a Repo's secretRef names its Secret. The operator projects each
	// into the sidecar named "effector" — the Sandbox Effector — beside its
	// secrets, at `@git/<name>/` in the projected volume that container
	// mounts at /run/jr2/secrets, one file per key jr2 writes there
	// (`entry.json`, `username`, `password`, `identity`, `identity.pub`,
	// `known_hosts`, `sign.identity`, `sign.private.asc`), each when the
	// Secret holds it. No other container gets it. The operator reads no
	// Secret: the kubelet projects it.
	// +listType=map
	// +listMapKey=name
	// +optional
	GitCredentials []SandboxGitCredential `json:"gitCredentials,omitempty"`
}

// SandboxFence is the Pod's place on the Fence (ADR-0084).
type SandboxFence struct {
	// Attachment is the name of the NetworkAttachmentDefinition, in the
	// Sandbox's namespace, that is the Pod's default network: the operator
	// writes it as the `v1.multus-cni.io/default-network` annotation
	// `<namespace>/<attachment>`, so the Pod's one interface is on its own
	// VLAN of the segment and `status.podIP` is its slot address.
	// +required
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`
	// +kubebuilder:validation:MaxLength=63
	Attachment string `json:"attachment"`

	// Nameserver is the Pod's only DNS server, an IPv4 address: the operator
	// sets `dnsPolicy: None` and a `dnsConfig` with this one nameserver, no
	// search domain and `ndots:1`, because the Pod has no cluster DNS. The
	// uplink gives each query to the Custodian's resolver, whatever server
	// it names.
	// +required
	// +kubebuilder:validation:Pattern=`^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$`
	Nameserver string `json:"nameserver"`
}

// SandboxGitCredential names one entry's push Secret, in the Sandbox's
// namespace.
type SandboxGitCredential struct {
	// Name is the Secret's name.
	// +required
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`
	// +kubebuilder:validation:MaxLength=63
	Name string `json:"name"`
}

// SandboxRepo names one Repo a Sandbox attaches.
type SandboxRepo struct {
	// Key is the Repo resource's name — the cache key derived from its
	// identity — and the leaf of the volume name, the hostPath, and the mount.
	// +required
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`
	// +kubebuilder:validation:MaxLength=49
	Key string `json:"key"`

	// URL is the Binding's spelling of the repository, carried for the
	// messages a missing or failed Repo produces; the cache agent reads the
	// Repo resource's own spec.url, never this.
	// +required
	// +kubebuilder:validation:MinLength=1
	URL string `json:"url"`
}

// SandboxPhase is a coarse lifecycle summary of a Sandbox.
// +kubebuilder:validation:Enum=Pending;Ready;Lost;Terminating
type SandboxPhase string

const (
	// SandboxPending means the Pod/Service exist but the pod is not yet Ready.
	SandboxPending SandboxPhase = "Pending"
	// SandboxReady means the pod reports the Ready condition and every Repo
	// it names was present on its node and fetched since the Sandbox was
	// created when the pod passed that gate (ADR-0051) — a verdict taken once
	// per pod, which the Repo's later state never revokes.
	SandboxReady SandboxPhase = "Ready"
	// SandboxLost means the one Pod this Sandbox had is gone (deleted, its node
	// lost) or terminal (evicted, shut down with its node), and with it the
	// `work` emptyDir (ADR-0021). It is terminal: the operator never gives the
	// Sandbox a second Pod, and the phase never returns to Pending or Ready. The
	// Lost condition carries the reason and the Pod's own words; the CR stays so
	// `jr2 status` can say why, until teardown or the idle GC.
	SandboxLost SandboxPhase = "Lost"
	// SandboxTerminating means the Sandbox is being deleted.
	SandboxTerminating SandboxPhase = "Terminating"
)

// SandboxStatus is the observed state of a Sandbox.
type SandboxStatus struct {
	// Phase is a coarse lifecycle summary: Pending -> Ready -> Terminating,
	// or Lost from Pending or Ready once the Pod is gone or terminal (ADR-0021).
	// +optional
	Phase SandboxPhase `json:"phase,omitempty"`

	// PodRef references the Pod backing this Sandbox.
	// +optional
	PodRef *corev1.LocalObjectReference `json:"podRef,omitempty"`

	// PodUID is the identity of the one Pod the operator created for this
	// Sandbox (ADR-0021). Set once, when that Pod is created, and never
	// changed: it is how the operator knows, across its own restarts, that the
	// Pod was already created once — so a Pod that is later absent is Lost, never
	// created again. Clients read phase Lost, not a UID comparison.
	// +optional
	PodUID types.UID `json:"podUID,omitempty"`

	// Node is the node the Pod was scheduled onto, once it was — the node
	// whose Repo caches this Sandbox mounts, and so the key into each named
	// Repo's `status.nodes[]` for whoever reads the Sandbox — a human at
	// `kubectl get`. The operator reads it back only to choose which
	// Sandboxes a Repo's status write wakes (ADR-0001); it places and gates
	// on the Pod's own `spec.nodeName`, and the cache agent takes demand off
	// the pods on its node, never off a Sandbox (ADR-0051).
	// +optional
	Node string `json:"node,omitempty"`

	// Repos is the standing report on the caches this Sandbox mounts
	// (ADR-0053), one entry per key in spec.repos, in that order, computed on
	// every reconcile once the Pod has a node. It is what a fetch inside the
	// pod waits on: the program asks the Custodian, the Orchestrator marks the
	// ask on this CR, and the entry for that key says whether the node fetched
	// since. `Ready` is untouched by it — that stays the gate it was, sticky
	// and taken once per Pod life; this is the standing answer the gate's
	// verdict could not give, because a Sandbox outlives its own creation.
	// +listType=map
	// +listMapKey=key
	// +optional
	Repos []SandboxRepoStatus `json:"repos,omitempty"`

	// Harness is what the kubelet reports about the primary container of the
	// Pod status.podUID names (ADR-0063): its restarts and how it last ended.
	// The Orchestrator never reads a Pod; this is how it tells a
	// crash-looping Harness, and a memory kill (`OOMKilled`, ADR-0061), from
	// a lost conversation. Absent until the kubelet reports the container.
	// +optional
	Harness *SandboxHarnessStatus `json:"harness,omitempty"`

	// Effector is the same report for the sidecar named "effector", the
	// Sandbox Effector (ADR-0068): its restarts and how it last ended. An
	// Effector that cannot serve says why in its termination message — a
	// node whose kernel cannot confine a credentialed command's child says
	// `landlock: unavailable on node <node> (...)` — so a provision fails on
	// it before any Turn. Absent when the pod has no Effector, or until the
	// kubelet reports it.
	// +optional
	Effector *SandboxHarnessStatus `json:"effector,omitempty"`

	// Dockerd is the same report for the sidecar named "dockerd", the Docker
	// daemon of a Sandbox with Docker access (ADR-0085): its restarts and how
	// it last ended. A daemon that cannot start says why in its termination
	// message, its last log lines, so a provision fails on it before any Turn.
	// Absent when the pod has no Docker daemon, or until the kubelet reports it.
	// +optional
	Dockerd *SandboxHarnessStatus `json:"dockerd,omitempty"`

	// UIDs is the uid of each container of the current Pod, init containers
	// left out, as the kubelet reports it (`user.linux.uid` of the
	// container's status): an entry with no uid where the kubelet reports
	// none. The Orchestrator reads it for a Sandbox with rootless Docker
	// access, which it refuses when another container of the pod runs as
	// the Docker daemon's uid, or reports no uid (ADR-0085).
	// +listType=map
	// +listMapKey=container
	// +optional
	UIDs []SandboxContainerUID `json:"uids,omitempty"`

	// Waiting is every container of the current Pod that is waiting, init
	// containers first, with the kubelet's reason and message (ADR-0063). A
	// container that never starts — a root image under runAsNonRoot, a bad
	// image name, a pull that keeps failing — leaves no log and no
	// termination, so this is the Orchestrator's only evidence of it. Copied,
	// not judged: the Orchestrator decides which reasons end a provision.
	// +listType=map
	// +listMapKey=container
	// +optional
	Waiting []SandboxContainerWaiting `json:"waiting,omitempty"`

	// Conditions represent the current state of the Sandbox resource: Ready
	// (the gate), ReposFresh (the Repo gate's verdict), Scheduled — the Pod's
	// PodScheduled condition restated with the scheduler's own reason and
	// message, or QuotaExceeded with the API server's words while a
	// ResourceQuota refuses the Pod, so a Pending Sandbox says why it waits
	// (ADR-0063, ADR-0064) — ReadyToStartContainers, the Pod's
	// PodReadyToStartContainers condition restated, False while the container
	// runtime has not made the pod's sandbox and its network (on jr2's Kata,
	// while the guest has not started, ADR-0085) — and Lost, True with the
	// reason and the Pod's own words once the phase is Lost (ADR-0021).
	// +listType=map
	// +listMapKey=type
	// +optional
	Conditions []metav1.Condition `json:"conditions,omitempty"`
}

// SandboxHarnessStatus is one container's restarts and last end — the
// primary container's, the Sandbox Effector's, or the Docker daemon's — as
// the kubelet reports them on the Pod (ADR-0063). The operator copies them;
// it reads no meaning into them.
type SandboxHarnessStatus struct {
	// RestartCount is the container's restartCount on the Sandbox's Pod.
	// +optional
	RestartCount int32 `json:"restartCount"`

	// LastTerminated is how the container's previous run ended — the Pod's
	// `lastState.terminated`. Absent while the container has never restarted.
	// +optional
	LastTerminated *SandboxTermination `json:"lastTerminated,omitempty"`
}

// SandboxContainerUID is the uid of one container's first process, as the
// kubelet reports it.
type SandboxContainerUID struct {
	// Container is the container's name, e.g. `harness`, `dockerd`.
	Container string `json:"container"`

	// UID is the uid. Absent where the kubelet reports none.
	// +optional
	UID *int64 `json:"uid,omitempty"`
}

// SandboxContainerWaiting is one waiting container, in the kubelet's words.
type SandboxContainerWaiting struct {
	// Container is the container's name, e.g. `preflight`, `harness`.
	Container string `json:"container"`

	// Reason is the kubelet's reason, e.g. `CreateContainerConfigError`,
	// `ImagePullBackOff`, `PodInitializing`.
	// +optional
	Reason string `json:"reason,omitempty"`

	// Message is the kubelet's message, when it gives one.
	// +optional
	Message string `json:"message,omitempty"`
}

// SandboxTermination is one ended run of a container, in the kubelet's words.
type SandboxTermination struct {
	// Reason is the kubelet's reason, e.g. `OOMKilled`, `Error`, `Completed`.
	// +optional
	Reason string `json:"reason,omitempty"`

	// ExitCode is the run's exit code (137 for a kernel kill).
	// +optional
	ExitCode int32 `json:"exitCode"`

	// FinishedAt is when the run ended.
	// +optional
	FinishedAt *metav1.Time `json:"finishedAt,omitempty"`

	// Message is the kubelet's termination message. For the Harness container
	// it is the run's last log lines (`FallbackToLogsOnError`, ADR-0063), so a
	// Harness that dies before Ready is named in its own words.
	// +optional
	Message string `json:"message,omitempty"`
}

// SandboxRepoStatus is what one Repo cache this Sandbox mounts has done about
// what was asked of it (ADR-0053). The operator computes it from the Repo
// resource's entry for the Pod's node; the cache agent is still that entry's
// only writer, and this is a reading of it against this Sandbox's own ask.
type SandboxRepoStatus struct {
	// Key is the Repo cache key, as spec.repos names it.
	// +required
	Key string `json:"key"`

	// Asked is what this Sandbox asked the node for: the later of its own
	// creation and the `jr2.dev/asked-<key>` annotation, because a creation is
	// an ask (ADR-0051) and every ask after it is one too.
	// +required
	Asked metav1.Time `json:"asked"`

	// Fetched is when the node's cache last landed objects — the node's own
	// stamp, taken at the attempt's START, which is what makes a coalesced ask
	// correct. At or after `asked` it is the landing a caller waits for;
	// before it, it is the time the cache's objects are as of, which is what a
	// degraded answer names. Absent means nothing has ever fetched this cache.
	// +optional
	Fetched *metav1.Time `json:"fetched,omitempty"`

	// Attempted is when the node last tried anything against the remote,
	// whatever came of it. Paired with `error` it is how a caller tells a
	// fetch that failed for this ask from one that has not run yet.
	// +optional
	Attempted *metav1.Time `json:"attempted,omitempty"`

	// Error is git's own words for an attempt made for this ask that did not
	// succeed; empty otherwise. A caller that sees it serves the cache as it
	// stands and says so — freshness degrades, absence does not (ADR-0051).
	// +optional
	Error string `json:"error,omitempty"`

	// LFS is the state of this Sandbox's last Git LFS ask on this key
	// (ADR-0053). It is absent when the Sandbox carries no
	// `jr2.dev/lfs-<key>` annotation.
	// +optional
	LFS *SandboxLFSStatus `json:"lfs,omitempty"`
}

// SandboxLFSStatus is what the node's cache agent has done about this
// Sandbox's last LFS ask on one key (ADR-0053). The operator computes it from
// the item for this Sandbox's Pod in the Repo's entry for the Pod's node. The
// Orchestrator waits until `answered` is at or after `asked`.
type SandboxLFSStatus struct {
	// Asked is the `at` of the Sandbox's `jr2.dev/lfs-<key>` annotation, as
	// the annotation writes it.
	// +required
	Asked string `json:"asked"`

	// Answered is the `at` of the last ask that the agent served for this Pod,
	// as the agent wrote it. It is absent when the agent has served no ask for
	// this Pod. An answered before asked is an older ask's answer.
	// +optional
	Answered string `json:"answered,omitempty"`

	// Error is git-lfs's own words when an object of the mark that answered
	// names is still not in the cache. It goes with answered, also when
	// answered is before asked: an ask that waits on that earlier mark is
	// answered by it.
	// +optional
	Error string `json:"error,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`

// Sandbox is the Schema for the sandboxes API
type Sandbox struct {
	metav1.TypeMeta `json:",inline"`

	// metadata is a standard object metadata
	// +optional
	metav1.ObjectMeta `json:"metadata,omitzero"`

	// spec defines the desired state of Sandbox
	// +required
	Spec SandboxSpec `json:"spec"`

	// status defines the observed state of Sandbox
	// +optional
	Status SandboxStatus `json:"status,omitzero"`
}

// +kubebuilder:object:root=true

// SandboxList contains a list of Sandbox
type SandboxList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitzero"`
	Items           []Sandbox `json:"items"`
}

func init() {
	SchemeBuilder.Register(func(s *runtime.Scheme) error {
		s.AddKnownTypes(SchemeGroupVersion, &Sandbox{}, &SandboxList{})
		return nil
	})
}
