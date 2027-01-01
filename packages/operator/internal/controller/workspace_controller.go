/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/selection"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/cache"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	logf "sigs.k8s.io/controller-runtime/pkg/log"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
	"github.com/snapwich/jr2/packages/operator/internal/instancecache"
	ws "github.com/snapwich/jr2/packages/operator/internal/workspace"
)

// keyReadBudget bounds the read of the three answers of one Custodian pod.
const keyReadBudget = 5 * time.Second

// EvictedEventWait bounds how long the operator waits for the kubelet's Evicted Event of a pod of
// the pair that ended with no reason of its own, from the time that its last container ended
// (ADR-0021). The kubelet writes the Event before it kills the pod, but the write goes through its
// event broadcaster, so the Event can come after the pod's phase (on the `@kind` tier it came 2 s
// before the pod ended). It must be shorter than the Orchestrator's hold of a Turn's fault for the
// verdict (LOSS_VERDICT_MS, 20 s, in packages/orchestrator/src/turns/actor.ts), less the 2 s between two
// reads: else the fault of a Turn goes on before the verdict, and the body does not get
// `workspace.lost`.
const EvictedEventWait = 10 * time.Second

// SandboxStartBound bounds how long the kubelet has to get the sandbox of the Sandbox's pod from the
// container runtime, from the schedule of the pod. After it, the operator replaces the Sandbox, one
// time for each Workspace object (ADR-0021).
//
// It is longer than a slow start that is good (ADR-0085): the kubelet's first try can end at the 30 s
// of Kata's dial, its second try starts about 45 s after the schedule, and the slowest guest that was
// measured answered after 14 s: 59 s. It leaves the new pod the other half of the Orchestrator's
// provision, 120 s from the same schedule (readyTimeoutMs in
// packages/orchestrator/src/cluster/workspace-kube.ts).
const SandboxStartBound = 60 * time.Second

// Finalizer holds the delete of a Workspace object until its pods are gone, because a retry can
// take the name of a pod that is still going away (ADR-0021).
const Finalizer = "jr2.dev/pair"

// WorkspaceReconciler composes a Sandbox and its Custodian from a Workspace object, in the three
// steps of ADR-0001, and writes what the Orchestrator needs into its status (ADR-0063). It makes
// each pod of a pair one time, but for a Sandbox whose pod never started (ADR-0021).
type WorkspaceReconciler struct {
	client.Client
	// APIReader reads past the cache: the converged ConfigMaps, the cluster's record and the nodes,
	// which the cache does not hold, and a recorded object that the cache does not show, before the operator judges it gone.
	APIReader client.Reader
	Scheme    *runtime.Scheme
	// Keys reads what the Custodian pod publishes. A seam: the tests give their own.
	Keys ws.KeyReader
	// Operator is the operator's own pods, which the Custodian's policy admits to the key ports.
	Operator ws.Peer
	// Now is the clock. Nil: time.Now.
	Now func() time.Time
	// CapabilityKey reads the operator's signing key of the cache's capabilities: the Secret
	// `jr2-capability-key` that the operator's Deployment mounts (ADR-0051). It is read at each
	// pair that has a Repo, so a Secret that `jr2 up` writes after the start is used. Nil: none.
	CapabilityKey func() (ed25519.PrivateKey, error)

	converged convergedCache
}

// +kubebuilder:rbac:groups=jr2.dev,resources=workspaces,verbs=get;list;watch;update;delete
// +kubebuilder:rbac:groups=jr2.dev,resources=workspaces/status,verbs=get;patch
// +kubebuilder:rbac:groups=jr2.dev,resources=workspaces/finalizers,verbs=update
// +kubebuilder:rbac:groups=agents.x-k8s.io,resources=sandboxes,verbs=get;list;watch;create;patch;delete
// +kubebuilder:rbac:groups="",resources=pods,verbs=get;list;watch;create;delete
// +kubebuilder:rbac:groups="",resources=services,verbs=get;list;watch;create
// The kubelet's Evicted Event of a pod of a pair, read past the cache by the pod's UID (ADR-0021).
// +kubebuilder:rbac:groups="",resources=events,verbs=list
// The ConfigMaps are read by name past the cache, so the operator needs no list and no watch of
// each ConfigMap of the cluster: the converged ConfigMaps, and the pair's own config of `proxy`.
// +kubebuilder:rbac:groups="",resources=configmaps,verbs=get;create
// +kubebuilder:rbac:groups=networking.k8s.io,resources=networkpolicies,verbs=get;list;watch;create
// The RuntimeClass of a Sandbox is read by name past the cache (ADR-0089).
// +kubebuilder:rbac:groups=node.k8s.io,resources=runtimeclasses,verbs=get
// The nodes are listed past the cache, for their Proofs (ADR-0089). A label selector of the pod cannot
// say "this node's kernel is still the one of its Proof", so the operator compares each Proof with its
// node, and the pod names the nodes to stay off. It is the operator's one right on nodes: it has no
// watch, and no write.
// +kubebuilder:rbac:groups="",resources=nodes,verbs=list

func (r *WorkspaceReconciler) now() metav1.Time {
	if r.Now != nil {
		return metav1.NewTime(r.Now())
	}
	return metav1.Now()
}

// PairSelector selects each object that the operator made for a pair: the cache of Services,
// NetworkPolicies and Sandbox CRs holds only these (ADR-0001, "The operator caches
// only jr2's pods"). The objects of a Trial of the Fence have the label keys of a pair, and a mark that
// keeps them out (ADR-0084).
func PairSelector() labels.Selector {
	sel := labels.NewSelector()
	for key, op := range map[string]selection.Operator{ws.LabelPair: selection.Exists, ws.LabelTrial: selection.DoesNotExist} {
		req, err := labels.NewRequirement(key, op, nil)
		if err != nil {
			panic(err)
		}
		sel = sel.Add(*req)
	}
	return sel
}

// PodSelector selects each pod that the operator watches: those of a pair, and the pod of each function, which is of no
// pair (ADR-0090). The pods of a Trial have the label keys of these pods, and a mark that keeps them out (ADR-0084).
func PodSelector() labels.Selector {
	role, err := labels.NewRequirement(ws.LabelRole, selection.In,
		[]string{ws.RoleSandbox, ws.RoleCustodian, ws.RoleCommand, ws.RoleScript, ws.RoleQuery})
	if err != nil {
		panic(err)
	}
	trial, err := labels.NewRequirement(ws.LabelTrial, selection.DoesNotExist, nil)
	if err != nil {
		panic(err)
	}
	return labels.NewSelector().Add(*role, *trial)
}

// SandboxObject is an empty Sandbox CR of agent-sandbox, as an unstructured object.
func SandboxObject() *unstructured.Unstructured {
	u := &unstructured.Unstructured{}
	u.SetGroupVersionKind(ws.SandboxGVK)
	return u
}

// CacheOptions are the manager's cache options for the reconcilers. sandbox is whether the
// cluster serves agent-sandbox's Sandbox kind (SandboxServed): a cache option for a kind that the
// cluster does not serve stops the manager before it starts.
func CacheOptions(sandbox bool) cache.Options {
	sel := cache.ByObject{Label: PairSelector()}
	by := map[client.Object]cache.ByObject{
		&corev1.Pod{}:                 {Label: PodSelector()},
		&corev1.Service{}:             sel,
		&networkingv1.NetworkPolicy{}: sel,
	}
	if sandbox {
		by[SandboxObject()] = sel
	}
	return cache.Options{ByObject: by}
}

