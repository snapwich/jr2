/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

// CommandSpec is what the Orchestrator asks for: one Command pod, for one `command` Effect with a
// secret, a `pin` or `files`, or for the programs of one pinned Script (ADR-0001, ADR-0068, ADR-0090). It names
// its Workspace object, the Effect by its id in that Workspace, and a random value. The image, the Size and the
// Secrets of the pod are in the converged ConfigMap under that Workspace and id, and a command that names no secret
// and a Script have none there. So an object cannot name an image, a Secret, a Size or a host: this spec has no field for them.
//
// Each field is fixed at create: the operator makes the pod one time, so a later change could
// reach no pod.
type CommandSpec struct {
	// Workspace is the name of the Workspace object of the command, in the Command object's own
	// namespace. A Command pod is behind the Fence of that Workspace's Sandbox (ADR-0084).
	// +required
	// +kubebuilder:validation:MaxLength=63
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="workspace is immutable"
	Workspace string `json:"workspace"`

	// Command is the id of the command, or of the pinned Script, in its Workspace: the key of the facts of its
	// Command pod in the converged ConfigMap (ADR-0067, ADR-0068). It is made from the route to the Machine of the
	// Effect and from its slot there, because two Machines of one Workspace can each have a command at one slot name.
	// +required
	// +kubebuilder:validation:Pattern=`^cmd-[0-9a-f]{16}$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="command is immutable"
	Command string `json:"command"`

	// Value is the random value that the Command pod's guest agent gives at the start of its
	// connection to the Effector, by which the Effector knows the pod (ADR-0068, ADR-0084). It is
	// not a secret from the code of that pod. 16 to 200 characters of the guest agent's alphabet.
	// +required
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9._~+/=-]{16,200}$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="value is immutable"
	Value string `json:"value"`
}

// CommandPhase is the operator's one word for a Command pod (ADR-0068).
// +kubebuilder:validation:Enum=Pending;Running;Succeeded;Failed;Lost;Refused
type CommandPhase string

const (
	// CommandPending: the operator makes the pod, or the pod waits for a node, an image or its
	// start. The message says on what.
	CommandPending CommandPhase = "Pending"
	// CommandRunning: the pod runs.
	CommandRunning CommandPhase = "Running"
	// CommandSucceeded: the pod ended, each container with exit code 0. A last phase.
	CommandSucceeded CommandPhase = "Succeeded"
	// CommandFailed: the pod ended, and a container did not end with 0, or its deadline passed.
	// A last phase.
	CommandFailed CommandPhase = "Failed"
	// CommandLost: the pod is gone, is another pod, or is being deleted (ADR-0021). A last phase:
	// the operator makes no second pod.
	CommandLost CommandPhase = "Lost"
	// CommandRefused: the object asks for what the operator does not make: its Workspace object
	// is absent or not Ready, or the converged ConfigMap holds no command of its id. The
	// operator makes nothing for it. A last phase.
	CommandRefused CommandPhase = "Refused"
)

// CommandStatus is what the operator writes for the Orchestrator (ADR-0063, ADR-0068).
type CommandStatus struct {
	// ObservedGeneration is the generation of the spec that the operator last read.
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
	// Phase is the operator's one word for the pod.
	// +optional
	Phase CommandPhase `json:"phase,omitempty"`
	// Message says what the pod waits on, why the object is refused, or how the pod ended.
	// +optional
	Message string `json:"message,omitempty"`
	// Pod is the Command pod: its name, its UID (recorded when the operator first saw it), its
	// conditions and each container's state. A Pod with a name and no UID is the operator's
	// intent: it is written before the create, so the pod is made one time (ADR-0021).
	// +optional
	Pod *PodState `json:"pod,omitempty"`
	// Lost is the verdict, when the phase is Lost.
	// +optional
	Lost *LostState `json:"lost,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:shortName=jcmd
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Workspace",type=string,JSONPath=`.spec.workspace`
// +kubebuilder:printcolumn:name="Command",type=string,JSONPath=`.spec.command`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
// +kubebuilder:validation:XValidation:rule="self.metadata.name.matches('^[a-z0-9]([-a-z0-9]*[a-z0-9])?$') && self.metadata.name.size() <= 63",message="the name of a Command object is a DNS label of at most 63 characters: it is the value of the label jr2.dev/command of its pod"

// Command is a Command object: the Orchestrator's ask for one Command pod (ADR-0001, ADR-0068).
// The operator makes the pod one time, owned by this object, and this object is owned by its
// Workspace object, so a release of the Workspace takes its Command pods.
type Command struct {
	metav1.TypeMeta `json:",inline"`

	// +optional
	metav1.ObjectMeta `json:"metadata,omitzero"`

	// +required
	Spec CommandSpec `json:"spec"`

	// +optional
	Status CommandStatus `json:"status,omitzero"`
}

// +kubebuilder:object:root=true

// CommandList contains a list of Command objects.
type CommandList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitzero"`
	Items           []Command `json:"items"`
}

func init() {
	SchemeBuilder.Register(func(s *runtime.Scheme) error {
		s.AddKnownTypes(SchemeGroupVersion, &Command{}, &CommandList{})
		return nil
	})
}
