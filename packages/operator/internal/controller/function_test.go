/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"context"
	"strings"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
)

// The API server alone holds these rules (ADR-0001, ADR-0052): the form of a Function object, and the
// one change that it accepts, which is the take.
var _ = Describe("Function objects", func() {
	ctx := context.Background()
	const suffix = "-0123456789abcdef0123456789abcdef"
	take := func(unit jr2v1alpha1.FunctionUnit) *jr2v1alpha1.FunctionTake {
		return &jr2v1alpha1.FunctionTake{
			Workspace: jr2v1alpha1.FunctionWorkspace{Name: "ws-1", UID: "5b2d3c4e-1111-4222-8333-444455556666"},
			Unit:      unit,
		}
	}
	unpinned := jr2v1alpha1.FunctionUnit{Kind: jr2v1alpha1.FunctionUnitUnpinned}
	pinned := jr2v1alpha1.FunctionUnit{Kind: jr2v1alpha1.FunctionUnitPinned, Effect: "eff-1"}
	ready := func(name string) *jr2v1alpha1.Function {
		return &jr2v1alpha1.Function{
			ObjectMeta: metav1.ObjectMeta{Name: name + suffix, Namespace: "default"},
			Spec: jr2v1alpha1.FunctionSpec{
				Kind:            jr2v1alpha1.FunctionScript,
				OrchestratorKey: strings.Repeat("A", 43) + "=",
				Value:           strings.Repeat("ab", 32),
				Selection:       &jr2v1alpha1.FunctionSelection{Assembly: "0123456789ab"},
			},
		}
	}
	query := func(name string) *jr2v1alpha1.Function {
		f := ready(name)
		f.Spec.Kind = jr2v1alpha1.FunctionQuery
		f.Spec.Selection = nil
		f.Spec.Query = &jr2v1alpha1.FunctionQueryPod{Assembly: "0123456789ab", DeadlineSeconds: 660}
		return f
	}
	create := func(f *jr2v1alpha1.Function) {
		Expect(k8sClient.Create(ctx, f)).To(Succeed())
		DeferCleanup(func() { _ = k8sClient.Delete(ctx, f) })
	}

	It("takes a ready script pod one time, and refuses each later change", func() {
		f := ready("script")
		create(f)
		f.Spec.Take = take(unpinned)
		Expect(k8sClient.Update(ctx, f)).To(Succeed())

		for what, change := range map[string]func(*jr2v1alpha1.FunctionSpec){
			"another unit":          func(s *jr2v1alpha1.FunctionSpec) { s.Take = take(pinned) },
			"another Workspace":     func(s *jr2v1alpha1.FunctionSpec) { s.Take.Workspace.Name = "ws-2" },
			"another UID":           func(s *jr2v1alpha1.FunctionSpec) { s.Take.Workspace.UID = "other" },
			"no take":               func(s *jr2v1alpha1.FunctionSpec) { s.Take = nil },
			"another key":           func(s *jr2v1alpha1.FunctionSpec) { s.OrchestratorKey = strings.Repeat("B", 42) + "A=" },
			"another value":         func(s *jr2v1alpha1.FunctionSpec) { s.Value = strings.Repeat("cd", 32) },
			"another selection":     func(s *jr2v1alpha1.FunctionSpec) { s.Selection.NodeClass = "highmem" },
			"no selection":          func(s *jr2v1alpha1.FunctionSpec) { s.Selection = nil },
			"the other kind of pod": func(s *jr2v1alpha1.FunctionSpec) { s.Kind = jr2v1alpha1.FunctionQuery },
		} {
			changed := &jr2v1alpha1.Function{}
			Expect(k8sClient.Get(ctx, client.ObjectKeyFromObject(f), changed)).To(Succeed())
			change(&changed.Spec)
			Expect(apierrors.IsInvalid(k8sClient.Update(ctx, changed))).To(BeTrue(), what)
		}
	})

	It("refuses a second take that read the object before the first one", func() {
		f := ready("race")
		create(f)
		second := f.DeepCopy()
		f.Spec.Take = take(unpinned)
		Expect(k8sClient.Update(ctx, f)).To(Succeed())
		second.Spec.Take = take(pinned)
		Expect(apierrors.IsConflict(k8sClient.Update(ctx, second))).To(BeTrue())
	})

	It("accepts a query pod, and a script pod that is made for its unit", func() {
		create(query("query"))
		f := ready("made")
		f.Spec.Selection = nil
		f.Spec.Take = take(pinned)
		create(f)
	})

	It("refuses each other form", func() {
		for what, f := range map[string]*jr2v1alpha1.Function{
			"a script pod for nothing":  func() *jr2v1alpha1.Function { f := ready("bad"); f.Spec.Selection = nil; return f }(),
			"a script pod with a query": func() *jr2v1alpha1.Function { f := ready("bad"); f.Spec.Query = query("bad").Spec.Query; return f }(),
			"a query pod with no query": func() *jr2v1alpha1.Function { f := query("bad"); f.Spec.Query = nil; return f }(),
			"a query pod with a take":   func() *jr2v1alpha1.Function { f := query("bad"); f.Spec.Take = take(unpinned); return f }(),
			"a query pod of the pool": func() *jr2v1alpha1.Function {
				f := query("bad")
				f.Spec.Selection = ready("bad").Spec.Selection
				return f
			}(),
			"a pinned unit of no Effect": func() *jr2v1alpha1.Function {
				f := ready("bad")
				f.Spec.Take = take(jr2v1alpha1.FunctionUnit{Kind: "pinned"})
				return f
			}(),
			"an unpinned unit with an Effect": func() *jr2v1alpha1.Function {
				f := ready("bad")
				f.Spec.Take = take(jr2v1alpha1.FunctionUnit{Kind: "unpinned", Effect: "eff-1"})
				return f
			}(),
			"a short value":         func() *jr2v1alpha1.Function { f := ready("bad"); f.Spec.Value = "abcd"; return f }(),
			"a name with no random": func() *jr2v1alpha1.Function { f := ready("bad"); f.Name = "script-1"; return f }(),
			"a key that is no key":  func() *jr2v1alpha1.Function { f := ready("bad"); f.Spec.OrchestratorKey = "key"; return f }(),
		} {
			Expect(apierrors.IsInvalid(k8sClient.Create(ctx, f))).To(BeTrue(), what)
		}
	})
})
