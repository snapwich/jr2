// Package kinds routes a start to the kind that runs it (ADR-0067): `http` — a file body (ADR-0067)
// included — to the http runner, `push` to the push runner, a credentialed `command` to the command
// runner, a `dispatch` to another Orchestrator (ADR-0071) to the dispatch runner, an `mcp` request
// to a remote MCP server (ADR-0079) to the mcp runner. The Instance Effector holds http, dispatch and
// mcp, and the Hook door's `mac` check (package mackind); the Effector of a Sandbox's Custodian holds
// http, push and command, and drives a credentialed command in a Command pod (commandkind.PodRunner,
// ADR-0068).
//
// Every Effect's processes are its own group (package reaper), ended when it settles: an Effect
// settles only after its processes are gone (ADR-0068).
package kinds

import (
	"context"

	"github.com/snapwich/jr2/effector/internal/commandkind"
	"github.com/snapwich/jr2/effector/internal/dispatchkind"
	"github.com/snapwich/jr2/effector/internal/httpkind"
	"github.com/snapwich/jr2/effector/internal/mackind"
	"github.com/snapwich/jr2/effector/internal/mcpkind"
	"github.com/snapwich/jr2/effector/internal/pushkind"
	"github.com/snapwich/jr2/effector/internal/reaper"
	"github.com/snapwich/jr2/effector/internal/wire"
)

// Runner is one Effector's kinds. A nil Push, CommandPod, Dispatch or Mcp is a kind this placement
// does not run.
type Runner struct {
	HTTP *httpkind.Runner
	Push *pushkind.Runner
	// CommandPod runs a credentialed command in a Command pod (ADR-0068): the Effector of a Sandbox's
	// Custodian.
	CommandPod *commandkind.PodRunner
	Dispatch   *dispatchkind.Runner
	Mcp        *mcpkind.Runner
	// Mac is the Hook door's `mac` check (ADR-0068): the Instance Effector's alone. It is not an
	// Effect, so it is served beside the Effects (server.Options.Mac), never through Run.
	Mac *mackind.Checker
	// Reaper ends what each Effect started when it settles; nil, nothing is tracked.
	Reaper *reaper.Reaper
}

// Missing names what makes the start a defect of jr2 or config: a secret this Effector does not
// hold, a credential it has no files for, a kind this placement does not run.
func (r *Runner) Missing(req *wire.StartRequest) string {
	switch req.Kind {
	case wire.KindPush:
		if r.Push == nil {
			return "a push, which runs in the Effector of a Sandbox's Custodian"
		}
		return r.Push.Check(req)
	case wire.KindCommand:
		if r.CommandPod == nil {
			return "a credentialed command, which runs in the Effector of a Sandbox's Custodian"
		}
		return r.CommandPod.Missing(req)
	case wire.KindDispatch:
		if r.Dispatch == nil {
			return "a dispatch to another Orchestrator, which runs in the Instance Effector"
		}
		return r.Dispatch.Missing(req)
	case wire.KindMcp:
		// A server or a secret that effector.json does not hold is output, `refused` with nothing sent
		// (ADR-0079): the second fence behind `jr2 up`'s refusal, not a defect of the wire.
		if r.Mcp == nil {
			return "an mcp request, which runs in the Instance Effector"
		}
		return ""
	}
	if req.Body != nil && req.Body.File != nil && !r.HTTP.FileBodies() {
		return "a file body, which runs in the Effector of a Sandbox's Custodian"
	}
	return r.HTTP.Missing(req)
}

// Pin fixes the commit a push or a credentialed command runs against, when the start names none:
// the Agent's branch tip, read as data now. It answers the commit, which the start's answer
// carries so the Orchestrator writes it to the ledger's intent row; "" when it could not be read
// (the run then answers why) or the kind runs against none — an http or a dispatch.
func (r *Runner) Pin(req *wire.StartRequest) string {
	switch {
	case req.Push != nil && r.Push != nil:
		if req.Push.Pin == "" && r.Push.Sandbox != nil {
			// The Effector of a Sandbox's Custodian asks the Sandbox's guest agent, bounded by
			// pushkind.PinTimeout (ADR-0068).
			req.Push.Pin, _ = r.Push.PinFromSandbox(context.Background(), req.Push.Repo, req.Push.Branch)
		} else if req.Push.Pin == "" {
			req.Push.Pin, _ = pushkind.Pin(r.Push.WorkRoot, req.Push.Repo, req.Push.Branch)
		}
		return req.Push.Pin
	case req.Command != nil && r.CommandPod != nil:
		// From the Sandbox's guest agent, bounded by pushkind.PinTimeout (ADR-0068).
		return r.CommandPod.Pin(req)
	}
	return ""
}

// Run runs the start to its outcome. Whatever it started is ended before it settles.
func (r *Runner) Run(ctx context.Context, req *wire.StartRequest) wire.Output {
	g := r.Reaper.Group()
	ctx = reaper.With(ctx, g)
	defer g.Settle()
	return r.run(ctx, req)
}

func (r *Runner) run(ctx context.Context, req *wire.StartRequest) wire.Output {
	switch req.Kind {
	case wire.KindPush:
		return r.Push.Run(ctx, req)
	case wire.KindCommand:
		return r.CommandPod.Run(ctx, req)
	case wire.KindDispatch:
		return r.Dispatch.Run(ctx, req)
	case wire.KindMcp:
		return r.Mcp.Run(ctx, req)
	}
	return r.HTTP.Run(ctx, req)
}
