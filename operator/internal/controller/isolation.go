/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"context"
	"fmt"

	nodev1 "k8s.io/api/node/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

	ws "github.com/snapwich/jr2/operator/internal/workspace"
)

// isolationRefusal is the reason to refuse a pod that runs Workspace code for the Workspace of
// facts, or "" (ADR-0085): what ws.CheckIsolation refuses, and in the VM and gVisor cases a
// RuntimeClass of the case that the cluster does not have, or one whose handler is not the case's:
// in the VM case jr2's Kata, in the gVisor case one of ws.HandlersGVisor. The operator never puts such a pod on the node's kernel in its place. A read
// that fails is an error, not a refusal: a fact that the operator cannot read is never taken for
// "no RuntimeClass". The RuntimeClass is read by name past the cache, so the operator needs only
// `get` of it.
func isolationRefusal(ctx context.Context, reader client.Reader, c *ws.Converged, f *ws.WorkspaceFacts) (string, error) {
	if err := ws.CheckIsolation(c, f); err != nil {
		return err.Error(), nil
	}
	if c.Isolation.RuntimeClass == "" {
		return "", nil
	}
	var rc nodev1.RuntimeClass
	err := reader.Get(ctx, types.NamespacedName{Name: c.Isolation.RuntimeClass}, &rc)
	if apierrors.IsNotFound(err) {
		return fmt.Sprintf("the Instance is in the %s case, and the cluster has no RuntimeClass %s: the operator never runs a Sandbox "+
			"on the node's kernel in its place; run `jr2 up` again (ADR-0085)", c.Isolation.Case, c.Isolation.RuntimeClass), nil
	}
	if err != nil {
		return "", err
	}
	if c.Isolation.Case == ws.CaseVM && rc.Handler != ws.HandlerVM {
		return fmt.Sprintf("the RuntimeClass %s has the handler %q, not jr2's Kata %q (ADR-0085)", rc.Name, ws.Bound(rc.Handler), ws.HandlerVM), nil
	}
	if c.Isolation.Case == ws.CaseGVisor && !ws.IsGVisorHandler(rc.Handler) {
		return fmt.Sprintf("the RuntimeClass %s has the handler %q, not one of gVisor's %q: the operator never runs a Sandbox "+
			"on the node's kernel in its place (ADR-0085)", rc.Name, ws.Bound(rc.Handler), ws.HandlersGVisor), nil
	}
	return "", nil
}
