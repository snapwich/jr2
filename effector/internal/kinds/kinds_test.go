package kinds

import (
	"strings"
	"testing"

	"github.com/snapwich/jr2/effector/internal/commandkind"
	"github.com/snapwich/jr2/effector/internal/dispatchkind"
	"github.com/snapwich/jr2/effector/internal/httpkind"
	"github.com/snapwich/jr2/effector/internal/mcpkind"
	"github.com/snapwich/jr2/effector/internal/wire"
)

func dispatchStart() *wire.StartRequest {
	base := "https://ops.example.com"
	wait := false
	return &wire.StartRequest{Kind: wire.KindDispatch, URL: wire.Text{{Text: &base}}, Workflow: "review",
		Auth:      &wire.Auth{Bearer: &wire.SecretRef{Secret: "ops"}},
		Wait:      &wait,
		TimeoutMs: 1000}
}

// A dispatch runs in the Instance Effector alone (ADR-0071): a placement with no dispatch runner
// names that, a defect the server refuses before the Effect starts.
func TestADispatchWhereNoneRunsNamesThePlacement(t *testing.T) {
	sandbox := &Runner{HTTP: &httpkind.Runner{WorkRoot: "/work"}}
	if got := sandbox.Missing(dispatchStart()); !strings.Contains(got, "runs in the Instance Effector") {
		t.Fatalf("got %q", got)
	}
	instance := &Runner{HTTP: &httpkind.Runner{}, Dispatch: &dispatchkind.Runner{Secrets: map[string]string{}}}
	if got := instance.Missing(dispatchStart()); got != "ops" {
		t.Fatalf("the dispatch runner's own check: got %q", got)
	}
	instance.Dispatch.Secrets["ops"] = "t"
	if got := instance.Missing(dispatchStart()); got != "" {
		t.Fatalf("got %q", got)
	}
	// It holds no Lock class and pins no commit.
	if instance.Class(dispatchStart()) != "" || instance.Pin(dispatchStart()) != "" {
		t.Fatal("a dispatch holds a class or a pin")
	}
}

// An mcp request runs in the Instance Effector alone (ADR-0079): a Sandbox Effector names that, a
// defect the server refuses. In the Instance Effector a server or a secret its config does not hold
// is no defect: the run settles `refused`, with nothing sent.
func TestAnMcpRequestWhereNoneRunsNamesThePlacement(t *testing.T) {
	start := &wire.StartRequest{Kind: wire.KindMcp, MaxBody: 1024,
		Mcp: &wire.McpSpec{Server: "notes", Read: &wire.McpRead{URI: "file:///a.md"}}}
	sandbox := &Runner{HTTP: &httpkind.Runner{WorkRoot: "/work"}}
	if got := sandbox.Missing(start); !strings.Contains(got, "runs in the Instance Effector") {
		t.Fatalf("got %q", got)
	}
	instance := &Runner{HTTP: &httpkind.Runner{}, Mcp: &mcpkind.Runner{}}
	if got := instance.Missing(start); got != "" {
		t.Fatalf("got %q", got)
	}
	if instance.Class(start) != "" || instance.Pin(start) != "" {
		t.Fatal("an mcp request holds a class or a pin")
	}
}

// A credentialed command of a Custodian's Effector runs in a Command pod (ADR-0068): a start with no
// Command object's value, or that names a secret the Effector does not hold, is a defect; it holds
// no Lock class, since nothing of it runs beside this Effector's keys.
func TestACommandPodStartNamesItsValueAndHoldsNoLock(t *testing.T) {
	r := &Runner{HTTP: &httpkind.Runner{}, CommandPod: &commandkind.PodRunner{Secrets: map[string]string{"aws": "v"}}}
	req := &wire.StartRequest{Kind: wire.KindCommand, TimeoutMs: 1000, Command: &wire.CommandSpec{
		Repo:   wire.RepoRef{GitDir: "app/default/.git", Worktree: "app/w", Cache: "app-key"},
		URL:    "https://github.com/ourorg/app.git",
		Branch: "w", Argv: []string{"true"}, Tail: 10, Pin: strings.Repeat("a", 40),
		Env: map[string]wire.EnvRef{"AWS": {Secret: "aws"}}}}
	if got := r.Missing(req); !strings.Contains(got, "command.value") {
		t.Fatalf("got %q", got)
	}
	req.Command.Value = "a-command-value-0123"
	if err := req.Validate(); err != nil {
		t.Fatal(err)
	}
	if got := r.Missing(req); got != "" {
		t.Fatalf("got %q", got)
	}
	req.Command.Env["KUBE"] = wire.EnvRef{Secret: "kube"}
	if got := r.Missing(req); got != "kube" {
		t.Fatalf("got %q", got)
	}
	if r.Class(req) != "" {
		t.Fatal("a Command pod's command holds a Lock class")
	}
	// A short value is malformed on the wire.
	req.Command.Value = "short"
	if err := req.Validate(); err == nil {
		t.Fatal("a short value was taken")
	}
}
