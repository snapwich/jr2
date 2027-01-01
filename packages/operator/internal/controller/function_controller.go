/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	logf "sigs.k8s.io/controller-runtime/pkg/log"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
	ws "github.com/snapwich/jr2/packages/operator/internal/workspace"
)

// PoolRecheck is how long a ready script pod's object waits before the operator counts the pool of its selection again.
const PoolRecheck = 5 * time.Second

// FunctionReconciler makes one pod, one time, from each Function object (ADR-0001, ADR-0090): a script pod or a query
// pod. It writes the pod's address and the Levels of its node into the object's status (ADR-0063), and it deletes the
// pod with the object. It dials no such pod.
type FunctionReconciler struct {
	client.Client
	// APIReader reads past the cache: the converged ConfigMaps, the cluster's record, the nodes, the Workspace object, and a
	// recorded pod that the cache does not show, before the operator judges it gone.
	APIReader client.Reader
	Scheme    *runtime.Scheme
	// Now is the clock. Nil: time.Now.
	Now func() time.Time

	converged convergedCache
}

// +kubebuilder:rbac:groups=jr2.dev,resources=functions,verbs=get;list;watch;update
// +kubebuilder:rbac:groups=jr2.dev,resources=functions/status,verbs=get;patch
// +kubebuilder:rbac:groups=jr2.dev,resources=functions/finalizers,verbs=update
// +kubebuilder:rbac:groups=jr2.dev,resources=workspaces,verbs=get
// +kubebuilder:rbac:groups="",resources=pods,verbs=get;list;watch;create;patch;delete
// +kubebuilder:rbac:groups="",resources=configmaps,verbs=get
// +kubebuilder:rbac:groups=node.k8s.io,resources=runtimeclasses,verbs=get
// +kubebuilder:rbac:groups="",resources=nodes,verbs=list

func (r *FunctionReconciler) now() metav1.Time {
	if r.Now != nil {
		return metav1.NewTime(r.Now())
	}
	return metav1.Now()
}

// SetupWithManager sets up the controller with the Manager. The pod of a function wakes its object by its controller
// owner; the pod cache holds it by its role (PodSelector).
func (r *FunctionReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&jr2v1alpha1.Function{}).
		Owns(&corev1.Pod{}).
		Named("function").
		// A Script or a read waits for each pass, and each reads the API server past the cache.
		WithOptions(controller.Options{MaxConcurrentReconciles: 8}).
		Complete(r)
}

func fnRefuse(f *jr2v1alpha1.Function, format string, args ...any) {
	f.Status.Phase = jr2v1alpha1.FunctionRefused
	f.Status.Message = ws.Bound(fmt.Sprintf(format, args...))
}

func fnPending(f *jr2v1alpha1.Function, format string, args ...any) {
	f.Status.Phase = jr2v1alpha1.FunctionPending
	f.Status.Message = ws.Bound(fmt.Sprintf(format, args...))
}

func fnLose(f *jr2v1alpha1.Function, lost *jr2v1alpha1.LostState) {
	f.Status.Phase = jr2v1alpha1.FunctionLost
	f.Status.Lost = lost
	f.Status.Message = ws.Bound(lost.Message)
}

// fnDone is true for a last phase: the operator writes no other phase after it, and makes nothing.
func fnDone(p jr2v1alpha1.FunctionPhase) bool {
	switch p {
	case jr2v1alpha1.FunctionSucceeded, jr2v1alpha1.FunctionFailed, jr2v1alpha1.FunctionLost, jr2v1alpha1.FunctionRefused:
		return true
	}
	return false
}

// Reconcile is one pass over one Function object.
func (r *FunctionReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var f jr2v1alpha1.Function
	if err := r.Get(ctx, req.NamespacedName, &f); err != nil {
		if apierrors.IsNotFound(err) {
			return ctrl.Result{}, r.deletePods(ctx, req.NamespacedName)
		}
		return ctrl.Result{}, err
	}
	if !f.DeletionTimestamp.IsZero() {
		return ctrl.Result{}, r.deletePods(ctx, req.NamespacedName)
	}
	before := f.Status.DeepCopy()
	save := func() error {
		f.Status.ObservedGeneration = f.Generation
		return r.writeStatus(ctx, &f, &before)
	}
	res, err := r.compose(ctx, &f, save)
	if serr := save(); serr != nil {
		return ctrl.Result{}, client.IgnoreNotFound(serr)
	}
	return res, err
}