// SetupWithManager sets up the controller with the Manager.
func (r *WorkspaceReconciler) SetupWithManager(mgr ctrl.Manager) error {
	// A pod of a pair wakes its Workspace object: the Custodian pod by its controller, the
	// Sandbox's pod by its name, which is the object's name (ADR-0001).
	podToWorkspace := handler.EnqueueRequestsFromMapFunc(func(_ context.Context, o client.Object) []reconcile.Request {
		switch o.GetLabels()[ws.LabelRole] {
		case ws.RoleSandbox:
			return []reconcile.Request{{NamespacedName: types.NamespacedName{Namespace: o.GetNamespace(), Name: o.GetName()}}}
		case ws.RoleCustodian:
			if ref := metav1.GetControllerOf(o); ref != nil && ref.Kind == "Workspace" {
				return []reconcile.Request{{NamespacedName: types.NamespacedName{Namespace: o.GetNamespace(), Name: ref.Name}}}
			}
		}
		return nil
	})
	return ctrl.NewControllerManagedBy(mgr).
		For(&jr2v1alpha1.Workspace{}).
		Owns(&corev1.Service{}).
		Owns(&networkingv1.NetworkPolicy{}).
		Owns(SandboxObject()).
		Watches(&corev1.Pod{}, podToWorkspace).
		Named("workspace").
		// A key read waits on a pod's answer, so one slow Custodian must not hold the others.
		WithOptions(controller.Options{MaxConcurrentReconciles: 8}).
		Complete(r)
}

// Reconcile is one pass over one Workspace object.
func (r *WorkspaceReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var obj jr2v1alpha1.Workspace
	if err := r.Get(ctx, req.NamespacedName, &obj); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !obj.DeletionTimestamp.IsZero() {
		return r.teardown(ctx, &obj)
	}
	if !controllerutil.ContainsFinalizer(&obj, Finalizer) {
		controllerutil.AddFinalizer(&obj, Finalizer)
		if err := r.Update(ctx, &obj); err != nil {
			return ctrl.Result{}, client.IgnoreNotFound(err)
		}
	}
	before := obj.Status.DeepCopy()
	save := func() error {
		obj.Status.ObservedGeneration = obj.Generation
		return r.writeStatus(ctx, &obj, &before)
	}
	res, err := r.compose(ctx, &obj, save)
	if errors.Is(err, errStaleRead) {
		// The pass read an object older than its live status: it writes nothing from that read,
		// and the next pass reads again.
		return ctrl.Result{RequeueAfter: time.Second}, nil
	}
	if serr := save(); serr != nil {
		return ctrl.Result{}, client.IgnoreNotFound(serr)
	}
	if err != nil {
		return ctrl.Result{}, err
	}
	// The backstop of the Lease: an object whose Sandbox CR is gone, or was never made, and whose
	// time has passed is deleted, and the garbage collector deletes what it owns (ADR-0001).
	left := obj.Spec.ShutdownTime.Sub(r.now().Time)
	if left <= 0 {
		gone := true
		if obj.Status.Sandbox != nil && obj.Status.Sandbox.UID != "" {
			cr, err := r.getSandbox(ctx, &obj)
			if err != nil {
				return ctrl.Result{}, err
			}
			gone = cr == nil || string(cr.GetUID()) != obj.Status.Sandbox.UID
		}
		if gone {
			logf.FromContext(ctx).Info("deleting a Workspace object whose time has passed and whose Sandbox CR is gone")
			if err := r.Delete(ctx, &obj); err != nil {
				return ctrl.Result{}, client.IgnoreNotFound(err)
			}
			return ctrl.Result{}, nil
		}
		// agent-sandbox deletes the CR at its time; its delete wakes this object again.
		return res, nil
	}
	if left > 0 && (res.RequeueAfter == 0 || left < res.RequeueAfter) {
		res.RequeueAfter = left + time.Second
	}
	return res, nil
}

// writeStatus writes what changed in obj's status since *before, with a JSON merge patch of the
// status alone. A merge patch has no optimistic lock, so a renewal of the Lease (a write of the
// spec) between the read and this write does not drop the record of a pod that the pass made
// (ADR-0021). Only the operator writes the status. *before becomes the status that was written.
func (r *WorkspaceReconciler) writeStatus(ctx context.Context, obj *jr2v1alpha1.Workspace, before **jr2v1alpha1.WorkspaceStatus) error {
	if equality.Semantic.DeepEqual(*before, &obj.Status) {
		return nil
	}
	data, err := client.MergeFrom(&jr2v1alpha1.Workspace{Status: **before}).Data(&jr2v1alpha1.Workspace{Status: obj.Status})
	if err != nil {
		return err
	}
	want := obj.Status.DeepCopy()
	if err := r.Status().Patch(ctx, obj, client.RawPatch(types.MergePatchType, data)); err != nil {
		obj.Status = *want
		return err
	}
	*before = obj.Status.DeepCopy()
	return nil
}

// notMade is true for an answer to a create that says the API server made nothing. Any other
// error (a timeout, a lost connection, an internal error) can follow a create that was made.
func notMade(err error) bool {
	return apierrors.IsForbidden(err) || apierrors.IsInvalid(err) || apierrors.IsAlreadyExists(err) ||
		apierrors.IsBadRequest(err) || apierrors.IsUnauthorized(err) || apierrors.IsNotFound(err) ||
		apierrors.IsConflict(err) || apierrors.IsTooManyRequests(err) || apierrors.IsMethodNotSupported(err)
}

// refuse sets the phase Refused with its reason. The object gets nothing.
func refuse(obj *jr2v1alpha1.Workspace, format string, args ...any) {
	obj.Status.Phase = jr2v1alpha1.PhaseRefused
	obj.Status.Message = ws.Bound(fmt.Sprintf(format, args...))
}

// pending sets the phase Pending with what the pair waits on. After a replacement of the Sandbox, the
// words name the first fault too (ADR-0021).
func pending(obj *jr2v1alpha1.Workspace, format string, args ...any) {
	obj.Status.Phase = jr2v1alpha1.PhasePending
	message := fmt.Sprintf(format, args...)
	if obj.Status.Replaced != nil {
		message += "; " + obj.Status.Replaced.Message
	}
	obj.Status.Message = ws.Bound(message)
}

// lose writes the verdict. Lost is the last phase (ADR-0021).
func lose(obj *jr2v1alpha1.Workspace, lost *jr2v1alpha1.LostState) {
	obj.Status.Phase = jr2v1alpha1.PhaseLost
	obj.Status.Lost = lost
	obj.Status.Message = ws.Bound(lost.Message)
}

