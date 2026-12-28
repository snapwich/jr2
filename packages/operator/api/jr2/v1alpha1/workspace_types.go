/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

// WorkspaceSpec is what the Orchestrator asks for: one Sandbox and its Custodian (ADR-0001). It
// states only what differs from run to run. The facts of the Machine (the Sandbox Image, the Size,
// the Secrets, the Egress list, the Kit images) are in the converged ConfigMap of the Assembly,
// which the operator reads by `assembly` and `workspace`. So an object cannot name an image, a
// Secret, a Size or a host.
//
// Each field but `shutdownTime` is fixed at create: the operator composes the pair from the object as
// it was made (ADR-0001, ADR-0021), so a later change could reach no pod.
// +kubebuilder:validation:XValidation:rule="has(self.repos) == has(oldSelf.repos)",message="repos is immutable"
type WorkspaceSpec struct {
	// Assembly is the hash of the Assembly that the run holds (ADR-0069): 12 hex digits. The
	// operator reads the ConfigMap `jr2-converged-<assembly>` in the object's namespace.
	// +required
	// +kubebuilder:validation:Pattern=`^[0-9a-f]{12}$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="assembly is immutable"
	Assembly string `json:"assembly"`

	// Workspace is the Workspace's id in that Assembly: the key of its facts in the converged
	// ConfigMap.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=253
	// +kubebuilder:validation:Pattern=`^[^\x00-\x1f\x7f]+$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="workspace is immutable"
	Workspace string `json:"workspace"`

	// Run is the id of the run that holds the Workspace. It becomes the label `jr2.dev/run` of
	// each object of the pair, which the `jr2 workspace` verbs select by (ADR-0009, ADR-0021).
	// +required
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="run is immutable"
	Run string `json:"run"`

	// Path is the Workspace's path in its run (ADR-0012). It becomes the label `jr2.dev/workspace`
	// in its selector form and the annotation `jr2.dev/workspace-path` as it is.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=1024
	// +kubebuilder:validation:Pattern=`^[^\x00-\x1f\x7f]+$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="path is immutable"
	Path string `json:"path"`

	// Repos holds the url of each Repo Slot that the Machine binds from the run's input
	// (ADR-0051). Each url must match an entry of `git.credentials`, which the converged ConfigMap
	// holds; the operator refuses an object whose url matches none.
	// +optional
	// +listType=map
	// +listMapKey=slot
	// +kubebuilder:validation:MaxItems=32
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="repos is immutable"
	Repos []RepoSlot `json:"repos,omitempty"`

	// ShutdownTime is the end of the Lease (ADR-0001, ADR-0021): the operator copies it to the
	// Sandbox CR, and agent-sandbox deletes the CR at that time. The Orchestrator moves it at each
	// renewal. It is the one field that changes.
	// +required
	ShutdownTime metav1.Time `json:"shutdownTime"`

	// PublicKey is the Orchestrator's Ed25519 public key for this placement (ADR-0058): the base64
	// of the raw 32 bytes. The operator gives it to the Harness as `JR2_ORCHESTRATOR_KEY`.
	// +required
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="publicKey is immutable"
	PublicKey string `json:"publicKey"`

	// Value is the random value that the Sandbox's guest agent gives at the start of each
	// connection to its Custodian (ADR-0084). It names the pod; it is not a secret from the
	// Workspace code of that pod. 16 to 200 characters of the guest agent's alphabet.
	// +required
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9._~+/=-]{16,200}$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="value is immutable"
	Value string `json:"value"`
}