// writeStatus writes what changed in the status since *before, with a JSON merge patch of the status alone, as the
// Workspace reconciler does.
func (r *FunctionReconciler) writeStatus(ctx context.Context, f *jr2v1alpha1.Function, before **jr2v1alpha1.FunctionStatus) error {
	if equality.Semantic.DeepEqual(*before, &f.Status) {
		return nil
	}
	data, err := client.MergeFrom(&jr2v1alpha1.Function{Status: **before}).Data(&jr2v1alpha1.Function{Status: f.Status})
	if err != nil {
		return err
	}
	want := f.Status.DeepCopy()
	if err := r.Status().Patch(ctx, f, client.RawPatch(types.MergePatchType, data)); err != nil {
		f.Status = *want
		return err
	}
	*before = f.Status.DeepCopy()
	return nil
}

// deletePods deletes the pod of a Function object that is gone or goes (ADR-0001). The garbage collector would delete it
// too, by its owner reference, but later: the function in it must not run on. Only a pod that a Function object of
// this name controls is deleted, and no name of a Function object is used two times.
func (r *FunctionReconciler) deletePods(ctx context.Context, name types.NamespacedName) error {
	var pods corev1.PodList
	if err := r.List(ctx, &pods, client.InNamespace(name.Namespace), client.MatchingLabels{ws.LabelFunction: name.Name}); err != nil {
		return err
	}
	for i := range pods.Items {
		p := &pods.Items[i]
		if ref := metav1.GetControllerOf(p); ref == nil || ref.Kind != "Function" || ref.Name != name.Name {
			continue
		}
		if err := r.deletePod(ctx, p); err != nil {
			return err
		}
	}
	return nil
}

func (r *FunctionReconciler) deletePod(ctx context.Context, p *corev1.Pod) error {
	if p == nil || p.DeletionTimestamp != nil {
		return nil
	}
	err := r.Delete(ctx, p, client.Preconditions{UID: &p.UID})
	if apierrors.IsConflict(err) {
		return nil // another pod has the name now
	}
	return client.IgnoreNotFound(err)
}

// compose makes the pod one time and judges it. The pod is made one time as each pod of a pair is (ADR-0021): the
// intent, the pod's name with no UID, lands in the status before the create, and a later pass that finds the intent and
// no pod judges it Lost.
func (r *FunctionReconciler) compose(ctx context.Context, f *jr2v1alpha1.Function, save func() error) (ctrl.Result, error) {
	name := ws.FunctionPodName(string(f.UID))
	pod, err := getPod(ctx, r.Client, r.APIReader, f.Namespace, name)
	if err != nil {
		return ctrl.Result{}, err
	}
	if pod != nil && !metav1.IsControlledBy(pod, f) {
		if !fnDone(f.Status.Phase) {
			fnRefuse(f, "a pod %s is there and not owned by this Function object", name)
		}
		return ctrl.Result{}, nil
	}
	// The owner comes first, also for an object whose pod ended: the Workspace object takes it at its end.
	if f.Spec.Take != nil {
		why, wrote, err := r.own(ctx, f)
		if err != nil || wrote {
			return ctrl.Result{Requeue: wrote && err == nil}, err
		}
		if why != "" && !fnDone(f.Status.Phase) {
			return ctrl.Result{}, r.stop(ctx, f, pod, why)
		}
	}
	if fnDone(f.Status.Phase) {
		return ctrl.Result{}, nil
	}

	st := f.Status.Pod
	if st != nil && st.Name != name {
		// The status names a pod that is not this object's: another writer wrote it.
		fnRefuse(f, "status.pod %q is not the pod of this Function object", st.Name)
		return ctrl.Result{}, nil
	}
	if st == nil || st.UID == "" {
		if pod != nil {
			// The operator made it, and the status write after the create did not land.
			f.Status.Pod = ws.CopyPod(pod)
			fnPending(f, "the %s pod %s is made", f.Spec.Kind, name)
			return ctrl.Result{Requeue: true}, nil
		}
		if st != nil {
			lost := ws.Judge(string(f.Spec.Kind), name, "", nil, nil, r.now())
			lost.Message = "the " + string(f.Spec.Kind) + " pod " + name + " is not there after its create: it is gone, or its create had no answer"
			fnLose(f, lost)
			return ctrl.Result{}, nil
		}
		return r.make(ctx, f, name, save)
	}
	return r.judge(ctx, f, name, pod)
}