// compose runs the three steps of ADR-0001 as far as they can go now, and writes the status into
// obj. The caller writes the status; save writes it now, which the operator does before each
// create of a pod or of the Sandbox CR (ADR-0021).
func (r *WorkspaceReconciler) compose(ctx context.Context, obj *jr2v1alpha1.Workspace, save func() error) (ctrl.Result, error) {
	switch obj.Status.Phase {
	case jr2v1alpha1.PhaseRefused:
		return ctrl.Result{}, nil
	case jr2v1alpha1.PhaseLost:
		// The last phase: the operator writes no other, and makes nothing.
		return ctrl.Result{}, nil
	}

	conv, err := r.convergedFor(ctx, obj.Namespace, obj.Spec.Assembly)
	if err != nil {
		var wait *waitError
		if errors.As(err, &wait) {
			pending(obj, "%s", wait.msg)
			return ctrl.Result{RequeueAfter: 10 * time.Second}, nil
		}
		refuse(obj, "%v", err)
		return ctrl.Result{}, nil
	}
	facts, ok := conv.Workspaces[obj.Spec.Workspace]
	if !ok {
		refuse(obj, "the Assembly %s has no Workspace %q", obj.Spec.Assembly, obj.Spec.Workspace)
		return ctrl.Result{}, nil
	}
	on, res, stop := r.nodes(ctx, obj, &facts)
	if stop {
		return res, nil
	}
	repos, why := runRepos(obj, conv)
	if why != "" {
		refuse(obj, "%s", why)
		return ctrl.Result{}, nil
	}
	pair := ws.PairID(string(obj.UID))
	if obj.Status.Pair == "" {
		// The pair's id is written before any object of the pair, so each object carries it.
		obj.Status.Pair = pair
		pending(obj, "composing the pair")
		return ctrl.Result{Requeue: true}, nil
	}
	if obj.Status.Pair != pair {
		// The status holds an id that is not this object's: the id of another pair, or a writer
		// of the status chose it. The operator makes nothing with it (ADR-0063).
		refuse(obj, "status.pair %q is not the pair id of this Workspace object", obj.Status.Pair)
		return ctrl.Result{}, nil
	}
	in := ws.Input{WS: obj, Pair: obj.Status.Pair, C: conv, F: &facts, Operator: r.Operator, Nodes: on}

	// Step 1: the pair's NetworkPolicies and the Custodian's Service, so that no pod of the pair
	// is on the network before its policy (ADR-0001, ADR-0084).
	var svc corev1.Service
	if err := r.fence(ctx, obj, in, &svc); err != nil {
		return ctrl.Result{}, err
	}
	if obj.Status.Custodian == nil {
		obj.Status.Custodian = &jr2v1alpha1.CustodianState{}
	}
	cs := obj.Status.Custodian
	cs.Service = svc.Name
	cs.Address = svc.Spec.ClusterIP
	if cs.Address == "" || cs.Address == corev1.ClusterIPNone {
		pending(obj, "the Custodian's Service %s has no address yet", svc.Name)
		return ctrl.Result{RequeueAfter: time.Second}, nil
	}

	// Step 2: `proxy`'s config, then the Custodian pod, one time. `proxy` gets the cache's address
	// when the Workspace has a Repo (ADR-0053); the pair's ConfigMap is immutable, so the operator
	// waits for the cache's Service before it writes it. After the ConfigMap is written, no pass
	// reads the cache again: the ConfigMap holds the cache's part, and a short failure of the
	// cache's Service or of the key does not stop a live pair or the copy of its Lease.
	if res, stop, err := r.pairConfig(ctx, obj, in, ws.PairFacts{Address: cs.Address, Repos: repos}); stop || err != nil {
		return res, err
	}
	pod, res, err := r.custodian(ctx, obj, in, ws.PushFolders(&facts, conv.GitCredentials, repos), save)
	if pod == nil || err != nil || obj.Status.Phase == jr2v1alpha1.PhaseLost {
		return res, err
	}

	// Step 3: the Sandbox CR, one time. The keys come from the pod that the operator made, once
	// it is Ready, in the pass that makes the CR (ADR-0058). The CR is never made from keys that
	// the status holds: the status is not the operator's alone to write, and the guest agent pins
	// the key that the CR holds.
	var pub *ws.CustodianPublished
	if obj.Status.Sandbox == nil {
		if obj.Status.Unproven != "" {
			return waitForProofs(obj), nil
		}
		if !ws.PodReady(pod) {
			pending(obj, "waiting for the Custodian pod %s to be Ready%s", pod.Name, schedulingWords(cs.Pod))
			return ctrl.Result{}, nil
		}
		readCtx, cancel := context.WithTimeout(ctx, keyReadBudget)
		got, err := r.Keys.Read(readCtx, pod.Status.PodIP)
		cancel()
		if err == nil {
			err = ws.CheckPublished(got)
		}
		if err != nil {
			pending(obj, "reading the public keys of the Custodian pod %s: %v", pod.Name, err)
			return ctrl.Result{RequeueAfter: 2 * time.Second}, nil
		}
		if cs.Keys != nil && (cs.Keys.Harness != got.Harness || cs.Keys.Effector != got.Effector || cs.CA != got.CA) {
			// A key never changes under a live Workspace (ADR-0058): another writer wrote these.
			refuse(obj, "status.custodian holds keys that the Custodian pod %s does not publish", pod.Name)
			return ctrl.Result{}, nil
		}
		// The status records the keys in the write that lands before the CR that holds them.
		cs.Keys = &jr2v1alpha1.CustodianKeys{Harness: got.Harness, Effector: got.Effector}
		cs.CA = got.CA
		pub = &got
	}
	return r.sandbox(ctx, obj, in, save, pub)
}

// pairConfig writes the pair's ConfigMap of `proxy` when it is not there: first the cache's part of
// pf when the Workspace has a Repo (cacheStep). With stop, compose stops here, as with cacheStep.
// After the ConfigMap is written, it reads neither the cache's Service nor the key again.
func (r *WorkspaceReconciler) pairConfig(ctx context.Context, obj *jr2v1alpha1.Workspace, in ws.Input, pf ws.PairFacts) (ctrl.Result, bool, error) {
	written, err := r.proxyConfigWritten(ctx, obj, in.Pair)
	if err != nil || written {
		return ctrl.Result{}, false, err
	}
	if ws.NeedsCache(in.F, pf.Repos) {
		if res, stop, err := r.cacheStep(ctx, obj, in, &pf); stop || err != nil {
			return res, true, err
		}
	}
	cm, err := ws.ProxyConfig(in, pf)
	if err != nil {
		return ctrl.Result{}, false, err
	}
	return ctrl.Result{}, false, r.ensure(ctx, obj, cm, &corev1.ConfigMap{})
}

// proxyConfigWritten says whether the pair's ConfigMap of `proxy` is there. It reads past the
// cache, as ensure does for a ConfigMap. A ConfigMap of that name that this Workspace object does
// not own is an error, as in ensure.
func (r *WorkspaceReconciler) proxyConfigWritten(ctx context.Context, obj *jr2v1alpha1.Workspace, pair string) (bool, error) {
	var cm corev1.ConfigMap
	name := ws.ProxyConfigName(pair)
	err := r.APIReader.Get(ctx, types.NamespacedName{Namespace: obj.Namespace, Name: name}, &cm)
	if apierrors.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !metav1.IsControlledBy(&cm, obj) {
		return false, fmt.Errorf("ConfigMap %s is there and not owned by this Workspace object", name)
	}
	return true, nil
}

// cacheStep sets the cache's part of the pair's facts with cacheFacts. With stop, compose stops
// here: the Workspace waits (no cache Service yet, or no key) or is refused (its capability is
// larger than the cache reads), and the status says why.
func (r *WorkspaceReconciler) cacheStep(ctx context.Context, obj *jr2v1alpha1.Workspace, in ws.Input, pf *ws.PairFacts) (ctrl.Result, bool, error) {
	why, refused, err := r.cacheFacts(ctx, in, pf)
	switch {
	case err != nil:
		return ctrl.Result{}, true, err
	case refused:
		refuse(obj, "%s", why)
		return ctrl.Result{}, true, nil
	case why != "":
		pending(obj, "%s", why)
		return ctrl.Result{RequeueAfter: 10 * time.Second}, true, nil
	}
	return ctrl.Result{}, false, nil
}

// cacheFacts sets the cache's part of the pair's facts: the address of the Instance's Repo cache
// and the pair's capability there, signed with the key that CapabilityKey reads. The ConfigMap is
// immutable, so a pair with a Repo is never written with no capability (ADR-0051). why is the
// reason to wait: no cache Service yet, or no key (it names the Secret). With refused, why is the
// reason to refuse the Workspace: its capability is larger than the cache and the Custodian read,
// and no wait makes it smaller.
func (r *WorkspaceReconciler) cacheFacts(ctx context.Context, in ws.Input, pf *ws.PairFacts) (why string, refused bool, err error) {
	addr, why, err := r.cacheAddress(ctx, in.WS.Namespace)
	if err != nil || why != "" {
		return why, false, err
	}
	pf.Cache = addr
	var key ed25519.PrivateKey
	var keyErr error
	if r.CapabilityKey != nil {
		key, keyErr = r.CapabilityKey()
	}
	if pf.Capability, err = ws.CacheCapability(in, *pf, key); err != nil {
		if errors.Is(err, instancecache.ErrCapabilityTooLarge) {
			return fmt.Sprintf("the pair's capability at the Repo cache: %v (ADR-0051)", err), true, nil
		}
		if keyErr != nil {
			return fmt.Sprintf("%v: %v", err, keyErr), false, nil
		}
		return err.Error(), false, nil
	}
	return "", false, nil
}

