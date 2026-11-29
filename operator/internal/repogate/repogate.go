/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

// Package repogate is the Repo readiness gate of a Sandbox pod (ADR-0051):
// the pod's condition type, its reasons, and the verdict that the cache agent
// writes into it. A Sandbox pod that mounts at least one Repo declares the
// gate, so the kubelet holds the pod's Ready until the condition is True; the
// cache agent on the pod's node sets it, because it is the first to know that
// a cache is present and fetched.
package repogate

import (
	"fmt"
	"strings"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	corev1alpha1 "github.com/snapwich/jr2/operator/api/v1alpha1"
)

const (
	// ConditionType is the pod condition of the gate, and the readiness gate
	// that a Sandbox pod which mounts a Repo declares. jr2's admission policy
	// jr2-repo-gate lets the cache agent change this condition of a Sandbox
	// pod and nothing else of any pod (ADR-0051).
	ConditionType corev1.PodConditionType = "jr2.dev/repos"

	// The reasons while the gate holds the pod: a Repo resource that does not
	// exist, a cache that is not on the node or not fetched since the pod was
	// made, and a clone onto a cold node that failed. The Orchestrator fails a
	// provision at once on RepoCloneFailed (ADR-0051).
	ReasonRepoMissing     = "RepoMissing"
	ReasonRepoPending     = "RepoPending"
	ReasonRepoCloneFailed = "RepoCloneFailed"
	// The reasons of the gate's True: every cache was fetched since the pod
	// was made, or a fetch of a warm cache failed, so the pod reads a stale
	// cache with git's words (freshness degrades, absence does not).
	ReasonFetched     = "Fetched"
	ReasonFetchFailed = "FetchFailed"
)

// Ref is one Repo that a pod mounts: its key, and its url when it is known
// (the Sandbox's spec has it; a pod's volume names the key only).
type Ref struct {
	Key string
	URL string
}

// Verdict is the gate's state for one pod: True with Fetched or FetchFailed,
// or False with a reason that holds the pod.
type Verdict struct {
	Ready   bool
	Reason  string
	Message string
}

// Status is the verdict as a pod condition's status.
func (v Verdict) Status() corev1.ConditionStatus {
	if v.Ready {
		return corev1.ConditionTrue
	}
	return corev1.ConditionFalse
}

// Decide is the gate's verdict for the Repos that a pod mounts (ADR-0051). It
// is pure: when the pod asked (its creation), its namespace, the node it runs
// on, its Repos in the order that it names them, and the Repo resources by
// key. Per key, in that order, the first that is not ready wins:
//
//   - no Repo resource → RepoMissing;
//   - no entry for the node, or not present and no failed clone since the
//     pod asked → RepoPending (the agent has not cloned it yet);
//   - not present and a clone since then failed → RepoCloneFailed with git's
//     words: a cold node that cannot clone fails the provision. Only a Clone
//     counts: the agent probes a Repo before any pod on the node mounts it,
//     and a probe's failure is `jr2 status`'s signal, not this pod's verdict;
//   - present and fetched since → ready and fresh;
//   - present and an attempt since failed → ready but stale: the attach goes
//     on with the objects that the cache holds;
//   - present with no attempt since → RepoPending (the on-demand fetch has
//     not run).
//
// "Since" is `!t.Before(asked)` on second-granular timestamps: a fetch that
// ended in the same second counts, which is fresh within a second.
func Decide(asked metav1.Time, namespace, node string, refs []Ref, repos map[string]*corev1alpha1.Repo) Verdict {
	since := func(t *metav1.Time) bool { return t != nil && !t.Before(&asked) }
	var stale []string
	for _, ref := range refs {
		repo := repos[ref.Key]
		if repo == nil {
			named := fmt.Sprintf("%q", ref.Key)
			if ref.URL != "" {
				named = fmt.Sprintf("%q (%s)", ref.Key, ref.URL)
			}
			return Verdict{Reason: ReasonRepoMissing, Message: fmt.Sprintf("Repo %s does not exist in namespace %s", named, namespace)}
		}
		entry := NodeEntry(repo, node)
		if entry == nil || !entry.Present {
			if entry != nil && entry.Attempted == corev1alpha1.RepoAttemptClone && entry.LastError != "" && since(entry.LastAttempt) {
				return Verdict{Reason: ReasonRepoCloneFailed, Message: fmt.Sprintf("Repo %q could not be cloned onto node %s: %s", ref.Key, node, entry.LastError)}
			}
			return Verdict{Reason: ReasonRepoPending, Message: fmt.Sprintf("Repo %q is not on node %s yet", ref.Key, node)}
		}
		switch {
		case since(entry.LastFetched):
			// Fresh: fetched since this pod asked.
		case since(entry.LastAttempt) && !entry.Synced:
			stale = append(stale, fmt.Sprintf("Repo %q on node %s is stale: %s", ref.Key, node, entry.LastError))
		default:
			return Verdict{Reason: ReasonRepoPending, Message: fmt.Sprintf("fetching Repo %q on node %s", ref.Key, node)}
		}
	}
	if len(stale) > 0 {
		return Verdict{Ready: true, Reason: ReasonFetchFailed, Message: strings.Join(stale, "; ")}
	}
	return Verdict{Ready: true, Reason: ReasonFetched, Message: "every Repo was fetched since this Sandbox was created"}
}

// NodeEntry is the Repo's status entry for one node, or nil when that node's
// cache agent has not reported.
func NodeEntry(repo *corev1alpha1.Repo, node string) *corev1alpha1.RepoNodeStatus {
	if node == "" {
		return nil
	}
	for i := range repo.Status.Nodes {
		if repo.Status.Nodes[i].Node == node {
			return &repo.Status.Nodes[i]
		}
	}
	return nil
}

// Declares reports whether the pod declares the gate.
func Declares(pod *corev1.Pod) bool {
	for _, g := range pod.Spec.ReadinessGates {
		if g.ConditionType == ConditionType {
			return true
		}
	}
	return false
}

// Condition is the pod's gate condition, or nil before the cache agent wrote
// one.
func Condition(pod *corev1.Pod) *corev1.PodCondition {
	for i := range pod.Status.Conditions {
		if pod.Status.Conditions[i].Type == ConditionType {
			return &pod.Status.Conditions[i]
		}
	}
	return nil
}