// stop refuses the object and deletes its pod: a pod that serves no Workspace runs no function.
func (r *FunctionReconciler) stop(ctx context.Context, f *jr2v1alpha1.Function, pod *corev1.Pod, why string) error {
	if err := r.deletePod(ctx, pod); err != nil {
		return err
	}
	fnRefuse(f, "%s", why)
	return nil
}

// own makes the Workspace object that took the pod the controller owner of the Function object, so that the garbage
// collector deletes the object with it, also when no Orchestrator lives (ADR-0001). why says that no such Workspace
// object is there, and wrote that the object changed.
func (r *FunctionReconciler) own(ctx context.Context, f *jr2v1alpha1.Function) (why string, wrote bool, err error) {
	if ref := metav1.GetControllerOf(f); ref != nil {
		if ref.Kind == "Workspace" && string(ref.UID) == f.Spec.Take.Workspace.UID {
			return "", false, nil
		}
		return fmt.Sprintf("the Function object has the controller %s %s, not the Workspace object that took it", ref.Kind, ref.Name), false, nil
	}
	obj, why, err := r.taker(ctx, f)
	if err != nil || why != "" {
		return why, false, err
	}
	if err := controllerutil.SetControllerReference(obj, f, r.Scheme); err != nil {
		return "", false, err
	}
	status := f.Status.DeepCopy()
	if err := r.Update(ctx, f); err != nil {
		return "", false, client.IgnoreNotFound(err)
	}
	f.Status = *status
	return "", true, nil
}

// taker reads the Workspace object that the take names, by its name and its UID.
func (r *FunctionReconciler) taker(ctx context.Context, f *jr2v1alpha1.Function) (obj *jr2v1alpha1.Workspace, why string, err error) {
	at := f.Spec.Take.Workspace
	obj = &jr2v1alpha1.Workspace{}
	if err := r.APIReader.Get(ctx, types.NamespacedName{Namespace: f.Namespace, Name: at.Name}, obj); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, fmt.Sprintf("the Workspace object %s is not in the namespace %s", at.Name, f.Namespace), nil
		}
		return nil, "", err
	}
	if string(obj.UID) != at.UID {
		return nil, fmt.Sprintf("the Workspace object %s has the UID %s, not %s", at.Name, obj.UID, at.UID), nil
	}
	if !obj.DeletionTimestamp.IsZero() {
		return nil, fmt.Sprintf("the Workspace object %s is being deleted", at.Name), nil
	}
	return obj, "", nil
}

// workspaceFacts gives the converged ConfigMap of the Workspace object that took the pod, and its facts there. An
// error of the read is one to wait on.
func (r *FunctionReconciler) workspaceFacts(ctx context.Context, f *jr2v1alpha1.Function) (conv *ws.Converged, facts *ws.WorkspaceFacts, why string, err error) {
	obj, why, err := r.taker(ctx, f)
	if err != nil || why != "" {
		return nil, nil, why, err
	}
	conv, why, err = r.conv(ctx, obj.Namespace, obj.Spec.Assembly)
	if err != nil || why != "" {
		return nil, nil, why, err
	}
	w, ok := conv.Workspaces[obj.Spec.Workspace]
	if !ok {
		return nil, nil, fmt.Sprintf("the Assembly %s has no Workspace %q", obj.Spec.Assembly, obj.Spec.Workspace), nil
	}
	return conv, &w, "", nil
}