// runRepos are the per-run Repos of the Workspace object, each with its identity. why is the reason
// of a refusal: a url that is not a Repo's url, or that matches no entry of `git.credentials`
// (ADR-0051).
func runRepos(obj *jr2v1alpha1.Workspace, conv *ws.Converged) ([]ws.RepoEntry, string) {
	repos := make([]ws.RepoEntry, 0, len(obj.Spec.Repos))
	for _, rs := range obj.Spec.Repos {
		id, err := ws.RepoIdentity(rs.URL)
		if err != nil {
			return nil, fmt.Sprintf("repo slot %q: %v", rs.Slot, err)
		}
		if !ws.MatchCredential(id, conv.GitCredentials) {
			return nil, fmt.Sprintf("repo slot %q: the url %q matches no entry of git.credentials (ADR-0051)", rs.Slot, rs.URL)
		}
		// repos.json carries the identity that the cache derives, which `proxy` derives again and
		// compares: a url that the cache cannot fetch is refused here, not skipped in `proxy`.
		repo, err := instancecache.ParseRepo(rs.URL)
		if err != nil {
			return nil, fmt.Sprintf("repo slot %q: the Instance's Repo cache cannot fetch the url: %v", rs.Slot, err)
		}
		repos = append(repos, ws.RepoEntry{Slot: rs.Slot, URL: rs.URL, Identity: repo.Identity})
	}
	return repos, ""
}

// nodes finds the nodes and the RuntimeClass of the Sandbox before the operator makes anything, and
// while no Sandbox CR is made: a Sandbox keeps the kernel that it started on. The pass that makes the
// CR reads the record and the nodes again, so the CR never holds an older answer. It writes
// status.unproven, with which no CR is made (ADR-0089). stop: the object is refused, or waits for a read,
// or for the Proofs with no Custodian pod to judge.
func (r *WorkspaceReconciler) nodes(ctx context.Context, obj *jr2v1alpha1.Workspace, facts *ws.WorkspaceFacts) (on *ws.SandboxNodes, res ctrl.Result, stop bool) {
	if obj.Status.Sandbox != nil {
		return nil, ctrl.Result{}, false
	}
	obj.Status.Unproven = ""
	on, why, err := sandboxNodes(ctx, r.APIReader, facts, obj.Spec.Repos, "")
	if err != nil {
		pending(obj, "%v", err)
		return nil, ctrl.Result{RequeueAfter: 10 * time.Second}, true
	}
	if why != "" {
		refuse(obj, "%s", why)
		return nil, ctrl.Result{}, true
	}
	obj.Status.Unproven = ws.Bound(on.Unproven)
	if obj.Status.Unproven != "" && (obj.Status.Custodian == nil || obj.Status.Custodian.Pod == nil) {
		// The wait can be long, so no Custodian pod is made for it.
		return nil, waitForProofs(obj), true
	}
	return on, ctrl.Result{}, false
}

// waitForProofs is the wait of a Workspace whose Sandbox is not made, because no node has the Proofs that
// it needs: the operator selects again at UnprovenRecheck.
func waitForProofs(obj *jr2v1alpha1.Workspace) ctrl.Result {
	pending(obj, "%s", obj.Status.Unproven)
	return ctrl.Result{RequeueAfter: UnprovenRecheck}
}

// fence makes the policies of the pair and the Custodian's Service, step 1 of ADR-0001. The policy
// of the pair's Command pods is made here too, before any Command pod (ADR-0068, ADR-0084).
func (r *WorkspaceReconciler) fence(ctx context.Context, obj *jr2v1alpha1.Workspace, in ws.Input, svc *corev1.Service) error {
	for _, p := range []*networkingv1.NetworkPolicy{ws.SandboxPolicy(in), ws.CommandPolicy(in), ws.CustodianPolicy(in)} {
		if err := r.ensure(ctx, obj, p, &networkingv1.NetworkPolicy{}); err != nil {
			return err
		}
	}
	return r.ensure(ctx, obj, ws.Service(in), svc)
}

// cacheAddress is host:port of the Instance's Repo cache: the cluster IP of the Service
// `jr2-repo-cache` in the Workspace object's namespace, which `jr2 up` makes, and its port 8080
// (ADR-0051). `proxy` resolves each name as an absolute name, with no search list, so the operator
// gives it the address and not a name whose cluster domain it would have to know. why is the
// reason of a wait: no Service, or no address yet.
func (r *WorkspaceReconciler) cacheAddress(ctx context.Context, namespace string) (addr, why string, err error) {
	var svc corev1.Service
	if err := r.APIReader.Get(ctx, types.NamespacedName{Namespace: namespace, Name: ws.CacheService}, &svc); err != nil {
		if apierrors.IsNotFound(err) {
			return "", fmt.Sprintf("the Workspace has a Repo, and the namespace has no Service %s of the Instance's Repo cache (ADR-0051)",
				ws.CacheService), nil
		}
		return "", "", err
	}
	ip := svc.Spec.ClusterIP
	if ip == "" || ip == corev1.ClusterIPNone {
		return "", fmt.Sprintf("the Service %s of the Instance's Repo cache has no cluster IP", ws.CacheService), nil
	}
	return net.JoinHostPort(ip, strconv.Itoa(ws.CachePort)), "", nil
}

// waitError is a converged ConfigMap that is not there yet: a wait, not a refusal.
type waitError struct{ msg string }

func (e *waitError) Error() string { return e.msg }

func (r *WorkspaceReconciler) convergedFor(ctx context.Context, namespace, assembly string) (*ws.Converged, error) {
	return r.converged.get(ctx, r.APIReader, namespace, assembly)
}

// convergedCache keeps the parse of each converged ConfigMap that a reconciler read.
type convergedCache struct {
	mu   sync.Mutex
	byID map[string]*ws.Converged
}

// get reads and parses the converged ConfigMap of an Assembly, past the cache. It keeps each parse
// by the ConfigMap's UID and version, because the ConfigMap is immutable.
func (cc *convergedCache) get(ctx context.Context, reader client.Reader, namespace, assembly string) (*ws.Converged, error) {
	var cm corev1.ConfigMap
	name := ws.ConvergedName(assembly)
	if err := reader.Get(ctx, types.NamespacedName{Namespace: namespace, Name: name}, &cm); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, &waitError{msg: fmt.Sprintf("the converged ConfigMap %s is not in the namespace", name)}
		}
		return nil, &waitError{msg: fmt.Sprintf("reading the converged ConfigMap %s: %v", name, err)}
	}
	key := namespace + "/" + name + "/" + string(cm.UID) + "/" + cm.ResourceVersion
	cc.mu.Lock()
	c, ok := cc.byID[key]
	cc.mu.Unlock()
	if ok {
		return c, nil
	}
	data, ok := cm.Data[ws.ConvergedKey]
	if !ok {
		return nil, fmt.Errorf("the converged ConfigMap %s has no key %s", name, ws.ConvergedKey)
	}
	c, err := ws.ParseConverged(data, assembly)
	if err != nil {
		return nil, fmt.Errorf("the converged ConfigMap %s: %w", name, err)
	}
	cc.mu.Lock()
	if cc.byID == nil || len(cc.byID) >= 64 {
		cc.byID = map[string]*ws.Converged{}
	}
	cc.byID[key] = c
	cc.mu.Unlock()
	return c, nil
}

// ensure makes want when no object of its name is there, owned by obj. An object of that name that
// obj does not own is an error: the operator never adopts what another wrote. It never changes an
// object that is there: what it made is fixed for the life of the pair. into receives the object.
func (r *WorkspaceReconciler) ensure(ctx context.Context, obj *jr2v1alpha1.Workspace, want client.Object, into client.Object) error {
	key := client.ObjectKeyFromObject(want)
	var err error
	if _, isConfigMap := into.(*corev1.ConfigMap); isConfigMap {
		err = r.APIReader.Get(ctx, key, into)
	} else if err = r.Get(ctx, key, into); apierrors.IsNotFound(err) {
		err = r.APIReader.Get(ctx, key, into)
	}
	if err == nil {
		if !metav1.IsControlledBy(into, obj) {
			return fmt.Errorf("%s %s is there and not owned by this Workspace object", want.GetObjectKind().GroupVersionKind().Kind, key.Name)
		}
		return nil
	}
	if !apierrors.IsNotFound(err) {
		return err
	}
	if err := controllerutil.SetControllerReference(obj, want, r.Scheme); err != nil {
		return err
	}
	if err := r.Create(ctx, want); err != nil {
		return err
	}
	return r.APIReader.Get(ctx, key, into)
}

func (r *WorkspaceReconciler) getPod(ctx context.Context, namespace, name string) (*corev1.Pod, error) {
	return getPod(ctx, r.Client, r.APIReader, namespace, name)
}

