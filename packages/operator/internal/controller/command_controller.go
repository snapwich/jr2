/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"context"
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

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
	ws "github.com/snapwich/jr2/packages/operator/internal/workspace"
)

// MaxCommandPods bounds the Command pods of one pair that live at one time, those of commands and of pinned Scripts
// together (ADR-0001). The Orchestrator runs Machine code, and each Command object would be a pod with the Workspace's
// Size: past the bound a Command object waits. It is the one bound on them: the Effector has none.
const MaxCommandPods = 8

// CommandReconciler makes one Command pod, one time, from each Command object (ADR-0001,
// ADR-0068), and writes the pod's state into the object's status (ADR-0063).
type CommandReconciler struct {
	client.Client
	// APIReader reads past the cache: the converged ConfigMaps, the cluster's record, the nodes, the
	// Workspace object, and a
	// recorded pod that the cache does not show, before the operator judges it gone.
	APIReader client.Reader
	Scheme    *runtime.Scheme
	// Keys reads what the Custodian pod publishes. A seam: the tests give their own.
	Keys ws.KeyReader
	// Now is the clock. Nil: time.Now.
	Now func() time.Time

	converged convergedCache
}

// +kubebuilder:rbac:groups=jr2.dev,resources=commands,verbs=get;list;watch;update
// +kubebuilder:rbac:groups=jr2.dev,resources=commands/status,verbs=get;patch
// +kubebuilder:rbac:groups=jr2.dev,resources=commands/finalizers,verbs=update
// +kubebuilder:rbac:groups=jr2.dev,resources=workspaces,verbs=get;list;watch
// +kubebuilder:rbac:groups="",resources=pods,verbs=get;list;watch;create
// +kubebuilder:rbac:groups="",resources=services,verbs=get;list;watch
// +kubebuilder:rbac:groups="",resources=configmaps,verbs=get
// +kubebuilder:rbac:groups=node.k8s.io,resources=runtimeclasses,verbs=get
// +kubebuilder:rbac:groups="",resources=nodes,verbs=list

func (r *CommandReconciler) now() metav1.Time {
	if r.Now != nil {
		return metav1.NewTime(r.Now())
	}
	return metav1.Now()
}

// SetupWithManager sets up the controller with the Manager. A Command pod wakes its Command object
// by its controller owner; the pod cache holds it, because it carries the pair's label.
func (r *CommandReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&jr2v1alpha1.Command{}).
		Owns(&corev1.Pod{}).
		Named("command").
		// A key read waits on a pod's answer, so one slow Custodian must not hold the others.
		WithOptions(controller.Options{MaxConcurrentReconciles: 8}).
		Complete(r)
}

func cmdRefuse(c *jr2v1alpha1.Command, format string, args ...any) {
	c.Status.Phase = jr2v1alpha1.CommandRefused
	c.Status.Message = ws.Bound(fmt.Sprintf(format, args...))
}

func cmdPending(c *jr2v1alpha1.Command, format string, args ...any) {
	c.Status.Phase = jr2v1alpha1.CommandPending
	c.Status.Message = ws.Bound(fmt.Sprintf(format, args...))
}

// done is true for a last phase: the operator writes no other phase after it, and makes nothing.
func done(p jr2v1alpha1.CommandPhase) bool {
	switch p {
	case jr2v1alpha1.CommandSucceeded, jr2v1alpha1.CommandFailed, jr2v1alpha1.CommandLost, jr2v1alpha1.CommandRefused:
		return true
	}
	return false
}

// Reconcile is one pass over one Command object.
func (r *CommandReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var cmd jr2v1alpha1.Command
	if err := r.Get(ctx, req.NamespacedName, &cmd); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	// A deleted Command object takes its pod by the garbage collector: the pod's controller owner
	// is the object (ADR-0068).
	if !cmd.DeletionTimestamp.IsZero() || done(cmd.Status.Phase) {
		return ctrl.Result{}, nil
	}
	before := cmd.Status.DeepCopy()
	save := func() error {
		cmd.Status.ObservedGeneration = cmd.Generation
		return r.writeStatus(ctx, &cmd, &before)
	}
	res, err := r.compose(ctx, &cmd, save)
	if serr := save(); serr != nil {
		return ctrl.Result{}, client.IgnoreNotFound(serr)
	}
	return res, err
}

