/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	nodev1 "k8s.io/api/node/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"

	ws "github.com/snapwich/jr2/operator/internal/workspace"
)

// TestIsolationRefusal is the operator's check of the RuntimeClass of the Isolation case before it
// makes a pod that runs Workspace code (ADR-0085).
func TestIsolationRefusal(t *testing.T) {
	b, err := os.ReadFile("../../testdata/converged.json")
	if err != nil {
		t.Fatal(err)
	}
	conv := func(isolationCase string) *ws.Converged {
		c, err := ws.ParseConverged(string(b), "0123456789ab")
		if err != nil {
			t.Fatal(err)
		}
		rc, _ := ws.RuntimeClassOf(isolationCase)
		c.Isolation = ws.Isolation{Case: isolationCase, RuntimeClass: rc}
		return c
	}
	rc := func(name, handler string) client.Object {
		return &nodev1.RuntimeClass{ObjectMeta: metav1.ObjectMeta{Name: name}, Handler: handler}
	}
	reader := func(objs ...client.Object) client.Reader {
		return fake.NewClientBuilder().WithScheme(clientgoscheme.Scheme).WithObjects(objs...).Build()
	}
	ctx := context.Background()
	for _, tc := range []struct {
		what, isolationCase, ws string
		reader                  client.Reader
		want                    string
	}{
		{"jr2's Kata", "vm", "review", reader(rc("kata-jr2", "kata-jr2")), ""},
		{"no RuntimeClass in the VM case", "vm", "ticket/coder", reader(), "the cluster has no RuntimeClass kata-jr2"},
		{"the handler of another Kata", "vm", "ticket/coder", reader(rc("kata-jr2", "kata-qemu")), `the handler "kata-qemu"`},
		{"a RuntimeClass on runc", "vm", "ticket/coder", reader(rc("kata-jr2", "runc")), `the handler "runc"`},
		{"gVisor", "gvisor", "ticket/coder", reader(rc("gvisor", "runsc")), ""},
		{"GKE Sandbox's gVisor", "gvisor", "ticket/coder", reader(rc("gvisor", "gvisor")), ""},
		{"a gvisor RuntimeClass on runc", "gvisor", "ticket/coder", reader(rc("gvisor", "runc")), `the handler "runc"`},
		{"a gvisor RuntimeClass on crun", "gvisor", "ticket/coder", reader(rc("gvisor", "crun")), `the handler "crun"`},
		{"a gvisor RuntimeClass with no handler", "gvisor", "ticket/coder", reader(rc("gvisor", "")), `the handler ""`},
		{"a gvisor RuntimeClass on Kata", "gvisor", "ticket/coder", reader(rc("gvisor", "kata-jr2")), `the handler "kata-jr2"`},
		{"no RuntimeClass in the gVisor case", "gvisor", "ticket/coder", reader(rc("kata-jr2", "kata-jr2")), "the cluster has no RuntimeClass gvisor"},
		{"Docker access in the gVisor case", "gvisor", "review", reader(rc("gvisor", "runsc")), "only a Sandbox in the VM case can have Docker access"},
		{"the node's kernel reads nothing", "node", "ticket/coder", reader(), ""},
		{"Docker access on the node's kernel", "node", "review", reader(), "node's-kernel case"},
	} {
		c := conv(tc.isolationCase)
		f := c.Workspaces[tc.ws]
		why, err := isolationRefusal(ctx, tc.reader, c, &f)
		if err != nil {
			t.Fatalf("%s: %v", tc.what, err)
		}
		if tc.want == "" && why != "" || tc.want != "" && !strings.Contains(why, tc.want) {
			t.Fatalf("%s: want %q, got %q", tc.what, tc.want, why)
		}
	}
	// A read that fails is no refusal and no pass: a fact that the operator cannot read is never
	// taken for "no RuntimeClass".
	failing := fake.NewClientBuilder().WithScheme(clientgoscheme.Scheme).WithInterceptorFuncs(interceptor.Funcs{
		Get: func(context.Context, client.WithWatch, client.ObjectKey, client.Object, ...client.GetOption) error {
			return errors.New("the API server is away")
		},
	}).Build()
	c := conv("vm")
	f := c.Workspaces["ticket/coder"]
	if why, err := isolationRefusal(ctx, failing, c, &f); err == nil || why != "" {
		t.Fatalf("a failed read: %q, %v", why, err)
	}
	// A handler of any bytes is bounded in the message.
	c = conv("vm")
	why, _ := isolationRefusal(ctx, reader(rc("kata-jr2", "x\x1b]52;c;AAAA\x07")), c, &f)
	if strings.ContainsAny(why, "\x1b\x07") {
		t.Fatalf("a control character in the message: %q", why)
	}
}
