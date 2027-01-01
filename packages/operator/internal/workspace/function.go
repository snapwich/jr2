/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
)

// functionCommand is what starts the program of a script pod and of a query pod in the Orchestrator's Kit image
// (ADR-0069). The path is relative to the WORKDIR of the image, as that of the image's own CMD is
// (images/orchestrator/Dockerfile). The program itself is the Orchestrator's side of ADR-0090.
var functionCommand = []string{"tsx", "node_modules/@jr2/orchestrator/src/function/main.ts"}

// queryLaunch goes before that command in a query pod: jr2-launch, which is in the same image, puts jr2's own seccomp
// filter on itself and then becomes the program, so each process of the pod has the filter (ADR-0089). It never starts
// the program without it. A script pod has a kernel of its own and needs none.
var queryLaunch = []string{"/usr/local/bin/jr2-launch"}

// The env of the pod of a function. These are the FUNCTION_ENV of packages/orchestrator/src/effects/function-wire.ts,
// and the pod has no other variable of jr2's (ADR-0005, ADR-0058). The Orchestrator's public key is in
// EnvOrchestratorKey, as in a Custodian.
const (
	EnvFunctionKind  = "JR2_FUNCTION_KIND"
	EnvFunctionValue = "JR2_FUNCTION_VALUE"
)

const (
	// functionUID is the one user of the pod of a function: the `USER` of the Orchestrator's Kit image.
	functionUID = 65532
	// functionCPU and the memory of its kind are the request of the pod of a function, and the memory is its limit too
	// (ADR-0060). A query pod has one function. A script pod has room for the Scripts that the Orchestrator runs there at
	// one time (MAX_SCRIPTS_AT_ONCE of packages/orchestrator/src/effects/script-bounds.ts): the two numbers are one choice.
	functionCPU  = "100m"
	queryMemory  = "512Mi"
	scriptMemory = "1280Mi"
	// functionGrace is the time from the delete of the pod to its kill, in seconds. The pod holds no work that a stop
	// could save, and the author's function in it must not run on for the 30 s of the API's default.
	functionGrace = 1
)

// AnnotationSelection holds the digest of the selection that the operator composed a script pod with
// (Placement.Digest). An admission plugin adds selectors and tolerations to a pod, so the pod's own spec does not tell it.
const AnnotationSelection = "jr2.dev/selection"

// Digest names the selection of the placement, its nodeSelector and its tolerations: two Node classes, or two
// Assemblies, with one selection have one digest.
func (p *Placement) Digest() string {
	b, err := json.Marshal(struct {
		NodeSelector map[string]string   `json:"nodeSelector,omitempty"`
		Tolerations  []corev1.Toleration `json:"tolerations,omitempty"`
	}{p.NodeSelector, p.Tolerations})
	if err != nil {
		panic(err) // maps of strings and tolerations always encode
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:8])
}

// FunctionInput is what the pod of one Function object is made from. Each part but the object's key and value is from
// the converged ConfigMap, the cluster's record and the nodes.
type FunctionInput struct {
	Function *jr2v1alpha1.Function
	// C is the converged ConfigMap of the Assembly: that of the Query's run, of the Workspace that the pod serves, or of
	// the selection of a ready pod.
	C *Converged
	// Placement is the selection of a script pod: that of its Workspace, or the one that a ready pod names. Nil for a
	// query pod, which lands where an ordinary pod lands (ADR-0052).
	Placement *Placement
	// Nodes is the answer of SelectScriptNodes or of SelectQueryNodes.
	Nodes *SandboxNodes
}

