/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package repocache

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	corev1alpha1 "github.com/snapwich/jr2/operator/api/v1alpha1"
	"github.com/snapwich/jr2/operator/internal/repogate"
)

// patchRecorder keeps the body of each status patch on its way to the API.
type patchRecorder struct {
	client.Client
	bodies *[]string
}

func (c patchRecorder) Status() client.SubResourceWriter {
	return recordingStatusWriter{c.Client.Status(), c.bodies}
}

type recordingStatusWriter struct {
	client.SubResourceWriter
	bodies *[]string
}

func (w recordingStatusWriter) Patch(ctx context.Context, obj client.Object, patch client.Patch, opts ...client.SubResourcePatchOption) error {
	data, err := patch.Data(obj)
	if err != nil {
		return err
	}
	*w.bodies = append(*w.bodies, string(patch.Type())+" "+string(data))
	return w.SubResourceWriter.Patch(ctx, obj, patch, opts...)
}

// gatedPod is a Sandbox pod on `on` that mounts the keys and declares the
// Repo gate, with the conditions that the kubelet wrote.
func gatedPod(name, on string, created time.Time, keys ...string) *corev1.Pod {
	pod := podMounting(name, on, created, keys...)
	pod.Spec.ReadinessGates = []corev1.PodReadinessGate{{ConditionType: repogate.ConditionType}}
	pod.Status.Conditions = []corev1.PodCondition{
		{Type: corev1.PodScheduled, Status: corev1.ConditionTrue},
		{Type: corev1.ContainersReady, Status: corev1.ConditionTrue},
		{Type: corev1.PodReady, Status: corev1.ConditionFalse, Reason: "ReadinessGatesNotReady"},
	}
	return pod
}

func newRepoGate(t *testing.T, bodies *[]string, objs ...client.Object) *RepoGate {
	t.Helper()
	c := fake.NewClientBuilder().WithScheme(newScheme(t)).
		WithStatusSubresource(&corev1alpha1.Repo{}, &corev1.Pod{}).
		WithObjects(objs...).Build()
	return &RepoGate{Client: patchRecorder{c, bodies}, Namespace: ns, Node: node, Now: func() time.Time { return fixedNow }}
}

func judge(t *testing.T, g *RepoGate, name string) *corev1.Pod {
	t.Helper()
	req := reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}}
	if _, err := g.Reconcile(context.Background(), req); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	var pod corev1.Pod
	if err := g.Get(context.Background(), req.NamespacedName, &pod); err != nil {
		t.Fatal(err)
	}
	return &pod
}