// writeStatus writes what changed in the status since *before, with a JSON merge patch of the
// status alone, as the Workspace reconciler does.
func (r *CommandReconciler) writeStatus(ctx context.Context, cmd *jr2v1alpha1.Command, before **jr2v1alpha1.CommandStatus) error {
	if equality.Semantic.DeepEqual(*before, &cmd.Status) {
		return nil
	}
	data, err := client.MergeFrom(&jr2v1alpha1.Command{Status: **before}).Data(&jr2v1alpha1.Command{Status: cmd.Status})
	if err != nil {
		return err
	}
	want := cmd.Status.DeepCopy()
	if err := r.Status().Patch(ctx, cmd, client.RawPatch(types.MergePatchType, data)); err != nil {
		cmd.Status = *want
		return err
	}
	*before = cmd.Status.DeepCopy()
	return nil
}

// compose makes the pod one time and judges it. The pod is made one time as each pod of a pair
// is (ADR-0021): the intent, the pod's name with no UID, lands in the status before the create,
// and a later pass that finds the intent and no pod judges the command Lost.
func (r *CommandReconciler) compose(ctx context.Context, cmd *jr2v1alpha1.Command, save func() error) (ctrl.Result, error) {
	name := ws.CommandPodName(string(cmd.UID))
	pod, err := getPod(ctx, r.Client, r.APIReader, cmd.Namespace, name)
	if err != nil {
		return ctrl.Result{}, err
	}
	st := cmd.Status.Pod
	if st != nil && st.Name != name {
		// The status names a pod that is not this object's: another writer wrote it.
		cmdRefuse(cmd, "status.pod %q is not the pod of this Command object", st.Name)
		return ctrl.Result{}, nil
	}
	if st == nil || st.UID == "" {
		if pod != nil {
			if !metav1.IsControlledBy(pod, cmd) {
				cmdRefuse(cmd, "a pod %s is there and not owned by this Command object", name)
				return ctrl.Result{}, nil
			}
			// The operator made it, and the status write after the create did not land.
			cmd.Status.Pod = ws.CopyPod(pod)
			cmdPending(cmd, "the Command pod %s is made", name)
			return ctrl.Result{Requeue: true}, nil
		}
		if st != nil {
			lost := ws.Judge(ws.RoleCommand, name, "", nil, nil, r.now())
			lost.Message = "the command pod " + name + " is not there after its create: it is gone, or its create had no answer"
			r.lose(cmd, lost)
			return ctrl.Result{}, nil
		}
		return r.make(ctx, cmd, name, save)
	}
	return ctrl.Result{RequeueAfter: r.judge(ctx, cmd, name, pod)}, nil
}

func (r *CommandReconciler) lose(cmd *jr2v1alpha1.Command, lost *jr2v1alpha1.LostState) {
	cmd.Status.Phase = jr2v1alpha1.CommandLost
	cmd.Status.Lost = lost
	cmd.Status.Message = ws.Bound(lost.Message)
}

// judge copies the recorded pod's state into the status, and its phase. It gives the time to the next
// pass, 0 when only a change of the pod needs one.
func (r *CommandReconciler) judge(ctx context.Context, cmd *jr2v1alpha1.Command, name string, pod *corev1.Pod) time.Duration {
	st := cmd.Status.Pod
	if pod != nil && string(pod.UID) == st.UID && pod.DeletionTimestamp == nil {
		cmd.Status.Pod = ws.CopyPod(pod)
		switch pod.Status.Phase {
		case corev1.PodSucceeded:
			cmd.Status.Phase = jr2v1alpha1.CommandSucceeded
			cmd.Status.Message = ""
			return 0
		case corev1.PodFailed:
			cmd.Status.Phase = jr2v1alpha1.CommandFailed
			msg := pod.Status.Message
			if pod.Status.Reason != "" {
				msg = pod.Status.Reason + ": " + msg
			}
			cmd.Status.Message = ws.Bound(msg)
			return 0
		case corev1.PodRunning:
			cmd.Status.Phase = jr2v1alpha1.CommandRunning
			cmd.Status.Message = ""
			return 0
		}
		again := addUnprovenWords(ctx, r.APIReader, pod, cmd.Status.Pod)
		cmdPending(cmd, "the Command pod %s is %s%s", name, pod.Status.Phase, schedulingWords(cmd.Status.Pod))
		return again
	}
	if lost := ws.Judge(ws.RoleCommand, name, st.UID, pod, st, r.now()); lost != nil {
		r.lose(cmd, lost)
	}
	return 0
}