// conv reads the converged ConfigMap of an Assembly. One that is not there yet is an error to wait on, and one that this
// operator cannot read is a reason to refuse (why): it never changes.
func (r *FunctionReconciler) conv(ctx context.Context, namespace, assembly string) (conv *ws.Converged, why string, err error) {
	conv, err = r.converged.get(ctx, r.APIReader, namespace, assembly)
	var wait *waitError
	if err != nil && !errors.As(err, &wait) {
		return nil, err.Error(), nil
	}
	return conv, "", err
}

// make makes the pod from the converged ConfigMap, the cluster's record and the nodes. Each field of the object is the
// Orchestrator's, so each name in it is checked here.
func (r *FunctionReconciler) make(ctx context.Context, f *jr2v1alpha1.Function, name string, save func() error) (ctrl.Result, error) {
	in, why, wait, err := r.input(ctx, f)
	switch {
	case err != nil:
		fnPending(f, "%v", err)
		return ctrl.Result{RequeueAfter: 10 * time.Second}, nil
	case why != "":
		fnRefuse(f, "%s", why)
		return ctrl.Result{}, nil
	case wait > 0:
		return ctrl.Result{RequeueAfter: wait}, nil
	}
	want, err := ws.FunctionPod(*in)
	if err != nil {
		fnRefuse(f, "%v", err)
		return ctrl.Result{}, nil
	}
	if err := controllerutil.SetControllerReference(f, want, r.Scheme); err != nil {
		return ctrl.Result{}, err
	}
	f.Status.Pod = &jr2v1alpha1.PodState{Name: name}
	fnPending(f, "making the %s pod %s", f.Spec.Kind, name)
	if err := save(); err != nil {
		return ctrl.Result{}, err
	}
	if err := r.Create(ctx, want); err != nil {
		if !notMade(err) {
			return ctrl.Result{}, err
		}
		f.Status.Pod = nil
		if apierrors.IsForbidden(err) || apierrors.IsInvalid(err) {
			// A quota's refusal is a wait with the API server's words (ADR-0064).
			fnPending(f, "the API server refuses the %s pod: %s", f.Spec.Kind, err.Error())
			return ctrl.Result{RequeueAfter: 15 * time.Second}, nil
		}
		return ctrl.Result{}, err
	}
	f.Status.Pod = ws.CopyPod(want)
	fnPending(f, "the %s pod %s is made", f.Spec.Kind, name)
	return ctrl.Result{Requeue: true}, nil
}

// input finds what the pod is made from. why is a reason to refuse the object. A wait above 0 is a wait whose words are in
// the status. An error is a read that failed, on which the object waits.
func (r *FunctionReconciler) input(ctx context.Context, f *jr2v1alpha1.Function) (in *ws.FunctionInput, why string, wait time.Duration, err error) {
	in = &ws.FunctionInput{Function: f}
	docker, assembly := false, ""
	switch {
	case f.Spec.Kind == jr2v1alpha1.FunctionQuery:
		assembly = f.Spec.Query.Assembly
		in.C, why, err = r.conv(ctx, f.Namespace, assembly)
	case f.Spec.Take != nil:
		// The selection of its Workspace, also for an object of the pool that was taken before its pod was made.
		var facts *ws.WorkspaceFacts
		if in.C, facts, why, err = r.workspaceFacts(ctx, f); err == nil && why == "" {
			assembly, docker, in.Placement = in.C.Assembly, facts.Docker != nil, &facts.Placement
		}
	default:
		assembly = f.Spec.Selection.Assembly
		in.C, why, err = r.conv(ctx, f.Namespace, assembly)
	}
	if err != nil || why != "" {
		return nil, why, 0, err
	}
	if in.C.Functions == nil {
		return nil, fmt.Sprintf("the Assembly %s has no Script and no Query", assembly), 0, nil
	}

	if f.Spec.Kind == jr2v1alpha1.FunctionQuery {
		in.Nodes, err = ws.SelectQueryNodes(nodeLister(ctx, r.APIReader))
	} else {
		if f.Spec.Take == nil {
			sel := in.C.Functions.Ready(f.Spec.Selection.NodeClass)
			if sel == nil {
				return nil, fmt.Sprintf("the Assembly %s has no Workspace with a Script that has %s", assembly, selectionWords(f)), 0, nil
			}
			if why, wait, err = r.pool(ctx, f, *sel.Size); err != nil || why != "" || wait > 0 {
				return nil, why, wait, err
			}
			in.Placement = &sel.Placement
		}
		in.Nodes, why, err = scriptNodes(ctx, r.APIReader, docker, in.Placement)
	}
	if err != nil || why != "" {
		return nil, why, 0, err
	}
	if in.Nodes.Unproven != "" {
		fnPending(f, "%s", in.Nodes.Unproven)
		return nil, "", UnprovenRecheck, nil
	}
	return in, "", 0, nil
}

