/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

// FunctionKind says which function runs in the pod (ADR-0090).
// +kubebuilder:validation:Enum=script;query
type FunctionKind string

const (
	// FunctionScript: the pod is a script pod. It runs the functions of Scripts, on a kernel of its own.
	FunctionScript FunctionKind = "script"
	// FunctionQuery: the pod is a query pod. It runs the function of one Query, on the node's kernel.
	FunctionQuery FunctionKind = "query"
)

// FunctionSpec is what the Orchestrator asks for: one script pod or one query pod (ADR-0001, ADR-0090).
// It names no image, no Secret, no volume, no RuntimeClass and no node: this spec has no field for
// them, and the operator reads them from the converged ConfigMap.
//
// A Function object is in one of these forms:
//
//   - a query pod: `kind: query` with `query`;
//   - a ready script pod of the pool: `kind: script` with `selection`, and later also `take`;
//   - a script pod that is made for its unit (the pool had none, or its size is 0): `kind: script`
//     with `take` from the start.
//
// The one change that the API server accepts is the take: `take` comes one time, whole, and each later
// change or removal of it is refused. Each other field is fixed at create. So a pod that served one unit
// never serves another one, also after a restart of the Orchestrator.
//
// +kubebuilder:validation:XValidation:rule="self.kind == 'query' ? has(self.query) && !has(self.selection) && !has(self.take) : !has(self.query) && (has(self.selection) || has(self.take))",message="a query pod has `query` alone; a script pod has `selection`, `take` or both, and no `query`"
// +kubebuilder:validation:XValidation:rule="has(self.query) == has(oldSelf.query)",message="query is immutable"
// +kubebuilder:validation:XValidation:rule="has(self.selection) == has(oldSelf.selection)",message="selection is immutable"
// +kubebuilder:validation:XValidation:rule="!has(oldSelf.take) || has(self.take)",message="take cannot be removed"
type FunctionSpec struct {
	// Kind is `script` or `query`.
	// +required
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="kind is immutable"
	Kind FunctionKind `json:"kind"`

	// OrchestratorKey is the Orchestrator's public key for this one pod (ADR-0058): the base64 of a raw
	// 32-byte Ed25519 public key. The operator gives it to the pod in its env, and the pod answers no
	// dialer that does not prove it.
	// +required
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9+/]{43}=$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="orchestratorKey is immutable"
	OrchestratorKey string `json:"orchestratorKey"`

	// Value is the random value that the pod gives first on each connection, by which the Orchestrator
	// knows the pod (ADR-0058): 256 random bits as 64 lowercase hex digits, so that the Orchestrator reads
	// a fixed length. The operator gives it to the pod in its env. It is no secret from the function.
	// +required
	// +kubebuilder:validation:Pattern=`^[0-9a-f]{64}$`
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="value is immutable"
	Value string `json:"value"`

	// Query is what a query pod needs beside the fields of each Function object.
	// +optional
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="query is immutable"
	Query *FunctionQueryPod `json:"query,omitempty"`

	// Selection is the selection of a ready script pod: where it lands, for no Workspace yet (ADR-0052).
	// A script pod with a `take` and no `selection` has the selection of its Workspace.
	// +optional
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="selection is immutable"
	Selection *FunctionSelection `json:"selection,omitempty"`

	// Take is the unit that the script pod serves (ADR-0001). The Orchestrator writes it before it sends
	// anything to the pod.
	// +optional
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="take is immutable"
	Take *FunctionTake `json:"take,omitempty"`
}

// FunctionQueryPod is what the operator needs to make a query pod.
type FunctionQueryPod struct {
	// Assembly is the hash of the Assembly that the run holds (ADR-0069): 12 hex digits. The operator reads
	// the image of the pod from the ConfigMap `jr2-converged-<assembly>`.
	// +required
	// +kubebuilder:validation:Pattern=`^[0-9a-f]{12}$`
	Assembly string `json:"assembly"`

	// DeadlineSeconds becomes the pod's `activeDeadlineSeconds`: the timeout of the Query and a margin
	// (ADR-0001). So the pod ends also when no Orchestrator lives to delete this object.
	// +required
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=31536000
	DeadlineSeconds int64 `json:"deadlineSeconds"`
}

