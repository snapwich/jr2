/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"os"
	"strings"
	"sync"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	nodev1 "k8s.io/api/node/v1"
	schedulingv1 "k8s.io/api/scheduling/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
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

// fakeKeys is the seam of the key read: it counts the reads, and answers what the test sets.
type fakeKeys struct {
	mu    sync.Mutex
	calls int
	ips   []string
	pub   ws.CustodianPublished
	err   error
}

func (f *fakeKeys) Read(_ context.Context, ip string) (ws.CustodianPublished, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	f.ips = append(f.ips, ip)
	return f.pub, f.err
}

func (f *fakeKeys) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

// testCA is a CA certificate of the shape that `proxy` publishes.
var testCA = func() string {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "sandbox"},
		NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		panic(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}()

func runtimeConvert(raw map[string]any, into any) error {
	return runtime.DefaultUnstructuredConverter.FromUnstructured(raw, into)
}

var _ = Describe("Workspace Controller", func() {
	const assembly = "0123456789ab"
	ctx := context.Background()
	harnessKey := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("h", 32)))
	effectorKey := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("f", 32)))
	orchKey := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("o", 32)))
	var (
		ns      string
		cacheIP string
		keys    *fakeKeys
		r       *WorkspaceReconciler
		clock   time.Time
		seq     int
	)

	converged := func(edit func(string) string) {
		b, err := os.ReadFile("../../testdata/converged.json")
		Expect(err).NotTo(HaveOccurred())
		data := string(b)
		if edit != nil {
			data = edit(data)
		}
		Expect(k8sClient.Create(ctx, &corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{Name: ws.ConvergedName(assembly), Namespace: ns},
			Immutable:  ptr.To(true),
			Data:       map[string]string{ws.ConvergedKey: data},
		})).To(Succeed())
	}

	newWorkspace := func(name string, edit func(*jr2v1alpha1.Workspace)) *jr2v1alpha1.Workspace {
		w := &jr2v1alpha1.Workspace{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns},
			Spec: jr2v1alpha1.WorkspaceSpec{
				Assembly: assembly, Workspace: "ticket/coder", Run: "run-1", Path: "ticket/coder",
				Repos:        []jr2v1alpha1.RepoSlot{{Slot: "app", URL: "https://github.com/acme/app.git"}},
				ShutdownTime: metav1.NewTime(clock.Add(30 * time.Minute).Truncate(time.Second)),
				PublicKey:    orchKey,
				Value:        "value-0123456789abcdef",
			},
		}
		if edit != nil {
			edit(w)
		}
		return w
	}

	get := func(name string) *jr2v1alpha1.Workspace {
		var w jr2v1alpha1.Workspace
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: name}, &w)).To(Succeed())
		return &w
	}

	// settle reconciles until the object stops changing for three passes: the order of the steps
	// is what each pass makes, so the test sees each step as the operator would leave it.
	settle := func(name string) *jr2v1alpha1.Workspace {
		var last string
		same := 0
		for range 40 {
			_, err := r.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}})
			Expect(err).NotTo(HaveOccurred())
			var w jr2v1alpha1.Workspace
			if err := k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: name}, &w); apierrors.IsNotFound(err) {
				return nil
			}
			b, _ := json.Marshal([]any{w.Status, w.DeletionTimestamp, w.Finalizers})
			now := string(b)
			if now == last {
				if same++; same == 2 {
					return &w
				}
				continue
			}
			same = 0
			last = now
		}
		Fail("the status did not settle")
		return nil
	}

	// custodianName is the name of the Custodian pod of the Workspace object name.
	custodianName := func(name string) string { return ws.CustodianPodName(ws.PairID(string(get(name).UID))) }

	sandboxCR := func(name string) *unstructured.Unstructured {
		cr := SandboxObject()
		err := k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: name}, cr)
		if apierrors.IsNotFound(err) {
			return nil
		}
		Expect(err).NotTo(HaveOccurred())
		return cr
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

	setStatus := func(p *corev1.Pod, ready bool, ip string, extra func(*corev1.PodStatus)) {
		st := corev1.ConditionFalse
		if ready {
			st = corev1.ConditionTrue
		}
		p.Status.Phase = corev1.PodRunning
		p.Status.PodIP = ip
		p.Status.PodIPs = []corev1.PodIP{{IP: ip}}
		p.Status.Conditions = []corev1.PodCondition{
			{Type: corev1.PodScheduled, Status: corev1.ConditionTrue},
			{Type: corev1.PodReady, Status: st},
		}
		if extra != nil {
			extra(&p.Status)
		}
		Expect(k8sClient.Status().Update(ctx, p)).To(Succeed())
	}

	// agentSandbox makes the Sandbox's pod as agent-sandbox does: the CR's name, the template's
	// labels, and the CR as its controller owner.
	agentSandbox := func(name string) *corev1.Pod {
		cr := sandboxCR(name)
		Expect(cr).NotTo(BeNil())
		lbls, _, _ := unstructured.NestedStringMap(cr.Object, "spec", "podTemplate", "metadata", "labels")
		p := &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns, Labels: lbls, OwnerReferences: []metav1.OwnerReference{{
				APIVersion: "agents.x-k8s.io/v1beta1", Kind: "Sandbox", Name: name, UID: cr.GetUID(), Controller: ptr.To(true),
			}}},
			Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "sandbox", Image: "img"}}},
		}
		if class, ok, _ := unstructured.NestedString(cr.Object, "spec", "podTemplate", "spec", "runtimeClassName"); ok {
			p.Spec.RuntimeClassName = &class
		}
		// As agent-sandbox does: the pod has the affinity of the template.
		if affinity, ok, _ := unstructured.NestedMap(cr.Object, "spec", "podTemplate", "spec", "affinity"); ok {
			p.Spec.Affinity = &corev1.Affinity{}
			Expect(runtime.DefaultUnstructuredConverter.FromUnstructured(affinity, p.Spec.Affinity)).To(Succeed())
		}
		Expect(k8sClient.Create(ctx, p)).To(Succeed())
		return p
	}

	// ready brings a Workspace to Ready: the Custodian pod Ready, its keys read, the Sandbox's pod
	// made and Ready.
	ready := func(name string) *jr2v1alpha1.Workspace {
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		settle(name)
		setStatus(pod(custodianName(name)), true, "10.244.0.7", nil)
		settle(name)
		setStatus(agentSandbox(name), true, "10.244.0.8", nil)
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseReady))
		return w
	}

	BeforeEach(func() {
		seq++
		ns = fmt.Sprintf("ws-test-%d", seq)
		Expect(k8sClient.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: ns}})).To(Succeed())
		// `jr2 up` makes the class (ADR-0060); the API server refuses a pod that names one it lacks.
		pc := &schedulingv1.PriorityClass{ObjectMeta: metav1.ObjectMeta{Name: "jr2-sandbox"}, Value: 1000}
		if err := k8sClient.Create(ctx, pc); err != nil && !apierrors.IsAlreadyExists(err) {
			Expect(err).NotTo(HaveOccurred())
		}
		setCluster()
		clock = time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)
		keys = &fakeKeys{pub: ws.CustodianPublished{Harness: harnessKey, Effector: effectorKey, CA: testCA}}
		r = &WorkspaceReconciler{
			Client: k8sClient, APIReader: k8sClient, Scheme: k8sClient.Scheme(), Keys: keys,
			Operator:      ws.Peer{Namespace: "jr2-system", Labels: map[string]string{"control-plane": "controller-manager"}},
			Now:           func() time.Time { return clock },
			CapabilityKey: testCapabilityKey,
		}
		converged(nil)
		cacheIP = makeCacheService(ns)
	})

	It("writes no pair config of a Workspace with a Repo while it holds no capability key, and names the Secret", func() {
		const name = "ws-nokey"
		r.CapabilityKey = func() (ed25519.PrivateKey, error) { return nil, os.ErrNotExist }
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
		Expect(w.Status.Message).To(ContainSubstring(ws.CapabilityKeySecret))
		var cm corev1.ConfigMap
		err := k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.ProxyConfigName(w.Status.Pair)}, &cm)
		Expect(apierrors.IsNotFound(err)).To(BeTrue(), "no pair config, so no Custodian pod with no capability")
		Expect(pod(custodianName(name))).To(BeNil())
	})

	// A pass after the pair config is written reads neither the Repo cache's Service nor the
	// capability key: each failure alone must leave a live pair Ready, and its Lease copied (ADR-0051).
	DescribeTable("keeps a live pair Ready and copies its Lease when the Repo cache or the key fails after the pair config is written",
		func(name string, fail func()) {
			ready(name)
			fail()
			w := get(name)
			w.Spec.ShutdownTime = metav1.NewTime(w.Spec.ShutdownTime.Add(time.Hour))
			Expect(k8sClient.Update(ctx, w)).To(Succeed())
			w = settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseReady), w.Status.Message)
			got, _, _ := unstructured.NestedString(sandboxCR(name).Object, "spec", "shutdownTime")
			Expect(got).To(Equal(w.Spec.ShutdownTime.UTC().Format(time.RFC3339)), "the Lease's renewal reaches the Sandbox CR")
		},
		Entry("the Service jr2-repo-cache is gone", "ws-live-cache", func() {
			var svc corev1.Service
			Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.CacheService}, &svc)).To(Succeed())
			Expect(k8sClient.Delete(ctx, &svc)).To(Succeed())
		}),
		Entry("the capability key is not readable, and the Service is there", "ws-live-key", func() {
			r.CapabilityKey = func() (ed25519.PrivateKey, error) { return nil, os.ErrNotExist }
		}),
	)

	It("refuses a Workspace whose capability is larger than the cache reads, and writes no pair config", func() {
		const name = "ws-bigcap"
		Expect(k8sClient.Create(ctx, newWorkspace(name, func(w *jr2v1alpha1.Workspace) {
			w.Spec.Repos = nil
			for i := range 32 {
				w.Spec.Repos = append(w.Spec.Repos, jr2v1alpha1.RepoSlot{
					Slot: fmt.Sprintf("s%02d", i), URL: fmt.Sprintf("https://github.com/acme/%02d-%s", i, strings.Repeat("a", 300)),
				})
			}
		}))).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseRefused))
		Expect(w.Status.Message).To(ContainSubstring("the capability is larger than the cache reads"))
		var cm corev1.ConfigMap
		err := k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.ProxyConfigName(w.Status.Pair)}, &cm)
		Expect(apierrors.IsNotFound(err)).To(BeTrue(), "no pair config whose Custodian refuses its capability")
		Expect(pod(custodianName(name))).To(BeNil())
	})

	It("composes the pair in three steps, and writes no Sandbox CR before it has read the keys", func() {
		const name = "ws-run-1-coder"
		keys.err = errors.New("connection refused")
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		w := settle(name)

		By("step 1: the policies and the Service, with one pair id as the label of each")
		pair := w.Status.Pair
		Expect(ws.ValidPairID(pair)).To(BeTrue())
		var sp, cp, cmdp networkingv1.NetworkPolicy
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.SandboxPolicyName(pair)}, &sp)).To(Succeed())
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.CustodianPolicyName(pair)}, &cp)).To(Succeed())
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.CommandPolicyName(pair)}, &cmdp)).To(Succeed())
		Expect(cmdp.Spec.PodSelector.MatchLabels).To(Equal(map[string]string{ws.LabelPair: pair, ws.LabelRole: ws.RoleCommand}))
		Expect(cmdp.Spec.Egress[0].To[0].PodSelector.MatchLabels).To(Equal(map[string]string{ws.LabelPair: pair, ws.LabelRole: ws.RoleCustodian}))
		var svc corev1.Service
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.ServiceName(pair)}, &svc)).To(Succeed())
		peer := sp.Spec.Egress[0].To[0].PodSelector.MatchLabels
		Expect(svc.Spec.Selector).To(Equal(peer), "the Service's selector is the policy's peer")
		Expect(peer).To(Equal(map[string]string{ws.LabelPair: pair, ws.LabelRole: ws.RoleCustodian}))
		Expect(cp.Spec.PodSelector.MatchLabels).To(Equal(peer))
		Expect(sp.Spec.PodSelector.MatchLabels).To(Equal(map[string]string{ws.LabelPair: pair, ws.LabelRole: ws.RoleSandbox}))
		for _, p := range svc.Spec.Ports {
			Expect(p.TargetPort.IntVal).To(Equal(p.Port), "port == targetPort")
		}
		Expect(w.Status.Custodian.Address).To(Equal(svc.Spec.ClusterIP))

		By("step 2: the Custodian pod, which the Service selects")
		cust := pod(custodianName(name))
		Expect(cust).NotTo(BeNil())
		Expect(cust.Spec.Containers).To(HaveLen(3))
		Expect(cust.Spec.Containers[2].Name).To(Equal("effector"))
		Expect(cust.Spec.Containers[2].Image).To(ContainSubstring("jr2-effector"))
		var pushMounts []string
		for _, m := range cust.Spec.Containers[2].VolumeMounts {
			if strings.Contains(m.MountPath, "/@git/") {
				pushMounts = append(pushMounts, m.MountPath)
			}
		}
		Expect(pushMounts).To(ConsistOf(ws.GitFolder("jr2-git-push-gitlab"), ws.GitFolder("jr2-git-push-acme-app")),
			"the static Repo's push Secret, and the push Secret of the entry that the object's url matches longest")
		for k, v := range svc.Spec.Selector {
			Expect(cust.Labels).To(HaveKeyWithValue(k, v))
		}
		Expect(cust.Labels).To(HaveKeyWithValue(ws.LabelRun, "run-1"))
		Expect(cust.Labels).To(HaveKeyWithValue(ws.LabelWorkspace, "ticket-coder"))
		Expect(w.Status.Custodian.Pod.UID).To(Equal(string(cust.UID)))
		var cm corev1.ConfigMap
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.ProxyConfigName(pair)}, &cm)).To(Succeed())
		Expect(cm.Data[ws.ProxyConfigKey]).To(ContainSubstring(`"egress"`))
		Expect(cm.Data[ws.ReposKey]).To(ContainSubstring(`"identity":"github.com/acme/app"`))
		var pf ws.ProxyFile
		Expect(json.Unmarshal([]byte(cm.Data[ws.ProxyConfigKey]), &pf)).To(Succeed())
		Expect(cacheIP).NotTo(BeEmpty())
		Expect(pf.Cache).To(Equal(cacheIP+":8080"), "proxy gets the address of the cache's Service")
		Expect(pf.Address).To(Equal(svc.Spec.ClusterIP), "proxy's resolver answers the Custodian Service's address")
		var ef ws.EffectorFile
		Expect(json.Unmarshal([]byte(cm.Data[ws.EffectorConfigKey]), &ef)).To(Succeed())
		Expect(ef.Placement).To(Equal(name))
		Expect(capabilityPayload(pf.CacheCapability)).To(Equal(fmt.Sprintf(
			`{"v":1,"namespace":%q,"pair":%q,"repos":["github.com/acme/app"]}`, ns, pair)),
			"proxy's file holds the pair's capability of its Repos, signed with the operator's key")
		Expect(ef.CacheCapability).To(Equal(pf.CacheCapability), "the Effector's file holds the same capability")

		By("no Sandbox CR and no key read while the Custodian pod is not Ready")
		Expect(sandboxCR(name)).To(BeNil())
		Expect(keys.count()).To(Equal(0))
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))

		By("no Sandbox CR while the key read fails")
		setStatus(cust, true, "10.244.0.7", nil)
		w = settle(name)
		Expect(keys.count()).To(BeNumerically(">", 0))
		Expect(keys.ips).To(ContainElement("10.244.0.7"), "the keys are read at the pod's own address")
		Expect(sandboxCR(name)).To(BeNil())
		Expect(w.Status.Message).To(ContainSubstring("connection refused"))

		By("no Sandbox CR while the keys are not of the right shape")
		keys.err = nil
		keys.pub = ws.CustodianPublished{Harness: "short", Effector: effectorKey, CA: testCA}
		settle(name)
		Expect(sandboxCR(name)).To(BeNil())

		By("no Sandbox CR while the Custodian publishes no Effector key")
		keys.pub = ws.CustodianPublished{Harness: harnessKey, CA: testCA}
		settle(name)
		Expect(sandboxCR(name)).To(BeNil())

		By("step 3: the Sandbox CR after the keys are read, with the keys in its template")
		keys.pub = ws.CustodianPublished{Harness: harnessKey, Effector: effectorKey, CA: testCA}
		w = settle(name)
		Expect(w.Status.Custodian.Keys.Harness).To(Equal(harnessKey))
		Expect(w.Status.Custodian.Keys.Effector).To(Equal(effectorKey))
		Expect(w.Status.Custodian.CA).To(Equal(testCA))
		cr := sandboxCR(name)
		Expect(cr).NotTo(BeNil())
		Expect(w.Status.Sandbox.UID).To(Equal(string(cr.GetUID())))
		spec := cr.Object["spec"].(map[string]any)
		Expect(spec["service"]).To(BeFalse())
		Expect(spec["shutdownPolicy"]).To(Equal("Delete"))
		Expect(spec["shutdownTime"]).To(Equal(w.Spec.ShutdownTime.UTC().Format(time.RFC3339)))
		var tmpl corev1.PodTemplateSpec
		raw, _, _ := unstructured.NestedMap(cr.Object, "spec", "podTemplate")
		Expect(runtimeConvert(raw, &tmpl)).To(Succeed())
		envOf := func(c corev1.Container) map[string]string {
			m := map[string]string{}
			for _, e := range c.Env {
				m[e.Name] = e.Value
			}
			return m
		}
		sb := envOf(tmpl.Spec.Containers[0])
		Expect(sb[ws.EnvGuestHarness]).To(Equal(svc.Spec.ClusterIP + ":7443"))
		Expect(sb[ws.EnvGuestHarnessKey]).To(Equal(harnessKey))
		Expect(sb[ws.EnvGuestEffector]).To(Equal(svc.Spec.ClusterIP + ":7444"))
		Expect(sb[ws.EnvGuestEffectorKey]).To(Equal(effectorKey))
		hv, ev := ws.GuestValues("value-0123456789abcdef")
		Expect(sb[ws.EnvGuestHarnessValue]).To(Equal(hv))
		Expect(sb[ws.EnvGuestEffectorValue]).To(Equal(ev))
		Expect(sb).NotTo(HaveKey(ws.EnvGuestValue))
		Expect(envOf(tmpl.Spec.InitContainers[0])[ws.EnvSandboxCA]).To(Equal(testCA))
		Expect(tmpl.Spec.DNSConfig.Nameservers).To(Equal([]string{svc.Spec.ClusterIP}))
		Expect(tmpl.Labels).To(HaveKeyWithValue(ws.LabelPair, pair))
		Expect(tmpl.Labels).To(HaveKeyWithValue(ws.LabelRole, ws.RoleSandbox))
		Expect(tmpl.Labels).NotTo(HaveKey(ws.LabelPodCreated))
		reads := keys.count()

		By("the Sandbox's pod: its UID recorded on the CR and the template marked in one patch")
		sp1 := agentSandbox(name)
		w = settle(name)
		cr = sandboxCR(name)
		Expect(cr.GetAnnotations()).To(HaveKeyWithValue(ws.AnnotationPodUID, string(sp1.UID)))
		created, _, _ := unstructured.NestedString(cr.Object, "spec", "podTemplate", "metadata", "labels", ws.LabelPodCreated)
		Expect(created).To(Equal("true"))
		Expect(w.Status.Sandbox.Pod.UID).To(Equal(string(sp1.UID)))
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))

		By("Ready when both recorded pods are Ready")
		setStatus(sp1, true, "10.244.0.8", nil)
		w = settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseReady))
		Expect(keys.count()).To(Equal(reads), "the keys are read one time")

		By("each object is owned by the Workspace object, so the garbage collector deletes it with it")
		for _, o := range []client.Object{&sp, &cp, &cmdp, &svc, &cm, cust, cr} {
			Expect(k8sClient.Get(ctx, client.ObjectKeyFromObject(o), o)).To(Succeed())
			ref := metav1.GetControllerOf(o)
			Expect(ref).NotTo(BeNil(), o.GetName())
			Expect(ref.UID).To(Equal(w.UID))
			Expect(*ref.BlockOwnerDeletion).To(BeTrue())
		}

		By("no label and no annotation of the Workspace object is copied")
		w.Labels = map[string]string{"evil": "x"}
		Expect(k8sClient.Update(ctx, w)).To(Succeed())
		settle(name)
		Expect(pod(custodianName(name)).Labels).NotTo(HaveKey("evil"))
	})

	It("copies each pod's facts into the status", func() {
		const name = "ws-copy"
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		settle(name)
		cust := pod(custodianName(name))
		cust.Status.Phase = corev1.PodPending
		cust.Status.Conditions = []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: "Unschedulable",
			Message: "0/3 nodes are available: 3 Insufficient cpu."}}
		Expect(k8sClient.Status().Update(ctx, cust)).To(Succeed())
		w := settle(name)
		Expect(w.Status.Custodian.Pod.Scheduled.Message).To(Equal("0/3 nodes are available: 3 Insufficient cpu."))
		Expect(w.Status.Message).To(ContainSubstring("Insufficient cpu"))

		setStatus(cust, true, "10.244.0.7", func(s *corev1.PodStatus) {
			s.ContainerStatuses = []corev1.ContainerStatus{{
				Name: "harness", Ready: true, RestartCount: 2,
				LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					Reason: "OOMKilled", ExitCode: 137, Message: strings.Repeat("m", 10000)}},
			}, {
				Name: "proxy", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff", Message: "back-off"}},
			}}
		})
		settle(name)
		sp := agentSandbox(name)
		setStatus(sp, false, "10.244.0.8", func(s *corev1.PodStatus) {
			s.Conditions = append(s.Conditions, corev1.PodCondition{Type: corev1.PodReadyToStartContainers, Status: corev1.ConditionFalse})
			s.InitContainerStatuses = []corev1.ContainerStatus{{Name: "jr2-install", State: corev1.ContainerState{
				Terminated: &corev1.ContainerStateTerminated{Reason: "Completed", ExitCode: 0}}}}
		})
		w = settle(name)
		c := w.Status.Custodian.Pod.Containers
		Expect(c).To(HaveLen(2))
		Expect(c[0].Restarts).To(Equal(int32(2)))
		Expect(c[0].LastEnd.Reason).To(Equal("OOMKilled"))
		Expect(c[0].LastEnd.ExitCode).To(Equal(int32(137)))
		Expect(c[0].LastEnd.Message).To(HaveLen(ws.MaxMessage))
		Expect(c[1].Waiting.Reason).To(Equal("CrashLoopBackOff"))
		Expect(w.Status.Sandbox.Pod.ReadyToStartContainers.Status).To(Equal("False"))
		Expect(w.Status.Sandbox.Pod.Containers[0].Init).To(BeTrue())
		Expect(w.Status.Sandbox.Pod.IP).To(Equal("10.244.0.8"))
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
	})

	It("judges a Sandbox pod with another UID Lost, and Lost is the last phase", func() {
		const name = "ws-replaced"
		ready(name)
		old := pod(name)
		Expect(k8sClient.Delete(ctx, old, client.GracePeriodSeconds(0))).To(Succeed())
		again := agentSandbox(name)
		setStatus(again, true, "10.244.0.9", nil)
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
		Expect(w.Status.Lost.Pod).To(Equal(ws.RoleSandbox))
		Expect(w.Status.Lost.Reason).To(Equal("PodReplaced"))
		Expect(w.Status.Lost.UID).To(Equal(string(old.UID)))

		By("the operator writes no other phase after Lost")
		Expect(k8sClient.Delete(ctx, again, client.GracePeriodSeconds(0))).To(Succeed())
		w = settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
		Expect(w.Status.Lost.Reason).To(Equal("PodReplaced"))
	})

	It("judges a Custodian pod that is gone Lost, and makes no second one", func() {
		const name = "ws-custodian-gone"
		ready(name)
		cust := pod(custodianName(name))
		Expect(k8sClient.Delete(ctx, cust, client.GracePeriodSeconds(0))).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
		Expect(w.Status.Lost.Pod).To(Equal(ws.RoleCustodian))
		Expect(w.Status.Lost.Reason).To(Equal("PodDeleted"))
		Expect(pod(custodianName(name))).To(BeNil(), "a Custodian pod that is gone stays gone")
	})

	It("judges a pod that failed in place Lost, with its own reason", func() {
		const name = "ws-evicted"
		ready(name)
		sp := pod(name)
		sp.Status.Phase = corev1.PodFailed
		sp.Status.Reason = "Evicted"
		sp.Status.Message = "The node was low on resource: memory."
		Expect(k8sClient.Status().Update(ctx, sp)).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
		Expect(w.Status.Lost.Reason).To(Equal("Evicted"))
		Expect(w.Status.Lost.Message).To(Equal("The node was low on resource: memory."))
	})

	// The kubelet can evict a pod whose containers all exit 0 on SIGTERM: on Kubernetes 1.36 that pod
	// ends Succeeded with no reason and no message of its own, and only the kubelet's Evicted Event
	// of the pod holds the kubelet's reason and words (ADR-0021).
	endedInPlace := func(name string, at time.Time) *corev1.Pod {
		p := pod(name)
		p.Status.Phase = corev1.PodSucceeded
		p.Status.ContainerStatuses = []corev1.ContainerStatus{{Name: "harness", State: corev1.ContainerState{
			Terminated: &corev1.ContainerStateTerminated{Reason: "Completed", FinishedAt: metav1.NewTime(at)},
		}}}
		Expect(k8sClient.Status().Update(ctx, p)).To(Succeed())
		return p
	}
	evictedEvent := func(p *corev1.Pod, message string) {
		Expect(k8sClient.Create(ctx, &corev1.Event{
			ObjectMeta: metav1.ObjectMeta{Name: p.Name + ".evicted", Namespace: ns},
			InvolvedObject: corev1.ObjectReference{
				Kind: "Pod", Namespace: ns, Name: p.Name, UID: p.UID, APIVersion: "v1",
			},
			Reason: "Evicted", Message: message, Type: corev1.EventTypeWarning,
			Source: corev1.EventSource{Component: "kubelet"},
		})).To(Succeed())
	}

	It("judges a pod that ended with no reason of its own Lost with the kubelet's Evicted Event of it", func() {
		const name = "ws-evicted-event"
		ready(name)
		cust := endedInPlace(custodianName(name), clock)
		const words = `Usage of EmptyDir volume "harness-tmp" exceeds the limit "1Gi". `
		evictedEvent(cust, words)
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
		Expect(w.Status.Lost.Pod).To(Equal(ws.RoleCustodian))
		Expect(w.Status.Lost.UID).To(Equal(string(cust.UID)))
		Expect(w.Status.Lost.Reason).To(Equal("Evicted"))
		Expect(w.Status.Lost.Message).To(Equal(words))
	})

	It("waits a bounded time for the Evicted Event of a pod that ended with no reason of its own", func() {
		const name = "ws-evicted-late"
		ready(name)
		sp := endedInPlace(name, clock)
		w := settle(name)
		Expect(w.Status.Phase).NotTo(Equal(jr2v1alpha1.PhaseLost), "the Event can come after the pod's phase")

		By("an Event that comes inside the bound gives the verdict its reason and words")
		clock = clock.Add(EvictedEventWait / 2)
		evictedEvent(sp, "The node was low on resource: ephemeral-storage.")
		w = settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
		Expect(w.Status.Lost.Reason).To(Equal("Evicted"))
		Expect(w.Status.Lost.Message).To(Equal("The node was low on resource: ephemeral-storage."))
	})

	It("takes the words of the kubelet's Evicted Event of the pod alone", func() {
		const name = "ws-evicted-other"
		ready(name)
		sp := endedInPlace(name, clock)
		for i, forged := range []func(ev *corev1.Event){
			func(ev *corev1.Event) { ev.InvolvedObject.Kind = "Workspace" },
			func(ev *corev1.Event) { ev.InvolvedObject.Name = "another-pod" },
			func(ev *corev1.Event) { ev.Source.Component = "jr2-orchestrator" },
		} {
			ev := &corev1.Event{
				ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("%s.other-%d", sp.Name, i), Namespace: ns},
				InvolvedObject: corev1.ObjectReference{
					Kind: "Pod", Namespace: ns, Name: sp.Name, UID: sp.UID, APIVersion: "v1",
				},
				Reason: "Evicted", Message: "words that are not the kubelet's", Type: corev1.EventTypeWarning,
				Source: corev1.EventSource{Component: "kubelet"},
			}
			forged(ev)
			Expect(k8sClient.Create(ctx, ev)).To(Succeed())
		}
		clock = clock.Add(EvictedEventWait + time.Second)
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
		Expect(w.Status.Lost.Reason).To(Equal("PodSucceeded"))
		Expect(w.Status.Lost.Message).NotTo(ContainSubstring("not the kubelet's"))
	})

	It("judges a pod that ended with no reason of its own and no Evicted Event Lost by its phase, after the bound", func() {
		const name = "ws-ended-no-event"
		ready(name)
		endedInPlace(name, clock)
		Expect(settle(name).Status.Phase).NotTo(Equal(jr2v1alpha1.PhaseLost))
		clock = clock.Add(EvictedEventWait + time.Second)
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
		Expect(w.Status.Lost.Pod).To(Equal(ws.RoleSandbox))
		Expect(w.Status.Lost.Reason).To(Equal("PodSucceeded"))
		Expect(w.Status.Lost.Message).To(Equal("the sandbox pod " + name + " ended Succeeded with no reason of its own, and no Evicted Event of it came in 10s"))
	})

	Describe("a Sandbox whose pod the container runtime never started (ADR-0021)", func() {
		// place gives the Sandbox's pod a node at the clock's time, with the kubelet's word that it has no
		// sandbox for it.
		place := func(p *corev1.Pod) *corev1.Pod {
			Expect(k8sClient.SubResource("binding").Create(ctx, p, &corev1.Binding{
				ObjectMeta: metav1.ObjectMeta{Name: p.Name, Namespace: ns}, Target: corev1.ObjectReference{Kind: "Node", Name: "node-1"},
			})).To(Succeed())
			p = pod(p.Name)
			at := metav1.NewTime(clock)
			p.Status.Phase = corev1.PodPending
			p.Status.Conditions = []corev1.PodCondition{
				{Type: corev1.PodScheduled, Status: corev1.ConditionTrue, LastTransitionTime: at},
				{Type: corev1.PodReadyToStartContainers, Status: corev1.ConditionFalse, LastTransitionTime: at},
				{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: at},
			}
			p.Status.ContainerStatuses = []corev1.ContainerStatus{{Name: "sandbox", State: corev1.ContainerState{
				Waiting: &corev1.ContainerStateWaiting{Reason: "ContainerCreating"}}}}
			Expect(k8sClient.Status().Update(ctx, p)).To(Succeed())
			return p
		}
		// stuck brings a Workspace to a Sandbox's pod that has a node and no sandbox.
		stuck := func(name string) *corev1.Pod {
			Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
			settle(name)
			setStatus(pod(custodianName(name)), true, "10.244.0.7", nil)
			settle(name)
			p := place(agentSandbox(name))
			w := settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
			Expect(w.Status.Message).To(ContainSubstring("the kubelet reports no sandbox for it"))
			return p
		}
		// setKubelet gives node-1 a kubelet of this version.
		setKubelet := func(v string) {
			var n corev1.Node
			Expect(k8sClient.Get(ctx, types.NamespacedName{Name: "node-1"}, &n)).To(Succeed())
			n.Status.NodeInfo.KubeletVersion = v
			Expect(k8sClient.Status().Update(ctx, &n)).To(Succeed())
		}
		// kubeletRemoves ends the graceful delete of a pod, as its kubelet does.
		kubeletRemoves := func(p *corev1.Pod) {
			now := pod(p.Name)
			Expect(now).NotTo(BeNil())
			Expect(now.UID).To(Equal(p.UID))
			Expect(now.DeletionTimestamp).NotTo(BeNil(), "the operator deleted the pod")
			Expect(k8sClient.Delete(ctx, now, client.GracePeriodSeconds(0))).To(Succeed())
		}
		pass := func(rr *WorkspaceReconciler, name string) (ctrl.Result, error) {
			return rr.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}})
		}

		// restart is a new operator on the client c, which holds nothing of the one before it.
		restart := func(c client.Client) *WorkspaceReconciler {
			return &WorkspaceReconciler{Client: c, APIReader: k8sClient, Scheme: k8sClient.Scheme(), Keys: keys,
				Operator: r.Operator, Now: r.Now, CapabilityKey: r.CapabilityKey}
		}

		It("replaces it one time after the bound, when the old pod is gone, and comes to Ready", func() {
			const name = "ws-start"
			old := stuck(name)
			oldCR := sandboxCR(name).GetUID()
			custodian := get(name).Status.Custodian.Pod.UID

			By("no replacement before the bound, and a pass at the bound")
			clock = clock.Add(SandboxStartBound - time.Second)
			settle(name)
			res, err := pass(r, name)
			Expect(err).NotTo(HaveOccurred())
			Expect(res.RequeueAfter).To(Equal(time.Second))
			Expect(sandboxCR(name).GetUID()).To(Equal(oldCR))
			Expect(pod(name).DeletionTimestamp).To(BeNil())
			Expect(get(name).Status.Replaced).To(BeNil())

			By("after the bound: the old pod is on its way out, and no next CR is there")
			clock = clock.Add(time.Second)
			w := settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending), w.Status.Message)
			Expect(w.Status.Lost).To(BeNil())
			Expect(sandboxCR(name)).To(BeNil(), "no CR beside the old pod")
			Expect(pod(name).DeletionTimestamp).NotTo(BeNil())
			Expect(w.Status.Replaced.SandboxUID).To(Equal(string(oldCR)))
			Expect(w.Status.Replaced.UID).To(Equal(string(old.UID)))
			Expect(w.Status.Replaced.At.Time).To(BeTemporally("==", clock))
			Expect(w.Status.Message).To(HavePrefix("waiting until the pod " + name))
			Expect(w.Status.Message).To(ContainSubstring("the operator makes the Sandbox again one time, because its first pod " + name))
			Expect(w.Status.Message).To(ContainSubstring("did not start on the node node-1 in 60 s"))

			By("the old pod gone: a next CR as the first, with no pod recorded")
			kubeletRemoves(old)
			w = settle(name)
			cr := sandboxCR(name)
			Expect(cr).NotTo(BeNil())
			Expect(cr.GetUID()).NotTo(Equal(oldCR))
			Expect(cr.GetAnnotations()).NotTo(HaveKey(ws.AnnotationPodUID))
			Expect(w.Status.Sandbox.UID).To(Equal(string(cr.GetUID())))
			Expect(w.Status.Sandbox.Pod).To(BeNil())
			Expect(w.Status.Message).To(ContainSubstring("its first pod"), "the words name the first fault")
			Expect(w.Status.Custodian.Pod.UID).To(Equal(custodian), "the Custodian pod is made one time")

			By("the next pod is the pair's pod, by its UID")
			next := agentSandbox(name)
			settle(name)
			Expect(sandboxCR(name).GetAnnotations()).To(HaveKeyWithValue(ws.AnnotationPodUID, string(next.UID)))
			setStatus(pod(name), true, "10.244.0.8", nil)
			w = settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseReady))
			Expect(w.Status.Message).To(BeEmpty())
			Expect(w.Status.Sandbox.Started).To(BeTrue())
			Expect(w.Status.Sandbox.Pod.UID).To(Equal(string(next.UID)))
		})

		It("replaces no second time, and names the first fault while the next pod waits", func() {
			const name = "ws-start-two"
			old := stuck(name)
			clock = clock.Add(SandboxStartBound)
			settle(name)
			kubeletRemoves(old)
			settle(name)
			next := place(agentSandbox(name))
			clock = clock.Add(10 * SandboxStartBound)
			w := settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
			Expect(pod(name).UID).To(Equal(next.UID))
			Expect(pod(name).DeletionTimestamp).To(BeNil())
			Expect(w.Status.Replaced.UID).To(Equal(string(old.UID)))
			Expect(w.Status.Message).To(ContainSubstring(string(old.UID)))

			By("the next pod gone is Lost")
			Expect(k8sClient.Delete(ctx, pod(name), client.GracePeriodSeconds(0))).To(Succeed())
			w = settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
			Expect(w.Status.Lost.Reason).To(Equal("PodDeleted"))
			Expect(w.Status.Lost.UID).To(Equal(string(next.UID)))
		})

		DescribeTable("never replaces a pod with a sign of a sandbox, or of which the kubelet says nothing",
			func(name string, edit func(*corev1.PodStatus)) {
				p := stuck(name)
				edit(&p.Status)
				Expect(k8sClient.Status().Update(ctx, p)).To(Succeed())
				clock = clock.Add(10 * SandboxStartBound)
				w := settle(name)
				Expect(w.Status.Replaced).To(BeNil())
				Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
				Expect(pod(name).DeletionTimestamp).To(BeNil())
			},
			Entry("the condition is True", "ws-sign-true", func(s *corev1.PodStatus) { s.Conditions[1].Status = corev1.ConditionTrue }),
			Entry("it has an address", "ws-sign-ip", func(s *corev1.PodStatus) { s.PodIP = "10.244.0.8"; s.PodIPs = []corev1.PodIP{{IP: s.PodIP}} }),
			Entry("a container ran", "ws-sign-ran", func(s *corev1.PodStatus) {
				s.ContainerStatuses[0].LastTerminationState.Terminated = &corev1.ContainerStateTerminated{Reason: "Error", ExitCode: 1}
			}),
			Entry("the kubelet wrote no condition", "ws-sign-none", func(s *corev1.PodStatus) { s.Conditions = s.Conditions[:1] }),
		)

		DescribeTable("never replaces a pod of a node whose kubelet can say False of a pod that has its sandbox",
			func(name string, node func()) {
				p := stuck(name)
				node()
				clock = clock.Add(10 * SandboxStartBound)
				w := settle(name)
				Expect(w.Status.Replaced).To(BeNil())
				Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
				Expect(w.Status.Message).To(ContainSubstring("a kubelet older than 1.36 still pulls an image"))
				Expect(pod(name).UID).To(Equal(p.UID))
				Expect(pod(name).DeletionTimestamp).To(BeNil())
			},
			Entry("an older kubelet", "ws-kubelet-old", func() { setKubelet("v1.35.9+k3s1") }),
			Entry("a version that is not readable", "ws-kubelet-odd", func() { setKubelet("unknown") }),
			Entry("no version", "ws-kubelet-none", func() { setKubelet("") }),
			Entry("a node that is gone", "ws-kubelet-gone", func() {
				Expect(k8sClient.DeleteAllOf(ctx, &corev1.Node{})).To(Succeed())
			}),
		)

		It("replaces nothing while it cannot read the node, and tries again", func() {
			const name = "ws-kubelet-unread"
			stuck(name)
			clock = clock.Add(SandboxStartBound)
			wc, err := client.NewWithWatch(cfg, client.Options{Scheme: k8sClient.Scheme()})
			Expect(err).NotTo(HaveOccurred())
			rr := restart(k8sClient)
			rr.APIReader = interceptor.NewClient(wc, noNodes)
			_, err = pass(rr, name)
			Expect(err).To(MatchError(ContainSubstring("reading the kubelet's version of the node node-1")))
			Expect(get(name).Status.Replaced).To(BeNil())
			Expect(settle(name).Status.Replaced).NotTo(BeNil())
		})

		It("remembers a sandbox that ended: its pod is never replaced, and is Lost when it is gone", func() {
			const name = "ws-start-ended"
			p := stuck(name)
			p.Status.Conditions[1].Status = corev1.ConditionTrue
			Expect(k8sClient.Status().Update(ctx, p)).To(Succeed())
			Expect(settle(name).Status.Sandbox.Started).To(BeTrue())
			p.Status.Conditions[1].Status = corev1.ConditionFalse
			Expect(k8sClient.Status().Update(ctx, p)).To(Succeed())
			clock = clock.Add(10 * SandboxStartBound)
			w := settle(name)
			Expect(w.Status.Replaced).To(BeNil())
			Expect(w.Status.Sandbox.Started).To(BeTrue())
			Expect(k8sClient.Delete(ctx, pod(name), client.GracePeriodSeconds(0))).To(Succeed())
			Expect(settle(name).Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
		})

		It("judges a pod that never started and that another deleted before the bound Lost", func() {
			const name = "ws-start-deleted"
			stuck(name)
			Expect(k8sClient.Delete(ctx, pod(name))).To(Succeed())
			w := settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
			Expect(w.Status.Lost.Reason).To(Equal("PodTerminating"))
		})

		It("goes on after a restart of the operator at each step of the replacement", func() {
			const name = "ws-start-restart"
			old := stuck(name)
			clock = clock.Add(SandboxStartBound)

			By("between the record and the first delete")
			wc, err := client.NewWithWatch(cfg, client.Options{Scheme: k8sClient.Scheme()})
			Expect(err).NotTo(HaveOccurred())
			_, err = pass(restart(interceptor.NewClient(wc, interceptor.Funcs{
				Delete: func(context.Context, client.WithWatch, client.Object, ...client.DeleteOption) error {
					return errors.New("the operator stops here")
				},
			})), name)
			Expect(err).To(HaveOccurred())
			Expect(get(name).Status.Replaced).NotTo(BeNil(), "the record lands before the delete")
			Expect(pod(name).DeletionTimestamp).To(BeNil())

			By("between the delete and the end of the old pod")
			r = restart(k8sClient)
			_, err = pass(r, name)
			Expect(err).NotTo(HaveOccurred())
			kubeletRemoves(old)

			By("between the end of the old pod and the next create")
			r = restart(k8sClient)
			_, err = pass(r, name)
			Expect(err).NotTo(HaveOccurred())
			Expect(get(name).Status.Sandbox).To(BeNil())
			Expect(sandboxCR(name)).To(BeNil())

			r = restart(k8sClient)
			w := settle(name)
			Expect(w.Status.Lost).To(BeNil(), w.Status.Message)
			Expect(sandboxCR(name)).NotTo(BeNil())
			setStatus(agentSandbox(name), true, "10.244.0.8", nil)
			Expect(settle(name).Status.Phase).To(Equal(jr2v1alpha1.PhaseReady))
		})

		It("keeps a pod that started between the record and its delete", func() {
			const name = "ws-start-late"
			old := stuck(name)
			oldCR := sandboxCR(name).GetUID()
			clock = clock.Add(SandboxStartBound)
			wc, err := client.NewWithWatch(cfg, client.Options{Scheme: k8sClient.Scheme()})
			Expect(err).NotTo(HaveOccurred())
			started := false
			late := restart(interceptor.NewClient(wc, interceptor.Funcs{
				Delete: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
					if !started {
						started = true
						setStatus(pod(name), true, "10.244.0.8", nil)
					}
					return c.Delete(ctx, obj, opts...)
				},
			}))
			_, err = pass(late, name)
			Expect(err).NotTo(HaveOccurred())
			Expect(started).To(BeTrue())
			w := settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseReady), w.Status.Message)
			Expect(w.Status.Replaced).To(BeNil())
			Expect(pod(name).UID).To(Equal(old.UID))
			Expect(sandboxCR(name).GetUID()).To(Equal(oldCR))
		})

		It("is not Lost when the cache shows the object as it was before the replacement", func() {
			const name = "ws-start-stale"
			old := stuck(name)
			before, oldCR := get(name), sandboxCR(name)
			crInCache := true
			clock = clock.Add(SandboxStartBound)
			wc, err := client.NewWithWatch(cfg, client.Options{Scheme: k8sClient.Scheme()})
			Expect(err).NotTo(HaveOccurred())
			lagging := restart(interceptor.NewClient(wc, interceptor.Funcs{
				Get: func(ctx context.Context, c client.WithWatch, key client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
					if w, ok := obj.(*jr2v1alpha1.Workspace); ok {
						before.DeepCopyInto(w)
						return nil
					}
					if u, ok := obj.(*unstructured.Unstructured); ok && crInCache {
						oldCR.DeepCopyInto(u)
						return nil
					}
					return c.Get(ctx, key, obj, opts...)
				},
			}))
			settle(name)
			By("the old pod is being deleted, and the cache still shows its CR")
			_, err = pass(lagging, name)
			Expect(err).NotTo(HaveOccurred())
			Expect(get(name).Status.Lost).To(BeNil())
			By("the cache shows no CR")
			crInCache = false
			_, err = pass(lagging, name)
			Expect(err).NotTo(HaveOccurred())
			Expect(get(name).Status.Lost).To(BeNil())
			By("the next CR is made")
			kubeletRemoves(old)
			w := settle(name)
			_, err = pass(lagging, name)
			Expect(err).NotTo(HaveOccurred())
			Expect(get(name).Status).To(Equal(w.Status), "a pass from an old read writes nothing")
		})
	})

	It("does not take a pod that another controller owns as the Sandbox's pod", func() {
		const name = "ws-foreign"
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		settle(name)
		setStatus(pod(custodianName(name)), true, "10.244.0.7", nil)
		settle(name)
		foreign := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns, Labels: map[string]string{ws.LabelPair: "x", ws.LabelRole: ws.RoleSandbox}},
			Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "c", Image: "i"}}}}
		Expect(k8sClient.Create(ctx, foreign)).To(Succeed())
		w := settle(name)
		Expect(sandboxCR(name).GetAnnotations()).NotTo(HaveKey(ws.AnnotationPodUID))
		Expect(w.Status.Sandbox.Pod).To(BeNil())
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
	})

	It("copies a renewed shutdown time to the Sandbox CR", func() {
		const name = "ws-renew"
		w := ready(name)
		w.Spec.ShutdownTime = metav1.NewTime(clock.Add(45 * time.Minute).Truncate(time.Second))
		Expect(k8sClient.Update(ctx, w)).To(Succeed())
		w = settle(name)
		got, _, _ := unstructured.NestedString(sandboxCR(name).Object, "spec", "shutdownTime")
		Expect(got).To(Equal(clock.Add(45 * time.Minute).UTC().Format(time.RFC3339)))
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseReady), "a renewal changes no pod")
	})

	It("deletes the object when its Sandbox CR is gone and its time has passed", func() {
		const name = "ws-backstop"
		cust := ready(name).Status.Custodian.Pod.Name
		Expect(k8sClient.Delete(ctx, sandboxCR(name))).To(Succeed())
		Expect(k8sClient.Delete(ctx, pod(name), client.GracePeriodSeconds(0))).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
		Expect(w.Status.Lost.Reason).To(Equal("SandboxGone"))
		clock = clock.Add(31 * time.Minute)
		Expect(settle(name)).To(BeNil(), "the object is gone after its teardown")
		Expect(pod(cust)).To(BeNil())
	})

	It("waits for the pods of the pair before it lets a deleted object go", func() {
		const name = "ws-teardown"
		w := ready(name)
		Expect(k8sClient.Delete(ctx, w)).To(Succeed())
		_, err := r.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}})
		Expect(err).NotTo(HaveOccurred())
		Expect(sandboxCR(name)).To(BeNil())
		Expect(settle(name)).To(BeNil())
		Expect(pod(w.Status.Custodian.Pod.Name)).To(BeNil())
		Expect(pod(name)).To(BeNil())
	})

	It("waits for the Instance's Repo cache before it writes proxy's config, for a Workspace with a Repo", func() {
		const name = "ws-cache-wait"
		Expect(k8sClient.Delete(ctx, &corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: ws.CacheService, Namespace: ns}})).To(Succeed())
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
		Expect(w.Status.Message).To(ContainSubstring(ws.CacheService))
		var cm corev1.ConfigMap
		err := k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.ProxyConfigName(w.Status.Pair)}, &cm)
		Expect(apierrors.IsNotFound(err)).To(BeTrue(), "no config of proxy with no cache: the ConfigMap is immutable")
		Expect(pod(custodianName(name))).To(BeNil())

		ip := makeCacheService(ns)
		settle(name)
		Expect(k8sClient.Get(ctx, types.NamespacedName{Namespace: ns, Name: ws.ProxyConfigName(w.Status.Pair)}, &cm)).To(Succeed())
		Expect(cm.Data[ws.ProxyConfigKey]).To(ContainSubstring(`"cache":"` + ip + `:8080"`))
	})

	It("waits for its converged ConfigMap", func() {
		const name = "ws-wait"
		Expect(k8sClient.Create(ctx, newWorkspace(name, func(w *jr2v1alpha1.Workspace) { w.Spec.Assembly = "ffffffffffff" }))).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
		Expect(w.Status.Message).To(ContainSubstring("jr2-converged-ffffffffffff"))
		Expect(w.Status.Pair).To(BeEmpty(), "nothing is made")
	})

	It("refuses an object that the converged ConfigMap does not permit, and makes nothing for it", func() {
		for name, edit := range map[string]func(*jr2v1alpha1.Workspace){
			"ws-unknown-id": func(w *jr2v1alpha1.Workspace) { w.Spec.Workspace = "nope" },
			"ws-repo-host": func(w *jr2v1alpha1.Workspace) {
				w.Spec.Repos = []jr2v1alpha1.RepoSlot{{Slot: "app", URL: "https://evil.example/acme/app.git"}}
			},
			"ws-repo-prefix": func(w *jr2v1alpha1.Workspace) {
				w.Spec.Repos = []jr2v1alpha1.RepoSlot{{Slot: "app", URL: "https://github.com/acme-evil/app.git"}}
			},
			"ws-repo-option": func(w *jr2v1alpha1.Workspace) {
				w.Spec.Repos = []jr2v1alpha1.RepoSlot{{Slot: "app", URL: "-uhttps://github.com/acme/x"}}
			},
			// The orchestrator's identity takes it, and the cache does not: a credential in a url.
			"ws-repo-password": func(w *jr2v1alpha1.Workspace) {
				w.Spec.Repos = []jr2v1alpha1.RepoSlot{{Slot: "app", URL: "https://u:p@github.com/acme/app"}}
			},
		} {
			Expect(k8sClient.Create(ctx, newWorkspace(name, edit))).To(Succeed())
			w := settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseRefused), name)
			Expect(w.Status.Pair).To(BeEmpty(), name)
			Expect(pod(custodianName(name))).To(BeNil(), name)
		}
	})

	It("refuses a converged ConfigMap that it cannot read", func() {
		Expect(k8sClient.Delete(ctx, &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: ws.ConvergedName(assembly), Namespace: ns}})).To(Succeed())
		converged(func(s string) string { return strings.Replace(s, `"version": 3`, `"version": 3, "extra": 1`, 1) })
		const name = "ws-bad-converged"
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseRefused))
		Expect(w.Status.Message).To(ContainSubstring(`unknown field "extra"`))
	})

	It("refuses a Workspace object whose fields are wrong or missing", func() {
		bad := map[string]func(*jr2v1alpha1.Workspace){
			"the name instance":         func(w *jr2v1alpha1.Workspace) { w.Name = "instance" },
			"a name above 63":           func(w *jr2v1alpha1.Workspace) { w.Name = strings.Repeat("a", 64) },
			"a name with a dot":         func(w *jr2v1alpha1.Workspace) { w.Name = "a.b" },
			"an assembly not hex":       func(w *jr2v1alpha1.Workspace) { w.Spec.Assembly = "../../etc" },
			"no assembly":               func(w *jr2v1alpha1.Workspace) { w.Spec.Assembly = "" },
			"a run that is no label":    func(w *jr2v1alpha1.Workspace) { w.Spec.Run = "run/1" },
			"a public key not 32 bytes": func(w *jr2v1alpha1.Workspace) { w.Spec.PublicKey = base64.StdEncoding.EncodeToString([]byte("short")) },
			"a short value":             func(w *jr2v1alpha1.Workspace) { w.Spec.Value = "short" },
			"a value with a space":      func(w *jr2v1alpha1.Workspace) { w.Spec.Value = "value 0123456789abcdef" },
			"a url with a newline":      func(w *jr2v1alpha1.Workspace) { w.Spec.Repos[0].URL = "https://github.com/acme/a\nb" },
			"two slots of one name": func(w *jr2v1alpha1.Workspace) {
				w.Spec.Repos = append(w.Spec.Repos, jr2v1alpha1.RepoSlot{Slot: "app", URL: "https://github.com/acme/b"})
			},
			"a path with a control character": func(w *jr2v1alpha1.Workspace) { w.Spec.Path = "a\x01b" },
		}
		for what, edit := range bad {
			w := newWorkspace("ws-bad", edit)
			Expect(k8sClient.Create(ctx, w)).NotTo(Succeed(), what)
		}

		By("a missing field")
		u := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "jr2.dev/v1alpha1", "kind": "Workspace",
			"metadata": map[string]any{"name": "ws-missing", "namespace": ns},
			"spec":     map[string]any{"assembly": assembly, "workspace": "w", "run": "r", "path": "p", "publicKey": orchKey, "value": "value-0123456789abcdef"},
		}}
		err := k8sClient.Create(ctx, u)
		Expect(err).To(HaveOccurred())
		Expect(err.Error()).To(ContainSubstring("shutdownTime"))

		By("a change of a field that is fixed at create")
		w := newWorkspace("ws-fixed", nil)
		Expect(k8sClient.Create(ctx, w)).To(Succeed())
		w.Spec.Assembly = "ffffffffffff"
		Expect(k8sClient.Update(ctx, w)).NotTo(Succeed())
		w = get("ws-fixed")
		w.Spec.Repos = nil
		Expect(k8sClient.Update(ctx, w)).NotTo(Succeed())
		w = get("ws-fixed")
		w.Spec.Value = "value-ffffffffffffffff"
		Expect(k8sClient.Update(ctx, w)).NotTo(Succeed())
		w = get("ws-fixed")
		w.Spec.ShutdownTime = metav1.NewTime(clock.Add(time.Hour))
		Expect(k8sClient.Update(ctx, w)).To(Succeed(), "the Lease moves the shutdown time")

		w2 := newWorkspace("ws-norepos", func(w *jr2v1alpha1.Workspace) { w.Spec.Repos = nil })
		Expect(k8sClient.Create(ctx, w2)).To(Succeed())
		w2 = get("ws-norepos")
		w2.Spec.Repos = []jr2v1alpha1.RepoSlot{{Slot: "app", URL: "https://github.com/acme/app"}}
		Expect(k8sClient.Update(ctx, w2)).NotTo(Succeed(), "repos cannot be added after create")
	})

	// lossy is a reconciler whose client loses the record of a create: just after it makes an
	// object that made says yes to, the Orchestrator renews the Lease (a write of the spec), and
	// the next status write fails when fail is set. ADR-0021: each pod of a pair is made one time,
	// so a later pass that does not find the object must judge the pair Lost, and make nothing.
	lossy := func(name string, made func(client.Object) bool, fail bool) *WorkspaceReconciler {
		wc, err := client.NewWithWatch(cfg, client.Options{Scheme: k8sClient.Scheme()})
		Expect(err).NotTo(HaveOccurred())
		armed := false
		status := func() error {
			if armed && fail {
				armed = false
				return errors.New("the status write is lost")
			}
			return nil
		}
		c := interceptor.NewClient(wc, interceptor.Funcs{
			Create: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
				if err := c.Create(ctx, obj, opts...); err != nil {
					return err
				}
				if made(obj) {
					armed = true
					w := get(name)
					w.Spec.ShutdownTime = metav1.NewTime(w.Spec.ShutdownTime.Add(time.Minute))
					Expect(k8sClient.Update(ctx, w)).To(Succeed())
				}
				return nil
			},
			SubResourceUpdate: func(ctx context.Context, c client.Client, sub string, obj client.Object, opts ...client.SubResourceUpdateOption) error {
				if err := status(); err != nil {
					return err
				}
				return c.SubResource(sub).Update(ctx, obj, opts...)
			},
			SubResourcePatch: func(ctx context.Context, c client.Client, sub string, obj client.Object, patch client.Patch, opts ...client.SubResourcePatchOption) error {
				if err := status(); err != nil {
					return err
				}
				return c.SubResource(sub).Patch(ctx, obj, patch, opts...)
			},
		})
		return &WorkspaceReconciler{Client: c, APIReader: k8sClient, Scheme: k8sClient.Scheme(), Keys: keys, Operator: r.Operator, Now: r.Now,
			CapabilityKey: r.CapabilityKey}
	}
	// passUntil reconciles with rr until there is the object; a pass may fail.
	passUntil := func(rr *WorkspaceReconciler, name string, there func() bool) {
		for i := 0; ; i++ {
			Expect(i).To(BeNumerically("<", 20), "the object is not made")
			_, _ = rr.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}})
			if there() {
				return
			}
		}
	}
	isCustodian := func(o client.Object) bool {
		_, ok := o.(*corev1.Pod)
		return ok && o.GetLabels()[ws.LabelRole] == ws.RoleCustodian
	}
	isSandbox := func(o client.Object) bool {
		return o.GetObjectKind().GroupVersionKind().Kind == ws.SandboxGVK.Kind
	}

	for _, fail := range []bool{false, true} {
		what := "a Lease renewal"
		if fail {
			what = "a failed status write"
		}
		It("makes no second Custodian pod after "+what+" loses the record of the first", func() {
			name := "ws-lossy-cust"
			if fail {
				name += "-fail"
			}
			Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
			passUntil(lossy(name, isCustodian, fail), name, func() bool { return pod(custodianName(name)) != nil })
			first := pod(custodianName(name))
			Expect(k8sClient.Delete(ctx, first, client.GracePeriodSeconds(0))).To(Succeed())
			w := settle(name)
			Expect(pod(custodianName(name))).To(BeNil(), "a second Custodian pod is made")
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
			Expect(w.Status.Lost.Pod).To(Equal(ws.RoleCustodian))
		})
		It("makes no second Sandbox CR after "+what+" loses the record of the first", func() {
			name := "ws-lossy-sbx"
			if fail {
				name += "-fail"
			}
			Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
			settle(name)
			setStatus(pod(custodianName(name)), true, "10.244.0.7", nil)
			passUntil(lossy(name, isSandbox, fail), name, func() bool { return sandboxCR(name) != nil })
			Expect(k8sClient.Delete(ctx, sandboxCR(name))).To(Succeed())
			w := settle(name)
			Expect(sandboxCR(name)).To(BeNil(), "a second Sandbox CR is made")
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
			Expect(w.Status.Lost.Reason).To(Equal("SandboxGone"))
		})
	}

	// noPods makes a ResourceQuota of no pods in the namespace, with the usage that the quota
	// controller writes: no quota controller runs here.
	noPods := func() *corev1.ResourceQuota {
		quota := &corev1.ResourceQuota{
			ObjectMeta: metav1.ObjectMeta{Name: "no-pods", Namespace: ns},
			Spec:       corev1.ResourceQuotaSpec{Hard: corev1.ResourceList{corev1.ResourcePods: resource.MustParse("0")}},
		}
		Expect(k8sClient.Create(ctx, quota)).To(Succeed())
		quota.Status = corev1.ResourceQuotaStatus{
			Hard: corev1.ResourceList{corev1.ResourcePods: resource.MustParse("0")},
			Used: corev1.ResourceList{corev1.ResourcePods: resource.MustParse("0")},
		}
		Expect(k8sClient.Status().Update(ctx, quota)).To(Succeed())
		return quota
	}

	// quotaWait asserts that the pair waits with the API server's words of the quota (ADR-0064),
	// then makes the Custodian pod once the quota goes, and comes to Ready.
	quotaWait := func(name string, quota *corev1.ResourceQuota) {
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending), "a quota's refusal is a wait (ADR-0064): %s", w.Status.Message)
		Expect(w.Status.Lost).To(BeNil())
		Expect(w.Status.Custodian.Refusal).To(ContainSubstring("exceeded quota"))
		Expect(w.Status.Custodian.Pod).To(BeNil())
		Expect(pod(custodianName(name))).To(BeNil())

		Expect(k8sClient.Delete(ctx, quota)).To(Succeed())
		clock = clock.Add(15 * time.Second)
		w = settle(name)
		Expect(pod(custodianName(name))).NotTo(BeNil(), "the operator makes the Custodian pod once the quota permits it")
		Expect(w.Status.Custodian.Refusal).To(BeEmpty())
		setStatus(pod(custodianName(name)), true, "10.244.0.7", nil)
		settle(name)
		setStatus(agentSandbox(name), true, "10.244.0.8", nil)
		Expect(settle(name).Status.Phase).To(Equal(jr2v1alpha1.PhaseReady))
	}

	It("waits while a quota refuses the Custodian pod, with the API server's words, and is not Lost", func() {
		const name = "ws-quota"
		quota := noPods()
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		quotaWait(name, quota)
	})

	It("waits while a quota refuses the Custodian pod, when the next pass reads the object as it was before the refusal", func() {
		const name = "ws-quota-cache"
		quota := noPods()
		// The operator's cache can get the write of the intent before the write that clears it
		// after the refusal. This client gives the next read of the object as the cache shows it
		// then: with the intent.
		var stale *jr2v1alpha1.Workspace
		staleReads := 0
		wc, err := client.NewWithWatch(cfg, client.Options{Scheme: k8sClient.Scheme()})
		Expect(err).NotTo(HaveOccurred())
		c := interceptor.NewClient(wc, interceptor.Funcs{
			Get: func(ctx context.Context, c client.WithWatch, key client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
				if w, ok := obj.(*jr2v1alpha1.Workspace); ok && stale != nil && key.Name == name {
					stale.DeepCopyInto(w)
					stale = nil
					staleReads++
					return nil
				}
				return c.Get(ctx, key, obj, opts...)
			},
			SubResourcePatch: func(ctx context.Context, c client.Client, sub string, obj client.Object, patch client.Patch, opts ...client.SubResourcePatchOption) error {
				if err := c.SubResource(sub).Patch(ctx, obj, patch, opts...); err != nil {
					return err
				}
				if w, ok := obj.(*jr2v1alpha1.Workspace); ok && staleReads == 0 && w.Status.Custodian != nil &&
					w.Status.Custodian.Pod != nil && w.Status.Custodian.Pod.UID == "" {
					stale = w.DeepCopy()
				}
				return nil
			},
		})
		cached := &WorkspaceReconciler{Client: c, APIReader: k8sClient, Scheme: k8sClient.Scheme(), Keys: keys, Operator: r.Operator, Now: r.Now,
			CapabilityKey: r.CapabilityKey}

		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		for range 8 {
			_, err := cached.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}})
			Expect(err).NotTo(HaveOccurred())
		}
		Expect(staleReads).To(Equal(1), "a pass after the refusal read the object with the intent")
		quotaWait(name, quota)
	})

	It("is not Lost after the API server refuses the Sandbox CR, when the next pass reads the object as it was before the refusal", func() {
		const name = "ws-sbx-refused-cache"
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		settle(name)
		setStatus(pod(custodianName(name)), true, "10.244.0.7", nil)

		// The API server refuses the first create of the Sandbox CR, and the pass clears its intent
		// in a second write. The operator's cache can get the write of the intent before the
		// write that clears it: this client gives the next read of the object as the cache shows
		// it then, with the intent.
		refused := false
		var stale *jr2v1alpha1.Workspace
		staleReads := 0
		wc, err := client.NewWithWatch(cfg, client.Options{Scheme: k8sClient.Scheme()})
		Expect(err).NotTo(HaveOccurred())
		c := interceptor.NewClient(wc, interceptor.Funcs{
			Create: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
				if isSandbox(obj) && !refused {
					refused = true
					return apierrors.NewForbidden(schema.GroupResource{Group: ws.SandboxGVK.Group, Resource: "sandboxes"}, obj.GetName(), errors.New("a policy refuses it"))
				}
				return c.Create(ctx, obj, opts...)
			},
			Get: func(ctx context.Context, c client.WithWatch, key client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
				if w, ok := obj.(*jr2v1alpha1.Workspace); ok && stale != nil && key.Name == name {
					stale.DeepCopyInto(w)
					stale = nil
					staleReads++
					return nil
				}
				return c.Get(ctx, key, obj, opts...)
			},
			SubResourcePatch: func(ctx context.Context, c client.Client, sub string, obj client.Object, patch client.Patch, opts ...client.SubResourcePatchOption) error {
				if err := c.SubResource(sub).Patch(ctx, obj, patch, opts...); err != nil {
					return err
				}
				if w, ok := obj.(*jr2v1alpha1.Workspace); ok && staleReads == 0 && w.Status.Sandbox != nil && w.Status.Sandbox.UID == "" {
					stale = w.DeepCopy()
				}
				return nil
			},
		})
		cached := &WorkspaceReconciler{Client: c, APIReader: k8sClient, Scheme: k8sClient.Scheme(), Keys: keys, Operator: r.Operator, Now: r.Now,
			CapabilityKey: r.CapabilityKey}

		for range 8 {
			// The pass whose create is refused returns the API server's error.
			_, _ = cached.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}})
		}
		Expect(refused).To(BeTrue())
		Expect(staleReads).To(Equal(1), "a pass after the refusal read the object with the intent")
		w := get(name)
		Expect(w.Status.Lost).To(BeNil(), "a refused create is not a create that had no answer (ADR-0021): %s", w.Status.Message)
		Expect(sandboxCR(name)).NotTo(BeNil(), "the operator makes the Sandbox CR after the refusal")
		setStatus(agentSandbox(name), true, "10.244.0.8", nil)
		Expect(settle(name).Status.Phase).To(Equal(jr2v1alpha1.PhaseReady))
	})

	It("judges the pair Lost when the status holds the intent of a pod with another name and no such pod is there", func() {
		const name = "ws-other-intent"
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		w := get(name)
		w.Status.Custodian = &jr2v1alpha1.CustodianState{Pod: &jr2v1alpha1.PodState{Name: "another-pod"}}
		Expect(k8sClient.Status().Update(ctx, w)).To(Succeed())
		w = settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseLost), "the live status agrees with the read: %s", w.Status.Message)
		Expect(w.Status.Lost.Pod).To(Equal(ws.RoleCustodian))
		Expect(pod(custodianName(name))).To(BeNil())
	})

	It("refuses a status pair id that it did not write", func() {
		const name = "ws-forged-pair"
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		w := get(name)
		w.Status.Pair = "x,y=z"
		Expect(k8sClient.Status().Update(ctx, w)).To(Succeed())
		w = settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseRefused))
		Expect(pod(custodianName(name))).To(BeNil())
	})

	It("gives the objects of a pair names that no Workspace object can have", func() {
		By("a Workspace whose name ends as the operator's names of another pair once did")
		ready("px-custodian")
		w := ready("px")
		Expect(w.Status.Custodian.Pod.Name).NotTo(Equal("px-custodian"))

		By("the names of the Instance's own objects")
		for _, name := range []string{"jr2", "jr2-instance-harness-0", "jr2-custodian-abcdefghijkl", "jr2-proxy-abcdefghijkl"} {
			Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).NotTo(Succeed(), name)
		}
	})

	It("refuses the valid pair id of another Workspace object, and its teardown deletes no pod of that pair", func() {
		victim := ready("ws-victim")
		Expect(k8sClient.Create(ctx, newWorkspace("ws-atk", nil))).To(Succeed())
		atk := get("ws-atk")
		atk.Status.Pair = victim.Status.Pair
		Expect(k8sClient.Status().Update(ctx, atk)).To(Succeed())
		atk = settle("ws-atk")
		Expect(atk.Status.Phase).To(Equal(jr2v1alpha1.PhaseRefused))

		By("the teardown of the object that holds the forged id")
		Expect(k8sClient.Delete(ctx, atk)).To(Succeed())
		Expect(settle("ws-atk")).To(BeNil())
		Expect(pod(victim.Status.Custodian.Pod.Name)).NotTo(BeNil(), "the victim's Custodian pod")
		Expect(pod(victim.Status.Sandbox.Name)).NotTo(BeNil(), "the victim's Sandbox pod")
		Expect(settle("ws-victim").Status.Phase).To(Equal(jr2v1alpha1.PhaseReady))
	})

	It("deletes in its teardown only a pod of its pair that it or its Sandbox CR controls", func() {
		w := ready("ws-own")
		other := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "not-of-the-pair", Namespace: ns,
			Labels: map[string]string{ws.LabelPair: w.Status.Pair, ws.LabelRole: ws.RoleSandbox}},
			Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "c", Image: "i"}}}}
		Expect(k8sClient.Create(ctx, other)).To(Succeed())
		Expect(k8sClient.Delete(ctx, w)).To(Succeed())
		Expect(settle("ws-own")).To(BeNil())
		Expect(pod(w.Status.Custodian.Pod.Name)).To(BeNil())
		Expect(pod("ws-own")).To(BeNil())
		Expect(pod("not-of-the-pair")).NotTo(BeNil(), "a pod that another made with the label")
	})

	It("makes the Sandbox CR from the keys that it reads from the Custodian pod, not from keys in the status", func() {
		const name = "ws-forged-keys"
		keys.err = errors.New("connection refused")
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		settle(name)
		setStatus(pod(custodianName(name)), true, "10.244.0.7", nil)
		w := settle(name)
		Expect(sandboxCR(name)).To(BeNil())
		w.Status.Custodian.Keys = &jr2v1alpha1.CustodianKeys{Harness: base64.StdEncoding.EncodeToString([]byte(strings.Repeat("e", 32)))}
		w.Status.Custodian.CA = testCA
		Expect(k8sClient.Status().Update(ctx, w)).To(Succeed())
		keys.err = nil
		w = settle(name)
		Expect(sandboxCR(name)).To(BeNil(), "a Sandbox CR with the forged key")
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseRefused))
	})

	It("runs in a manager with the label-selected cache, woken by the pods of the pair", func() {
		mgr, err := ctrl.NewManager(cfg, ctrl.Options{
			Scheme: k8sClient.Scheme(), Cache: CacheOptions(true),
			Metrics: metricsserver.Options{BindAddress: "0"}, HealthProbeBindAddress: "0",
			Controller: ctrlconfig.Controller{SkipNameValidation: ptr.To(true)},
		})
		Expect(err).NotTo(HaveOccurred())
		live := &WorkspaceReconciler{Client: mgr.GetClient(), APIReader: mgr.GetAPIReader(), Scheme: mgr.GetScheme(), Keys: keys,
			Operator: r.Operator, CapabilityKey: r.CapabilityKey}
		Expect(live.SetupWithManager(mgr)).To(Succeed())
		mctx, stop := context.WithCancel(ctx)
		defer stop()
		go func() { defer GinkgoRecover(); Expect(mgr.Start(mctx)).To(Succeed()) }()

		const name = "ws-live"
		Expect(k8sClient.Create(ctx, newWorkspace(name, func(w *jr2v1alpha1.Workspace) {
			w.Spec.ShutdownTime = metav1.NewTime(time.Now().Add(30 * time.Minute).Truncate(time.Second))
		}))).To(Succeed())
		Eventually(func() *corev1.Pod { return pod(custodianName(name)) }, 20*time.Second, 100*time.Millisecond).ShouldNot(BeNil())
		setStatus(pod(custodianName(name)), true, "10.244.0.7", nil)
		Eventually(func() *unstructured.Unstructured { return sandboxCR(name) }, 20*time.Second, 100*time.Millisecond).ShouldNot(BeNil(),
			"the Custodian pod's change woke the object, and its keys were read")
		setStatus(agentSandbox(name), true, "10.244.0.8", nil)
		Eventually(func() jr2v1alpha1.WorkspacePhase { return get(name).Status.Phase }, 20*time.Second, 100*time.Millisecond).
			Should(Equal(jr2v1alpha1.PhaseReady), "the Sandbox pod's change woke the object")
	})

	review := func(w *jr2v1alpha1.Workspace) { w.Spec.Workspace, w.Spec.Path = "review", "review" }
	template := func(name string) *corev1.PodTemplateSpec {
		cr := sandboxCR(name)
		Expect(cr).NotTo(BeNil())
		raw, _, _ := unstructured.NestedMap(cr.Object, "spec", "podTemplate")
		var t corev1.PodTemplateSpec
		Expect(runtimeConvert(raw, &t)).To(Succeed())
		return &t
	}
	// toPending brings an object to its Sandbox CR: the Custodian pod Ready and its keys read.
	toCR := func(name string, edit func(*jr2v1alpha1.Workspace)) {
		Expect(k8sClient.Create(ctx, newWorkspace(name, edit))).To(Succeed())
		settle(name)
		setStatus(pod(custodianName(name)), true, "10.244.0.7", nil)
		settle(name)
	}

	It("gives a Workspace with Docker access the dockerd container, on the RuntimeClass of the Proofs", func() {
		const name = "ws-docker"
		toCR(name, review)
		t := template(name)
		Expect(*t.Spec.RuntimeClassName).To(Equal("kata-jr2"))
		Expect(t.Spec.Containers).To(HaveLen(2))
		d := t.Spec.Containers[1]
		Expect(d.Name).To(Equal("dockerd"))
		Expect(d.Image).To(ContainSubstring("jr2-dockerd"))
		Expect(*d.SecurityContext.Privileged).To(BeTrue())
		Expect(*d.SecurityContext.RunAsUser).To(BeZero())
		Expect(d.Env).To(BeEmpty())
		Expect(t.Spec.Resources).NotTo(BeNil(), "a daemon with no share shares the pod's budget")
		Expect(*t.Spec.Containers[0].SecurityContext.RunAsNonRoot).To(BeTrue())
		Expect(t.Spec.Containers[0].SecurityContext.Privileged).To(BeNil())
		Expect(pod(custodianName(name)).Spec.RuntimeClassName).To(BeNil(), "a Custodian runs on the node's own runtime")
	})

	accepted := map[string]string{"version": "1", "accepted.kernel": "node 2026-12-20", "accepted.node-reach": "open 2026-12-20"}
	terms := func(t *corev1.PodTemplateSpec) corev1.NodeSelectorTerm {
		all := t.Spec.Affinity.NodeAffinity.RequiredDuringSchedulingIgnoredDuringExecution.NodeSelectorTerms
		Expect(all).To(HaveLen(1))
		return all[0]
	}
	in := func(r ws.ProofKey, level string) corev1.NodeSelectorRequirement {
		return corev1.NodeSelectorRequirement{Key: ws.ProofLabel(r, ws.NoRuntimeClass), Operator: corev1.NodeSelectorOpIn, Values: []string{level}}
	}

	It("refuses a Workspace with Docker access where the admin accepted the Level node, and makes nothing for it", func() {
		setRecord(accepted)
		setNode("node-1", ws.NoRuntimeClass, map[ws.ProofKey]ws.Level{ws.RequirementFence: ws.LevelFull, ws.RequirementLimits: ws.LevelFull, ws.FunctionWork: ws.ValueFull})
		const name = "ws-docker-refused"
		Expect(k8sClient.Create(ctx, newWorkspace(name, review))).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseRefused))
		Expect(w.Status.Message).To(ContainSubstring("the Workspace has Docker access"))
		Expect(w.Status.Pair).To(BeEmpty(), "nothing is made")
		var pols networkingv1.NetworkPolicyList
		Expect(k8sClient.List(ctx, &pols, client.InNamespace(ns))).To(Succeed())
		Expect(pols.Items).To(BeEmpty())

		By("the same Assembly's coder, with no Docker access, is composed there, on the nodes that prove the rest")
		toCR("ws-no-docker", nil)
		t := template("ws-no-docker")
		Expect(t.Spec.RuntimeClassName).To(BeNil(), "the record names no RuntimeClass")
		Expect(terms(t).MatchExpressions).To(ConsistOf(
			in(ws.RequirementFence, "full"), in(ws.RequirementLimits, "full"), in(ws.FunctionWork, "full")))
		for _, c := range t.Spec.Containers {
			Expect(c.SecurityContext.Privileged).To(BeNil(), c.Name)
			Expect(c.SecurityContext.Capabilities.Add).To(BeEmpty(), c.Name)
		}
	})

	It("places a Sandbox on the default runtime with each full Level, in a cluster with no record", func() {
		setRecord(nil)
		setNode("node-1", ws.NoRuntimeClass, allProofs())
		toCR("ws-no-record", nil)
		t := template("ws-no-record")
		Expect(t.Spec.RuntimeClassName).To(BeNil())
		Expect(terms(t).MatchExpressions).To(ConsistOf(
			in(ws.RequirementFence, "full"), in(ws.RequirementKernel, "own"),
			in(ws.RequirementNodeReach, "isolated"), in(ws.RequirementLimits, "full"), in(ws.FunctionWork, "full")))
	})

	It("keeps a Sandbox off each node whose Proofs are not of the node as it is now", func() {
		setNode("node-new", kataClass, allProofs())
		stale := setNode("node-stale", kataClass, allProofs())
		stale.Status.NodeInfo.KernelVersion = "6.13.0"
		Expect(k8sClient.Status().Update(ctx, stale)).To(Succeed())
		bare := setNode("node-label-only", kataClass, allProofs())
		bare.Annotations = nil
		Expect(k8sClient.Update(ctx, bare)).To(Succeed())
		toCR("ws-stale", nil)
		t := template("ws-stale")
		Expect(*t.Spec.RuntimeClassName).To(Equal(kataClass))
		Expect(terms(t).MatchFields).To(Equal([]corev1.NodeSelectorRequirement{
			{Key: "metadata.name", Operator: corev1.NodeSelectorOpNotIn, Values: []string{"node-label-only"}},
			{Key: "metadata.name", Operator: corev1.NodeSelectorOpNotIn, Values: []string{"node-stale"}},
		}))

		By("the API server admits a pod with these terms")
		Expect(k8sClient.Create(ctx, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "ws-stale", Namespace: ns}, Spec: t.Spec}, client.DryRunAll)).To(Succeed())
	})

	Describe("while no node has the Proofs that a Workspace needs (ADR-0089)", func() {
		pass := func(name string) reconcile.Result {
			res, err := r.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}})
			Expect(err).NotTo(HaveOccurred())
			return res
		}
		// noKernel are the Proofs of a node that failed its last Trial of the kernel.
		noKernel := func() map[ws.ProofKey]ws.Level {
			some := allProofs()
			delete(some, ws.RequirementKernel)
			return some
		}
		BeforeEach(func() {
			acmeVM := &nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: "acme-vm"}, Handler: "acme"}
			Expect(k8sClient.Create(ctx, acmeVM)).To(Succeed())
			DeferCleanup(func() { Expect(k8sClient.Delete(ctx, acmeVM)).To(Succeed()) })
			setRecord(map[string]string{"version": "1", "runtimeClasses": kataClass + "\nacme-vm"})
			setNode("node-1", kataClass, noKernel())
		})

		It("makes no object, tells which Proof no node has, and takes the first RuntimeClass that gets a node", func() {
			const name = "ws-no-proof"
			Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
			w := settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
			Expect(w.Status.Pair).To(BeEmpty(), "nothing is made")
			Expect(w.Status.Unproven).To(Equal(w.Status.Message))
			Expect(w.Status.Unproven).To(ContainSubstring("the Proof of kernel for the RuntimeClass kata-jr2"))
			Expect(w.Status.Unproven).To(ContainSubstring("for the RuntimeClass acme-vm"))
			Expect(w.Status.Unproven).To(ContainSubstring("`jr2 cluster prove`"))
			Expect(pass(name).RequeueAfter).To(Equal(UnprovenRecheck), "a new Proof is a change of a node, which the operator does not watch")

			By("the next Trials prove a node of the second RuntimeClass only")
			setNode("node-2", "acme-vm", allProofs())
			Expect(settle(name).Status.Unproven).To(BeEmpty())
			setStatus(pod(custodianName(name)), true, "10.244.0.7", nil)
			settle(name)
			t := template(name)
			Expect(*t.Spec.RuntimeClassName).To(Equal("acme-vm"))
			for _, e := range terms(t).MatchExpressions {
				Expect(e.Key).To(HaveSuffix("/acme-vm"))
			}

			By("a Sandbox that is made keeps its RuntimeClass")
			setNode("node-1", kataClass, allProofs())
			settle(name)
			Expect(*template(name).Spec.RuntimeClassName).To(Equal("acme-vm"))
		})

		It("makes no Sandbox when the Proofs go after the Custodian pod is made, and still judges that pod", func() {
			setNode("node-1", kataClass, allProofs())
			const name = "ws-proof-goes"
			Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
			settle(name)
			custodian := custodianName(name)
			setNode("node-1", kataClass, noKernel())
			setStatus(pod(custodian), true, "10.244.0.7", nil)
			w := settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
			Expect(w.Status.Unproven).To(ContainSubstring("the Proof of kernel for the RuntimeClass kata-jr2"))
			Expect(w.Status.Sandbox).To(BeNil())
			Expect(sandboxCR(name)).To(BeNil())
			Expect(pass(name).RequeueAfter).To(Equal(UnprovenRecheck))

			By("the Custodian pod goes")
			Expect(k8sClient.Delete(ctx, pod(custodian), client.GracePeriodSeconds(0))).To(Succeed())
			Expect(settle(name).Status.Phase).To(Equal(jr2v1alpha1.PhaseLost))
		})
	})

	It("reads the nodes one time for a pod that waits for another cause than the Proofs", func() {
		const name = "ws-no-cpu"
		toCR(name, nil)
		p := agentSandbox(name)
		p.Status.Phase = corev1.PodPending
		p.Status.Conditions = []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: "Unschedulable", Message: "0/1 nodes are available: 1 Insufficient cpu."}}
		Expect(k8sClient.Status().Update(ctx, p)).To(Succeed())
		Expect(settle(name).Status.Sandbox.Pod.Scheduled.Message).To(Equal("0/1 nodes are available: 1 Insufficient cpu."))
		res, err := r.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}})
		Expect(err).NotTo(HaveOccurred())
		Expect(res.RequeueAfter).To(BeNumerically(">", UnprovenRecheck), "only the Lease wakes it: a change of the pod is an event")
	})

	It("tells which Proof no node has, and the command, while a Sandbox waits for it (ADR-0052)", func() {
		const name = "ws-unproven"
		toCR(name, nil)
		// kernel is taken away after the Sandbox is made: the node failed its last Trial.
		some := allProofs()
		delete(some, ws.RequirementKernel)
		setNode("node-1", kataClass, some)
		p := agentSandbox(name)
		const scheduler = "0/1 nodes are available: 1 node(s) didn't match Pod's node affinity/selector."
		p.Status.Phase = corev1.PodPending
		p.Status.Conditions = []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: "Unschedulable", Message: scheduler}}
		Expect(k8sClient.Status().Update(ctx, p)).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
		for _, text := range []string{w.Status.Sandbox.Pod.Scheduled.Message, w.Status.Message} {
			Expect(text).To(ContainSubstring("the Proof of kernel for the RuntimeClass kata-jr2"))
			Expect(text).To(ContainSubstring("`jr2 cluster prove`"))
			Expect(text).To(ContainSubstring(scheduler))
		}
		res, err := r.Reconcile(ctx, reconcile.Request{NamespacedName: types.NamespacedName{Namespace: ns, Name: name}})
		Expect(err).NotTo(HaveOccurred())
		Expect(res.RequeueAfter).To(Equal(UnprovenRecheck), "a new Proof is a change of a node, which the operator does not watch")

		By("a node gets the Proof, and the scheduler's words alone stay")
		setNode("node-1", kataClass, allProofs())
		Expect(settle(name).Status.Sandbox.Pod.Scheduled.Message).To(Equal(scheduler))
	})

	It("waits while the cluster's record is not valid, and goes on when the admin corrects it", func() {
		setRecord(map[string]string{"version": "1", "accepted.kernel": "nodes 2026-12-20"})
		const name = "ws-bad-record"
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending))
		Expect(w.Status.Message).To(ContainSubstring("jr2-system/jr2-cluster"))
		Expect(w.Status.Message).To(ContainSubstring("accepted.kernel"))
		Expect(w.Status.Pair).To(BeEmpty(), "nothing is made")

		setCluster()
		Expect(settle(name).Status.Pair).NotTo(BeEmpty())
	})

	DescribeTable("waits while a read of the cluster fails, and never takes it for no record or for no Proof needed",
		func(name string, edit func(*jr2v1alpha1.Workspace), fail interceptor.Funcs, want string) {
			setRecord(map[string]string{"version": "1", "runtimeClasses": kataClass, "accepted.kernel": "node 2026-12-20", "accepted.node-reach": "open 2026-12-20"})
			c, err := client.NewWithWatch(cfg, client.Options{Scheme: k8sClient.Scheme()})
			Expect(err).NotTo(HaveOccurred())
			r.APIReader = interceptor.NewClient(c, fail)
			Expect(k8sClient.Create(ctx, newWorkspace(name, edit))).To(Succeed())
			w := settle(name)
			Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhasePending), w.Status.Message)
			Expect(w.Status.Message).To(ContainSubstring(want))
			Expect(w.Status.Pair).To(BeEmpty(), "nothing is made")
		},
		Entry("the record", "ws-read-record", nil, interceptor.Funcs{Get: func(ctx context.Context, c client.WithWatch, key client.ObjectKey, o client.Object, opts ...client.GetOption) error {
			if key.Name == ws.ClusterRecordName {
				return errors.New("the API server is away")
			}
			return c.Get(ctx, key, o, opts...)
		}}, "reading the cluster's record"),
		Entry("the nodes, with a role that has no right on them", "ws-read-nodes", nil, noNodes, "the operator needs `list` of nodes"),
		Entry("the nodes, for a Workspace with Docker access", "ws-read-docker", review, noNodes, "the operator needs `list` of nodes"),
	)

	It("refuses a Workspace while the cluster has no RuntimeClass of the record's name, and never takes another runtime", func() {
		Expect(k8sClient.Delete(ctx, &nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: kataClass}})).To(Succeed())
		const name = "ws-no-class"
		Expect(k8sClient.Create(ctx, newWorkspace(name, nil))).To(Succeed())
		w := settle(name)
		Expect(w.Status.Phase).To(Equal(jr2v1alpha1.PhaseRefused))
		Expect(w.Status.Message).To(ContainSubstring("the cluster has no RuntimeClass kata-jr2"))
		Expect(w.Status.Pair).To(BeEmpty(), "nothing is made")
	})

	It("composes pods that meet Pod Security restricted in a namespace that enforces it, but for the Docker daemon", func() {
		var nsObj corev1.Namespace
		Expect(k8sClient.Get(ctx, types.NamespacedName{Name: ns}, &nsObj)).To(Succeed())
		nsObj.Labels["pod-security.kubernetes.io/enforce"] = "restricted"
		nsObj.Labels["pod-security.kubernetes.io/enforce-version"] = "latest"
		Expect(k8sClient.Update(ctx, &nsObj)).To(Succeed())
		toCR("ws-psa", nil)
		toCR("ws-psa-docker", review)
		Expect(pod(custodianName("ws-psa"))).NotTo(BeNil(), "the API server admitted the Custodian pod")
		// The Sandbox's pod, as agent-sandbox makes it from the template, in a dry run.
		asPod := func(name string) *corev1.Pod {
			t := template(name)
			return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns, Labels: t.Labels}, Spec: t.Spec}
		}
		Expect(k8sClient.Create(ctx, asPod("ws-psa"), client.DryRunAll)).To(Succeed(), "the Sandbox pod with a User Container")
		err := k8sClient.Create(ctx, asPod("ws-psa-docker"), client.DryRunAll)
		Expect(err).To(HaveOccurred(), "Pod Security restricted refuses the Docker daemon's container")
		Expect(err.Error()).To(ContainSubstring("privileged"))
		Expect(err.Error()).To(ContainSubstring(`container "dockerd"`))
		Expect(err.Error()).NotTo(ContainSubstring(`"sandbox"`), "only dockerd fails the level")
	})
})