// RepoSlot is one Repo Slot that the run's input binds (ADR-0051).
type RepoSlot struct {
	// Slot is the Repo Slot's name in the Machine.
	// +required
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$`
	Slot string `json:"slot"`

	// URL is the url that the run's input gives for the slot.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=2048
	// +kubebuilder:validation:Pattern=`^[^\x00-\x20\x7f\\]+$`
	URL string `json:"url"`
}

// WorkspacePhase is the operator's one word for the pair (ADR-0001, ADR-0063).
// +kubebuilder:validation:Enum=Pending;Ready;Lost;Refused
type WorkspacePhase string

const (
	// PhasePending: the operator composes the pair, or a pod of it is not Ready yet. The status
	// says what it waits on.
	PhasePending WorkspacePhase = "Pending"
	// PhaseReady: both pods with the recorded UIDs are Ready (ADR-0063). Only this phase means
	// "serving".
	PhaseReady WorkspacePhase = "Ready"
	// PhaseLost: a pod of the pair is gone, is another pod, or ended (ADR-0021). It is the last
	// phase: the operator never writes another after it.
	PhaseLost WorkspacePhase = "Lost"
	// PhaseRefused: the object asks for what the converged ConfigMap does not permit (an unknown
	// Workspace id, a repo url that matches no entry of `git.credentials`). The operator makes
	// nothing for it.
	PhaseRefused WorkspacePhase = "Refused"
)

// PodCondition is a copy of one condition of a pod or of the Sandbox CR.
type PodCondition struct {
	// Status is True, False or Unknown.
	Status string `json:"status"`
	// Reason is the condition's reason.
	// +optional
	Reason string `json:"reason,omitempty"`
	// Message is the condition's message: for PodScheduled, the scheduler's words for a pod that
	// waits (ADR-0052, ADR-0064).
	// +optional
	Message string `json:"message,omitempty"`
}

// ContainerEnd is how a container last ended.
type ContainerEnd struct {
	// Reason is the kubelet's reason: `OOMKilled`, `Error`, `Completed`.
	// +optional
	Reason string `json:"reason,omitempty"`
	// ExitCode is the exit code of the container's process.
	ExitCode int32 `json:"exitCode"`
	// Message is the termination message: with `FallbackToLogsOnError`, the last log lines of a
	// container that failed (ADR-0063). It is bounded to 4096 bytes.
	// +optional
	Message string `json:"message,omitempty"`
	// FinishedAt is when the container ended.
	// +optional
	FinishedAt *metav1.Time `json:"finishedAt,omitempty"`
}

// ContainerWait is why a container does not run.
type ContainerWait struct {
	// Reason is the kubelet's reason: `ImagePullBackOff`, `CrashLoopBackOff`, ...
	// +optional
	Reason string `json:"reason,omitempty"`
	// Message is the kubelet's message, bounded to 4096 bytes.
	// +optional
	Message string `json:"message,omitempty"`
}

// ContainerState is the copy of one container's status (ADR-0063).
type ContainerState struct {
	// Name is the container's name in the pod (ADR-0005).
	Name string `json:"name"`
	// Init is true for an init container.
	// +optional
	Init bool `json:"init,omitempty"`
	// Ready is the container's readiness.
	Ready bool `json:"ready"`
	// Restarts is the container's restart count. A restart of `harness` ends the Turns that wait
	// on it (ADR-0021).
	Restarts int32 `json:"restarts"`
	// Waiting is why the container does not run, when it does not.
	// +optional
	Waiting *ContainerWait `json:"waiting,omitempty"`
	// LastEnd is how the container last ended: its current end when it is ended, else its end
	// before the last restart.
	// +optional
	LastEnd *ContainerEnd `json:"lastEnd,omitempty"`
}

// PodState is what the operator copies from one pod of the pair (ADR-0063).
type PodState struct {
	// Name is the pod's name.
	Name string `json:"name"`
	// UID is the pod's UID, recorded when the operator first saw it (ADR-0021). The Orchestrator
	// attaches only a pair whose status holds both UIDs.
	// +optional
	UID string `json:"uid,omitempty"`
	// Node is the pod's `spec.nodeName`.
	// +optional
	Node string `json:"node,omitempty"`
	// IP is the pod's address.
	// +optional
	IP string `json:"ip,omitempty"`
	// Ready is the pod's Ready condition.
	Ready bool `json:"ready"`
	// Scheduled is the pod's PodScheduled condition.
	// +optional
	Scheduled *PodCondition `json:"scheduled,omitempty"`
	// ReadyToStartContainers is the pod's PodReadyToStartContainers condition: False while the
	// kubelet waits on a volume or the runtime fails to make the pod's sandbox (ADR-0063).
	// +optional
	ReadyToStartContainers *PodCondition `json:"readyToStartContainers,omitempty"`
	// Containers is each container of the pod, init containers first.
	// +optional
	// +kubebuilder:validation:MaxItems=16
	Containers []ContainerState `json:"containers,omitempty"`
}

// CustodianKeys are the public keys that the Custodian's containers publish (ADR-0058): each the
// base64 of a raw 32-byte Ed25519 public key.
type CustodianKeys struct {
	// Harness is the key of the `harness` container.
	Harness string `json:"harness"`
	// Effector is the key of the `effector` container. Empty while the Custodian has no Effector.
	// +optional
	Effector string `json:"effector,omitempty"`
}

// CustodianState is the Custodian's part of the status.
type CustodianState struct {
	// Pod is the Custodian pod.
	// +optional
	Pod *PodState `json:"pod,omitempty"`
	// Service is the name of the Custodian's Service.
	// +optional
	Service string `json:"service,omitempty"`
	// Address is the Custodian's address: the Service's cluster IP (ADR-0084). The Orchestrator
	// dials the Harness at it, port 8443.
	// +optional
	Address string `json:"address,omitempty"`
	// Keys are the public keys that the operator read from the Custodian pod (ADR-0058). Set one
	// time; a key never changes under a live Workspace.
	// +optional
	Keys *CustodianKeys `json:"keys,omitempty"`
	// CA is the PEM certificate of the Sandbox's CA, which `proxy` made (ADR-0059).
	// +optional
	CA string `json:"ca,omitempty"`
	// Refusal is the API server's answer to the operator's create of the Custodian pod, while it
	// refuses it: a quota's words (ADR-0064). The operator tries again.
	// +optional
	Refusal string `json:"refusal,omitempty"`
}

// SandboxState is the Sandbox's part of the status.
type SandboxState struct {
	// Name is the name of the Sandbox CR, which is also the name of its pod.
	Name string `json:"name"`
	// UID is the UID of the Sandbox CR.
	// +optional
	UID string `json:"uid,omitempty"`
	// Started is true from the first time that the operator sees that the container runtime made the
	// sandbox of the CR's pod. It stays true for that CR. The operator can replace the Sandbox while it
	// is false, and never after (ADR-0021), so the Orchestrator trusts the pod's UID only when it is true.
	// +optional
	Started bool `json:"started,omitempty"`
	// Ready is agent-sandbox's Ready condition of the CR. Its reason `ReconcilerError` carries a
	// quota's refusal of the pod create (ADR-0063). It is not the verdict of the pair.
	// +optional
	Ready *PodCondition `json:"ready,omitempty"`
	// Pod is the Sandbox's pod.
	// +optional
	Pod *PodState `json:"pod,omitempty"`
}

// ReplacedState is the Sandbox CR that the operator replaced, because the container runtime never
// made the sandbox of its pod (ADR-0021).
type ReplacedState struct {
	// SandboxUID is the UID of the Sandbox CR that the operator replaced. While `sandbox.uid` is this
	// UID, the operator removes that CR and its pod; it makes the next CR only when both are gone.
	SandboxUID string `json:"sandboxUid"`
	// UID is the UID of the pod that never started. It names the Incident of the run (ADR-0087).
	UID string `json:"uid"`
	// Message holds the operator's words for the fault: the pod, its node, the time that it had, and
	// what the condition said.
	Message string `json:"message"`
	// At is when the operator judged it: the time of the Incident.
	At metav1.Time `json:"at"`
}

// LostState is the verdict of ADR-0021.
type LostState struct {
	// Pod is `custodian` or `sandbox`: which pod of the pair is lost.
	Pod string `json:"pod"`
	// Name is the pod's name.
	Name string `json:"name"`
	// UID is the pod's recorded UID.
	// +optional
	UID string `json:"uid,omitempty"`
	// Reason is a word. For a pod that ended in place (Failed or Succeeded), it is the pod's own
	// status.reason, such as the kubelet's `Evicted` or `Terminated`. When the pod has no reason of
	// its own, it is the reason of the kubelet's Evicted Event of the pod (found by the pod's UID),
	// or `PodFailed` or `PodSucceeded` when no such Event came in 10 seconds after the pod's last
	// container ended. Else it is one of `PodDeleted`, `PodReplaced`, `PodTerminating`,
	// `DeletionByTaintManager`, `DeletionByPodGC`, `SandboxGone`.
	Reason string `json:"reason"`
	// Message holds the words that go with Reason: the pod's own status.message, the message of the
	// kubelet's Evicted Event of the pod, or the operator's words.
	// +optional
	Message string `json:"message,omitempty"`
	// At is when the operator judged it.
	At metav1.Time `json:"at"`
}

// WorkspaceStatus is what the operator writes for the Orchestrator, `jr2 status` and a person with
// kubectl (ADR-0001, ADR-0063).
type WorkspaceStatus struct {
	// ObservedGeneration is the generation of the spec that the operator last read.
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
	// Phase is the operator's one word for the pair.
	// +optional
	Phase WorkspacePhase `json:"phase,omitempty"`
	// Message says what the pair waits on, or why the object is refused.
	// +optional
	Message string `json:"message,omitempty"`
	// Unproven says why no Sandbox is made yet when the cause is the Proofs: for no RuntimeClass of the
	// cluster's record does a node where the Sandbox can land have each Proof that it needs (ADR-0089).
	// It names the Requirements, or the proven nodes that `jr2 up` left out, and what helps. Empty in each
	// other case.
	// +optional
	Unproven string `json:"unproven,omitempty"`
	// Pair is the random id of the pair: the value of the label `jr2.dev/pair` that the
	// NetworkPolicies and the Service select by (ADR-0084).
	// +optional
	Pair string `json:"pair,omitempty"`
	// Custodian is the Custodian's part.
	// +optional
	Custodian *CustodianState `json:"custodian,omitempty"`
	// Sandbox is the Sandbox's part.
	// +optional
	Sandbox *SandboxState `json:"sandbox,omitempty"`
	// Replaced is the Sandbox that the operator replaced, because its pod never started. The operator
	// writes it before it deletes anything, and replaces no Sandbox of an object whose status has it:
	// one time for each object (ADR-0021).
	// +optional
	Replaced *ReplacedState `json:"replaced,omitempty"`
	// Lost is the verdict, when the phase is Lost.
	// +optional
	Lost *LostState `json:"lost,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:shortName=jws
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Run",type=string,JSONPath=`.spec.run`
// +kubebuilder:printcolumn:name="Shutdown",type=string,JSONPath=`.spec.shutdownTime`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
// +kubebuilder:validation:XValidation:rule="self.metadata.name.matches('^[a-z0-9]([-a-z0-9]*[a-z0-9])?$') && self.metadata.name.size() <= 63",message="the name of a Workspace object is a DNS label of at most 63 characters: it is the name of its Sandbox CR and pod"
// +kubebuilder:validation:XValidation:rule="self.metadata.name != 'instance'",message="the name instance is the placement of the Instance Custodian (ADR-0058)"
// +kubebuilder:validation:XValidation:rule="self.metadata.name != 'jr2' && !self.metadata.name.startsWith('jr2-')",message="the prefix jr2- is for the operator's objects of a pair and the Instance's own objects (ADR-0001)"

// Workspace is a Workspace object: the Orchestrator's ask for one Sandbox and its Custodian
// (ADR-0001). The operator composes from it the pair's NetworkPolicies and the Custodian's
// Service, then the Custodian pod, then agent-sandbox's Sandbox CR, and it owns each of them.
type Workspace struct {
	metav1.TypeMeta `json:",inline"`

	// +optional
	metav1.ObjectMeta `json:"metadata,omitzero"`

	// +required
	Spec WorkspaceSpec `json:"spec"`

	// +optional
	Status WorkspaceStatus `json:"status,omitzero"`
}

// +kubebuilder:object:root=true

// WorkspaceList contains a list of Workspace objects.
type WorkspaceList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitzero"`
	Items           []Workspace `json:"items"`
}

func init() {
	SchemeBuilder.Register(func(s *runtime.Scheme) error {
		s.AddKnownTypes(SchemeGroupVersion, &Workspace{}, &WorkspaceList{})
		return nil
	})
}
