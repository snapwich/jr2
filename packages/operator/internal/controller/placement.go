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
	nodev1 "k8s.io/api/node/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"
	logf "sigs.k8s.io/controller-runtime/pkg/log"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
	ws "github.com/snapwich/jr2/packages/operator/internal/workspace"
)

// clusterRecord reads the cluster's record (ADR-0089) past the cache. Only the API server's "not
// found" is a cluster with no record. A read that fails and a record that the operator cannot read
// are errors: the Workspace waits, and the admin can correct the record.
func clusterRecord(ctx context.Context, reader client.Reader) (*ws.ClusterRecord, error) {
	var cm corev1.ConfigMap
	name := types.NamespacedName{Namespace: ws.SystemNamespace, Name: ws.ClusterRecordName}
	if err := reader.Get(ctx, name, &cm); err != nil {
		if apierrors.IsNotFound(err) {
			return &ws.ClusterRecord{}, nil
		}
		return nil, fmt.Errorf("reading the cluster's record, the ConfigMap %s: %w", name, err)
	}
	rec, err := ws.ParseClusterRecord(&cm)
	if err != nil {
		return nil, fmt.Errorf("the cluster's record, the ConfigMap %s, is not valid: %w", name, err)
	}
	return rec, nil
}

// UnprovenRecheck is how long the operator waits before it judges the Proofs again for a Sandbox or a
// pod that waits for them: a new Proof is a change of a node, and the operator watches no node.
const UnprovenRecheck = 30 * time.Second

// addUnprovenWords adds to the copied state of a pod that the scheduler cannot place why no node has
// the Proofs that it needs, when that is the cause (ws.UnprovenWords, ADR-0052): the scheduler's own
// words name only labels. It gives the time to the next pass, 0 when the pod does not wait for the
// Proofs: each pass lists the nodes of the cluster past the cache, and a change of the pod is an event.
// A read of the nodes that fails says so in the same place, because the wait has a cause that the
// operator cannot see.
func addUnprovenWords(ctx context.Context, reader client.Reader, pod *corev1.Pod, st *jr2v1alpha1.PodState) time.Duration {
	if st == nil || st.Scheduled == nil || st.Scheduled.Status != string(corev1.ConditionFalse) || pod.Spec.NodeName != "" {
		return 0
	}
	var nodes corev1.NodeList
	words := ""
	if err := reader.List(ctx, &nodes); err != nil {
		words = fmt.Sprintf("the operator cannot read which nodes have the Proofs that this pod needs: %v", err)
	} else {
		words = ws.UnprovenWords(pod, nodes.Items)
	}
	if words == "" {
		return 0
	}
	// The words come first, so that no bound cuts them.
	st.Scheduled.Message = ws.Bound(words + ". " + st.Scheduled.Message)
	return UnprovenRecheck
}

// sandboxNodes finds where a pod lands that runs the code of the Workspace f with its per-run Repos, and on which
// RuntimeClass (ADR-0089): from the cluster's record and the Proofs of the nodes, both read past the
// cache. A class that is not empty fixes the RuntimeClass. why is the reason to refuse the Workspace.
// A read that fails is an error, on which the caller waits: it is never "no record", never "no Proof
// needed" and never "no RuntimeClass". The operator runs no Trial and writes nothing on a node.
func sandboxNodes(ctx context.Context, reader client.Reader, f *ws.WorkspaceFacts, repos []jr2v1alpha1.RepoSlot, class string) (*ws.SandboxNodes, string, error) {
	rec, err := clusterRecord(ctx, reader)
	if err != nil {
		return nil, "", err
	}
	on, why, err := ws.SelectNodes(rec, f, repos, class, nodeLister(ctx, reader))
	return usableNodes(ctx, reader, on, why, err)
}

// scriptNodes is sandboxNodes for a script pod with this placement (ADR-0052). docker: it is made for a Workspace with
// Docker access.
func scriptNodes(ctx context.Context, reader client.Reader, docker bool, place *ws.Placement) (*ws.SandboxNodes, string, error) {
	rec, err := clusterRecord(ctx, reader)
	if err != nil {
		return nil, "", err
	}
	on, why, err := ws.SelectScriptNodes(rec, docker, place, nodeLister(ctx, reader))
	return usableNodes(ctx, reader, on, why, err)
}

// nodeLister lists the nodes past the cache.
func nodeLister(ctx context.Context, reader client.Reader) ws.NodeLister {
	return func(sel labels.Selector) ([]corev1.Node, error) {
		var nodes corev1.NodeList
		if err := reader.List(ctx, &nodes, client.MatchingLabelsSelector{Selector: sel}); err != nil {
			return nil, fmt.Errorf("reading the Proofs of the nodes (the operator needs `list` of nodes): %w", err)
		}
		return nodes.Items, nil
	}
}

// usableNodes gives the answer of a selection of nodes, when the cluster has the RuntimeClass that it names.
func usableNodes(ctx context.Context, reader client.Reader, on *ws.SandboxNodes, why string, err error) (*ws.SandboxNodes, string, error) {
	if err != nil || why != "" {
		return nil, why, err
	}
	if len(on.Stale) > 0 {
		logf.FromContext(ctx).Info("nodes whose Proof labels are not of the node as it is now are left out", "nodes", on.Stale)
	}
	if on.RuntimeClass == ws.NoRuntimeClass {
		return on, "", nil
	}
	err = reader.Get(ctx, types.NamespacedName{Name: on.RuntimeClass}, &nodev1.RuntimeClass{})
	if apierrors.IsNotFound(err) {
		return nil, fmt.Sprintf("the cluster's record names the RuntimeClass %s, and the cluster has no RuntimeClass %s: the operator never "+
			"runs a Sandbox on another runtime in its place (ADR-0089)", on.RuntimeClass, on.RuntimeClass), nil
	}
	if err != nil {
		return nil, "", fmt.Errorf("reading the RuntimeClass %s: %w", on.RuntimeClass, err)
	}
	return on, "", nil
}