func selectionWords(f *jr2v1alpha1.Function) string {
	if n := f.Spec.Selection.NodeClass; n != "" {
		return fmt.Sprintf("the Node class %q", n)
	}
	return "the Instance's own selection"
}

// pool holds the ready script pods of one selection to the size of the config (ADR-0052). The Orchestrator writes the
// objects, and it runs Machine code: past the size an object waits. An object that a Workspace took, or whose pod
// ended, is not of the pool. So this bounds the ready pods alone: the operator has no bound on the script pods that
// Workspaces took, or on the query pods.
func (r *FunctionReconciler) pool(ctx context.Context, f *jr2v1alpha1.Function, size int) (why string, wait time.Duration, err error) {
	if size == 0 {
		return fmt.Sprintf("the pool of ready script pods has the size 0 for %s", selectionWords(f)), 0, nil
	}
	var all jr2v1alpha1.FunctionList
	if err := r.List(ctx, &all, client.InNamespace(f.Namespace)); err != nil {
		return "", 0, err
	}
	ahead := 0
	for i := range all.Items {
		o := &all.Items[i]
		if o.UID == f.UID || o.Spec.Selection == nil || *o.Spec.Selection != *f.Spec.Selection || o.Spec.Take != nil ||
			!o.DeletionTimestamp.IsZero() || fnDone(o.Status.Phase) {
			continue
		}
		if o.Status.Pod != nil || o.CreationTimestamp.Before(&f.CreationTimestamp) ||
			(o.CreationTimestamp.Equal(&f.CreationTimestamp) && o.Name < f.Name) {
			ahead++
		}
	}
	if ahead >= size {
		fnPending(f, "the pool of ready script pods is full for %s: its size is %d", selectionWords(f), size)
		return "", PoolRecheck, nil
	}
	return "", 0, nil
}

// judge copies the recorded pod's state, the Levels of its node and its phase into the status. When a Workspace took the
// pod, it first makes sure that the pod can serve it, and says so in the status.
func (r *FunctionReconciler) judge(ctx context.Context, f *jr2v1alpha1.Function, name string, pod *corev1.Pod) (ctrl.Result, error) {
	st := f.Status.Pod
	if pod == nil || string(pod.UID) != st.UID || pod.DeletionTimestamp != nil {
		if lost := ws.Judge(string(f.Spec.Kind), name, st.UID, pod, st, r.now()); lost != nil {
			fnLose(f, lost)
		}
		return ctrl.Result{}, nil
	}
	f.Status.Pod = ws.CopyPod(pod)
	switch pod.Status.Phase {
	case corev1.PodSucceeded:
		f.Status.Phase = jr2v1alpha1.FunctionSucceeded
		f.Status.Message = ""
		return ctrl.Result{}, nil
	case corev1.PodFailed:
		f.Status.Phase = jr2v1alpha1.FunctionFailed
		msg := pod.Status.Message
		if pod.Status.Reason != "" {
			msg = pod.Status.Reason + ": " + msg
		}
		f.Status.Message = ws.Bound(msg)
		return ctrl.Result{}, nil
	}

	var again time.Duration
	if pod.Spec.NodeName != "" {
		stopped, err := r.onNode(ctx, f, pod)
		if err != nil || stopped {
			return ctrl.Result{}, err
		}
		if (f.Spec.Kind == jr2v1alpha1.FunctionScript && f.Status.Accepted == "") || (f.Spec.Kind == jr2v1alpha1.FunctionQuery && len(f.Status.Levels) == 0) {
			// The operator watches no node. The Orchestrator takes a ready pod by these Levels, and dials a query pod by
			// them, so they follow the Proofs of the node. A take that is not accepted waits for a node whose Proofs are
			// not known now, such as while `jr2 cluster prove` writes them again.
			again = UnprovenRecheck
		}
	}
	if pod.Status.Phase == corev1.PodRunning {
		f.Status.Phase = jr2v1alpha1.FunctionRunning
		f.Status.Message = ""
		return ctrl.Result{RequeueAfter: again}, nil
	}
	if a := addUnprovenWords(ctx, r.APIReader, pod, f.Status.Pod); a > 0 {
		again = a
	}
	fnPending(f, "the %s pod %s is %s%s", f.Spec.Kind, name, pod.Status.Phase, schedulingWords(f.Status.Pod))
	return ctrl.Result{RequeueAfter: again}, nil
}