// getPod reads a pod through the cache, and past it when the cache does not have it: the cache
// can lag the operator's own create, and a pod whose label changed leaves the cache as a deleted
// pod does (ADR-0021). nil when the pod is gone.
func getPod(ctx context.Context, cached, direct client.Reader, namespace, name string) (*corev1.Pod, error) {
	var pod corev1.Pod
	key := types.NamespacedName{Namespace: namespace, Name: name}
	err := cached.Get(ctx, key, &pod)
	if apierrors.IsNotFound(err) {
		err = direct.Get(ctx, key, &pod)
	}
	if apierrors.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &pod, nil
}

// custodian makes the Custodian pod one time and judges it. It returns the pod while it is the
// recorded pod and lives.
//
// Each pod of a pair is made one time (ADR-0021). So the operator first writes its intent, the
// pod's name with no UID, into the status, and makes the pod only after that write lands. A later
// pass that finds the intent and no pod judges the pair Lost: the pod was made and is gone, or its
// create had no answer. In neither case can a second create be safe.
func (r *WorkspaceReconciler) custodian(ctx context.Context, obj *jr2v1alpha1.Workspace, in ws.Input, push []ws.PushFolder, save func() error) (*corev1.Pod, ctrl.Result, error) {
	cs := obj.Status.Custodian
	name := ws.CustodianPodName(in.Pair)
	pod, err := r.getPod(ctx, obj.Namespace, name)
	if err != nil {
		return nil, ctrl.Result{}, err
	}
	if cs.Pod == nil || cs.Pod.UID == "" {
		if pod != nil {
			if !metav1.IsControlledBy(pod, obj) {
				refuse(obj, "a pod %s is there and not owned by this Workspace object", name)
				return nil, ctrl.Result{}, nil
			}
			// The operator made it, and the status write after the create did not land: record it
			// now. It is the first pod: a pod is recorded before its keys are read.
			cs.Pod = ws.CopyPod(pod)
			pending(obj, "the Custodian pod %s is made", name)
			return nil, ctrl.Result{Requeue: true}, nil
		}
		if cs.Pod != nil {
			// The live status must hold the intent that this pass read, whatever pod it names: a
			// writer of the status other than the operator can name another pod.
			intent := cs.Pod.Name
			if err := r.intentLive(ctx, obj, func(st *jr2v1alpha1.WorkspaceStatus) bool {
				return st.Custodian != nil && st.Custodian.Pod != nil && st.Custodian.Pod.Name == intent && st.Custodian.Pod.UID == ""
			}); err != nil {
				return nil, ctrl.Result{}, err
			}
			lost := ws.Judge(ws.RoleCustodian, name, "", nil, nil, r.now())
			lost.Message = "the custodian pod " + name + " is not there after its create: it is gone, or its create had no answer"
			lose(obj, lost)
			return nil, ctrl.Result{}, nil
		}
		want, err := ws.CustodianPod(in, push)
		if err != nil {
			refuse(obj, "%v", err)
			return nil, ctrl.Result{}, nil
		}
		if err := controllerutil.SetControllerReference(obj, want, r.Scheme); err != nil {
			return nil, ctrl.Result{}, err
		}
		cs.Pod = &jr2v1alpha1.PodState{Name: name}
		pending(obj, "making the Custodian pod %s", name)
		if err := save(); err != nil {
			return nil, ctrl.Result{}, err
		}
		// The write decodes the API server's answer into obj, which gives it a new status: what
		// this pass records after the create goes there, not into the status that it read.
		cs = obj.Status.Custodian
		if err := r.Create(ctx, want); err != nil {
			if !notMade(err) {
				return nil, ctrl.Result{}, err
			}
			cs.Pod = nil
			if apierrors.IsForbidden(err) || apierrors.IsInvalid(err) {
				// A quota's refusal is a wait with the API server's words (ADR-0064); so is a
				// refusal of a policy, which a person can fix.
				cs.Refusal = ws.Bound(err.Error())
				pending(obj, "the API server refuses the Custodian pod: %s", cs.Refusal)
				return nil, ctrl.Result{RequeueAfter: 15 * time.Second}, nil
			}
			return nil, ctrl.Result{}, err
		}
		cs.Refusal = ""
		cs.Pod = ws.CopyPod(want)
		pending(obj, "the Custodian pod %s is made", name)
		return nil, ctrl.Result{Requeue: true}, nil
	}
	if ended, wait := r.judge(ctx, obj, ws.RoleCustodian, name, cs.Pod.UID, pod, cs.Pod); ended {
		return nil, ctrl.Result{RequeueAfter: wait}, nil
	}
	cs.Pod = ws.CopyPod(pod)
	return pod, ctrl.Result{}, nil
}

// judge writes the verdict on one recorded pod of the pair (ws.Judge, ADR-0021). ended is true when
// the pod is not the live pod that was recorded: then the verdict is written, or, while wait is
// above 0, the operator waits for the kubelet's Evicted Event of the pod (evictedWords) and writes
// nothing yet.
func (r *WorkspaceReconciler) judge(ctx context.Context, obj *jr2v1alpha1.Workspace, role, name, uid string, pod *corev1.Pod, last *jr2v1alpha1.PodState) (ended bool, wait time.Duration) {
	lost := ws.Judge(role, name, uid, pod, last, r.now())
	if lost == nil {
		return false, 0
	}
	if wait := r.evictedWords(ctx, pod, lost); wait > 0 {
		return true, wait
	}
	lose(obj, lost)
	return true, 0
}

// evictedWords gives the verdict on a pod that ended in place with no reason of its own the reason
// and the words of the kubelet's Evicted Event of that pod, found by the pod's UID and then checked
// for the pod's kind and name and the kubelet as its source (kubeletEvictedEvent, ADR-0021). On
// Kubernetes 1.36 a pod that the kubelet evicts, and whose containers all exit 0 on SIGTERM, ends
// Succeeded with no reason and no message: the Event is the one record of the kubelet's words.
//
// The Event can come after the pod's phase, so the operator waits for it until EvictedEventWait
// after the pod's last container ended: the answer is then the time to the next read, and the
// verdict is not written. After that time with no Event, the verdict is the pod's phase
// (`PodSucceeded` or `PodFailed`) with words that say that no Event came. A failed read of the
// Events is the same as no Event: it must not hold the verdict past the bound.
func (r *WorkspaceReconciler) evictedWords(ctx context.Context, pod *corev1.Pod, lost *jr2v1alpha1.LostState) time.Duration {
	if pod == nil || pod.DeletionTimestamp != nil || pod.Status.Reason != "" ||
		(pod.Status.Phase != corev1.PodSucceeded && pod.Status.Phase != corev1.PodFailed) {
		return 0
	}
	var events corev1.EventList
	err := r.APIReader.List(ctx, &events, client.InNamespace(pod.Namespace),
		client.MatchingFields{"involvedObject.uid": string(pod.UID), "reason": "Evicted"})
	if err != nil {
		logf.FromContext(ctx).Error(err, "reading the Evicted Event of a pod that ended", "pod", pod.Name)
	}
	var found *corev1.Event
	for i := range events.Items {
		ev := &events.Items[i]
		if !kubeletEvictedEvent(ev, pod) {
			continue
		}
		if found == nil || eventTime(ev).After(eventTime(found)) {
			found = ev
		}
	}
	if found != nil {
		lost.Reason = ws.Bound(found.Reason)
		lost.Message = ws.Bound(found.Message)
		return 0
	}
	if left := endedAt(pod).Add(EvictedEventWait).Sub(r.now().Time); !endedAt(pod).IsZero() && left > 0 {
		return min(left, 2*time.Second)
	}
	lost.Message = ws.Bound(fmt.Sprintf("the %s pod %s ended %s with no reason of its own, and no Evicted Event of it came in %s",
		lost.Pod, pod.Name, pod.Status.Phase, EvictedEventWait))
	return 0
}