// valueRefusal gives the reason to refuse a Command object's value, or "" when the value is
// not a value of its Workspace. The value names the pod to the Effector, so a Command pod that
// gave the Sandbox's value could answer in the Sandbox's place: the Workspace object's value, and
// each value that is derived from it for a listener of the Custodian (ws.GuestValues), because a
// Command pod's guest agent gives its own value to the Effector (ADR-0068, ADR-0084).
func valueRefusal(cmd *jr2v1alpha1.Command, obj *jr2v1alpha1.Workspace) string {
	if cmd.Spec.Value == obj.Spec.Value {
		return fmt.Sprintf("the value is the value of the Workspace object %s", obj.Name)
	}
	if harness, effector := ws.GuestValues(obj.Spec.Value); cmd.Spec.Value == harness || cmd.Spec.Value == effector {
		return fmt.Sprintf("the value is a value of the Custodian of the Workspace object %s", obj.Name)
	}
	return ""
}

// make checks the Command object against its Workspace object and the converged ConfigMap, and
// makes its pod. Each field of the object is the Orchestrator's, so each is checked here; what the
// pod runs with comes from the converged ConfigMap and from the Custodian pod alone.
func (r *CommandReconciler) make(ctx context.Context, cmd *jr2v1alpha1.Command, name string, save func() error) (ctrl.Result, error) {
	var obj jr2v1alpha1.Workspace
	if err := r.APIReader.Get(ctx, types.NamespacedName{Namespace: cmd.Namespace, Name: cmd.Spec.Workspace}, &obj); err != nil {
		if apierrors.IsNotFound(err) {
			cmdRefuse(cmd, "the Workspace object %q is not in the namespace %s", cmd.Spec.Workspace, cmd.Namespace)
			return ctrl.Result{}, nil
		}
		return ctrl.Result{}, err
	}
	if !obj.DeletionTimestamp.IsZero() {
		cmdRefuse(cmd, "the Workspace object %s is being deleted", obj.Name)
		return ctrl.Result{}, nil
	}
	if obj.Status.Phase != jr2v1alpha1.PhaseReady {
		cmdRefuse(cmd, "the Workspace object %s is not Ready: its phase is %q", obj.Name, obj.Status.Phase)
		return ctrl.Result{}, nil
	}
	pair := ws.PairID(string(obj.UID))
	if obj.Status.Pair != pair {
		cmdRefuse(cmd, "the Workspace object %s holds a pair id that is not its own", obj.Name)
		return ctrl.Result{}, nil
	}
	if msg := valueRefusal(cmd, &obj); msg != "" {
		cmdRefuse(cmd, "%s", msg)
		return ctrl.Result{}, nil
	}

	// Tie the Command object to its Workspace object before its pod is made, so that a release
	// of the Workspace takes the Command and its pod (ADR-0068).
	if !metav1.IsControlledBy(cmd, &obj) {
		if ref := metav1.GetControllerOf(cmd); ref != nil {
			cmdRefuse(cmd, "the Command object has the controller %s %s, not its Workspace object", ref.Kind, ref.Name)
			return ctrl.Result{}, nil
		}
		if err := controllerutil.SetControllerReference(&obj, cmd, r.Scheme); err != nil {
			return ctrl.Result{}, err
		}
		status := cmd.Status.DeepCopy()
		if err := r.Update(ctx, cmd); err != nil {
			return ctrl.Result{}, client.IgnoreNotFound(err)
		}
		cmd.Status = *status
		return ctrl.Result{Requeue: true}, nil
	}

	conv, err := r.converged.get(ctx, r.APIReader, obj.Namespace, obj.Spec.Assembly)
	if err != nil {
		cmdPending(cmd, "%v", err)
		return ctrl.Result{RequeueAfter: 10 * time.Second}, nil
	}
	facts, ok := conv.Workspaces[obj.Spec.Workspace]
	if !ok {
		cmdRefuse(cmd, "the Assembly %s has no Workspace %q", obj.Spec.Assembly, obj.Spec.Workspace)
		return ctrl.Result{}, nil
	}
	cf, ok := facts.Commands[cmd.Spec.Command]
	if !ok {
		cmdRefuse(cmd, "the Workspace %q of the Assembly %s has no command %s", obj.Spec.Workspace, obj.Spec.Assembly, cmd.Spec.Command)
		return ctrl.Result{}, nil
	}
	in := ws.Input{WS: &obj, Pair: pair, C: conv, F: &facts}

	// The bound of live Command pods of the pair.
	var pods corev1.PodList
	if err := r.List(ctx, &pods, client.InNamespace(cmd.Namespace), client.MatchingLabels{ws.LabelPair: pair, ws.LabelRole: ws.RoleCommand}); err != nil {
		return ctrl.Result{}, err
	}
	live := 0
	for i := range pods.Items {
		if p := &pods.Items[i]; p.Status.Phase != corev1.PodSucceeded && p.Status.Phase != corev1.PodFailed {
			live++
		}
	}
	if live >= MaxCommandPods {
		cmdPending(cmd, "the Workspace %s has %d Command pods, the most that live at one time", obj.Name, live)
		return ctrl.Result{RequeueAfter: 5 * time.Second}, nil
	}

	// The keys are read after the bound, so a Command object that waits costs no read.
	keys, res, err := r.custodianKeys(ctx, cmd, &obj, pair)
	if keys == nil || err != nil {
		return res, err
	}

	if res, stop, err := r.nodes(ctx, cmd, &obj, &in); stop || err != nil {
		return res, err
	}
	want, err := ws.CommandPod(in, cmd, &cf, *keys)
	if err != nil {
		cmdRefuse(cmd, "%v", err)
		return ctrl.Result{}, nil
	}
	if err := controllerutil.SetControllerReference(cmd, want, r.Scheme); err != nil {
		return ctrl.Result{}, err
	}
	cmd.Status.Pod = &jr2v1alpha1.PodState{Name: name}
	cmdPending(cmd, "making the Command pod %s", name)
	if err := save(); err != nil {
		return ctrl.Result{}, err
	}
	if err := r.Create(ctx, want); err != nil {
		if !notMade(err) {
			return ctrl.Result{}, err
		}
		cmd.Status.Pod = nil
		if apierrors.IsForbidden(err) || apierrors.IsInvalid(err) {
			// A quota's refusal is a wait with the API server's words (ADR-0064).
			cmdPending(cmd, "the API server refuses the Command pod: %s", ws.Bound(err.Error()))
			return ctrl.Result{RequeueAfter: 15 * time.Second}, nil
		}
		return ctrl.Result{}, err
	}
	cmd.Status.Pod = ws.CopyPod(want)
	cmdPending(cmd, "the Command pod %s is made", name)
	return ctrl.Result{Requeue: true}, nil
}