// TestTheGateFollowsTheCacheOnThisNode pins ADR-0051's verdict as the cache
// agent writes it on the pod: held with the reason while a Repo is missing,
// not on the node or not fetched since the pod was made, or failed to clone;
// True once each Repo was fetched since, with FetchFailed for a warm cache
// whose fetch failed; and never set back once True.
func TestTheGateFollowsTheCacheOnThisNode(t *testing.T) {
	created := fixedNow.Add(-time.Minute)
	var bodies []string
	g := newRepoGate(t, &bodies, gatedPod("sb", node, created, key))
	ctx := context.Background()

	pod := judge(t, g, "sb")
	got := repogate.Condition(pod)
	if got == nil || got.Status != corev1.ConditionFalse || got.Reason != repogate.ReasonRepoMissing {
		t.Fatalf("no Repo: %+v", got)
	}
	if want := `Repo "` + key + `" does not exist in namespace ` + ns; got.Message != want {
		t.Fatalf("message %q, want %q", got.Message, want)
	}

	r := repo(1)
	if err := g.Create(ctx, r); err != nil {
		t.Fatal(err)
	}
	if got = repogate.Condition(judge(t, g, "sb")); got.Reason != repogate.ReasonRepoPending {
		t.Fatalf("no entry for the node: %+v", got)
	}

	setEntry := func(e corev1alpha1.RepoNodeStatus) {
		t.Helper()
		var current corev1alpha1.Repo
		if err := g.Get(ctx, client.ObjectKeyFromObject(r), &current); err != nil {
			t.Fatal(err)
		}
		e.Node = node
		current.Status.Nodes = []corev1alpha1.RepoNodeStatus{e}
		if err := g.Status().Update(ctx, &current); err != nil {
			t.Fatal(err)
		}
	}
	setEntry(corev1alpha1.RepoNodeStatus{Attempted: corev1alpha1.RepoAttemptClone, LastError: "fatal: repository not found", LastAttempt: ts(fixedNow)})
	if got = repogate.Condition(judge(t, g, "sb")); got.Reason != repogate.ReasonRepoCloneFailed ||
		got.Message != `Repo "`+key+`" could not be cloned onto node `+node+`: fatal: repository not found` {
		t.Fatalf("a failed clone since the pod was made: %+v", got)
	}

	setEntry(corev1alpha1.RepoNodeStatus{Present: true, Synced: false, Attempted: corev1alpha1.RepoAttemptFetch, LastError: "fatal: timed out",
		LastAttempt: ts(fixedNow), LastFetched: ts(created.Add(-time.Hour))})
	pod = judge(t, g, "sb")
	if got = repogate.Condition(pod); got.Status != corev1.ConditionTrue || got.Reason != repogate.ReasonFetchFailed {
		t.Fatalf("a warm cache whose fetch failed: %+v", got)
	}
	// The kubelet's conditions stay as they were, in their order: jr2-repo-gate
	// compares them with the gate's condition left out.
	var kubelet []corev1.PodConditionType
	for _, c := range pod.Status.Conditions {
		if c.Type != repogate.ConditionType {
			kubelet = append(kubelet, c.Type)
		}
	}
	if len(kubelet) != 3 || kubelet[0] != corev1.PodScheduled || kubelet[1] != corev1.ContainersReady || kubelet[2] != corev1.PodReady {
		t.Fatalf("the kubelet's conditions changed: %+v", pod.Status.Conditions)
	}

	n := len(bodies)
	setEntry(corev1alpha1.RepoNodeStatus{Present: true, Synced: true, Attempted: corev1alpha1.RepoAttemptFetch, LastAttempt: ts(fixedNow), LastFetched: ts(fixedNow)})
	if got = repogate.Condition(judge(t, g, "sb")); got.Reason != repogate.ReasonFetchFailed {
		t.Fatalf("the verdict moved after it was True: %+v", got)
	}
	if len(bodies) != n {
		t.Fatalf("a write after the gate was True: %v", bodies[n:])
	}

	for _, b := range bodies {
		checkGatePatch(t, b)
	}
}

// checkGatePatch pins each write as a strategic merge patch of the one
// condition: of the metadata only the resourceVersion, which is the
// precondition, no other field of the status, no other condition.
func checkGatePatch(t *testing.T, b string) {
	t.Helper()
	typ, data, _ := cut(b)
	if typ != string(types.StrategicMergePatchType) {
		t.Fatalf("patch type %s", typ)
	}
	var body struct {
		Status struct {
			Conditions []corev1.PodCondition `json:"conditions"`
		} `json:"status"`
	}
	if err := json.Unmarshal([]byte(data), &body); err != nil {
		t.Fatal(err)
	}
	var whole map[string]map[string]json.RawMessage
	if err := json.Unmarshal([]byte(data), &whole); err != nil {
		t.Fatal(err)
	}
	if len(whole) != 2 || len(whole["metadata"]) != 1 || string(whole["metadata"]["resourceVersion"]) == `""` ||
		len(whole["status"]) != 1 || len(body.Status.Conditions) != 1 ||
		body.Status.Conditions[0].Type != repogate.ConditionType {
		t.Fatalf("the patch writes more than the gate's condition: %s", data)
	}
}

func cut(s string) (string, string, bool) {
	for i := range s {
		if s[i] == ' ' {
			return s[:i], s[i+1:], true
		}
	}
	return s, "", false
}

// TestTheGateIsFreshFromThePodsCreation pins "since the pod was made": a
// fetch that ended before the pod asked does not open the gate.
func TestTheGateIsFreshFromThePodsCreation(t *testing.T) {
	created := fixedNow.Add(-time.Minute)
	r := repo(1, corev1alpha1.RepoNodeStatus{Node: node, Present: true, Synced: true, Attempted: corev1alpha1.RepoAttemptFetch,
		LastAttempt: ts(created.Add(-time.Hour)), LastFetched: ts(created.Add(-time.Hour))})
	var bodies []string
	g := newRepoGate(t, &bodies, r, gatedPod("sb", node, created, key))
	if got := repogate.Condition(judge(t, g, "sb")); got.Status != corev1.ConditionFalse || got.Reason != repogate.ReasonRepoPending ||
		got.Message != `fetching Repo "`+key+`" on node `+node {
		t.Fatalf("a fetch before the pod: %+v", got)
	}
}

