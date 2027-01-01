/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
)

// The objects and the takes that the Orchestrator writes (testdata/function-objects.json, which a test of
// packages/orchestrator holds equal to its code), against the rules of a real API server.
var _ = Describe("Function objects of the Orchestrator", func() {
	ctx := context.Background()
	var file struct {
		About   string                     `json:"about"`
		Objects map[string]json.RawMessage `json:"objects"`
		Takes   map[string]json.RawMessage `json:"takes"`
		Status  json.RawMessage            `json:"status"`
	}
	strict := func(data []byte, into any) {
		d := json.NewDecoder(bytes.NewReader(data))
		d.DisallowUnknownFields()
		Expect(d.Decode(into)).To(Succeed())
	}
	create := func(what string) *jr2v1alpha1.Function {
		f := &jr2v1alpha1.Function{}
		strict(file.Objects[what], f)
		Expect(k8sClient.Create(ctx, f)).To(Succeed(), what)
		DeferCleanup(func() { _ = k8sClient.Delete(ctx, f) })
		return f
	}
	BeforeEach(func() {
		data, err := os.ReadFile(filepath.Join("..", "..", "testdata", "function-objects.json"))
		Expect(err).NotTo(HaveOccurred())
		strict(data, &file)
		Expect(file.Objects).NotTo(BeEmpty())
		Expect(file.Takes).To(HaveLen(2))
	})

	It("takes each object, and the status", func() {
		for what := range file.Objects {
			create(what)
		}
		var status jr2v1alpha1.FunctionStatus
		strict(file.Status, &status)
	})

	It("takes one take of a ready object, and refuses the other one after it", func() {
		for first := range file.Takes {
			f := create("a ready script pod")
			patch := func(what string) error {
				return k8sClient.Patch(ctx, f.DeepCopy(), client.RawPatch(types.MergePatchType, file.Takes[what]))
			}
			Expect(patch(first)).To(Succeed(), first)
			Expect(patch(first)).To(Succeed(), "the same take again changes nothing")
			for second := range file.Takes {
				if second != first {
					Expect(apierrors.IsInvalid(patch(second))).To(BeTrue(), "%s after %s", second, first)
				}
			}
			Expect(k8sClient.Delete(ctx, f)).To(Succeed())
		}
	})
})
