package kinds

import (
	"strings"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/commandkind"
	"github.com/snapwich/jr2/packages/custodian/internal/dispatchkind"
	"github.com/snapwich/jr2/packages/custodian/internal/httpkind"
	"github.com/snapwich/jr2/packages/custodian/internal/mcpkind"
	"github.com/snapwich/jr2/packages/custodian/internal/secrets/secretstest"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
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
	sandbox := &Runner{HTTP: &httpkind.Runner{}}
	if got := sandbox.Missing(dispatchStart()); !strings.Contains(got, "runs in the Instance Effector") {
		t.Fatalf("got %q", got)
	}
	instance := &Runner{HTTP: &httpkind.Runner{}, Dispatch: &dispatchkind.Runner{Held: secretstest.Source(map[string]string{})}}
	if got := instance.Missing(dispatchStart()); got != "ops" {
		t.Fatalf("the dispatch runner's own check: got %q", got)
	}
	instance.Dispatch.Held().Values["ops"] = "t"
	if got := instance.Missing(dispatchStart()); got != "" {
		t.Fatalf("got %q", got)
	}
	// It pins no commit.
	if instance.Pin(dispatchStart()) != "" {
		t.Fatal("a dispatch holds a pin")
	}
}

// An mcp request runs in the Instance Effector alone (ADR-0079): the Effector of a Sandbox's
// Custodian names that, a
// defect the server refuses. In the Instance Effector a server or a secret its config does not hold
// is no defect: the run settles `refused`, with nothing sent.
func TestAnMcpRequestWhereNoneRunsNamesThePlacement(t *testing.T) {
	start := &wire.StartRequest{Kind: wire.KindMcp, MaxBody: 1024,
		Mcp: &wire.McpSpec{Server: "notes", Read: &wire.McpRead{URI: "file:///a.md"}}}
	sandbox := &Runner{HTTP: &httpkind.Runner{}}
	if got := sandbox.Missing(start); !strings.Contains(got, "runs in the Instance Effector") {
		t.Fatalf("got %q", got)
	}
	instance := &Runner{HTTP: &httpkind.Runner{}, Mcp: &mcpkind.Runner{}}
	if got := instance.Missing(start); got != "" {
		t.Fatalf("got %q", got)
	}
	if instance.Pin(start) != "" {
		t.Fatal("an mcp request holds a pin")
	}
}

// A command of a Custodian's Effector runs in a Command pod (ADR-0068): a start with no
// Command object's value, or that names a secret the Effector does not hold, is a defect.
func TestACommandPodStartNamesItsValue(t *testing.T) {
	r := &Runner{HTTP: &httpkind.Runner{}, CommandPod: &commandkind.PodRunner{Held: secretstest.Source(map[string]string{"aws": "v"})}}
	req := &wire.StartRequest{Kind: wire.KindCommand, TimeoutMs: 1000, Command: &wire.CommandPodSpec{
		Clone: &wire.CommandClone{Repo: wire.RepoRef{GitDir: "app/default/.git", Worktree: "app/w"},
			URL: "https://github.com/ourorg/app.git", Branch: "w", Pin: strings.Repeat("a", 40)},
		Argv: []wire.PlainOrFile{{Plain: "true"}}, Tail: 10,
		Secrets: map[string]wire.EnvRef{"AWS": {Secret: "aws"}}}}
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
	req.Command.Secrets["KUBE"] = wire.EnvRef{Secret: "kube"}
	if got := r.Missing(req); got != "kube" {
		t.Fatalf("got %q", got)
	}
	delete(req.Command.Secrets, "KUBE")
	// A secret in a `text` of `files` is one that the Effector must hold too (ADR-0068).
	req.Command.Files = []wire.CommandFile{{To: "config.json", Text: &wire.Text{{Secret: new("ghcr")}}}}
	if got := r.Missing(req); got != "ghcr" {
		t.Fatalf("got %q", got)
	}
	// A short value is malformed on the wire.
	req.Command.Value = "short"
	if err := req.Validate(); err == nil {
		t.Fatal("a short value was taken")
	}
}