// kubeletEvictedEvent says whether ev is the kubelet's Evicted Event of pod: the pod by kind, name
// and UID, and the kubelet as its source. An Event of another object, or that another component
// wrote, does not give a Workspace's verdict its words.
func kubeletEvictedEvent(ev *corev1.Event, pod *corev1.Pod) bool {
	return ev.Reason == "Evicted" &&
		ev.InvolvedObject.Kind == "Pod" && ev.InvolvedObject.Name == pod.Name && ev.InvolvedObject.UID == pod.UID &&
		(ev.Source.Component == "kubelet" || ev.ReportingController == "kubelet")
}

// eventTime is when an Event was last seen.
func eventTime(ev *corev1.Event) time.Time {
	switch {
	case !ev.LastTimestamp.IsZero():
		return ev.LastTimestamp.Time
	case !ev.EventTime.IsZero():
		return ev.EventTime.Time
	}
	return ev.CreationTimestamp.Time
}

// endedAt is when the last container of a pod that ended stopped, else when its Ready condition
// last changed. Zero when the pod holds neither.
func endedAt(pod *corev1.Pod) time.Time {
	var at time.Time
	for _, list := range [][]corev1.ContainerStatus{pod.Status.InitContainerStatuses, pod.Status.ContainerStatuses} {
		for _, cs := range list {
			if t := cs.State.Terminated; t != nil && t.FinishedAt.After(at) {
				at = t.FinishedAt.Time
			}
		}
	}
	if at.IsZero() {
		for _, c := range pod.Status.Conditions {
			if c.Type == corev1.PodReady {
				at = c.LastTransitionTime.Time
			}
		}
	}
	return at
}

// errStaleRead stops a pass whose read of the Workspace object is older than the object's live
// status.
var errStaleRead = errors.New("the read of the Workspace object is older than its live status")

// intentLive reads the Workspace object past the cache before the operator acts on a status that a
// later write of its own can have changed. First, before it judges a pair Lost from an intent with no
// object. The cache can show the intent after the pass that wrote it also cleared
// it, because the API server refused the create (a quota's refusal is a wait, ADR-0064): the clear
// is a second write, and the cache can get the first write before the second. holds is true when
// the live status still holds the intent. When it does not, intentLive returns errStaleRead.
func (r *WorkspaceReconciler) intentLive(ctx context.Context, obj *jr2v1alpha1.Workspace, holds func(*jr2v1alpha1.WorkspaceStatus) bool) error {
	var live jr2v1alpha1.Workspace
	if err := r.APIReader.Get(ctx, client.ObjectKeyFromObject(obj), &live); err != nil {
		return err
	}
	if !holds(&live.Status) {
		return errStaleRead
	}
	return nil
}

func (r *WorkspaceReconciler) getSandbox(ctx context.Context, obj *jr2v1alpha1.Workspace) (*unstructured.Unstructured, error) {
	cr := SandboxObject()
	key := types.NamespacedName{Namespace: obj.Namespace, Name: obj.Name}
	err := r.Get(ctx, key, cr)
	if apierrors.IsNotFound(err) {
		err = r.APIReader.Get(ctx, key, cr)
	}
	if apierrors.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return cr, nil
}

// sandbox makes the Sandbox CR one time, keeps its shutdown time, records its pod's UID, and
// judges the pod.
//
// The Sandbox CR is made one time as the Custodian pod is: its intent, the status's `sandbox`
// with no UID, lands before the create, and a later pass that finds the intent and no CR judges
// the pair Lost (ADR-0021). The one exception is a CR whose pod never started: replaceSandbox removes
// it and clears `sandbox`, and this function then makes the next CR as it made the first.
func (r *WorkspaceReconciler) sandbox(ctx context.Context, obj *jr2v1alpha1.Workspace, in ws.Input, save func() error, pub *ws.CustodianPublished) (ctrl.Result, error) {
	cr, err := r.getSandbox(ctx, obj)
	if err != nil {
		return ctrl.Result{}, err
	}
	if removesSandbox(&obj.Status) {
		return r.replaceSandbox(ctx, obj)
	}
	if obj.Status.Sandbox == nil || obj.Status.Sandbox.UID == "" {
		return r.makeSandbox(ctx, obj, in, save, pub, cr)
	}
	ss := obj.Status.Sandbox
	if cr == nil || string(cr.GetUID()) != ss.UID {
		if err := r.sandboxLive(ctx, obj); err != nil {
			return ctrl.Result{}, err
		}
		lose(obj, &jr2v1alpha1.LostState{Pod: ws.RoleSandbox, Name: obj.Name, UID: podUID(ss), Reason: "SandboxGone",
			Message: "the Sandbox CR " + obj.Name + " is gone", At: r.now()})
		return ctrl.Result{}, nil
	}
	if err := r.copyShutdown(ctx, obj, cr); err != nil {
		return ctrl.Result{}, err
	}
	ss.Ready = sandboxReady(cr)

	pod, err := r.getPod(ctx, obj.Namespace, obj.Name)
	if err != nil {
		return ctrl.Result{}, err
	}
	recorded := cr.GetAnnotations()[ws.AnnotationPodUID]
	if recorded == "" {
		if pod == nil || !ownedBySandbox(pod, cr) {
			// No pod of this CR yet: agent-sandbox makes it.
			ss.Pod = nil
			pending(obj, "waiting for agent-sandbox to make the Sandbox's pod%s", readyWords(ss.Ready))
			return ctrl.Result{}, nil
		}
		if err := r.recordPod(ctx, cr, pod); err != nil {
			if apierrors.IsConflict(err) {
				return ctrl.Result{Requeue: true}, nil
			}
			return ctrl.Result{}, err
		}
		recorded = string(pod.UID)
	}
	if pod != nil && string(pod.UID) == recorded && !ownedBySandbox(pod, cr) {
		pod = nil // Not the CR's pod: it cannot have the recorded UID; judged as gone.
	}
	if ws.Judge(ws.RoleSandbox, obj.Name, recorded, pod, ss.Pod, r.now()) != nil {
		if err := r.sandboxLive(ctx, obj); err != nil {
			return ctrl.Result{}, err
		}
	}
	if ended, wait := r.judge(ctx, obj, ws.RoleSandbox, obj.Name, recorded, pod, ss.Pod); ended {
		return ctrl.Result{RequeueAfter: wait}, nil
	}
	ss.Pod = ws.CopyPod(pod)
	ss.Started = ss.Started || ws.HadSandbox(pod)
	again := addUnprovenWords(ctx, r.APIReader, pod, ss.Pod)
	pairPhase(obj)
	if since, waits := ws.WaitsForSandbox(pod); waits && !ss.Started && obj.Status.Replaced == nil {
		left := since.Add(SandboxStartBound).Sub(r.now().Time)
		if left <= 0 {
			return r.startReplace(ctx, obj, save)
		}
		if again == 0 || left < again {
			again = left
		}
	}
	return ctrl.Result{RequeueAfter: again}, nil
}

