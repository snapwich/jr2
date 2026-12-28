/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"

	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
	logf "sigs.k8s.io/controller-runtime/pkg/log"
	"sigs.k8s.io/controller-runtime/pkg/log/zap"

	corev1 "k8s.io/api/core/v1"
	nodev1 "k8s.io/api/node/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
	ws "github.com/snapwich/jr2/packages/operator/internal/workspace"
	// +kubebuilder:scaffold:imports
)

// These tests use Ginkgo (BDD-style Go testing framework). Refer to
// http://onsi.github.io/ginkgo/ to learn more about Ginkgo.

var (
	ctx       context.Context
	cancel    context.CancelFunc
	testEnv   *envtest.Environment
	cfg       *rest.Config
	k8sClient client.Client
)

func TestControllers(t *testing.T) {
	RegisterFailHandler(Fail)

	RunSpecs(t, "Controller Suite")
}

var _ = BeforeSuite(func() {
	logf.SetLogger(zap.New(zap.WriteTo(GinkgoWriter), zap.UseDevMode(true)))

	ctx, cancel = context.WithCancel(context.TODO())

	var err error
	err = jr2v1alpha1.AddToScheme(scheme.Scheme)
	Expect(err).NotTo(HaveOccurred())

	// +kubebuilder:scaffold:scheme

	By("bootstrapping test environment")
	testEnv = &envtest.Environment{
		// agent-sandbox's CRD is a copy of the one that `jr2 up` installs
		// (packages/cli/manifests/agent-sandbox), so the operator's Sandbox CRs meet its schema.
		CRDDirectoryPaths:     []string{filepath.Join("..", "..", "config", "crd", "bases"), filepath.Join("..", "..", "test", "crds")},
		ErrorIfCRDPathMissing: true,
	}

	// Retrieve the first found binary directory to allow running tests from IDEs
	if getFirstFoundEnvTestBinaryDir() != "" {
		testEnv.BinaryAssetsDirectory = getFirstFoundEnvTestBinaryDir()
	}

	// cfg is defined in this file globally.
	cfg, err = testEnv.Start()
	Expect(err).NotTo(HaveOccurred())
	Expect(cfg).NotTo(BeNil())

	k8sClient, err = client.New(cfg, client.Options{Scheme: scheme.Scheme})
	Expect(err).NotTo(HaveOccurred())
	Expect(k8sClient).NotTo(BeNil())
})

var _ = AfterSuite(func() {
	By("tearing down the test environment")
	cancel()
	Eventually(func() error {
		return testEnv.Stop()
	}, time.Minute, time.Second).Should(Succeed())
})

// getFirstFoundEnvTestBinaryDir locates the first binary in the specified path.
// ENVTEST-based tests depend on specific binaries, usually located in paths set by
// controller-runtime. When running tests directly (e.g., via an IDE) without using
// Makefile targets, the 'BinaryAssetsDirectory' must be explicitly configured.
//
// This function streamlines the process by finding the required binaries, similar to
// setting the 'KUBEBUILDER_ASSETS' environment variable. To ensure the binaries are
// properly set up, run 'make setup-envtest' beforehand.
func getFirstFoundEnvTestBinaryDir() string {
	basePath := filepath.Join("..", "..", "bin", "k8s")
	entries, err := os.ReadDir(basePath)
	if err != nil {
		logf.Log.Error(err, "Failed to read directory", "path", basePath)
		return ""
	}
	for _, entry := range entries {
		if entry.IsDir() {
			return filepath.Join(basePath, entry.Name())
		}
	}
	return ""
}

// makeCacheService makes the Service of the Instance's Repo cache in ns, as `jr2 up` does
// (ADR-0051), and gives its cluster IP. The operator gives `proxy` this address.
func makeCacheService(ns string) string {
	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: ws.CacheService, Namespace: ns},
		Spec: corev1.ServiceSpec{
			Selector: map[string]string{"app.kubernetes.io/name": ws.CacheService},
			Ports:    []corev1.ServicePort{{Name: "http", Port: ws.CachePort, TargetPort: intstr.FromInt32(ws.CachePort)}},
		},
	}
	Expect(k8sClient.Create(ctx, svc)).To(Succeed())
	return svc.Spec.ClusterIP
}

// kataClass is the RuntimeClass of the tests' cluster.
const kataClass = "kata-jr2"

// allProofs are the Proofs of a node that can serve each Workspace at each full Level.
func allProofs() map[ws.ProofKey]ws.Level {
	return map[ws.ProofKey]ws.Level{ws.RequirementFence: ws.LevelFull, ws.RequirementKernel: ws.LevelOwn,
		ws.RequirementNodeReach: ws.LevelIsolated, ws.RequirementLimits: ws.LevelFull, ws.RequirementPrivilege: ws.LevelFull,
		ws.FunctionWork: ws.ValueFull, ws.FunctionDocker: ws.ValueFull}
}

// setRecord makes the cluster's record of these data the one of the cluster; nil: no record.
func setRecord(data map[string]string) {
	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: ws.SystemNamespace}}
	Expect(client.IgnoreAlreadyExists(k8sClient.Create(ctx, ns))).To(Succeed())
	cm := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: ws.ClusterRecordName, Namespace: ws.SystemNamespace}, Data: data}
	Expect(client.IgnoreNotFound(k8sClient.Delete(ctx, cm.DeepCopy()))).To(Succeed())
	if data != nil {
		Expect(k8sClient.Create(ctx, cm)).To(Succeed())
	}
}

// setNode makes the node name again, with these Proofs for the RuntimeClass class, as `jr2 up` writes
// them, and gives it.
func setNode(name, class string, proofs map[ws.ProofKey]ws.Level) *corev1.Node {
	Expect(client.IgnoreNotFound(k8sClient.Delete(ctx, &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: name}}))).To(Succeed())
	n := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: name, Labels: map[string]string{"kubernetes.io/arch": "amd64", "pool": "highmem"}}}
	Expect(k8sClient.Create(ctx, n)).To(Succeed())
	n.Status.NodeInfo.KernelVersion = "6.12.0"
	n.Status.NodeInfo.KubeletVersion = "v1.36.1"
	Expect(k8sClient.Status().Update(ctx, n)).To(Succeed())
	entries := map[ws.ProofKey]map[string]string{}
	for r, l := range proofs {
		n.Labels[ws.ProofLabel(r, class)] = string(l)
		entries[r] = map[string]string{"level": string(l), "at": "2026-12-26T10:15:30Z"}
	}
	b, err := json.Marshal(map[string]any{"version": ws.ProofsVersion, "uid": n.UID, "kernel": "6.12.0", "proofs": map[string]any{class: entries}})
	Expect(err).NotTo(HaveOccurred())
	n.Annotations = map[string]string{ws.ProofsAnnotation: string(b)}
	// The API server gives a new node the taint of a node that is not ready.
	n.Spec.Taints = nil
	Expect(k8sClient.Update(ctx, n)).To(Succeed())
	return n
}

// setCluster makes the cluster that the tests start from: a record that names jr2's Kata, the
// RuntimeClass, and one node with each Proof.
func setCluster() {
	rc := &nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: kataClass}, Handler: kataClass}
	Expect(client.IgnoreAlreadyExists(k8sClient.Create(ctx, rc))).To(Succeed())
	setRecord(map[string]string{"version": ws.ClusterRecordVersion, "runtimeClasses": kataClass})
	Expect(k8sClient.DeleteAllOf(ctx, &corev1.Node{})).To(Succeed())
	setNode("node-1", kataClass, allProofs())
}