// nodes sets in.Nodes: the RuntimeClass of the Workspace's live Sandbox pod, and the nodes that have
// the Proofs for it (ADR-0068, ADR-0089). It reads the class from the pod that the status records, so
// a record that names another class first after the Sandbox started does not part the two. stop: the
// object is refused, or waits.
func (r *CommandReconciler) nodes(ctx context.Context, cmd *jr2v1alpha1.Command, obj *jr2v1alpha1.Workspace, in *ws.Input) (res ctrl.Result, stop bool, err error) {
	sb, err := getPod(ctx, r.Client, r.APIReader, obj.Namespace, obj.Name)
	if err != nil {
		return ctrl.Result{}, true, err
	}
	if st := obj.Status.Sandbox; sb == nil || st == nil || podUID(st) == "" || podUID(st) != string(sb.UID) || sb.DeletionTimestamp != nil {
		cmdRefuse(cmd, "the Sandbox's pod of the Workspace object %s is not the recorded pod", obj.Name)
		return ctrl.Result{}, true, nil
	}
	on, why, err := sandboxNodes(ctx, r.APIReader, in.F, obj.Spec.Repos, ws.PodRuntimeClass(sb))
	if err != nil {
		cmdPending(cmd, "%v", err)
		return ctrl.Result{RequeueAfter: 10 * time.Second}, true, nil
	}
	if why != "" {
		cmdRefuse(cmd, "%s", why)
		return ctrl.Result{}, true, nil
	}
	in.Nodes = on
	return ctrl.Result{}, false, nil
}