// onNode writes the Levels of the pod's node into the status, until the operator accepts the take of a Workspace, or for a
// query pod until the node has the Proof. It accepts the take when the pod has the selection of that Workspace and its
// node each Level that the Sandbox of that Workspace needs: it gives a pod from the pool the two opt-outs of a voluntary
// disruption (ADR-0060), and writes the UID of the Workspace object into the status. The Orchestrator sends nothing to
// the pod before that. When not, the pod is deleted and the object refused: a Workspace with Docker access never has a
// Script on a kernel that it does not permit (ADR-0052).
func (r *FunctionReconciler) onNode(ctx context.Context, f *jr2v1alpha1.Function, pod *corev1.Pod) (stopped bool, err error) {
	if f.Spec.Take != nil && f.Status.Accepted == f.Spec.Take.Workspace.UID {
		return false, nil
	}
	if f.Spec.Kind == jr2v1alpha1.FunctionQuery && len(f.Status.Levels) > 0 {
		// The Orchestrator can have dialed the pod, and dials it again when a connection ends. As for an accepted take, the
		// Proofs that the node loses later do not count.
		return false, nil
	}
	// The operator's one right on nodes is `list`.
	var nodes corev1.NodeList
	if err := r.APIReader.List(ctx, &nodes, client.MatchingFields{"metadata.name": pod.Spec.NodeName}); err != nil {
		return false, fmt.Errorf("reading the Proofs of the node %s: %w", pod.Spec.NodeName, err)
	}
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: pod.Spec.NodeName}}
	if len(nodes.Items) == 1 {
		node = &nodes.Items[0]
	}
	f.Status.Levels = ws.Levels(node, ws.ProofClass(pod))
	if f.Spec.Take == nil {
		return false, nil
	}
	_, facts, why, err := r.workspaceFacts(ctx, f)
	if err != nil {
		return false, err
	}
	if why == "" {
		rec, err := clusterRecord(ctx, r.APIReader)
		if err != nil {
			return false, err
		}
		why = ws.ServesWorkspace(rec, pod, node, facts)
	}
	if why != "" && f.Spec.Selection == nil && len(f.Status.Levels) == 0 {
		// The operator made this pod for the Workspace on a proven node, whose Proofs are not known now. A pod from the pool
		// does not wait: the Orchestrator asks for another one.
		return false, nil
	}
	if why != "" {
		logf.FromContext(ctx).Info("deleting a script pod that cannot serve the Workspace that took it", "pod", pod.Name, "why", why)
		return true, r.stop(ctx, f, pod, why)
	}
	if !protected(pod) {
		patch, err := json.Marshal(map[string]any{"metadata": map[string]any{"uid": pod.UID, "annotations": ws.NoDisrupt}})
		if err != nil {
			return false, err
		}
		// The patch goes to a copy: the pod can be the cache's own.
		if err := r.Patch(ctx, pod.DeepCopy(), client.RawPatch(types.MergePatchType, patch)); err != nil {
			return false, client.IgnoreNotFound(err)
		}
	}
	f.Status.Accepted = f.Spec.Take.Workspace.UID
	return false, nil
}

// protected says whether the pod has each opt-out of a voluntary disruption.
func protected(pod *corev1.Pod) bool {
	for k, v := range ws.NoDisrupt {
		if pod.Annotations[k] != v {
			return false
		}
	}
	return true
}