// FunctionPod is the pod of one Function object: a script pod or a query pod (ADR-0005 "The pod of a function",
// ADR-0090). It has one container with Node and the packages of the Orchestrator's Kit image, one user, a read-only root
// and one private temporary folder. It holds no secret, no ServiceAccount token, no service links, and no variable and no
// volume of the Orchestrator. The two kinds differ in the kernel: a script pod runs on the RuntimeClass of in.Nodes and
// lands by its selection, and a query pod names no RuntimeClass and no selection, starts through jr2-launch, and has the
// deadline of its Query.
//
// The policy of the namespace that closes these pods selects them by LabelRole (ADR-0084). They have no label of a pair, so
// no policy of a pair selects them. The readiness of the pod is that of its container: the image has no program that
// could ask the listener, and the operator dials no such pod (ADR-0001).
func FunctionPod(in FunctionInput) (*corev1.Pod, error) {
	f := in.Function
	if in.C.Functions == nil {
		return nil, errors.New("the converged ConfigMap has no facts for the pod of a function")
	}
	query := f.Spec.Kind == jr2v1alpha1.FunctionQuery
	if err := in.check(query); err != nil {
		return nil, err
	}
	memory := scriptMemory
	if query {
		memory = queryMemory
	}
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: FunctionPodName(string(f.UID)), Namespace: f.Namespace,
			Labels: map[string]string{LabelRole: string(f.Spec.Kind), LabelFunction: f.Name, LabelManagedBy: ManagedBy},
		},
		Spec: corev1.PodSpec{
			Containers: []corev1.Container{{
				Name:    "function",
				Image:   in.C.Functions.Image,
				Command: functionCommand,
				Env: []corev1.EnvVar{
					{Name: EnvFunctionKind, Value: string(f.Spec.Kind)},
					{Name: EnvOrchestratorKey, Value: f.Spec.OrchestratorKey},
					{Name: EnvFunctionValue, Value: f.Spec.Value},
				},
				Ports:                    []corev1.ContainerPort{tcp("function", PortFunction)},
				Resources:                kitResources(functionCPU, memory),
				VolumeMounts:             []corev1.VolumeMount{{Name: "tmp", MountPath: tmpDir}},
				SecurityContext:          restricted(true),
				TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
			}},
			Volumes:                       []corev1.Volume{diskDir("tmp", tmpLimit)},
			AutomountServiceAccountToken:  ptr.To(false),
			EnableServiceLinks:            ptr.To(false),
			ShareProcessNamespace:         ptr.To(false),
			RestartPolicy:                 corev1.RestartPolicyNever,
			TerminationGracePeriodSeconds: ptr.To(int64(functionGrace)),
			PriorityClassName:             in.C.PriorityClass,
			RuntimeClassName:              in.Nodes.runtimeClassName(),
			Affinity:                      &corev1.Affinity{NodeAffinity: in.Nodes.affinity()},
			SecurityContext: &corev1.PodSecurityContext{
				RunAsNonRoot: ptr.To(true),
				RunAsUser:    ptr.To(int64(functionUID)),
				RunAsGroup:   ptr.To(int64(functionUID)),
				// On jr2's Kata an emptyDir is of root, and only the group that the kubelet gives it can write /tmp.
				FSGroup:        ptr.To(int64(functionUID)),
				SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
			},
		},
	}
	if query {
		pod.Spec.Containers[0].Command = slices.Concat(queryLaunch, functionCommand)
		pod.Spec.ActiveDeadlineSeconds = ptr.To(f.Spec.Query.DeadlineSeconds)
		return pod, nil
	}
	pod.Spec.NodeSelector = in.Placement.NodeSelector
	pod.Spec.Tolerations = in.Placement.Tolerations
	pod.Annotations = map[string]string{AnnotationSelection: in.Placement.Digest()}
	if f.Spec.Take != nil {
		// It serves its Workspace from its start (ADR-0060). The operator adds these to a ready pod at its take.
		maps.Copy(pod.Annotations, NoDisrupt)
	}
	return pod, nil
}

// check is the second guard of the composition, as SandboxNodes.check is for a Sandbox: no pod of a function is made
// with no node selection, or with one that does not need the Proofs of its kind (ADR-0089).
func (in FunctionInput) check(query bool) error {
	if in.Nodes == nil || in.Nodes.RuntimeClass == "" || in.Nodes.Unproven != "" {
		return errors.New("no node selection for the pod: the pod of a function lands only where its Proofs are (ADR-0089)")
	}
	needed := map[ProofKey]bool{}
	for _, n := range in.Nodes.Needs {
		needed[n.Requirement] = true
	}
	if query {
		if in.Nodes.RuntimeClass != QueryPodClass || !needed[RequirementQuery] || in.Placement != nil {
			return errors.New("the node selection of a query pod does not need the Proof that a query pod is closed (ADR-0089)")
		}
		return nil
	}
	if in.Placement == nil || in.Nodes.RuntimeClass == QueryPodClass {
		return errors.New("a script pod has no selection of its own (ADR-0052)")
	}
	// A cluster whose admin accepted the lowest Level of a Requirement has no Proof of it, but never of these two.
	for _, r := range []ProofKey{RequirementFence, RequirementLimits} {
		if !needed[r] {
			return fmt.Errorf("the node selection of a script pod does not need the Proof of %q (ADR-0052, ADR-0089)", r)
		}
	}
	return nil
}

// ServesWorkspace gives the reason why a live script pod on node cannot serve the Workspace w, or "". The pod must have
// the selection of w, and its node, for the pod's RuntimeClass, each Proof at the Level that the Sandbox of w needs: so
// a pod on a node with a lower Level never serves a Workspace with Docker access (ADR-0052).
func ServesWorkspace(rec *ClusterRecord, pod *corev1.Pod, node *corev1.Node, w *WorkspaceFacts) string {
	if got := pod.Annotations[AnnotationSelection]; got != w.Placement.Digest() {
		return "the script pod has another selection than the Workspace (ADR-0052)"
	}
	docker := w.Docker != nil
	class := ProofClass(pod)
	if docker && class == NoRuntimeClass {
		return "the Workspace has Docker access, and the script pod runs on the cluster's default runtime (ADR-0085)"
	}
	if !meets(Proofs(node)[class], rec.ScriptNeeds(docker)) {
		return fmt.Sprintf("the node %s of the script pod does not have, for %s, each Level that the Sandbox of the Workspace needs (ADR-0052)",
			node.Name, classWords(class))
	}
	return ""
}
