package httpkind

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// ADR-0067, ADR-0068: the Instance Effector has no Sandbox, so it has no Worktree. A file body there is
// refused, with nothing sent.
func TestAFileBodyWithNoSandboxIsRefusedWithNothingSent(t *testing.T) {
	var sends atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sends.Add(1)
		w.WriteHeader(201)
	}))
	defer srv.Close()

	r := runner(t, srv, "jira")
	if r.FileBodies() {
		t.Fatal("a Runner with no Sandbox says that it sends a file body")
	}
	req := request(srv.URL + "/upload")
	req.Kind = wire.KindHTTP
	req.Method = "PUT"
	req.Auth = &wire.Auth{Bearer: &wire.SecretRef{Secret: "jira"}}
	req.Body = &wire.Body{File: &wire.FileRef{Worktree: "app/jr2-work", Path: "dist/report.pdf"}}
	if err := req.Validate(); err != nil {
		t.Fatal(err)
	}
	if out := r.Run(context.Background(), req); out.Outcome != wire.OutcomeRefused {
		t.Fatalf("got %+v", out)
	}
	if sends.Load() != 0 {
		t.Fatal("a refused file body was sent")
	}
}