// custodianKeys reads the Custodian's address from its Service, and the Effector's key and the
// Sandbox's CA from the Custodian pod itself, which the Workspace object controls and whose UID
// its status records. It never takes them from the status alone: the guest agent pins the key
// that the pod holds (ADR-0058). A status that holds other keys is refused. nil keys: the result
// says what to do.
func (r *CommandReconciler) custodianKeys(ctx context.Context, cmd *jr2v1alpha1.Command, obj *jr2v1alpha1.Workspace, pair string) (*ws.SandboxKeys, ctrl.Result, error) {
	cs := obj.Status.Custodian
	if cs == nil || cs.Pod == nil || cs.Pod.UID == "" || cs.Keys == nil {
		cmdRefuse(cmd, "the Workspace object %s records no Custodian", obj.Name)
		return nil, ctrl.Result{}, nil
	}
	cust, err := getPod(ctx, r.Client, r.APIReader, obj.Namespace, ws.CustodianPodName(pair))
	if err != nil {
		return nil, ctrl.Result{}, err
	}
	if cust == nil || !metav1.IsControlledBy(cust, obj) || string(cust.UID) != cs.Pod.UID || cust.DeletionTimestamp != nil {
		cmdRefuse(cmd, "the Custodian pod of the Workspace object %s is not the recorded pod", obj.Name)
		return nil, ctrl.Result{}, nil
	}
	if !ws.PodReady(cust) {
		cmdPending(cmd, "waiting for the Custodian pod %s to be Ready", cust.Name)
		return nil, ctrl.Result{RequeueAfter: 2 * time.Second}, nil
	}
	var svc corev1.Service
	key := types.NamespacedName{Namespace: obj.Namespace, Name: ws.ServiceName(pair)}
	if err := r.Get(ctx, key, &svc); apierrors.IsNotFound(err) {
		err = r.APIReader.Get(ctx, key, &svc)
		if apierrors.IsNotFound(err) {
			cmdRefuse(cmd, "the Custodian's Service of the Workspace object %s is gone", obj.Name)
			return nil, ctrl.Result{}, nil
		}
		if err != nil {
			return nil, ctrl.Result{}, err
		}
	} else if err != nil {
		return nil, ctrl.Result{}, err
	}
	if !metav1.IsControlledBy(&svc, obj) || svc.Spec.ClusterIP == "" || svc.Spec.ClusterIP == corev1.ClusterIPNone {
		cmdRefuse(cmd, "the Custodian's Service %s is not the Workspace object's, or has no address", svc.Name)
		return nil, ctrl.Result{}, nil
	}
	readCtx, cancel := context.WithTimeout(ctx, keyReadBudget)
	got, err := r.Keys.Read(readCtx, cust.Status.PodIP)
	cancel()
	if err == nil {
		err = ws.CheckPublished(got)
	}
	if err != nil {
		cmdPending(cmd, "reading the public keys of the Custodian pod %s: %v", cust.Name, err)
		return nil, ctrl.Result{RequeueAfter: 2 * time.Second}, nil
	}
	if cs.Keys.Effector != got.Effector || cs.Keys.Harness != got.Harness || cs.CA != got.CA {
		cmdRefuse(cmd, "the status of the Workspace object %s holds keys that its Custodian pod does not publish", obj.Name)
		return nil, ctrl.Result{}, nil
	}
	return &ws.SandboxKeys{Address: svc.Spec.ClusterIP, Harness: got.Harness, Effector: got.Effector, CA: got.CA}, ctrl.Result{}, nil
}