// FunctionSelection names a selection in the converged ConfigMap (ADR-0052). It never holds one: the
// operator reads the nodeSelector and the tolerations there, never from this object.
type FunctionSelection struct {
	// Assembly is the hash of the Assembly whose converged ConfigMap holds the selection: 12 hex digits.
	// +required
	// +kubebuilder:validation:Pattern=`^[0-9a-f]{12}$`
	Assembly string `json:"assembly"`

	// NodeClass is the name of the selection: the Node class that `sandbox.nodeClasses` maps. Absent, it
	// is the Instance's own selection, which has no name.
	// +optional
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=253
	// +kubebuilder:validation:Pattern=`^[^\x00-\x1f\x7f]+$`
	NodeClass string `json:"nodeClass,omitempty"`
}

// FunctionTake says which unit a script pod serves, for its whole life.
type FunctionTake struct {
	// Workspace is the Workspace object that the unit is of, in this object's own namespace.
	// +required
	Workspace FunctionWorkspace `json:"workspace"`
	// Unit is the part of the Workspace that the pod serves.
	// +required
	Unit FunctionUnit `json:"unit"`
}

// FunctionWorkspace names one Workspace object, and not a later one with the same name.
type FunctionWorkspace struct {
	// Name is the name of the Workspace object.
	// +required
	// +kubebuilder:validation:MaxLength=63
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`
	Name string `json:"name"`
	// UID is the UID of the Workspace object.
	// +required
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9-]{1,64}$`
	UID string `json:"uid"`
}

// FunctionUnitKind says which Scripts of a Workspace a script pod serves (ADR-0090).
// +kubebuilder:validation:Enum=unpinned;pinned
type FunctionUnitKind string

const (
	// FunctionUnitUnpinned: each Script of the Workspace that has no `pin`.
	FunctionUnitUnpinned FunctionUnitKind = "unpinned"
	// FunctionUnitPinned: one pinned Script, by the id of its Effect.
	FunctionUnitPinned FunctionUnitKind = "pinned"
)

