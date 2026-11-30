/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package repocache

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/builder"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	logf "sigs.k8s.io/controller-runtime/pkg/log"
	"sigs.k8s.io/controller-runtime/pkg/predicate"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	corev1alpha1 "github.com/snapwich/jr2/operator/api/v1alpha1"
	"github.com/snapwich/jr2/operator/internal/repogate"
)

// RepoGate sets the Repo readiness gate of each pod on this node that declares it
// (ADR-0051). It is the cache agent's second controller, keyed by pod, and
// woken by the pod and by each change of a Repo that the pod mounts, also a
// change of its status: the agent's own report of a clone or a fetch is what
// moves a verdict. It reads the Repos' entries for this node, which only this
// node's agent writes, so its verdict follows the cache on this node.
//
// It writes one thing: the condition jr2.dev/repos in the pod's status, by a
// strategic merge patch of that one condition, which leaves each other
// condition, and their order, as it is, with the pod's resourceVersion as its
// precondition. jr2's admission policy jr2-repo-gate
// refuses any other write of this ServiceAccount through pods/status. It sets
// the condition True once and never sets it back, so the verdict stands for
// the pod's life: the attach read its inputs at Ready.
type RepoGate struct {
	client.Client
	// Namespace is the Instance's; Node is the node this agent runs on.
	Namespace string
	Node      string
	// Now is the clock of the condition's transition time; tests fix it.
	Now func() time.Time
}

// Reconcile judges one pod: the verdict of repogate.Decide over the Repos
// that it mounts, written when it differs from the pod's condition.
func (g *RepoGate) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var pod corev1.Pod
	if err := g.Get(ctx, req.NamespacedName, &pod); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !g.judges(&pod) {
		return ctrl.Result{}, nil
	}
	current := repogate.Condition(&pod)
	if current != nil && current.Status == corev1.ConditionTrue {
		return ctrl.Result{}, nil
	}
	keys := keysOf(g.Namespace, &pod)
	refs := make([]repogate.Ref, 0, len(keys))
	repos := make(map[string]*corev1alpha1.Repo, len(keys))
	for _, key := range keys {
		refs = append(refs, repogate.Ref{Key: key})
		var repo corev1alpha1.Repo
		err := g.Get(ctx, client.ObjectKey{Namespace: g.Namespace, Name: key}, &repo)
		switch {
		case err == nil:
			repos[key] = &repo
		case !apierrors.IsNotFound(err):
			return ctrl.Result{}, err
		}
	}
	verdict := repogate.Decide(pod.CreationTimestamp, g.Namespace, g.Node, refs, repos)
	if current != nil && current.Status == verdict.Status() && current.Reason == verdict.Reason && current.Message == verdict.Message {
		return ctrl.Result{}, nil
	}
	condition := corev1.PodCondition{
		Type:               repogate.ConditionType,
		Status:             verdict.Status(),
		Reason:             verdict.Reason,
		Message:            verdict.Message,
		LastTransitionTime: metav1.NewTime(g.now()),
	}
	if current != nil && current.Status == condition.Status {
		condition.LastTransitionTime = current.LastTransitionTime
	}
	// The pod's resourceVersion is the patch's precondition. The pod was read from the cache, which can be
	// older than the last write of this gate: a verdict from that read must not write over a True that it
	// did not see. A pod that changed since the read is a conflict, and the next judgement reads it again.
	patch, err := json.Marshal(map[string]any{
		"metadata": map[string]any{"resourceVersion": pod.ResourceVersion},
		"status":   map[string]any{"conditions": []corev1.PodCondition{condition}},
	})
	if err != nil {
		return ctrl.Result{}, err
	}
	if err := g.Status().Patch(ctx, &pod, client.RawPatch(types.StrategicMergePatchType, patch)); err != nil {
		if apierrors.IsNotFound(err) {
			return ctrl.Result{}, nil
		}
		if apierrors.IsConflict(err) {
			return ctrl.Result{RequeueAfter: time.Second}, nil
		}
		return ctrl.Result{}, fmt.Errorf("set the Repo gate of pod %s: %w", pod.Name, err)
	}
	logf.FromContext(ctx).Info("Set the Repo gate", "pod", pod.Name, "status", condition.Status, "reason", condition.Reason)
	return ctrl.Result{}, nil
}

// judges reports whether the gate of this pod is this agent's to set: the pod
// is on this node, declares the gate, mounts a Repo, and is not ending.
func (g *RepoGate) judges(pod *corev1.Pod) bool {
	return pod.Spec.NodeName == g.Node && pod.DeletionTimestamp == nil && repogate.Declares(pod) &&
		len(keysOf(g.Namespace, pod)) > 0
}

func (g *RepoGate) now() time.Time {
	if g.Now != nil {
		return g.Now()
	}
	return time.Now()
}

// podsOfRepo maps a change of a Repo to the pods on this node that mount it
// and whose gate is not True yet.
func (g *RepoGate) podsOfRepo(ctx context.Context, obj client.Object) []reconcile.Request {
	var list corev1.PodList
	if err := g.List(ctx, &list, client.InNamespace(g.Namespace)); err != nil {
		logf.FromContext(ctx).Error(err, "Could not list pods for a Repo", "repo", obj.GetName())
		return nil
	}
	var requests []reconcile.Request
	for i := range list.Items {
		pod := &list.Items[i]
		if !g.judges(pod) {
			continue
		}
		if c := repogate.Condition(pod); c != nil && c.Status == corev1.ConditionTrue {
			continue
		}
		if slices.Contains(keysOf(g.Namespace, pod), obj.GetName()) {
			requests = append(requests, reconcile.Request{NamespacedName: client.ObjectKeyFromObject(pod)})
		}
	}
	return requests
}

// SetupWithManager registers the gate: keyed by pod, for the pods on this
// node that declare it, and woken by each event of a Repo.
func (g *RepoGate) SetupWithManager(mgr ctrl.Manager) error {
	onThisNode := predicate.NewPredicateFuncs(func(obj client.Object) bool {
		pod, ok := obj.(*corev1.Pod)
		return ok && g.judges(pod)
	})
	return ctrl.NewControllerManagedBy(mgr).
		For(&corev1.Pod{}, builder.WithPredicates(onThisNode)).
		Watches(&corev1alpha1.Repo{}, handler.EnqueueRequestsFromMapFunc(g.podsOfRepo)).
		Named("repo-gate").
		Complete(g)
}
