/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package repogate

import (
	"strings"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	corev1alpha1 "github.com/snapwich/jr2/operator/api/v1alpha1"
)

// TestDecide pins ADR-0051's Repo readiness gate, branch by branch: a pod is
// Ready only when each Repo that it names is present on its node and fetched
// since the pod asked (its creation). A cold node that cannot clone fails the
// provision with git's words, and only a clone does: the cache agent probes a
// Repo before a pod on the node mounts it, and the probe can fail too, which
// is the signal of `jr2 status`, not this pod's verdict. A warm cache whose
// refresh failed is Ready but stale (freshness degrades, absence does not).
func TestDecide(t *testing.T) {
	const (
		key       = "app-0a1b2c3d"
		url       = "https://github.com/acme/app.git"
		namespace = "jr2-acme"
		node      = "node-a"
	)
	asked := metav1.NewTime(time.Date(2026, 9, 13, 12, 0, 0, 0, time.UTC))
	before := metav1.NewTime(asked.Add(-time.Minute))
	sameSecond := asked
	after := metav1.NewTime(asked.Add(time.Minute))
	later := metav1.NewTime(asked.Add(2 * time.Minute))

	refs := []Ref{{Key: key, URL: url}}
	repoWith := func(entries ...corev1alpha1.RepoNodeStatus) map[string]*corev1alpha1.Repo {
		return map[string]*corev1alpha1.Repo{key: {Status: corev1alpha1.RepoStatus{Nodes: entries}}}
	}
	const fetched = "every Repo was fetched since this Sandbox was created"

	cases := []struct {
		name  string
		repos map[string]*corev1alpha1.Repo
		want  Verdict
	}{
		{
			name:  "no Repo resource holds Ready with RepoMissing",
			repos: map[string]*corev1alpha1.Repo{},
			want:  Verdict{Reason: ReasonRepoMissing, Message: `Repo "app-0a1b2c3d" (https://github.com/acme/app.git) does not exist in namespace jr2-acme`},
		},
		{
			name:  "no entry for the node is pending — the agent has not cloned yet",
			repos: repoWith(corev1alpha1.RepoNodeStatus{Node: "node-b", Present: true, Synced: true, LastFetched: &after}),
			want:  Verdict{Reason: ReasonRepoPending, Message: `Repo "app-0a1b2c3d" is not on node node-a yet`},
		},
		{
			name:  "not present with no failed clone since the ask is pending",
			repos: repoWith(corev1alpha1.RepoNodeStatus{Node: node, Present: false, Synced: false, Attempted: corev1alpha1.RepoAttemptClone, LastError: "old", LastAttempt: &before}),
			want:  Verdict{Reason: ReasonRepoPending, Message: `Repo "app-0a1b2c3d" is not on node node-a yet`},
		},
		{
			name:  "not present after a failed clone since the ask fails the provision with git's words",
			repos: repoWith(corev1alpha1.RepoNodeStatus{Node: node, Present: false, Synced: false, Attempted: corev1alpha1.RepoAttemptClone, LastError: "fatal: repository not found", LastAttempt: &after}),
			want:  Verdict{Reason: ReasonRepoCloneFailed, Message: `Repo "app-0a1b2c3d" could not be cloned onto node node-a: fatal: repository not found`},
		},
		{
			// The Orchestrator creates the Repo a moment before the Sandbox, so
			// the probe of each node comes after the pod's creation. A probe
			// that failed on the pod's node is not a clone that failed.
			name:  "not present after a failed probe since the ask is pending — the pod's arrival makes the agent clone",
			repos: repoWith(corev1alpha1.RepoNodeStatus{Node: node, Present: false, Synced: false, Attempted: corev1alpha1.RepoAttemptProbe, LastError: "fatal: unable to access: Could not resolve host", LastAttempt: &after}),
			want:  Verdict{Reason: ReasonRepoPending, Message: `Repo "app-0a1b2c3d" is not on node node-a yet`},
		},
		{
			name:  "a synced probe since the ask is pending too — the remote answered, nothing is on the node",
			repos: repoWith(corev1alpha1.RepoNodeStatus{Node: node, Present: false, Synced: true, Attempted: corev1alpha1.RepoAttemptProbe, LastAttempt: &after}),
			want:  Verdict{Reason: ReasonRepoPending, Message: `Repo "app-0a1b2c3d" is not on node node-a yet`},
		},
		{
			name:  "present and fetched since the ask is Ready and fresh",
			repos: repoWith(corev1alpha1.RepoNodeStatus{Node: node, Present: true, Synced: true, LastAttempt: &after, LastFetched: &after}),
			want:  Verdict{Ready: true, Reason: ReasonFetched, Message: fetched},
		},
		{
			name:  "fetched in the same second as the ask counts as since the ask",
			repos: repoWith(corev1alpha1.RepoNodeStatus{Node: node, Present: true, Synced: true, LastAttempt: &sameSecond, LastFetched: &sameSecond}),
			want:  Verdict{Ready: true, Reason: ReasonFetched, Message: fetched},
		},
		{
			name:  "present but the refresh since the ask failed is Ready and stale",
			repos: repoWith(corev1alpha1.RepoNodeStatus{Node: node, Present: true, Synced: false, LastError: "fatal: unable to access: timed out", LastAttempt: &after, LastFetched: &before}),
			want:  Verdict{Ready: true, Reason: ReasonFetchFailed, Message: `Repo "app-0a1b2c3d" on node node-a is stale: fatal: unable to access: timed out`},
		},
		{
			name:  "a refresh that fails after a fetch since the ask does not degrade — the attach already had its fetch",
			repos: repoWith(corev1alpha1.RepoNodeStatus{Node: node, Present: true, Synced: false, LastError: "timed out", LastAttempt: &later, LastFetched: &after}),
			want:  Verdict{Ready: true, Reason: ReasonFetched, Message: fetched},
		},
		{
			// An attempt since the ask that synced, with no fetch since it, is a
			// refresh that ended before the ask's fetch: not stale (it did not
			// fail) and not fresh (no fetch since the ask), so the pod waits.
			name:  "a synced attempt since the ask with the last fetch before it is pending — the ask's fetch has not landed",
			repos: repoWith(corev1alpha1.RepoNodeStatus{Node: node, Present: true, Synced: true, LastAttempt: &after, LastFetched: &before}),
			want:  Verdict{Reason: ReasonRepoPending, Message: `fetching Repo "app-0a1b2c3d" on node node-a`},
		},
		{
			name:  "present with no attempt since the ask is pending — the on-demand fetch has not run",
			repos: repoWith(corev1alpha1.RepoNodeStatus{Node: node, Present: true, Synced: true, LastAttempt: &before, LastFetched: &before}),
			want:  Verdict{Reason: ReasonRepoPending, Message: `fetching Repo "app-0a1b2c3d" on node node-a`},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := Decide(asked, namespace, node, refs, tc.repos)
			if got != tc.want {
				t.Fatalf("want %+v, got %+v", tc.want, got)
			}
		})
	}

	docs := Ref{Key: "docs-4e5f6a7b", URL: "https://github.com/acme/docs.git"}

	t.Run("the first Repo that is not ready wins, in declaration order", func(t *testing.T) {
		repos := repoWith(corev1alpha1.RepoNodeStatus{Node: node, Present: true, Synced: true, LastFetched: &after})
		got := Decide(asked, namespace, node, []Ref{refs[0], docs}, repos)
		if got.Ready || got.Reason != ReasonRepoMissing || !strings.Contains(got.Message, `"docs-4e5f6a7b"`) {
			t.Fatalf("the second Repo, missing, should hold Ready, got %+v", got)
		}
		cloneFailed := corev1alpha1.RepoNodeStatus{Node: node, Attempted: corev1alpha1.RepoAttemptClone, LastError: "fatal: repository not found", LastAttempt: &after}
		repos = map[string]*corev1alpha1.Repo{key: {Status: corev1alpha1.RepoStatus{Nodes: []corev1alpha1.RepoNodeStatus{cloneFailed}}}}
		got = Decide(asked, namespace, node, []Ref{refs[0], docs}, repos)
		if got.Reason != ReasonRepoCloneFailed || !strings.Contains(got.Message, `"app-0a1b2c3d"`) {
			t.Fatalf("the first Repo, which failed its clone, should win over the missing second, got %+v", got)
		}
	})

	t.Run("two stale caches are both named", func(t *testing.T) {
		stale := corev1alpha1.RepoNodeStatus{Node: node, Present: true, Synced: false, LastError: "timed out", LastAttempt: &after, LastFetched: &before}
		repos := map[string]*corev1alpha1.Repo{
			key:      {Status: corev1alpha1.RepoStatus{Nodes: []corev1alpha1.RepoNodeStatus{stale}}},
			docs.Key: {Status: corev1alpha1.RepoStatus{Nodes: []corev1alpha1.RepoNodeStatus{stale}}},
		}
		got := Decide(asked, namespace, node, []Ref{refs[0], docs}, repos)
		if !got.Ready || got.Reason != ReasonFetchFailed {
			t.Fatalf("stale caches are still Ready, got %+v", got)
		}
		if !strings.Contains(got.Message, `"app-0a1b2c3d"`) || !strings.Contains(got.Message, `"docs-4e5f6a7b"`) {
			t.Fatalf("both stale Repos should be named, got %q", got.Message)
		}
	})

	t.Run("a pod that names no Repo is Ready", func(t *testing.T) {
		got := Decide(asked, namespace, node, nil, nil)
		if !got.Ready || got.Reason != ReasonFetched {
			t.Fatalf("no Repo means nothing holds Ready, got %+v", got)
		}
	})

	t.Run("a key with no url names the key only", func(t *testing.T) {
		got := Decide(asked, namespace, node, []Ref{{Key: key}}, nil)
		want := Verdict{Reason: ReasonRepoMissing, Message: `Repo "app-0a1b2c3d" does not exist in namespace jr2-acme`}
		if got != want {
			t.Fatalf("want %+v, got %+v", want, got)
		}
	})
}
