/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"encoding/json"
	"os"
	"path/filepath"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"sigs.k8s.io/controller-runtime/pkg/client"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
	ws "github.com/snapwich/jr2/packages/operator/internal/workspace"
)

// functionPodsFile is testdata/function-pods.json: the labels of the pods of a function, and the policy
// that `jr2 up` closes them with (ADR-0084).
type functionPodsFile struct {
	Labels struct {
		Role  string `json:"role"`
		Trial string `json:"trial"`
	} `json:"labels"`
	Roles  map[jr2v1alpha1.FunctionKind]string `json:"roles"`
	Port   int32                               `json:"port"`
	Policy struct {
		Name string                         `json:"name"`
		Spec networkingv1.NetworkPolicySpec `json:"spec"`
	} `json:"policy"`
}

var _ = Describe("The policy that closes the pods of a function", func() {
	var file functionPodsFile
	BeforeEach(func() {
		raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "function-pods.json"))
		Expect(err).NotTo(HaveOccurred())
		Expect(json.Unmarshal(raw, &file)).To(Succeed())
	})

	It("selects the role of each kind of function, and no pod of a pair (ADR-0084)", func() {
		Expect(file.Labels.Role).To(Equal(ws.LabelRole))
		Expect(file.Labels.Trial).To(Equal(ws.LabelTrial))
		Expect(file.Roles).To(HaveLen(2))
		selector, err := metav1.LabelSelectorAsSelector(&file.Policy.Spec.PodSelector)
		Expect(err).NotTo(HaveOccurred())
		for _, kind := range []jr2v1alpha1.FunctionKind{jr2v1alpha1.FunctionScript, jr2v1alpha1.FunctionQuery} {
			Expect(file.Roles).To(HaveKeyWithValue(kind, string(kind)))
			Expect(selector.Matches(labels.Set{ws.LabelRole: file.Roles[kind]})).To(BeTrue())
		}
		for _, role := range []string{ws.RoleSandbox, ws.RoleCommand, ws.RoleCustodian} {
			Expect(selector.Matches(labels.Set{ws.LabelRole: role})).To(BeFalse(), role)
		}
	})

	It("is admitted by the API server as it is written, and permits no egress", func() {
		ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{GenerateName: "function-policy-"}}
		Expect(k8sClient.Create(ctx, ns)).To(Succeed())
		made := &networkingv1.NetworkPolicy{
			ObjectMeta: metav1.ObjectMeta{Name: file.Policy.Name, Namespace: ns.Name},
			Spec:       *file.Policy.Spec.DeepCopy(),
		}
		Expect(k8sClient.Create(ctx, made)).To(Succeed())
		var stored networkingv1.NetworkPolicy
		Expect(k8sClient.Get(ctx, client.ObjectKeyFromObject(made), &stored)).To(Succeed())
		Expect(stored.Spec.PolicyTypes).To(ConsistOf(networkingv1.PolicyTypeIngress, networkingv1.PolicyTypeEgress))
		Expect(stored.Spec.Egress).To(BeEmpty())
		Expect(stored.Spec.Ingress).To(HaveLen(1))
		Expect(stored.Spec.Ingress[0].From).To(Equal(file.Policy.Spec.Ingress[0].From))
		Expect(stored.Spec.Ingress[0].Ports).To(HaveLen(1))
		Expect(stored.Spec.Ingress[0].Ports[0].Port.IntVal).To(Equal(file.Port))
	})
})