// makeSandbox makes the Sandbox CR of a status that records none, or records the CR cr that is there
// when the status write after its create did not land.
func (r *WorkspaceReconciler) makeSandbox(ctx context.Context, obj *jr2v1alpha1.Workspace, in ws.Input, save func() error, pub *ws.CustodianPublished, cr *unstructured.Unstructured) (ctrl.Result, error) {
	if old := obj.Status.Replaced; old != nil && cr != nil && string(cr.GetUID()) == old.SandboxUID {
		// The CR that the operator replaced is gone, and the cache still shows it.
		pending(obj, "making the Sandbox CR %s", obj.Name)
		return ctrl.Result{RequeueAfter: time.Second}, nil
	}
	if cr != nil {
		if !metav1.IsControlledBy(cr, obj) {
			refuse(obj, "a Sandbox CR %s is there and not owned by this Workspace object", obj.Name)
			return ctrl.Result{}, nil
		}
		// The status write after the create did not land: record it now.
		obj.Status.Sandbox = &jr2v1alpha1.SandboxState{Name: obj.Name, UID: string(cr.GetUID())}
		pending(obj, "the Sandbox CR %s is made", obj.Name)
		return ctrl.Result{Requeue: true}, nil
	}
	if obj.Status.Sandbox != nil {
		if err := r.intentLive(ctx, obj, func(st *jr2v1alpha1.WorkspaceStatus) bool {
			return st.Sandbox != nil && st.Sandbox.UID == ""
		}); err != nil {
			return ctrl.Result{}, err
		}
		lose(obj, &jr2v1alpha1.LostState{Pod: ws.RoleSandbox, Name: obj.Name, Reason: "SandboxGone",
			Message: "the Sandbox CR " + obj.Name + " is not there after its create: it is gone, or its create had no answer", At: r.now()})
		return ctrl.Result{}, nil
	}
	if pub == nil {
		return ctrl.Result{}, errors.New("no keys read for the Sandbox CR")
	}
	want, err := ws.SandboxCR(in, ws.SandboxKeys{Address: obj.Status.Custodian.Address, Harness: pub.Harness, Effector: pub.Effector, CA: pub.CA})
	if err != nil {
		refuse(obj, "%v", err)
		return ctrl.Result{}, nil
	}
	if err := controllerutil.SetControllerReference(obj, want, r.Scheme); err != nil {
		return ctrl.Result{}, err
	}
	obj.Status.Sandbox = &jr2v1alpha1.SandboxState{Name: obj.Name}
	pending(obj, "making the Sandbox CR %s", obj.Name)
	if err := save(); err != nil {
		return ctrl.Result{}, err
	}
	if err := r.Create(ctx, want); err != nil {
		if notMade(err) {
			obj.Status.Sandbox = nil
		}
		return ctrl.Result{}, err
	}
	obj.Status.Sandbox.UID = string(want.GetUID())
	pending(obj, "the Sandbox CR %s is made", obj.Name)
	return ctrl.Result{Requeue: true}, nil
}

// recordPod records the UID of the first pod of the CR and marks the template in one patch, so that
// jr2's admission policy refuses a second pod (ADR-0021).
func (r *WorkspaceReconciler) recordPod(ctx context.Context, cr *unstructured.Unstructured, pod *corev1.Pod) error {
	patch := client.MergeFromWithOptions(cr.DeepCopy(), client.MergeFromWithOptimisticLock{})
	ann := cr.GetAnnotations()
	if ann == nil {
		ann = map[string]string{}
	}
	ann[ws.AnnotationPodUID] = string(pod.UID)
	cr.SetAnnotations(ann)
	if err := unstructured.SetNestedField(cr.Object, "true", "spec", "podTemplate", "metadata", "labels", ws.LabelPodCreated); err != nil {
		return err
	}
	return r.Patch(ctx, cr, patch)
}

// removesSandbox is true from the record of a replacement until the CR that it names and its pod are
// gone: the status then still holds that CR.
func removesSandbox(st *jr2v1alpha1.WorkspaceStatus) bool {
	return st.Replaced != nil && st.Sandbox != nil && st.Sandbox.UID == st.Replaced.SandboxUID
}

// sandboxLive reads the Workspace object past the cache before the operator judges its Sandbox. The
// cache can show the object as it was before the operator recorded a replacement or made the next CR.
// From such a read, the pod that the operator deletes would be a pod that was lost (ADR-0021).
func (r *WorkspaceReconciler) sandboxLive(ctx context.Context, obj *jr2v1alpha1.Workspace) error {
	uid, replaced := obj.Status.Sandbox.UID, obj.Status.Replaced != nil
	return r.intentLive(ctx, obj, func(st *jr2v1alpha1.WorkspaceStatus) bool {
		return st.Sandbox != nil && st.Sandbox.UID == uid && (st.Replaced != nil) == replaced
	})
}

// startReplace records the replacement of a Sandbox whose pod never started, and starts it. The
// record lands before the first delete, so no later pass takes that delete for a loss, and no restart
// of the operator replaces two times (ADR-0021).
func (r *WorkspaceReconciler) startReplace(ctx context.Context, obj *jr2v1alpha1.Workspace, save func() error) (ctrl.Result, error) {
	if err := r.sandboxLive(ctx, obj); err != nil {
		return ctrl.Result{}, err
	}
	// An older kubelet says False also while it pulls the first image, of a pod that is good.
	if tells, err := r.nodeTellsSandbox(ctx, obj.Status.Sandbox.Pod.Node); err != nil || !tells {
		return ctrl.Result{}, err
	}
	// The pod as it is now: the cache can be behind a start.
	pod, err := getPod(ctx, r.APIReader, r.APIReader, obj.Namespace, obj.Name)
	if err != nil {
		return ctrl.Result{}, err
	}
	last := obj.Status.Sandbox.Pod
	if pod == nil || string(pod.UID) != last.UID || pod.DeletionTimestamp != nil {
		return ctrl.Result{RequeueAfter: time.Second}, nil
	}
	if _, waits := ws.WaitsForSandbox(pod); !waits {
		return ctrl.Result{RequeueAfter: time.Second}, nil
	}
	said := ws.CopyPod(pod).ReadyToStartContainers
	obj.Status.Replaced = &jr2v1alpha1.ReplacedState{
		SandboxUID: obj.Status.Sandbox.UID, UID: string(pod.UID), At: r.now(),
		Message: ws.Bound(fmt.Sprintf("the operator makes the Sandbox again one time, because its first pod %s (UID %s) did not start on the node %s in %d s%s",
			pod.Name, pod.UID, pod.Spec.NodeName, int(SandboxStartBound.Seconds()), noSandboxWords(said, ""))),
	}
	pending(obj, "removing the pod %s, which never started", pod.Name)
	logf.FromContext(ctx).Info("replacing a Sandbox whose pod never started", "pod", pod.Name, "uid", string(pod.UID), "node", pod.Spec.NodeName)
	if err := save(); err != nil {
		return ctrl.Result{}, err
	}
	return r.replaceSandbox(ctx, obj)
}

// nodeTellsSandbox says whether the kubelet of the node sets PodReadyToStartContainers as soon as a
// pod's sandbox is there (ws.TellsSandbox). A node that is gone does not. It lists the one node by its
// name, because the operator's one right on nodes is `list`.
func (r *WorkspaceReconciler) nodeTellsSandbox(ctx context.Context, name string) (bool, error) {
	var nodes corev1.NodeList
	if err := r.APIReader.List(ctx, &nodes, client.MatchingFields{"metadata.name": name}); err != nil {
		return false, fmt.Errorf("reading the kubelet's version of the node %s: %w", name, err)
	}
	return len(nodes.Items) == 1 && ws.TellsSandbox(nodes.Items[0].Status.NodeInfo.KubeletVersion), nil
}

// replaceSandbox removes the Sandbox CR of the recorded replacement and its pod. When both are gone it
// clears the status's `sandbox`, and the next pass makes the CR as it made the first (ADR-0021). Each
// read is past the cache, so the next CR is never made beside the old pod.
//
// The pod goes first, with its UID and its version as preconditions: a pod whose status changed since
// the read is read again, and one that got a sandbox after all is kept. No other pod can take its
// place under the old CR, because the admission policy refuses it.
func (r *WorkspaceReconciler) replaceSandbox(ctx context.Context, obj *jr2v1alpha1.Workspace) (ctrl.Result, error) {
	if err := r.intentLive(ctx, obj, removesSandbox); err != nil {
		return ctrl.Result{}, err
	}
	old := obj.Status.Replaced
	pod, err := getPod(ctx, r.APIReader, r.APIReader, obj.Namespace, obj.Name)
	if err != nil {
		return ctrl.Result{}, err
	}
	cr := SandboxObject()
	if err := r.APIReader.Get(ctx, client.ObjectKeyFromObject(obj), cr); apierrors.IsNotFound(err) {
		cr = nil
	} else if err != nil {
		return ctrl.Result{}, err
	}
	if cr != nil && string(cr.GetUID()) != old.SandboxUID {
		cr = nil // Not the CR of the record: the pass that makes the next CR judges it.
	}
	if pod != nil && cr != nil && cr.GetDeletionTimestamp() == nil && string(pod.UID) == old.UID &&
		pod.DeletionTimestamp == nil && ws.HadSandbox(pod) {
		// The pod started before its delete: it is the Sandbox's one pod, and nothing was replaced.
		obj.Status.Replaced = nil
		obj.Status.Sandbox.Started = true
		pending(obj, "the Sandbox's pod %s started", pod.Name)
		return ctrl.Result{Requeue: true}, nil
	}
	pending(obj, "waiting until the pod %s, which never started, is gone", obj.Name)
	again := ctrl.Result{RequeueAfter: time.Second}
	if pod != nil && pod.DeletionTimestamp == nil {
		if ref := metav1.GetControllerOf(pod); ref != nil && string(ref.UID) == old.SandboxUID {
			err := r.Delete(ctx, pod, client.Preconditions{UID: &pod.UID, ResourceVersion: &pod.ResourceVersion})
			if apierrors.IsConflict(err) {
				return again, nil
			}
			if client.IgnoreNotFound(err) != nil {
				return ctrl.Result{}, err
			}
		}
	}
	if cr != nil && cr.GetDeletionTimestamp() == nil {
		uid := cr.GetUID()
		err := r.Delete(ctx, cr, client.Preconditions{UID: &uid}, client.PropagationPolicy(metav1.DeletePropagationBackground))
		if client.IgnoreNotFound(err) != nil {
			return ctrl.Result{}, err
		}
	}
	if pod != nil || cr != nil {
		return again, nil
	}
	obj.Status.Sandbox = nil
	pending(obj, "making the Sandbox CR %s", obj.Name)
	return ctrl.Result{Requeue: true}, nil
}