// FunctionUnit is the Scripts with no `pin` of a Workspace, or one pinned Script.
// +kubebuilder:validation:XValidation:rule="(self.kind == 'pinned') == has(self.effect)",message="a pinned unit names its `effect`, and the unpinned unit names none"
type FunctionUnit struct {
	// Kind is `unpinned` or `pinned`.
	// +required
	Kind FunctionUnitKind `json:"kind"`
	// Effect is the id of the Effect of the pinned Script: the id of its row in the run's ledger (ADR-0067).
	// +optional
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9._-]{1,128}$`
	Effect string `json:"effect,omitempty"`
}

// FunctionPhase is the operator's one word for the pod of a function.
// +kubebuilder:validation:Enum=Pending;Running;Succeeded;Failed;Lost;Refused
type FunctionPhase string

const (
	// FunctionPending: the operator makes the pod, or the pod waits for a node, an image or its start.
	// The message says on what.
	FunctionPending FunctionPhase = "Pending"
	// FunctionRunning: the pod runs. The Orchestrator can dial it when `pod.ready` is true.
	FunctionRunning FunctionPhase = "Running"
	// FunctionSucceeded: the pod ended with exit code 0. A last phase.
	FunctionSucceeded FunctionPhase = "Succeeded"
	// FunctionFailed: the pod ended with another exit code, or its deadline passed. A last phase.
	FunctionFailed FunctionPhase = "Failed"
	// FunctionLost: the pod is gone, is another pod, or is being deleted (ADR-0021). A last phase: the
	// operator makes no second pod. A retry is a new object with a new name.
	FunctionLost FunctionPhase = "Lost"
	// FunctionRefused: the object asks for what the operator does not make: its Workspace object is
	// absent or has another UID, or the converged ConfigMap holds no such selection. Or its pod cannot serve the
	// Workspace that took it. A last phase.
	FunctionRefused FunctionPhase = "Refused"
)

// FunctionStatus is what the operator writes for the Orchestrator (ADR-0063). The Orchestrator's Role has
// no right on it.
type FunctionStatus struct {
	// ObservedGeneration is the generation of the spec that the operator last read.
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
	// Phase is the operator's one word for the pod.
	// +optional
	Phase FunctionPhase `json:"phase,omitempty"`
	// Message says what the pod waits on, why the object is refused, or how the pod ended.
	// +optional
	Message string `json:"message,omitempty"`
	// Pod is the pod of the function: its name, its UID, its IP address, the scheduler's words and each
	// container's last end. The Orchestrator takes an IP address from here, and never a port or a name
	// (ADR-0058). A Pod with a name and no UID is the operator's intent: it is written before the
	// create, so the pod is made one time.
	// +optional
	Pod *PodState `json:"pod,omitempty"`
	// Levels are the Levels of the Proofs of the pod's node (ADR-0089), for the RuntimeClass of the pod:
	// the word of the Requirement, such as `kernel`, and its Level, such as `own`. The Orchestrator takes a
	// ready script pod only when it has each Level that the Sandbox of the Workspace needs (ADR-0052), and it dials
	// a query pod only when `query` is `full`.
	// Empty until the pod has a node.
	// +optional
	// +kubebuilder:validation:MaxProperties=16
	Levels map[string]string `json:"levels,omitempty"`
	// Accepted is the UID of the Workspace object whose `take` the operator accepted. The operator writes it when the
	// live pod has the selection of that Workspace, and the live node each Level that its Sandbox needs (ADR-0052). It
	// is empty for a ready pod and for a query pod. The Orchestrator sends nothing to a script pod before it reads here
	// the UID that is in `spec.take`. A take that the operator does not accept ends the pod: the phase is Refused.
	// +optional
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9-]{1,64}$`
	Accepted string `json:"accepted,omitempty"`
	// Lost is the verdict, when the phase is Lost. Its `pod` is the kind of the function, `script` or `query`.
	// +optional
	Lost *LostState `json:"lost,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:shortName=jfn
// +kubebuilder:printcolumn:name="Kind",type=string,JSONPath=`.spec.kind`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Workspace",type=string,JSONPath=`.spec.take.workspace.name`
// +kubebuilder:printcolumn:name="Unit",type=string,JSONPath=`.spec.take.unit.kind`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
// +kubebuilder:validation:XValidation:rule="self.metadata.name.matches('^[a-z0-9]([-a-z0-9]*[a-z0-9])?-[0-9a-f]{32}$') && self.metadata.name.size() <= 63",message="the name of a Function object is a DNS label of at most 63 characters that ends with - and 32 random hex digits: the Orchestrator's key of the pod is made from the name, and no name is used two times"

// Function is a Function object: the Orchestrator's ask for the pod of a function, a script pod or a query
// pod (ADR-0001, ADR-0090). The operator makes one pod for it, one time. The Orchestrator deletes the
// object, and the pod goes with it. The Workspace object owns the object of a script pod that it took.
type Function struct {
	metav1.TypeMeta `json:",inline"`

	// +optional
	metav1.ObjectMeta `json:"metadata,omitzero"`

	// +required
	Spec FunctionSpec `json:"spec"`

	// +optional
	Status FunctionStatus `json:"status,omitzero"`
}

// +kubebuilder:object:root=true

// FunctionList contains a list of Function objects.
type FunctionList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitzero"`
	Items           []Function `json:"items"`
}

func init() {
	SchemeBuilder.Register(func(s *runtime.Scheme) error {
		s.AddKnownTypes(SchemeGroupVersion, &Function{}, &FunctionList{})
		return nil
	})
}
