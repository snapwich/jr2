/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	corev1 "k8s.io/api/core/v1"
	schedulingv1 "k8s.io/api/scheduling/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"
	ctrlconfig "sigs.k8s.io/controller-runtime/pkg/config"
	metricsserver "sigs.k8s.io/controller-runtime/pkg/metrics/server"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
	ws "github.com/snapwich/jr2/packages/operator/internal/workspace"
)

var _ = Describe("Function Controller", func() {
	const (
		assembly = "0123456789ab" // the Assembly of testdata/converged.json
		next     = "ba9876543210" // the Assembly of the next converge
	)
	ctx := context.Background()
	orchKey := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("o", 32)))
	value := strings.Repeat("0123456789abcdef", 4)
	var (
		ns  string
		r   *FunctionReconciler
		seq int
	)

	// converge writes the converged ConfigMap of an Assembly, as `jr2 up` does: the example with a change.
	converge := func(hash string, edit func(m map[string]any)) {
		b, err := os.ReadFile("../../testdata/converged.json")
		Expect(err).NotTo(HaveOccurred())
		var m map[string]any
		Expect(json.Unmarshal(b, &m)).To(Succeed())
		m["assembly"] = hash
		if edit != nil {
			edit(m)
		}
		b, err = json.Marshal(m)
		Expect(err).NotTo(HaveOccurred())
		Expect(k8sClient.Create(ctx, &corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{Name: ws.ConvergedName(hash), Namespace: ns},
			Immutable:  ptr.To(true),
			Data:       map[string]string{ws.ConvergedKey: string(b)},
		})).To(Succeed())
	}

	BeforeEach(func() {
		seq++
		ns = fmt.Sprintf("fn-test-%d", seq)
		// The Pod Security admission of the API server judges each pod at the level `restricted` (ADR-0005).
		Expect(k8sClient.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: ns,
			Labels: map[string]string{"pod-security.kubernetes.io/enforce": "restricted"}}})).To(Succeed())
		pc := &schedulingv1.PriorityClass{ObjectMeta: metav1.ObjectMeta{Name: "jr2-sandbox"}, Value: 1000}
		Expect(client.IgnoreAlreadyExists(k8sClient.Create(ctx, pc))).To(Succeed())
		setCluster()
		setNode("node-q", ws.QueryPodClass, map[ws.ProofKey]ws.Level{ws.RequirementQuery: ws.LevelFull})
		r = &FunctionReconciler{Client: k8sClient, APIReader: k8sClient, Scheme: k8sClient.Scheme()}
		converge(assembly, nil)
	})

	n := 0
	create := func(spec jr2v1alpha1.FunctionSpec) *jr2v1alpha1.Function {
		n++
		spec.OrchestratorKey, spec.Value = orchKey, value
		f := &jr2v1alpha1.Function{ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("jr2-fn-%032x", n), Namespace: ns}, Spec: spec}
		Expect(k8sClient.Create(ctx, f)).To(Succeed())
		return f
	}
	ready := func(hash, class string) *jr2v1alpha1.Function {
		return create(jr2v1alpha1.FunctionSpec{Kind: jr2v1alpha1.FunctionScript,
			Selection: &jr2v1alpha1.FunctionSelection{Assembly: hash, NodeClass: class}})
	}
	query := func(hash string) *jr2v1alpha1.Function {
		return create(jr2v1alpha1.FunctionSpec{Kind: jr2v1alpha1.FunctionQuery,
			Query: &jr2v1alpha1.FunctionQueryPod{Assembly: hash, DeadlineSeconds: 90}})
	}
	takeOf := func(w *jr2v1alpha1.Workspace) *jr2v1alpha1.FunctionTake {
		return &jr2v1alpha1.FunctionTake{Workspace: jr2v1alpha1.FunctionWorkspace{Name: w.Name, UID: string(w.UID)},
			Unit: jr2v1alpha1.FunctionUnit{Kind: jr2v1alpha1.FunctionUnitUnpinned}}
	}
	workspace := func(name, id string) *jr2v1alpha1.Workspace {
		w := &jr2v1alpha1.Workspace{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns}, Spec: jr2v1alpha1.WorkspaceSpec{
			Assembly: assembly, Workspace: id, Run: "run1", Path: id, PublicKey: orchKey, Value: "value-0123456789abcdef",
			ShutdownTime: metav1.NewTime(time.Now().Add(time.Hour).Truncate(time.Second)),
		}}
		Expect(k8sClient.Create(ctx, w)).To(Succeed())
		return w
	}
	get := func(f *jr2v1alpha1.Function) *jr2v1alpha1.Function {
		var got jr2v1alpha1.Function
		Expect(k8sClient.Get(ctx, client.ObjectKeyFromObject(f), &got)).To(Succeed())
		return &got
	}
	take := func(f *jr2v1alpha1.Function, w *jr2v1alpha1.Workspace) {
		got := get(f)
		got.Spec.Take = takeOf(w)
		Expect(k8sClient.Update(ctx, got)).To(Succeed())
	}
	podOf := func(f *jr2v1alpha1.Function) *corev1.Pod {
		var p corev1.Pod
		err := k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.FunctionPodName(string(f.UID))}, &p)
		if apierrors.IsNotFound(err) {
			return nil
		}
		Expect(err).NotTo(HaveOccurred())
		return &p
	}
	pass := func(f *jr2v1alpha1.Function) (ctrl.Result, error) {
		return r.Reconcile(ctx, reconcile.Request{NamespacedName: client.ObjectKeyFromObject(f)})
	}
	// settle reconciles until a pass asks for no immediate one.
	settle := func(f *jr2v1alpha1.Function) *jr2v1alpha1.Function {
		for range 20 {
			res, err := pass(f)
			Expect(err).NotTo(HaveOccurred())
			if !res.Requeue { //nolint:staticcheck // the reconcilers of this package ask for the next pass with it
				return get(f)
			}
		}
		Fail("the object does not settle")
		return nil
	}
	// land binds the pod to a node, as the scheduler does.
	land := func(p *corev1.Pod, node string) {
		Expect(k8sClient.SubResource("binding").Create(ctx, p, &corev1.Binding{Target: corev1.ObjectReference{Kind: "Node", Name: node}})).To(Succeed())
	}
	status := func(p *corev1.Pod, edit func(*corev1.PodStatus)) {
		var now corev1.Pod
		Expect(k8sClient.Get(ctx, client.ObjectKeyFromObject(p), &now)).To(Succeed())
		edit(&now.Status)
		Expect(k8sClient.Status().Update(ctx, &now)).To(Succeed())
	}
	run := func(p *corev1.Pod, ip string) {
		status(p, func(s *corev1.PodStatus) {
			s.Phase, s.PodIP, s.PodIPs = corev1.PodRunning, ip, []corev1.PodIP{{IP: ip}}
			s.Conditions = []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionTrue}, {Type: corev1.PodReady, Status: corev1.ConditionTrue}}
		})
	}
	// live makes a ready script pod that runs on a node.
	live := func(class, node string) *jr2v1alpha1.Function {
		f := ready(assembly, class)
		settle(f)
		p := podOf(f)
		Expect(p).NotTo(BeNil())
		land(p, node)
		run(p, "10.244.0.7")
		return settle(f)
	}
	gone := func(f *jr2v1alpha1.Function) {
		if p := podOf(f); p != nil {
			Expect(p.DeletionTimestamp).NotTo(BeNil(), "the pod is not deleted")
		}
	}

	It("makes a query pod one time, and copies its address and the Level of its node", func() {
		f := query(assembly)
		got := settle(f)
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionPending))
		p := podOf(f)
		Expect(p).NotTo(BeNil())
		Expect(metav1.IsControlledBy(p, got)).To(BeTrue())
		Expect(got.Status.Pod.UID).To(Equal(string(p.UID)))
		Expect(p.Spec.RuntimeClassName).To(BeNil())
		Expect(p.Spec.NodeSelector).To(BeEmpty())
		Expect(*p.Spec.ActiveDeadlineSeconds).To(Equal(int64(90)))
		Expect(p.Annotations).To(BeEmpty())
		Expect(got.Status.Levels).To(BeEmpty(), "the pod has no node yet")

		land(p, "node-q")
		run(p, "10.244.0.9")
		got = settle(f)
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionRunning))
		Expect(got.Status.Pod.IP).To(Equal("10.244.0.9"))
		Expect(got.Status.Levels).To(Equal(map[string]string{"query": "full"}))
		Expect(got.Status.ObservedGeneration).To(Equal(got.Generation))

		By("the deadline passes")
		status(p, func(s *corev1.PodStatus) {
			s.Phase, s.Reason, s.Message = corev1.PodFailed, "DeadlineExceeded", "Pod was active on the node longer than the specified deadline"
		})
		got = settle(f)
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionFailed))
		Expect(got.Status.Message).To(HavePrefix("DeadlineExceeded: "))

		By("a pod that is gone is never made again")
		Expect(k8sClient.Delete(ctx, p, client.GracePeriodSeconds(0))).To(Succeed())
		Expect(settle(f).Status.Phase).To(Equal(jr2v1alpha1.FunctionFailed))
		Expect(podOf(f)).To(BeNil())
	})

	It("writes no Level for a query pod whose node lost its Proof after the scheduler chose it, and reads the node again", func() {
		f := query(assembly)
		settle(f)
		p := podOf(f)
		land(p, "node-q")
		// The label stays, as after a new start of the node on another kernel: the Proof does not count.
		var node corev1.Node
		Expect(k8sClient.Get(ctx, client.ObjectKey{Name: "node-q"}, &node)).To(Succeed())
		node.Status.NodeInfo.KernelVersion = "6.99.0-another"
		Expect(k8sClient.Status().Update(ctx, &node)).To(Succeed())
		run(p, "10.244.0.9")
		res, err := pass(f)
		Expect(err).NotTo(HaveOccurred())
		Expect(res.RequeueAfter).To(Equal(UnprovenRecheck))
		Expect(get(f).Status.Phase).To(Equal(jr2v1alpha1.FunctionRunning))
		Expect(get(f).Status.Levels).To(BeEmpty(), "the Orchestrator does not dial it (ADR-0089)")

		setNode("node-q", ws.QueryPodClass, map[ws.ProofKey]ws.Level{ws.RequirementQuery: ws.LevelFull})
		Expect(settle(f).Status.Levels).To(Equal(map[string]string{"query": "full"}))

		By("the Orchestrator can have dialed it now, so a later loss of the Proof does not cut it off from its function")
		setNode("node-q", ws.QueryPodClass, nil)
		Expect(settle(f).Status.Levels).To(Equal(map[string]string{"query": "full"}))
	})

	It("makes no query pod while no node has its Proof", func() {
		Expect(k8sClient.Delete(ctx, &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-q"}})).To(Succeed())
		f := query(assembly)
		res, err := pass(f)
		Expect(err).NotTo(HaveOccurred())
		Expect(res.RequeueAfter).To(Equal(UnprovenRecheck))
		Expect(get(f).Status.Phase).To(Equal(jr2v1alpha1.FunctionPending))
		Expect(get(f).Status.Message).To(ContainSubstring("no node has the Proof"))
		Expect(podOf(f)).To(BeNil())

		setNode("node-q", ws.QueryPodClass, map[ws.ProofKey]ws.Level{ws.RequirementQuery: ws.LevelFull})
		settle(f)
		Expect(podOf(f)).NotTo(BeNil())
	})

	It("makes a ready script pod of its selection, with no opt-out, and writes the Levels of its node", func() {
		got := live("highmem", "node-1")
		p := podOf(got)
		Expect(*p.Spec.RuntimeClassName).To(Equal(kataClass))
		Expect(p.Spec.NodeSelector).To(Equal(map[string]string{"pool": "highmem"}))
		Expect(p.Spec.ActiveDeadlineSeconds).To(BeNil())
		for k := range ws.NoDisrupt {
			Expect(p.Annotations).NotTo(HaveKey(k), "a ready pod holds no work (ADR-0060)")
		}
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionRunning))
		Expect(got.Status.Levels).To(Equal(map[string]string{"fence": "full", "kernel": "own", "node-reach": "isolated", "limits": "full", "privilege": "full"}))
		Expect(metav1.GetControllerOf(got)).To(BeNil(), "a ready pod serves no Workspace")
	})

	It("reads the Levels of a ready script pod again, because no event tells that its node lost a Proof", func() {
		f := live("", "node-1")
		Expect(f.Status.Levels).To(HaveKeyWithValue("kernel", "own"))
		res, err := pass(f)
		Expect(err).NotTo(HaveOccurred())
		Expect(res.RequeueAfter).To(Equal(UnprovenRecheck), "the operator watches no node")

		By("a Trial takes the Proof of the kernel away")
		setNode("node-1", kataClass, map[ws.ProofKey]ws.Level{ws.RequirementFence: ws.LevelFull})
		_, err = pass(f)
		Expect(err).NotTo(HaveOccurred())
		Expect(get(f).Status.Levels).To(Equal(map[string]string{"fence": "full"}))
	})

	It("does not read the Levels again after the take", func() {
		f := live("", "node-1")
		take(f, workspace("ws-taken", "ticket/coder"))
		settle(f)
		res, err := pass(f)
		Expect(err).NotTo(HaveOccurred())
		Expect(res.RequeueAfter).To(BeZero())
	})

	It("holds the pool to its size, and a pod that a Workspace took is not of the pool", func() {
		first := live("", "node-1")
		second := ready(assembly, "")
		res, err := pass(second)
		Expect(err).NotTo(HaveOccurred())
		Expect(res.RequeueAfter).To(Equal(PoolRecheck))
		Expect(get(second).Status.Message).To(ContainSubstring("its size is 1"))
		Expect(podOf(second)).To(BeNil())
		// Another selection has a size of its own.
		other := ready(assembly, "highmem")
		settle(other)
		Expect(podOf(other)).NotTo(BeNil())

		w := workspace("ws-takes", "ticket/coder")
		take(first, w)
		settle(first)
		settle(second)
		Expect(podOf(second)).NotTo(BeNil(), "the pool is filled again")
	})

	It("follows a new converge: the ready pods of the new Assembly do not wait for those of the old one", func() {
		old := live("", "node-1")
		converge(next, func(m map[string]any) {
			fns := m["functions"].(map[string]any)
			fns["image"] = "ghcr.io/snapwich/jr2-orchestrator:0.11.0"
			fns["readyScriptPods"] = []any{map[string]any{"size": 1, "placement": map[string]any{"nodeSelector": map[string]any{"pool": "highmem"}}}}
		})
		f := ready(next, "")
		settle(f)
		p := podOf(f)
		Expect(p).NotTo(BeNil())
		Expect(p.Spec.Containers[0].Image).To(Equal("ghcr.io/snapwich/jr2-orchestrator:0.11.0"))
		Expect(p.Spec.NodeSelector).To(Equal(map[string]string{"pool": "highmem"}))

		By("the Orchestrator deletes the old object, and its pod goes")
		Expect(k8sClient.Delete(ctx, get(old))).To(Succeed())
		_, err := pass(old)
		Expect(err).NotTo(HaveOccurred())
		gone(old)
		Expect(podOf(f).DeletionTimestamp).To(BeNil())

		By("a selection that the new Assembly does not have")
		none := settle(ready(next, "highmem"))
		Expect(none.Status.Phase).To(Equal(jr2v1alpha1.FunctionRefused))
		Expect(none.Status.Message).To(ContainSubstring(`no Workspace with a Script that has the Node class "highmem"`))
	})

	It("refuses a pod of a function for an Assembly with none, and a ready pod for a size of 0", func() {
		converge(next, func(m map[string]any) { delete(m, "functions") })
		for _, f := range []*jr2v1alpha1.Function{query(next), ready(next, "")} {
			got := settle(f)
			Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionRefused))
			Expect(got.Status.Message).To(ContainSubstring("has no Script and no Query"))
		}
		const zero = "000000000000"
		converge(zero, func(m map[string]any) {
			m["functions"].(map[string]any)["readyScriptPods"].([]any)[0].(map[string]any)["size"] = 0
		})
		got := settle(ready(zero, ""))
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionRefused))
		Expect(got.Status.Message).To(ContainSubstring("size 0"))

		By("a converged ConfigMap that is not there yet is a wait")
		late := query("ffffffffffff")
		res, err := pass(late)
		Expect(err).NotTo(HaveOccurred())
		Expect(res.RequeueAfter).NotTo(BeZero())
		Expect(get(late).Status.Phase).To(Equal(jr2v1alpha1.FunctionPending))
		Expect(get(late).Status.Message).To(ContainSubstring("is not in the namespace"))

		By("one that this operator cannot read is a refusal, as for a Workspace")
		converge("ffffffffffff", func(m map[string]any) { m["extra"] = 1 })
		got = settle(late)
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionRefused))
		Expect(got.Status.Message).To(ContainSubstring(`unknown field "extra"`))
	})

	It("gives a taken pod to its Workspace: the owner, and the opt-outs on the live pod", func() {
		f := live("", "node-1")
		p := podOf(f)
		Expect(f.Status.Accepted).To(BeEmpty(), "a ready pod has no take")
		w := workspace("ws-take", "ticket/coder")
		take(f, w)
		got := settle(f)
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionRunning))
		Expect(metav1.IsControlledBy(got, w)).To(BeTrue(), "the garbage collector deletes it with the Workspace object (ADR-0001)")
		after := podOf(f)
		Expect(after.UID).To(Equal(p.UID), "the live pod, and no new one")
		for k, v := range ws.NoDisrupt {
			Expect(after.Annotations).To(HaveKeyWithValue(k, v))
		}
		Expect(got.Status.Pod.IP).To(Equal("10.244.0.7"))
		Expect(got.Status.Accepted).To(Equal(string(w.UID)), "the Orchestrator sends nothing before it (ADR-0001)")

		By("the API server refuses to give it to another Workspace, or back to the pool")
		again := get(f)
		again.Spec.Take = nil
		Expect(k8sClient.Update(ctx, again)).NotTo(Succeed())

		By("its pod goes with the object")
		Expect(k8sClient.Delete(ctx, get(f))).To(Succeed())
		_, err := pass(f)
		Expect(err).NotTo(HaveOccurred())
		gone(f)
	})

	It("makes a pod for its unit when the pool has none, with the selection of the Workspace", func() {
		w := workspace("ws-own-pod", "ticket/coder")
		f := create(jr2v1alpha1.FunctionSpec{Kind: jr2v1alpha1.FunctionScript, Take: takeOf(w)})
		got := settle(f)
		p := podOf(f)
		Expect(p).NotTo(BeNil())
		Expect(metav1.IsControlledBy(got, w)).To(BeTrue())
		Expect(p.Spec.NodeSelector).To(Equal(map[string]string{"kubernetes.io/arch": "amd64"}))
		Expect(p.Spec.Tolerations).To(ContainElement(HaveField("Key", "jr2.dev/sandbox")))
		for k, v := range ws.NoDisrupt {
			Expect(p.Annotations).To(HaveKeyWithValue(k, v), "it serves from its start (ADR-0060)")
		}
		land(p, "node-1")
		run(p, "10.244.0.8")
		got = settle(f)
		Expect(got.Status.Levels).To(HaveKeyWithValue("kernel", "own"))
		Expect(got.Status.Accepted).To(Equal(string(w.UID)))
	})

	It("accepts the take of a pod that it made for a Workspace only when the live node has each Level", func() {
		By("no Proof of the node is known now: the take waits")
		w := workspace("ws-made", "ticket/coder")
		f := create(jr2v1alpha1.FunctionSpec{Kind: jr2v1alpha1.FunctionScript, Take: takeOf(w)})
		settle(f)
		p := podOf(f)
		setNode("node-1", kataClass, nil)
		land(p, "node-1")
		run(p, "10.244.0.8")
		res, err := pass(f)
		Expect(err).NotTo(HaveOccurred())
		Expect(res.RequeueAfter).To(Equal(UnprovenRecheck))
		Expect(get(f).Status.Phase).To(Equal(jr2v1alpha1.FunctionRunning))
		Expect(get(f).Status.Accepted).To(BeEmpty())

		By("the Proofs are there again")
		setNode("node-1", kataClass, allProofs())
		Expect(settle(f).Status.Accepted).To(Equal(string(w.UID)))

		By("a node that lost one Proof")
		f = create(jr2v1alpha1.FunctionSpec{Kind: jr2v1alpha1.FunctionScript, Take: takeOf(w)})
		settle(f)
		low := allProofs()
		delete(low, ws.RequirementKernel)
		setNode("node-1", kataClass, low)
		land(podOf(f), "node-1")
		run(podOf(f), "10.244.0.9")
		got := settle(f)
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionRefused))
		Expect(got.Status.Accepted).To(BeEmpty())
		gone(f)
	})

	It("never gives a Workspace a pod that cannot serve it, and deletes that pod", func() {
		By("another selection")
		f := live("highmem", "node-1")
		take(f, workspace("ws-other-sel", "ticket/coder"))
		got := settle(f)
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionRefused))
		Expect(got.Status.Message).To(ContainSubstring("another selection"))
		gone(f)

		By("Docker access, on a node with a lower Level")
		const docker = "dddddddddddd"
		converge(docker, func(m map[string]any) {
			place := m["workspaces"].(map[string]any)["review"].(map[string]any)["placement"]
			m["functions"].(map[string]any)["readyScriptPods"] = []any{map[string]any{"size": 1, "placement": place}}
		})
		setRecord(map[string]string{"version": ws.ClusterRecordVersion, "runtimeClasses": kataClass,
			"accepted.kernel": "node 2026-12-20", "accepted.node-reach": "open 2026-12-20"})
		low := allProofs()
		delete(low, ws.RequirementKernel)
		setNode("node-low", kataClass, low)
		f = ready(docker, "")
		settle(f)
		p := podOf(f)
		Expect(p).NotTo(BeNil(), get(f).Status.Message)
		land(p, "node-low")
		run(p, "10.244.0.7")
		Expect(settle(f).Status.Levels).NotTo(HaveKey("kernel"))
		w := workspace("ws-docker", "review")
		take(f, w)
		got = settle(f)
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionRefused))
		Expect(got.Status.Message).To(ContainSubstring("node-low"))
		Expect(got.Status.Accepted).To(BeEmpty())
		Expect(metav1.IsControlledBy(got, w)).To(BeTrue(), "the refused object goes with the Workspace too")
		gone(f)
	})

	It("refuses a take by a Workspace object that is not there", func() {
		w := workspace("ws-uid", "ticket/coder")
		other := w.DeepCopy()
		other.UID = "another-uid"
		absent := w.DeepCopy()
		absent.Name = "ws-absent"
		for what, by := range map[string]*jr2v1alpha1.Workspace{"has the UID": other, "is not in the namespace": absent} {
			f := live("highmem", "node-1")
			take(f, by)
			got := settle(f)
			Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionRefused), what)
			Expect(got.Status.Message).To(ContainSubstring(what))
			Expect(metav1.GetControllerOf(got)).To(BeNil())
			gone(f)
		}
	})

	It("makes the pod one time, also when a write does not land", func() {
		By("the create had no answer, and no pod is there")
		lossy := errors.New("the connection was lost")
		c, err := client.NewWithWatch(cfg, client.Options{Scheme: k8sClient.Scheme()})
		Expect(err).NotTo(HaveOccurred())
		r.Client = interceptor.NewClient(c, interceptor.Funcs{Create: func(context.Context, client.WithWatch, client.Object, ...client.CreateOption) error { return lossy }})
		f := query(assembly)
		_, err = pass(f)
		Expect(err).To(MatchError(lossy))
		r.Client = k8sClient
		got := settle(f)
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionLost))
		Expect(got.Status.Lost.Pod).To(Equal("query"))
		Expect(podOf(f)).To(BeNil())

		By("a ready pod that another deletes is Lost")
		f = live("highmem", "node-1")
		Expect(k8sClient.Delete(ctx, podOf(f), client.GracePeriodSeconds(0))).To(Succeed())
		got = settle(f)
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionLost))
		Expect(got.Status.Lost.Pod).To(Equal("script"))
	})

	It("waits while a quota refuses the pod", func() {
		q := &corev1.ResourceQuota{ObjectMeta: metav1.ObjectMeta{Name: "none", Namespace: ns},
			Spec: corev1.ResourceQuotaSpec{Hard: corev1.ResourceList{corev1.ResourcePods: resource.MustParse("0")}}}
		Expect(k8sClient.Create(ctx, q)).To(Succeed())
		q.Status.Hard = q.Spec.Hard
		q.Status.Used = corev1.ResourceList{corev1.ResourcePods: resource.MustParse("0")}
		Expect(k8sClient.Status().Update(ctx, q)).To(Succeed())
		f := query(assembly)
		res, err := pass(f)
		Expect(err).NotTo(HaveOccurred())
		Expect(res.RequeueAfter).NotTo(BeZero())
		got := get(f)
		Expect(got.Status.Phase).To(Equal(jr2v1alpha1.FunctionPending))
		Expect(got.Status.Message).To(ContainSubstring("exceeded quota"))
		Expect(got.Status.Pod).To(BeNil())
	})

	It("deletes no pod that a Function object of the name does not control", func() {
		f := query(assembly)
		settle(f)
		p := podOf(f)
		foreign := p.DeepCopy()
		foreign.ObjectMeta = metav1.ObjectMeta{Name: "foreign", Namespace: ns, Labels: p.Labels}
		Expect(k8sClient.Create(ctx, foreign)).To(Succeed())
		Expect(k8sClient.Delete(ctx, get(f))).To(Succeed())
		_, err := pass(f)
		Expect(err).NotTo(HaveOccurred())
		gone(f)
		Expect(k8sClient.Get(ctx, client.ObjectKeyFromObject(foreign), foreign)).To(Succeed())
		Expect(foreign.DeletionTimestamp).To(BeNil())
	})

	It("runs in a manager with the label-selected cache, woken by its pod", func() {
		mgr, err := ctrl.NewManager(cfg, ctrl.Options{
			Scheme: k8sClient.Scheme(), Cache: CacheOptions(true),
			Metrics: metricsserver.Options{BindAddress: "0"}, HealthProbeBindAddress: "0",
			Controller: ctrlconfig.Controller{SkipNameValidation: ptr.To(true)},
		})
		Expect(err).NotTo(HaveOccurred())
		liveR := &FunctionReconciler{Client: mgr.GetClient(), APIReader: mgr.GetAPIReader(), Scheme: mgr.GetScheme()}
		Expect(liveR.SetupWithManager(mgr)).To(Succeed())
		mctx, stop := context.WithCancel(ctx)
		defer stop()
		go func() { defer GinkgoRecover(); Expect(mgr.Start(mctx)).To(Succeed()) }()

		f := ready(assembly, "")
		Eventually(func() *corev1.Pod { return podOf(f) }, 20*time.Second, 100*time.Millisecond).ShouldNot(BeNil())
		p := podOf(f)
		land(p, "node-1")
		run(p, "10.244.0.7")
		phase := func() jr2v1alpha1.FunctionPhase { return get(f).Status.Phase }
		Eventually(phase, 20*time.Second, 100*time.Millisecond).Should(Equal(jr2v1alpha1.FunctionRunning), "the pod's change woke the object")
		take(f, workspace("ws-live-take", "ticket/coder"))
		Eventually(func() map[string]string { return podOf(f).Annotations }, 20*time.Second, 100*time.Millisecond).
			Should(HaveKeyWithValue("karpenter.sh/do-not-disrupt", "true"))
		Expect(k8sClient.Delete(ctx, get(f))).To(Succeed())
		Eventually(func() bool { p := podOf(f); return p == nil || p.DeletionTimestamp != nil }, 20*time.Second, 100*time.Millisecond).Should(BeTrue())
	})
})
