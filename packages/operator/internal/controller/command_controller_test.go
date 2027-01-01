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
	networkingv1 "k8s.io/api/networking/v1"
	nodev1 "k8s.io/api/node/v1"
	schedulingv1 "k8s.io/api/scheduling/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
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

// The ids of the commands of testdata/converged.json: `deploy` of the Workspace coder, and `lint` of review.
const (
	deployID = "cmd-208cccb5dad21a62"
	lintID   = "cmd-c789a9d24beb2cee"
)

var _ = Describe("Command Controller", func() {
	const assembly = "0123456789ab"
	ctx := context.Background()
	harnessKey := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("h", 32)))
	effectorKey := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("f", 32)))
	orchKey := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("o", 32)))
	const wsValue = "value-0123456789abcdef"
	var (
		ns    string
		keys  *fakeKeys
		wr    *WorkspaceReconciler
		r     *CommandReconciler
		clock time.Time
		seq   int
	)

	BeforeEach(func() {
		seq++
		ns = fmt.Sprintf("cmd-test-%d", seq)
		Expect(k8sClient.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: ns}})).To(Succeed())
		pc := &schedulingv1.PriorityClass{ObjectMeta: metav1.ObjectMeta{Name: "jr2-sandbox"}, Value: 1000}
		if err := k8sClient.Create(ctx, pc); err != nil && !apierrors.IsAlreadyExists(err) {
			Expect(err).NotTo(HaveOccurred())
		}
		setCluster()
		clock = time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)
		keys = &fakeKeys{pub: ws.CustodianPublished{Harness: harnessKey, Effector: effectorKey, CA: testCA}}
		wr = &WorkspaceReconciler{
			Client: k8sClient, APIReader: k8sClient, Scheme: k8sClient.Scheme(), Keys: keys,
			Operator:      ws.Peer{Namespace: "jr2-system", Labels: map[string]string{"control-plane": "controller-manager"}},
			Now:           func() time.Time { return clock },
			CapabilityKey: testCapabilityKey,
		}
		r = &CommandReconciler{Client: k8sClient, APIReader: k8sClient, Scheme: k8sClient.Scheme(), Keys: keys,
			Now: func() time.Time { return clock }}
		b, err := os.ReadFile("../../testdata/converged.json")
		Expect(err).NotTo(HaveOccurred())
		Expect(k8sClient.Create(ctx, &corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{Name: ws.ConvergedName(assembly), Namespace: ns},
			Immutable:  ptr.To(true),
			Data:       map[string]string{ws.ConvergedKey: string(b)},
		})).To(Succeed())
		makeCacheService(ns)
	})

	getWS := func(name string) *jr2v1alpha1.Workspace {
		var w jr2v1alpha1.Workspace
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: name}, &w)).To(Succeed())
		return &w
	}
	getCmd := func(name string) *jr2v1alpha1.Command {
		var c jr2v1alpha1.Command
		err := k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: name}, &c)
		if apierrors.IsNotFound(err) {
			return nil
		}
		Expect(err).NotTo(HaveOccurred())
		return &c
	}
	pod := func(name string) *corev1.Pod {
		var p corev1.Pod
		err := k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: name}, &p)
		if apierrors.IsNotFound(err) {
			return nil
		}
		Expect(err).NotTo(HaveOccurred())
		return &p
	}
	setStatus := func(p *corev1.Pod, phase corev1.PodPhase, ready bool, ip string, extra func(*corev1.PodStatus)) {
		st := corev1.ConditionFalse
		if ready {
			st = corev1.ConditionTrue
		}
		p.Status.Phase = phase
		p.Status.PodIP = ip
		if ip != "" {
			p.Status.PodIPs = []corev1.PodIP{{IP: ip}}
		}
		p.Status.Conditions = []corev1.PodCondition{
			{Type: corev1.PodScheduled, Status: corev1.ConditionTrue},
			{Type: corev1.PodReady, Status: st},
		}
		if extra != nil {
			extra(&p.Status)
		}
		Expect(k8sClient.Status().Update(ctx, p)).To(Succeed())
	}

	// settleWith reconciles with rec until the status of the object stops changing.
	settleWith := func(rec reconcile.Reconciler, name string, read func() any) {
		var last string
		same := 0
		for range 40 {
			_, err := rec.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}})
			Expect(err).NotTo(HaveOccurred())
			b, _ := json.Marshal(read())
			if string(b) == last {
				if same++; same == 2 {
					return
				}
				continue
			}
			same = 0
			last = string(b)
		}
		Fail("the status did not settle")
	}
	settleWS := func(name string) *jr2v1alpha1.Workspace {
		settleWith(wr, name, func() any { w := getWS(name); return []any{w.Status, w.Finalizers} })
		return getWS(name)
	}
	settle := func(name string) *jr2v1alpha1.Command {
		settleWith(r, name, func() any {
			c := getCmd(name)
			if c == nil {
				return nil
			}
			return []any{c.Status, c.OwnerReferences}
		})
		return getCmd(name)
	}

	newWorkspace := func(name string) *jr2v1alpha1.Workspace {
		return &jr2v1alpha1.Workspace{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns},
			Spec: jr2v1alpha1.WorkspaceSpec{
				Assembly: assembly, Workspace: "ticket/coder", Run: "run-1", Path: "ticket/coder",
				Repos:        []jr2v1alpha1.RepoSlot{{Slot: "app", URL: "https://github.com/acme/app.git"}},
				ShutdownTime: metav1.NewTime(clock.Add(30 * time.Minute).Truncate(time.Second)),
				PublicKey:    orchKey, Value: wsValue,
			},
		}
	}
	// readyWS brings a Workspace object to Ready, as the Workspace reconciler does.
	readyWS := func(name string) *jr2v1alpha1.Workspace {
		Expect(k8sClient.Create(ctx, newWorkspace(name))).To(Succeed())
		settleWS(name)
		cust := pod(ws.CustodianPodName(ws.PairID(string(getWS(name).UID))))
		setStatus(cust, corev1.PodRunning, true, "10.244.0.7", nil)
		settleWS(name)
		cr := SandboxObject()
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: name}, cr)).To(Succeed())
		lbls, _, _ := unstructured.NestedStringMap(cr.Object, "spec", "podTemplate", "metadata", "labels")
		sp := &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns, Labels: lbls, OwnerReferences: []metav1.OwnerReference{{
				APIVersion: "agents.x-k8s.io/v1beta1", Kind: "Sandbox", Name: name, UID: cr.GetUID(), Controller: ptr.To(true),
			}}},
			Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "sandbox", Image: "img"}}},
		}
		if class, ok, _ := unstructured.NestedString(cr.Object, "spec", "podTemplate", "spec", "runtimeClassName"); ok {
			sp.Spec.RuntimeClassName = &class
		}
		Expect(k8sClient.Create(ctx, sp)).To(Succeed())
		setStatus(sp, corev1.PodRunning, true, "10.244.0.8", nil)
		w := settleWS(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseReady))
		return w
	}
	newCommand := func(name, workspace, command string) *jr2v1alpha1.Command {
		return &jr2v1alpha1.Command{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns},
			Spec:       jr2v1alpha1.CommandSpec{Workspace: workspace, Command: command, Value: "value-cmd-0123456789abcdef"},
		}
	}
	commandPods := func() []corev1.Pod {
		var l corev1.PodList
		Expect(k8sClient.List(ctx, &l, client.InNamespace(ns), client.MatchingLabels{ws.LabelRole: ws.RoleCommand})).To(Succeed())
		return l.Items
	}
	envOf := func(c corev1.Container) map[string]string {
		m := map[string]string{}
		for _, e := range c.Env {
			m[e.Name] = e.Value
		}
		return m
	}

	It("makes a Command pod that meets Pod Security restricted, in a namespace that enforces it", func() {
		// The test's own stand-in for agent-sandbox's pod is no pod of jr2's, so the level is set
		// after it.
		readyWS("ws-cmd-psa")
		var nsObj corev1.Namespace
		Expect(k8sClient.Get(ctx, types.NamespacedName{Name: ns}, &nsObj)).To(Succeed())
		nsObj.Labels["pod-security.kubernetes.io/enforce"] = "restricted"
		nsObj.Labels["pod-security.kubernetes.io/enforce-version"] = "latest"
		Expect(k8sClient.Update(ctx, &nsObj)).To(Succeed())
		Expect(k8sClient.Create(ctx, newCommand("cmd-psa", "ws-cmd-psa", deployID))).To(Succeed())
		c := settle("cmd-psa")
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandPending), c.Status.Message)
		Expect(commandPods()).To(HaveLen(1), "the API server admitted the Command pod")
	})

	It("refuses a Command while the RuntimeClass of its Sandbox is gone, and runs no pod on another runtime in its place", func() {
		readyWS("ws-cmd-class")
		Expect(k8sClient.Create(ctx, newCommand("cmd-class", "ws-cmd-class", deployID))).To(Succeed())
		settle("cmd-class")
		pods := commandPods()
		Expect(pods).To(HaveLen(1))
		Expect(*pods[0].Spec.RuntimeClassName).To(Equal(kataClass))

		By("the RuntimeClass is gone: the next Command is refused, and no pod runs on another runtime in its place")
		Expect(k8sClient.Delete(ctx, &nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: kataClass}})).To(Succeed())
		Expect(k8sClient.Create(ctx, newCommand("cmd-class-2", "ws-cmd-class", deployID))).To(Succeed())
		c := settle("cmd-class-2")
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandRefused))
		Expect(c.Status.Message).To(ContainSubstring("the cluster has no RuntimeClass kata-jr2"))
		Expect(commandPods()).To(HaveLen(1))
	})

	It("gives a Command pod the RuntimeClass of its live Sandbox, and the nodes with the Proofs for it, whatever the record prefers now", func() {
		readyWS("ws-cmd-same")
		acmeVM := &nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: "acme-vm"}, Handler: "acme"}
		Expect(k8sClient.Create(ctx, acmeVM)).To(Succeed())
		DeferCleanup(func() { Expect(k8sClient.Delete(ctx, acmeVM)).To(Succeed()) })
		setNode("node-acme-vm", "acme-vm", allProofs())
		setRecord(map[string]string{"version": "1", "runtimeClasses": "acme-vm\nkata-jr2"})
		Expect(k8sClient.Create(ctx, newCommand("cmd-same", "ws-cmd-same", deployID))).To(Succeed())
		settle("cmd-same")
		pods := commandPods()
		Expect(pods).To(HaveLen(1))
		Expect(*pods[0].Spec.RuntimeClassName).To(Equal(kataClass))
		terms := pods[0].Spec.Affinity.NodeAffinity.RequiredDuringSchedulingIgnoredDuringExecution.NodeSelectorTerms
		Expect(terms).To(HaveLen(1))
		Expect(terms[0].MatchExpressions).To(HaveLen(5))
		for _, e := range terms[0].MatchExpressions {
			Expect(e.Key).To(HaveSuffix("/" + kataClass))
		}

		By("a record that no longer names the Sandbox's RuntimeClass gives no Command pod")
		setRecord(map[string]string{"version": "1", "runtimeClasses": "acme-vm"})
		Expect(k8sClient.Create(ctx, newCommand("cmd-same-2", "ws-cmd-same", deployID))).To(Succeed())
		c := settle("cmd-same-2")
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandRefused))
		Expect(c.Status.Message).To(ContainSubstring("does not name it"))

		By("a record that is not valid is a wait")
		setRecord(map[string]string{"version": "2"})
		Expect(k8sClient.Create(ctx, newCommand("cmd-same-3", "ws-cmd-same", deployID))).To(Succeed())
		c = settle("cmd-same-3")
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandPending))
		Expect(c.Status.Message).To(ContainSubstring("version"))
		Expect(commandPods()).To(HaveLen(1))
	})

	It("reads the per-run Repos of the Workspace object: a Command pod of one with a Repo Slot lands where /work takes a default ACL (ADR-0005)", func() {
		// The facts bind no Repo, so only the per-run ones say that the Workspace has a Repo Slot.
		asked := func(name string, repos []jr2v1alpha1.RepoSlot) []string {
			readyWS(name)
			live := getWS(name)
			live.Spec.Repos = repos
			in := &ws.Input{WS: live, F: &ws.WorkspaceFacts{}}
			_, stop, err := r.nodes(ctx, newCommand("cmd-"+name, name, deployID), live, in)
			Expect(err).NotTo(HaveOccurred())
			Expect(stop).To(BeFalse())
			var values []string
			for _, n := range in.Nodes.Needs {
				if n.Requirement == ws.FunctionWork {
					for _, l := range n.Levels {
						values = append(values, string(l))
					}
				}
			}
			return values
		}
		Expect(asked("ws-cmd-slot", []jr2v1alpha1.RepoSlot{{Slot: "app"}})).To(Equal([]string{"full"}))
		Expect(asked("ws-cmd-bare", nil)).To(Equal([]string{"full", "group"}))
	})

	It("tells which Proof no node has while a Command pod waits for it (ADR-0052)", func() {
		readyWS("ws-cmd-unproven")
		Expect(k8sClient.Create(ctx, newCommand("cmd-unproven", "ws-cmd-unproven", deployID))).To(Succeed())
		settle("cmd-unproven")
		pods := commandPods()
		Expect(pods).To(HaveLen(1))
		Expect(k8sClient.DeleteAllOf(ctx, &corev1.Node{})).To(Succeed())
		some := allProofs()
		delete(some, ws.RequirementFence)
		setNode("node-1", kataClass, some)
		pods[0].Status.Phase = corev1.PodPending
		pods[0].Status.Conditions = []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: "Unschedulable", Message: "0/1 nodes are available"}}
		Expect(k8sClient.Status().Update(ctx, &pods[0])).To(Succeed())
		c := settle("cmd-unproven")
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandPending))
		Expect(c.Status.Message).To(ContainSubstring("the Proof of fence for the RuntimeClass kata-jr2"))
		Expect(c.Status.Message).To(ContainSubstring("`jr2 cluster prove`"))
		Expect(c.Status.Message).To(ContainSubstring("0/1 nodes are available"))
	})

	It("makes one Command pod from the converged ConfigMap, behind the Fence of its Workspace, and copies its state", func() {
		w := readyWS("ws-cmd")
		Expect(k8sClient.Create(ctx, newCommand("cmd-deploy", "ws-cmd", deployID))).To(Succeed())
		c := settle("cmd-deploy")

		By("the Command object is tied to its Workspace object, so a release takes it")
		ref := metav1.GetControllerOf(c)
		Expect(ref).NotTo(BeNil())
		Expect(ref.UID).To(Equal(w.UID))
		Expect(ref.Kind).To(Equal("Workspace"))
		Expect(*ref.BlockOwnerDeletion).To(BeTrue())

		By("one pod, owned by the Command object, recorded by its name and UID")
		pods := commandPods()
		Expect(pods).To(HaveLen(1))
		p := pods[0]
		Expect(p.Name).To(Equal(ws.CommandPodName(string(c.UID))))
		Expect(metav1.IsControlledBy(&p, c)).To(BeTrue())
		Expect(c.Status.Pod.Name).To(Equal(p.Name))
		Expect(c.Status.Pod.UID).To(Equal(string(p.UID)))
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandPending))

		By("each field of the pod")
		pair := w.Status.Pair
		Expect(p.Labels).To(Equal(map[string]string{
			ws.LabelPair: pair, ws.LabelRole: ws.RoleCommand, ws.LabelRun: "run-1", ws.LabelWorkspace: "ticket-coder",
			ws.LabelManagedBy: ws.ManagedBy, ws.LabelCommand: "cmd-deploy",
		}))
		s := p.Spec
		Expect(s.Containers).To(HaveLen(1))
		cc := s.Containers[0]
		Expect(cc.Image).To(Equal("registry.local/jr2-demo/deploy@sha256:7777777777777777777777777777777777777777777777777777777777777777"))
		Expect(cc.Command).To(Equal([]string{ws.GuestBinary}))
		e := envOf(cc)
		Expect(e[ws.EnvGuestEffector]).To(Equal(w.Status.Custodian.Address + ":7444"))
		Expect(e[ws.EnvGuestEffectorKey]).To(Equal(effectorKey))
		Expect(e[ws.EnvGuestEffectorValue]).To(Equal("value-cmd-0123456789abcdef"))
		Expect(e).NotTo(HaveKey(ws.EnvGuestValue))
		Expect(e).NotTo(HaveKey(ws.EnvGuestHarness))
		Expect(e).NotTo(HaveKey(ws.EnvGuestHarnessKey))
		Expect(e["AWS_REGION"]).To(Equal("eu-west-1"))
		Expect(e["HOME"]).To(Equal(ws.FallbackHome))
		Expect(cc.Resources.Limits.Cpu().String()).To(Equal("2"))
		Expect(cc.Resources.Limits.Memory().String()).To(Equal("3Gi"))
		Expect(cc.Resources.Requests.Cpu().String()).To(Equal("2"))
		Expect(envOf(s.InitContainers[0])[ws.EnvSandboxCA]).To(Equal(testCA))
		Expect(s.InitContainers[0].Image).To(ContainSubstring("jr2-guest"))
		Expect(s.DNSPolicy).To(Equal(corev1.DNSNone))
		Expect(s.DNSConfig.Nameservers).To(Equal([]string{w.Status.Custodian.Address}))
		Expect(*s.RuntimeClassName).To(Equal("kata-jr2"))
		Expect(s.NodeSelector).To(HaveKeyWithValue("kubernetes.io/arch", "amd64"))
		Expect(s.Tolerations).To(ContainElement(corev1.Toleration{Key: "jr2.dev/sandbox", Operator: corev1.TolerationOpExists, Effect: corev1.TaintEffectNoSchedule}))
		Expect(s.RestartPolicy).To(Equal(corev1.RestartPolicyNever))
		Expect(*s.ActiveDeadlineSeconds).To(Equal(int64(960)))
		Expect(*s.AutomountServiceAccountToken).To(BeFalse())
		var secretVols int
		for _, v := range s.Volumes {
			Expect(v.Secret).To(BeNil(), "no whole Secret")
			if v.Projected != nil {
				secretVols++
				Expect(v.Projected.Sources).To(HaveLen(1))
				Expect(v.Projected.Sources[0].Secret.Name).To(Equal("jr2-effector-ticket-coder"))
				Expect(v.Projected.Sources[0].Secret.Items).To(Equal([]corev1.KeyToPath{{Key: "aws", Path: "aws"}}))
			}
		}
		Expect(secretVols).To(Equal(1), "only the secret that the command names")

		By("the pod's labels are the ones that the pair's Command policy selects, and the Custodian admits")
		var cmdp, cp networkingv1.NetworkPolicy
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.CommandPolicyName(pair)}, &cmdp)).To(Succeed())
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.CustodianPolicyName(pair)}, &cp)).To(Succeed())
		Expect(labels.SelectorFromSet(cmdp.Spec.PodSelector.MatchLabels).Matches(labels.Set(p.Labels))).To(BeTrue())
		var sp networkingv1.NetworkPolicy
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.SandboxPolicyName(pair)}, &sp)).To(Succeed())
		Expect(labels.SelectorFromSet(sp.Spec.PodSelector.MatchLabels).Matches(labels.Set(p.Labels))).To(BeFalse(),
			"the Sandbox's policy is not the Command pod's")
		admitted := 0
		for _, rule := range cp.Spec.Ingress {
			if labels.SelectorFromSet(rule.From[0].PodSelector.MatchLabels).Matches(labels.Set(p.Labels)) && rule.From[0].NamespaceSelector == nil {
				admitted++
				for _, port := range rule.Ports {
					Expect(port.Port.IntVal).NotTo(Equal(int32(ws.PortGuestHarness)))
				}
			}
		}
		Expect(admitted).To(Equal(1), "one rule of the Custodian's policy admits the Command pod")

		By("the containers' states, then Running, then Succeeded, a last phase")
		setStatus(&p, corev1.PodPending, false, "", func(st *corev1.PodStatus) {
			st.Conditions[0] = corev1.PodCondition{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: "Unschedulable", Message: "0/3 nodes are available"}
			st.ContainerStatuses = []corev1.ContainerStatus{{Name: "command", State: corev1.ContainerState{
				Waiting: &corev1.ContainerStateWaiting{Reason: "ImagePullBackOff", Message: strings.Repeat("x", 9000)}}}}
		})
		c = settle("cmd-deploy")
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandPending))
		Expect(c.Status.Message).To(ContainSubstring("0/3 nodes are available"))
		Expect(c.Status.Pod.Containers[0].Waiting.Reason).To(Equal("ImagePullBackOff"))
		Expect(c.Status.Pod.Containers[0].Waiting.Message).To(HaveLen(ws.MaxMessage))
		p = *pod(p.Name)
		setStatus(&p, corev1.PodRunning, true, "10.244.0.9", nil)
		Expect(settle("cmd-deploy").Status.Phase).To(Equal(jr2v1alpha1.CommandRunning))
		p = *pod(p.Name)
		setStatus(&p, corev1.PodSucceeded, false, "10.244.0.9", func(st *corev1.PodStatus) {
			st.ContainerStatuses = []corev1.ContainerStatus{{Name: "command", State: corev1.ContainerState{
				Terminated: &corev1.ContainerStateTerminated{Reason: "Completed", ExitCode: 0}}}}
		})
		c = settle("cmd-deploy")
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandSucceeded))
		Expect(c.Status.Pod.Containers[0].LastEnd.Reason).To(Equal("Completed"))
		Expect(k8sClient.Delete(ctx, pod(p.Name), client.GracePeriodSeconds(0))).To(Succeed())
		Expect(settle("cmd-deploy").Status.Phase).To(Equal(jr2v1alpha1.CommandSucceeded), "no phase after a last phase")
		Expect(commandPods()).To(BeEmpty(), "no second pod")
		Expect(keys.ips).To(ContainElement("10.244.0.7"), "the keys are read from the Custodian pod")
	})

	It("judges a pod that failed Failed, with its reason", func() {
		readyWS("ws-fail")
		Expect(k8sClient.Create(ctx, newCommand("cmd-fail", "ws-fail", deployID))).To(Succeed())
		c := settle("cmd-fail")
		p := pod(c.Status.Pod.Name)
		setStatus(p, corev1.PodFailed, false, "", func(st *corev1.PodStatus) {
			st.Reason = "DeadlineExceeded"
			st.Message = "Pod was active on the node longer than the specified deadline"
		})
		c = settle("cmd-fail")
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandFailed))
		Expect(c.Status.Message).To(ContainSubstring("DeadlineExceeded"))
	})

	It("makes one pod only: a pod that is gone is Lost, and no second pod is made", func() {
		readyWS("ws-once")
		Expect(k8sClient.Create(ctx, newCommand("cmd-once", "ws-once", deployID))).To(Succeed())
		c := settle("cmd-once")
		for range 5 {
			_, err := r.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: "cmd-once"}})
			Expect(err).NotTo(HaveOccurred())
		}
		Expect(commandPods()).To(HaveLen(1))
		first := pod(c.Status.Pod.Name)
		Expect(k8sClient.Delete(ctx, first, client.GracePeriodSeconds(0))).To(Succeed())
		c = settle("cmd-once")
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandLost))
		Expect(c.Status.Lost.Reason).To(Equal("PodDeleted"))
		Expect(c.Status.Lost.UID).To(Equal(string(first.UID)))
		Expect(commandPods()).To(BeEmpty())
	})

	It("makes one pod only after a failed status write loses the record of the first", func() {
		readyWS("ws-lossy")
		Expect(k8sClient.Create(ctx, newCommand("cmd-lossy", "ws-lossy", deployID))).To(Succeed())
		armed := false
		wc, err := client.NewWithWatch(cfg, client.Options{Scheme: k8sClient.Scheme()})
		Expect(err).NotTo(HaveOccurred())
		lc := interceptor.NewClient(wc, interceptor.Funcs{
			Create: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
				if err := c.Create(ctx, obj, opts...); err != nil {
					return err
				}
				if _, ok := obj.(*corev1.Pod); ok {
					armed = true
				}
				return nil
			},
			SubResourcePatch: func(ctx context.Context, c client.Client, sub string, obj client.Object, patch client.Patch, opts ...client.SubResourcePatchOption) error {
				if armed {
					armed = false
					return errors.New("the status write is lost")
				}
				return c.SubResource(sub).Patch(ctx, obj, patch, opts...)
			},
		})
		lossy := &CommandReconciler{Client: lc, APIReader: k8sClient, Scheme: k8sClient.Scheme(), Keys: keys, Now: r.Now}
		for i := 0; len(commandPods()) == 0; i++ {
			Expect(i).To(BeNumerically("<", 20))
			_, _ = lossy.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: "cmd-lossy"}})
		}
		c := getCmd("cmd-lossy")
		Expect(c.Status.Pod).NotTo(BeNil(), "the intent landed before the create")
		Expect(c.Status.Pod.UID).To(BeEmpty(), "the write of the UID after the create was lost")

		By("a pass that finds the pod records it, and no second one is made")
		c = settle("cmd-lossy")
		Expect(commandPods()).To(HaveLen(1))
		Expect(c.Status.Pod.UID).To(Equal(string(commandPods()[0].UID)))

		By("the same, when the pod is gone before the pass")
		Expect(k8sClient.Create(ctx, newCommand("cmd-lossy2", "ws-lossy", deployID))).To(Succeed())
		armed = false
		for i := 0; len(commandPods()) < 2; i++ {
			Expect(i).To(BeNumerically("<", 20))
			_, _ = lossy.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: "cmd-lossy2"}})
		}
		c2 := getCmd("cmd-lossy2")
		Expect(c2.Status.Pod.UID).To(BeEmpty())
		Expect(k8sClient.Delete(ctx, pod(c2.Status.Pod.Name), client.GracePeriodSeconds(0))).To(Succeed())
		c2 = settle("cmd-lossy2")
		Expect(c2.Status.Phase).To(Equal(jr2v1alpha1.CommandLost))
		Expect(pod(ws.CommandPodName(string(c2.UID)))).To(BeNil(), "a second pod is made")
	})

	It("refuses each Command object that it cannot make a pod for, and makes nothing", func() {
		readyWS("ws-ref")
		Expect(k8sClient.Create(ctx, newWorkspace("ws-pending"))).To(Succeed())
		settleWS("ws-pending")
		Expect(getWS("ws-pending").Status.Phase).To(Equal(jr2v1alpha1.PhasePending))

		cases := map[string]struct {
			cmd  *jr2v1alpha1.Command
			want string
		}{
			"cmd-no-ws":     {newCommand("cmd-no-ws", "ws-absent", deployID), `"ws-absent" is not in the namespace`},
			"cmd-not-ready": {newCommand("cmd-not-ready", "ws-pending", deployID), "is not Ready"},
			"cmd-no-id":     {newCommand("cmd-no-id", "ws-ref", "cmd-0000000000000000"), "has no command cmd-0000000000000000"},
			"cmd-other-ws":  {newCommand("cmd-other-ws", "ws-ref", lintID), "has no command " + lintID},
			"cmd-ws-value": {func() *jr2v1alpha1.Command {
				c := newCommand("cmd-ws-value", "ws-ref", deployID)
				c.Spec.Value = wsValue
				return c
			}(), "is the value of the Workspace object"},
			"cmd-effector-value": {func() *jr2v1alpha1.Command {
				c := newCommand("cmd-effector-value", "ws-ref", deployID)
				_, c.Spec.Value = ws.GuestValues(wsValue)
				return c
			}(), "is a value of the Custodian of the Workspace object"},
			"cmd-harness-value": {func() *jr2v1alpha1.Command {
				c := newCommand("cmd-harness-value", "ws-ref", deployID)
				c.Spec.Value, _ = ws.GuestValues(wsValue)
				return c
			}(), "is a value of the Custodian of the Workspace object"},
			"cmd-foreign-owner": {func() *jr2v1alpha1.Command {
				c := newCommand("cmd-foreign-owner", "ws-ref", deployID)
				c.OwnerReferences = []metav1.OwnerReference{{APIVersion: "v1", Kind: "ConfigMap", Name: "x", UID: "u", Controller: ptr.To(true)}}
				return c
			}(), "has the controller ConfigMap x"},
		}
		for name, tc := range cases {
			Expect(k8sClient.Create(ctx, tc.cmd)).To(Succeed(), name)
			c := settle(name)
			Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandRefused), name)
			Expect(c.Status.Message).To(ContainSubstring(tc.want), name)
			Expect(c.Status.Pod).To(BeNil(), name)
		}
		Expect(commandPods()).To(BeEmpty())

		By("Refused is a last phase: a Workspace that becomes Ready later does not change it")
		Expect(k8sClient.Create(ctx, newWorkspace("ws-absent"))).To(Succeed())
		Expect(settle("cmd-no-ws").Status.Phase).To(Equal(jr2v1alpha1.CommandRefused))
		Expect(commandPods()).To(BeEmpty())
	})

	It("refuses a Command while its Workspace object, Custodian pod or Service is not the recorded one, and makes nothing", func() {
		// Each guard stops a confused deputy or a race: a Command pod is made only beside the
		// Custodian that its Workspace object controls and records (ADR-0001, ADR-0068, ADR-0084).
		custodianOf := func(w *jr2v1alpha1.Workspace) *corev1.Pod { return pod(ws.CustodianPodName(w.Status.Pair)) }
		svcKey := func(w *jr2v1alpha1.Workspace) types.NamespacedName {
			return types.NamespacedName{Namespace: ns, Name: ws.ServiceName(w.Status.Pair)}
		}
		writeStatus := func(w *jr2v1alpha1.Workspace, edit func(*jr2v1alpha1.WorkspaceStatus)) {
			edit(&w.Status)
			Expect(k8sClient.Status().Update(ctx, w)).To(Succeed())
		}
		const hold = "test.jr2.dev/hold"
		var held []client.Object
		cases := []struct {
			name    string
			prepare func(w *jr2v1alpha1.Workspace)
			created func(c *jr2v1alpha1.Command)
			want    string
		}{
			{name: "deleting", want: "is being deleted", prepare: func(w *jr2v1alpha1.Workspace) {
				// A release that races the create: the object has a deletionTimestamp and its
				// status is still Ready.
				w.Finalizers = append(w.Finalizers, hold)
				Expect(k8sClient.Update(ctx, w)).To(Succeed())
				Expect(k8sClient.Delete(ctx, w)).To(Succeed())
				Expect(getWS(w.Name).DeletionTimestamp).NotTo(BeNil())
				Expect(getWS(w.Name).Status.Phase).To(Equal(jr2v1alpha1.PhaseReady))
				held = append(held, getWS(w.Name))
			}},
			{name: "forged-pair", want: "pair id that is not its own", prepare: func(w *jr2v1alpha1.Workspace) {
				writeStatus(w, func(s *jr2v1alpha1.WorkspaceStatus) { s.Pair = ws.PairID("another-uid") })
			}},
			{name: "no-custodian", want: "records no Custodian", prepare: func(w *jr2v1alpha1.Workspace) {
				writeStatus(w, func(s *jr2v1alpha1.WorkspaceStatus) { s.Custodian = nil })
			}},
			{name: "forged-custodian-uid", want: "is not the recorded pod", prepare: func(w *jr2v1alpha1.Workspace) {
				writeStatus(w, func(s *jr2v1alpha1.WorkspaceStatus) { s.Custodian.Pod.UID = "00000000-0000-0000-0000-000000000000" })
			}},
			{name: "custodian-deleted", want: "is not the recorded pod", prepare: func(w *jr2v1alpha1.Workspace) {
				Expect(k8sClient.Delete(ctx, custodianOf(w), client.GracePeriodSeconds(0))).To(Succeed())
				Expect(custodianOf(w)).To(BeNil())
			}},
			{name: "custodian-replaced", want: "is not the recorded pod", prepare: func(w *jr2v1alpha1.Workspace) {
				// Another pod of the same name, owned by the same Workspace object, with the same
				// address: only its UID differs from the record.
				old := custodianOf(w)
				Expect(k8sClient.Delete(ctx, old, client.GracePeriodSeconds(0))).To(Succeed())
				p := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: old.Name, Namespace: ns, Labels: old.Labels,
					OwnerReferences: old.OwnerReferences}, Spec: old.Spec}
				Expect(k8sClient.Create(ctx, p)).To(Succeed())
				setStatus(p, corev1.PodRunning, true, old.Status.PodIP, nil)
				Expect(string(custodianOf(w).UID)).NotTo(Equal(w.Status.Custodian.Pod.UID))
			}},
			{name: "custodian-terminating", want: "is not the recorded pod", prepare: func(w *jr2v1alpha1.Workspace) {
				p := custodianOf(w)
				p.Finalizers = append(p.Finalizers, hold)
				Expect(k8sClient.Update(ctx, p)).To(Succeed())
				Expect(k8sClient.Delete(ctx, p)).To(Succeed())
				Expect(custodianOf(w).DeletionTimestamp).NotTo(BeNil())
				held = append(held, custodianOf(w))
			}},
			{name: "service-gone", want: "Service of the Workspace object", prepare: func(w *jr2v1alpha1.Workspace) {
				Expect(k8sClient.Delete(ctx, &corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: svcKey(w).Name, Namespace: ns}})).To(Succeed())
			}},
			{name: "service-other-controller", want: "is not the Workspace object's, or has no address", prepare: func(w *jr2v1alpha1.Workspace) {
				var svc corev1.Service
				Expect(k8sClient.Get(ctx, svcKey(w), &svc)).To(Succeed())
				svc.OwnerReferences = []metav1.OwnerReference{{APIVersion: "v1", Kind: "ConfigMap", Name: "x", UID: "u", Controller: ptr.To(true)}}
				Expect(k8sClient.Update(ctx, &svc)).To(Succeed())
			}},
			{name: "service-headless", want: "is not the Workspace object's, or has no address", prepare: func(w *jr2v1alpha1.Workspace) {
				// The ClusterIP is fixed at create, so the Service is made again with none.
				var svc corev1.Service
				Expect(k8sClient.Get(ctx, svcKey(w), &svc)).To(Succeed())
				Expect(k8sClient.Delete(ctx, &svc)).To(Succeed())
				spec := *svc.Spec.DeepCopy()
				spec.ClusterIP, spec.ClusterIPs = corev1.ClusterIPNone, nil
				Expect(k8sClient.Create(ctx, &corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: svc.Name, Namespace: ns,
					Labels: svc.Labels, OwnerReferences: svc.OwnerReferences}, Spec: spec})).To(Succeed())
			}},
			{name: "pod-squatted", want: "not owned by this Command", created: func(c *jr2v1alpha1.Command) {
				// A pod under the Command pod's name, made before the operator's create, and owned
				// by no Command object.
				Expect(k8sClient.Create(ctx, &corev1.Pod{
					ObjectMeta: metav1.ObjectMeta{Name: ws.CommandPodName(string(c.UID)), Namespace: ns},
					Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "c", Image: "img"}}},
				})).To(Succeed())
			}},
		}
		for _, tc := range cases {
			wsName, cmdName := "ws-g-"+tc.name, "cmd-g-"+tc.name
			w := readyWS(wsName)
			if tc.prepare != nil {
				tc.prepare(getWS(w.Name))
			}
			keys.mu.Lock()
			reads := keys.calls
			keys.mu.Unlock()
			Expect(k8sClient.Create(ctx, newCommand(cmdName, wsName, deployID))).To(Succeed(), tc.name)
			if tc.created != nil {
				tc.created(getCmd(cmdName))
			}
			c := settle(cmdName)
			Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandRefused), tc.name+": "+c.Status.Message)
			Expect(c.Status.Message).To(ContainSubstring(tc.want), tc.name)
			Expect(c.Status.Pod).To(BeNil(), tc.name)
			Expect(commandPods()).To(BeEmpty(), tc.name)
			if tc.created != nil {
				squat := pod(ws.CommandPodName(string(c.UID)))
				Expect(squat).NotTo(BeNil(), "the pod that is not the Command's is untouched")
				Expect(squat.OwnerReferences).To(BeEmpty(), "the operator does not take a pod that it did not make")
			}
			keys.mu.Lock()
			Expect(keys.calls).To(Equal(reads), tc.name+": the Command reconciler read no keys")
			keys.mu.Unlock()
		}
		for _, o := range held {
			Expect(k8sClient.Get(ctx, client.ObjectKeyFromObject(o), o)).To(Succeed())
			o.SetFinalizers(nil)
			Expect(k8sClient.Update(ctx, o)).To(Succeed())
		}
	})

	It("refuses a Command whose Workspace's status holds keys that its Custodian pod does not publish", func() {
		w := readyWS("ws-forged")
		w.Status.Custodian.Keys.Effector = base64.StdEncoding.EncodeToString([]byte(strings.Repeat("e", 32)))
		Expect(k8sClient.Status().Update(ctx, w)).To(Succeed())
		Expect(k8sClient.Create(ctx, newCommand("cmd-forged", "ws-forged", deployID))).To(Succeed())
		c := settle("cmd-forged")
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandRefused))
		Expect(c.Status.Message).To(ContainSubstring("does not publish"))
		Expect(commandPods()).To(BeEmpty())
	})

	It("refuses a forged status pod of a Command object", func() {
		readyWS("ws-forged-pod")
		Expect(k8sClient.Create(ctx, newCommand("cmd-forged-pod", "ws-forged-pod", deployID))).To(Succeed())
		c := getCmd("cmd-forged-pod")
		c.Status.Pod = &jr2v1alpha1.PodState{Name: "ws-forged-pod"} // the Sandbox's pod
		Expect(k8sClient.Status().Update(ctx, c)).To(Succeed())
		c = settle("cmd-forged-pod")
		Expect(c.Status.Phase).To(Equal(jr2v1alpha1.CommandRefused))
		Expect(pod("ws-forged-pod")).NotTo(BeNil(), "the Sandbox's pod is untouched")
		Expect(commandPods()).To(BeEmpty())
	})

	It("waits while the pair has the most Command pods that live at one time", func() {
		readyWS("ws-many")
		for i := range MaxCommandPods + 1 {
			name := fmt.Sprintf("cmd-many-%d", i)
			Expect(k8sClient.Create(ctx, newCommand(name, "ws-many", deployID))).To(Succeed())
			settle(name)
		}
		Expect(commandPods()).To(HaveLen(MaxCommandPods))
		last := getCmd(fmt.Sprintf("cmd-many-%d", MaxCommandPods))
		Expect(last.Status.Phase).To(Equal(jr2v1alpha1.CommandPending))
		Expect(last.Status.Message).To(ContainSubstring("the most that live at one time"))

		By("a pod that ended frees its place")
		first := pod(getCmd("cmd-many-0").Status.Pod.Name)
		setStatus(first, corev1.PodSucceeded, false, "", nil)
		Expect(settle(last.Name).Status.Pod).NotTo(BeNil())
		Expect(commandPods()).To(HaveLen(MaxCommandPods + 1))
	})

	It("lets the release of its Workspace take its Command pods", func() {
		w := readyWS("ws-release")
		Expect(k8sClient.Create(ctx, newCommand("cmd-release", "ws-release", deployID))).To(Succeed())
		c := settle("cmd-release")
		Expect(pod(c.Status.Pod.Name)).NotTo(BeNil())
		Expect(k8sClient.Delete(ctx, w)).To(Succeed())
		for i := 0; ; i++ {
			Expect(i).To(BeNumerically("<", 40))
			_, err := wr.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: "ws-release"}})
			Expect(err).NotTo(HaveOccurred())
			var got jr2v1alpha1.Workspace
			if apierrors.IsNotFound(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: "ws-release"}, &got)) {
				break
			}
		}
		Expect(pod(c.Status.Pod.Name)).To(BeNil(), "the Workspace's teardown waits for its Command pods")
		// envtest runs no garbage collector: the owner reference is what lets the cluster's
		// collector delete the Command object.
		Expect(metav1.GetControllerOf(getCmd("cmd-release")).UID).To(Equal(w.UID))
	})

	It("refuses a Command object whose fields are wrong, and has no field to choose an image or a Secret", func() {
		bad := map[string]func(*jr2v1alpha1.Command){
			"another namespace's Workspace": func(c *jr2v1alpha1.Command) { c.Spec.Workspace = "other-ns/ws" },
			"no workspace":                  func(c *jr2v1alpha1.Command) { c.Spec.Workspace = "" },
			"no command":                    func(c *jr2v1alpha1.Command) { c.Spec.Command = "" },
			"a slot in place of the id":     func(c *jr2v1alpha1.Command) { c.Spec.Command = "deploy" },
			"a short value":                 func(c *jr2v1alpha1.Command) { c.Spec.Value = "short" },
			"a value with a space":          func(c *jr2v1alpha1.Command) { c.Spec.Value = "value 0123456789abcdef" },
			"a name with a dot":             func(c *jr2v1alpha1.Command) { c.Name = "a.b" },
			"a name above 63":               func(c *jr2v1alpha1.Command) { c.Name = strings.Repeat("a", 64) },
		}
		for what, edit := range bad {
			c := newCommand("cmd-bad", "ws", deployID)
			edit(c)
			Expect(k8sClient.Create(ctx, c)).NotTo(Succeed(), what)
		}

		By("a field to choose an image, a Secret or a Size is no field")
		u := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "jr2.dev/v1alpha1", "kind": "Command",
			"metadata": map[string]any{"name": "cmd-image", "namespace": ns},
			"spec": map[string]any{"workspace": "ws", "command": deployID, "value": "value-cmd-0123456789abcdef",
				"image": "evil/image", "secrets": []any{"jr2-git-push-acme"}, "size": map[string]any{"cpu": "64"}},
		}}
		err := k8sClient.Create(ctx, u, client.FieldValidation("Strict"))
		Expect(err).To(HaveOccurred())
		Expect(err.Error()).To(ContainSubstring("spec.image"))
		Expect(k8sClient.Create(ctx, u)).To(Succeed())
		got := getCmd("cmd-image")
		raw, _ := json.Marshal(got.Spec)
		Expect(string(raw)).NotTo(ContainSubstring("evil"), "the API server prunes a field that the schema does not hold")

		By("a change of a field that is fixed at create")
		c := newCommand("cmd-fixed", "ws", deployID)
		Expect(k8sClient.Create(ctx, c)).To(Succeed())
		for what, edit := range map[string]func(*jr2v1alpha1.Command){
			"workspace": func(c *jr2v1alpha1.Command) { c.Spec.Workspace = "ws2" },
			"command":   func(c *jr2v1alpha1.Command) { c.Spec.Command = lintID },
			"value":     func(c *jr2v1alpha1.Command) { c.Spec.Value = "value-cmd-ffffffffffffffff" },
		} {
			c := getCmd("cmd-fixed")
			edit(c)
			Expect(k8sClient.Update(ctx, c)).NotTo(Succeed(), what)
		}
	})

	It("runs in a manager with the label-selected cache, woken by its pod", func() {
		mgr, err := ctrl.NewManager(cfg, ctrl.Options{
			Scheme: k8sClient.Scheme(), Cache: CacheOptions(true),
			Metrics: metricsserver.Options{BindAddress: "0"}, HealthProbeBindAddress: "0",
			Controller: ctrlconfig.Controller{SkipNameValidation: ptr.To(true)},
		})
		Expect(err).NotTo(HaveOccurred())
		live := &CommandReconciler{Client: mgr.GetClient(), APIReader: mgr.GetAPIReader(), Scheme: mgr.GetScheme(), Keys: keys}
		Expect(live.SetupWithManager(mgr)).To(Succeed())
		mctx, stop := context.WithCancel(ctx)
		defer stop()
		go func() { defer GinkgoRecover(); Expect(mgr.Start(mctx)).To(Succeed()) }()

		readyWS("ws-live-cmd")
		Expect(k8sClient.Create(ctx, newCommand("cmd-live", "ws-live-cmd", deployID))).To(Succeed())
		Eventually(func() int { return len(commandPods()) }, 20*time.Second, 100*time.Millisecond).Should(Equal(1))
		p := commandPods()[0]
		setStatus(&p, corev1.PodRunning, true, "10.244.0.9", nil)
		Eventually(func() jr2v1alpha1.CommandPhase { return getCmd("cmd-live").Status.Phase }, 20*time.Second, 100*time.Millisecond).
			Should(Equal(jr2v1alpha1.CommandRunning), "the pod's change woke the Command object")
	})
})