// noNodes is a reader whose user cannot list nodes.
var noNodes = interceptor.Funcs{List: func(ctx context.Context, c client.WithWatch, l client.ObjectList, opts ...client.ListOption) error {
	if _, ok := l.(*corev1.NodeList); ok {
		return apierrors.NewForbidden(corev1.Resource("nodes"), "", errors.New("the user cannot list nodes"))
	}
	return c.List(ctx, l, opts...)
}}

// testCapabilityKey is the operator's signing key of the cache's capabilities, in the tests.
func testCapabilityKey() (ed25519.PrivateKey, error) {
	return ed25519.NewKeyFromSeed(bytes.Repeat([]byte{5}, ed25519.SeedSize)), nil
}

// capabilityPayload is the payload of a capability that testCapabilityKey signed, or "" when its
// signature does not verify.
func capabilityPayload(text string) string {
	key, _ := testCapabilityKey()
	p64, s64, _ := strings.Cut(text, ".")
	payload, _ := base64.RawURLEncoding.DecodeString(p64)
	sig, _ := base64.RawURLEncoding.DecodeString(s64)
	if !ed25519.Verify(key.Public().(ed25519.PublicKey), append([]byte("jr2-cache-capability-v1\n"), payload...), sig) {
		return ""
	}
	return string(payload)
}