// pairPhase is Ready when both recorded pods are Ready (ADR-0063), else Pending with what waits.
func pairPhase(obj *jr2v1alpha1.Workspace) {
	cs, ss := obj.Status.Custodian, obj.Status.Sandbox
	switch {
	case cs.Pod.Ready && ss.Pod.Ready:
		obj.Status.Phase = jr2v1alpha1.PhaseReady
		obj.Status.Message = ""
	case !cs.Pod.Ready:
		pending(obj, "the Custodian pod %s is not Ready", cs.Pod.Name)
	default:
		pending(obj, "the Sandbox's pod %s is not Ready%s", ss.Pod.Name, schedulingWords(ss.Pod)+startWords(ss))
	}
}

// startWords says that the kubelet reports no sandbox for a Sandbox's pod that has a node and never
// started (ADR-0063). They do not know the kubelet's version, so they name the cause of an older one too.
func startWords(ss *jr2v1alpha1.SandboxState) string {
	if c := ss.Pod.ReadyToStartContainers; ss.Started || ss.Pod.Node == "" || c == nil || c.Status != string(corev1.ConditionFalse) {
		return ""
	}
	return noSandboxWords(ss.Pod.ReadyToStartContainers, ", or a kubelet older than 1.36 still pulls an image")
}

// noSandboxWords names the causes of a False PodReadyToStartContainers condition c, which the pod's
// status does not tell apart, and where the cause is told (ADR-0063). more is a cause beside the two of
// each kubelet.
func noSandboxWords(c *jr2v1alpha1.PodCondition, more string) string {
	said := ""
	if c.Reason != "" {
		said = ": " + c.Reason
	}
	if c.Message != "" {
		said += ": " + c.Message
	}
	return ": the kubelet reports no sandbox for it" + said +
		" (the container runtime made none, or a volume of the pod was not ready" + more + ": the events of the pod tell which)"
}

// copyShutdown copies the shutdown time of the object to the Sandbox CR: the Lease moves it on
// the object (ADR-0001).
func (r *WorkspaceReconciler) copyShutdown(ctx context.Context, obj *jr2v1alpha1.Workspace, cr *unstructured.Unstructured) error {
	want := obj.Spec.ShutdownTime.UTC().Format(time.RFC3339)
	if got, _, _ := unstructured.NestedString(cr.Object, "spec", "shutdownTime"); got == want {
		return nil
	}
	patch := client.MergeFrom(cr.DeepCopy())
	if err := unstructured.SetNestedField(cr.Object, want, "spec", "shutdownTime"); err != nil {
		return err
	}
	return r.Patch(ctx, cr, patch)
}

func podUID(ss *jr2v1alpha1.SandboxState) string {
	if ss.Pod != nil {
		return ss.Pod.UID
	}
	return ""
}

// ownedBySandbox: a Sandbox's pod is the pod whose controller owner is the Sandbox CR, by the CR's
// UID (ADR-0021).
func ownedBySandbox(pod *corev1.Pod, cr *unstructured.Unstructured) bool {
	ref := metav1.GetControllerOf(pod)
	return ref != nil && ref.UID == cr.GetUID() && ref.Kind == ws.SandboxGVK.Kind
}

func sandboxReady(cr *unstructured.Unstructured) *jr2v1alpha1.PodCondition {
	conds, _, _ := unstructured.NestedSlice(cr.Object, "status", "conditions")
	for _, c := range conds {
		m, ok := c.(map[string]any)
		if !ok || m["type"] != "Ready" {
			continue
		}
		str := func(k string) string { s, _ := m[k].(string); return ws.Bound(s) }
		return &jr2v1alpha1.PodCondition{Status: str("status"), Reason: str("reason"), Message: str("message")}
	}
	return nil
}

func readyWords(c *jr2v1alpha1.PodCondition) string {
	if c == nil || c.Status == "True" || c.Message == "" {
		return ""
	}
	return ": " + c.Reason + ": " + c.Message
}

func schedulingWords(p *jr2v1alpha1.PodState) string {
	if p == nil || p.Scheduled == nil || p.Scheduled.Status == "True" || p.Scheduled.Message == "" {
		return ""
	}
	return ": " + p.Scheduled.Reason + ": " + p.Scheduled.Message
}

// teardown deletes the pair's pods and waits until they are gone, then lets the object go
// (ADR-0021: a delete of a Workspace object waits for its pods). The garbage collector deletes
// the rest by the owner references.
func (r *WorkspaceReconciler) teardown(ctx context.Context, obj *jr2v1alpha1.Workspace) (ctrl.Result, error) {
	if !controllerutil.ContainsFinalizer(obj, Finalizer) {
		return ctrl.Result{}, nil
	}
	if cr, err := r.getSandbox(ctx, obj); err != nil {
		return ctrl.Result{}, err
	} else if cr != nil && metav1.IsControlledBy(cr, obj) && cr.GetDeletionTimestamp() == nil {
		if err := r.Delete(ctx, cr, client.PropagationPolicy(metav1.DeletePropagationBackground)); client.IgnoreNotFound(err) != nil {
			return ctrl.Result{}, err
		}
	}
	// The pods of this object's own pair, by the id that the operator derives from the object,
	// never by the id that the status holds. Of these, only a pod that this object controls (the
	// Custodian pod), that its Sandbox CR controls (the Sandbox's pod), or that a Command object
	// controls (a Command pod of the pair, ADR-0068) is deleted: a pod that another wrote with the
	// label is not of the pair (ADR-0021). The operator alone makes a pod that a Command object
	// controls, and it gives it the pair's label of the Command's own Workspace object.
	var pods corev1.PodList
	if err := r.APIReader.List(ctx, &pods, client.InNamespace(obj.Namespace), client.MatchingLabels{ws.LabelPair: ws.PairID(string(obj.UID))}); err != nil {
		return ctrl.Result{}, err
	}
	waiting := false
	for i := range pods.Items {
		p := &pods.Items[i]
		ref := metav1.GetControllerOf(p)
		ours := ref != nil && (ref.UID == obj.UID ||
			(strings.HasPrefix(ref.APIVersion, ws.SandboxGVK.Group+"/") && ref.Kind == ws.SandboxGVK.Kind && ref.Name == obj.Name) ||
			(ref.APIVersion == jr2v1alpha1.GroupVersion.String() && ref.Kind == "Command" && p.Labels[ws.LabelRole] == ws.RoleCommand))
		if !ours {
			continue
		}
		waiting = true
		if p.DeletionTimestamp == nil {
			if err := r.Delete(ctx, p); client.IgnoreNotFound(err) != nil {
				return ctrl.Result{}, err
			}
		}
	}
	if waiting {
		return ctrl.Result{RequeueAfter: time.Second}, nil
	}
	controllerutil.RemoveFinalizer(obj, Finalizer)
	if err := r.Update(ctx, obj); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	return ctrl.Result{}, nil
}