// TestTheGateJudgesOnlyItsOwnPods pins who the agent writes for: a pod on
// this node that declares the gate and mounts a Repo. A pod on another node,
// a pod that declares no gate, and a pod that is ending get no write.
func TestTheGateJudgesOnlyItsOwnPods(t *testing.T) {
	created := fixedNow.Add(-time.Minute)
	other := gatedPod("elsewhere", "node-b", created, key)
	plain := podMounting("plain", node, created, key)
	ending := gatedPod("ending", node, created, key)
	ending.DeletionTimestamp = ts(fixedNow)
	ending.Finalizers = []string{"test/hold"}
	var bodies []string
	g := newRepoGate(t, &bodies, repo(1), other, plain, ending)
	for _, name := range []string{"elsewhere", "plain", "ending"} {
		if got := repogate.Condition(judge(t, g, name)); got != nil {
			t.Fatalf("%s got a gate condition: %+v", name, got)
		}
	}
	if len(bodies) != 0 {
		t.Fatalf("writes: %v", bodies)
	}
	if reqs := g.podsOfRepo(context.Background(), repo(1)); len(reqs) != 0 {
		t.Fatalf("a Repo woke pods that are not this agent's: %v", reqs)
	}
}

// TestAChangeOfARepoWakesThePodsThatWaitOnIt pins the second trigger: the
// agent's own report on a Repo moves the verdict of each pod that mounts it,
// and a pod whose gate is True already is not woken.
func TestAChangeOfARepoWakesThePodsThatWaitOnIt(t *testing.T) {
	created := fixedNow.Add(-time.Minute)
	waiting := gatedPod("waiting", node, created, key)
	done := gatedPod("done", node, created, key)
	done.Status.Conditions = append(done.Status.Conditions, corev1.PodCondition{Type: repogate.ConditionType, Status: corev1.ConditionTrue, Reason: repogate.ReasonFetched})
	another := gatedPod("another", node, created, "other-0a1b2c3d")
	var bodies []string
	g := newRepoGate(t, &bodies, waiting, done, another)
	reqs := g.podsOfRepo(context.Background(), &corev1alpha1.Repo{ObjectMeta: metav1.ObjectMeta{Name: key, Namespace: ns}})
	if len(reqs) != 1 || reqs[0].Name != "waiting" {
		t.Fatalf("woken: %v", reqs)
	}
}

// staleReader answers each read of a pod with the copy that it kept, as an informer cache does
// before it sees a write.
type staleReader struct {
	client.Client
	pods map[string]*corev1.Pod
}

func (c staleReader) Get(ctx context.Context, k client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
	if p, ok := obj.(*corev1.Pod); ok && c.pods[k.Name] != nil {
		c.pods[k.Name].DeepCopyInto(p)
		return nil
	}
	return c.Client.Get(ctx, k, obj, opts...)
}

// TestTheGateIsNotSetBackFromAStaleRead pins "never sets it back" when the
// cache is late: a second judgement that reads the pod as it was before the
// True write, and a verdict that is now False, does not write over True.
func TestTheGateIsNotSetBackFromAStaleRead(t *testing.T) {
	created := fixedNow.Add(-time.Minute)
	var bodies []string
	r := repo(1, corev1alpha1.RepoNodeStatus{Node: node, Present: true, Synced: true,
		Attempted: corev1alpha1.RepoAttemptFetch, LastAttempt: ts(fixedNow), LastFetched: ts(fixedNow)})
	g := newRepoGate(t, &bodies, gatedPod("sb", node, created, key), r)
	ctx := context.Background()
	var before corev1.Pod
	if err := g.Get(ctx, types.NamespacedName{Namespace: ns, Name: "sb"}, &before); err != nil {
		t.Fatal(err)
	}
	if got := repogate.Condition(judge(t, g, "sb")); got == nil || got.Status != corev1.ConditionTrue {
		t.Fatalf("a fetched Repo: %+v", got)
	}
	// The Repo goes, and the next judgement reads the pod from before the True write.
	if err := g.Delete(ctx, r); err != nil {
		t.Fatal(err)
	}
	stale := &RepoGate{Client: staleReader{g.Client, map[string]*corev1.Pod{"sb": &before}},
		Namespace: ns, Node: node, Now: g.Now}
	req := reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: "sb"}}
	_, _ = stale.Reconcile(ctx, req)
	var after corev1.Pod
	if err := g.Get(ctx, req.NamespacedName, &after); err != nil {
		t.Fatal(err)
	}
	if got := repogate.Condition(&after); got == nil || got.Status != corev1.ConditionTrue {
		t.Fatalf("the gate was set back: %+v", got)
	}
}
