// Package kinds routes a start to the kind that runs it (ADR-0067): `http` — a file body (ADR-0067)
// included — to the http runner, `push` to the push runner, a credentialed `command` to the command
// runner, a `dispatch` to another Orchestrator (ADR-0071) to the dispatch runner, an `mcp` request
// to a remote MCP server (ADR-0079) to the mcp runner. The Instance Effector holds http, dispatch and
// mcp, and the Hook door's `mac` check (package mackind); the Effector of a Sandbox's Custodian holds
// http, push and command, and drives a credentialed command in a Command pod (commandkind.PodRunner,
// ADR-0068). The old Sandbox Effector confines a credentialed command's child with Landlock instead
// (commandkind.Runner).
//
// One child cannot reach another (ADR-0068). Every Effect's processes are its own group (package
// reaper), ended when it settles; and a Sandbox Effector's one Lock keeps a GPG-signing push and a
// credentialed command from being live together. An Effect settles only after its processes are
// gone, and it releases the Lock only then.
package kinds

import (
	"context"
	"errors"
	"time"

	"github.com/snapwich/jr2/effector/internal/commandkind"
	"github.com/snapwich/jr2/effector/internal/dispatchkind"
	"github.com/snapwich/jr2/effector/internal/httpkind"
	"github.com/snapwich/jr2/effector/internal/mackind"
	"github.com/snapwich/jr2/effector/internal/mcpkind"
	"github.com/snapwich/jr2/effector/internal/pushkind"
	"github.com/snapwich/jr2/effector/internal/reaper"
	"github.com/snapwich/jr2/effector/internal/wire"
)

// Runner is one Effector's kinds. A nil Push, Command, Dispatch or Mcp is a kind this placement does
// not run.
type Runner struct {
	HTTP    *httpkind.Runner
	Push    *pushkind.Runner
	Command *commandkind.Runner
	// CommandPod runs a credentialed command in a Command pod (ADR-0068): the Effector of a Sandbox's
	// Custodian. With it, Command is nil.
	CommandPod *commandkind.PodRunner
	Dispatch   *dispatchkind.Runner
	Mcp        *mcpkind.Runner
	// Mac is the Hook door's `mac` check (ADR-0068): the Instance Effector's alone. It is not an
	// Effect, so it is served beside the Effects (server.Options.Mac), never through Run.
	Mac *mackind.Checker
	// Reaper ends what each Effect started when it settles; nil, nothing is tracked.
	Reaper *reaper.Reaper
	// Lock is the Sandbox Effector's lock over the two classes; nil, none is held.
	Lock *Lock
}

// Class is the Lock's class of a start, or "" for a start that holds none: `gpg` for a push that
// signs with a GPG key, `command` for a credentialed command. A dispatch holds none: it runs in the
// Instance Effector, which has no Lock.
func (r *Runner) Class(req *wire.StartRequest) string {
	switch {
	case req.Kind == wire.KindCommand && r.CommandPod == nil:
		// A command of a Command pod runs beside no key of this Effector: it holds no Lock.
		return ClassCommand
	case req.Kind == wire.KindPush && req.Push != nil && req.Push.Sign && r.Push != nil:
		if e := r.Push.Config.EntryFor(req.Push.Credential, req.Push.URL); e != nil && e.Sign != nil && e.Sign.GPGKey != "" {
			return ClassGPG
		}
	}
	return ""
}

// Missing names what makes the start a defect of jr2 or config: a secret this Effector does not
// hold, a credential it has no files for, a kind this placement does not run.
func (r *Runner) Missing(req *wire.StartRequest) string {
	switch req.Kind {
	case wire.KindPush:
		if r.Push == nil {
			return "a push, which runs in a Sandbox Effector"
		}
		return r.Push.Check(req)
	case wire.KindCommand:
		if r.CommandPod != nil {
			return r.CommandPod.Missing(req)
		}
		if r.Command == nil {
			return "a credentialed command, which runs in a Sandbox Effector"
		}
		return r.Command.Missing(req)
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
		return "a file body, which runs in a Sandbox Effector"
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
	case req.Command != nil && r.Command != nil:
		if req.Command.Pin == "" {
			req.Command.Pin, _ = pushkind.Pin(r.Command.WorkRoot, req.Command.Repo, req.Command.Branch)
		}
		return req.Command.Pin
	}
	return ""
}

// Run runs the start to its outcome. A start of a class waits for the Lock within its own timeout;
// past it, it settles as a timed-out Effect of its kind and never runs late. Whatever it started
// is ended before it settles, and the Lock is released after that.
func (r *Runner) Run(ctx context.Context, req *wire.StartRequest) wire.Output {
	g := r.Reaper.Group()
	ctx = reaper.With(ctx, g)
	if class := r.Class(req); class != "" && r.Lock != nil {
		timeout := time.Duration(req.TimeoutMs) * time.Millisecond
		started := time.Now()
		if !r.Lock.Acquire(ctx, class, started.Add(timeout)) {
			g.Settle()
			if errors.Is(context.Cause(ctx), wire.ErrStopped) {
				// Stopped while it waited for the other class (ADR-0067): it never ran.
				return wire.Output{Outcome: wire.OutcomeUnknown, Reason: wire.StoppedBeforeStart}
			}
			return timedOut(req, class)
		}
		defer r.Lock.Release()
		// The wait is part of the Effect's timeout.
		left := timeout - time.Since(started)
		req.TimeoutMs = max(1, left.Milliseconds())
	}
	// Before the Release above: an Effect is settled only once its processes are gone.
	defer g.Settle()
	return r.run(ctx, req)
}

// timedOut is a start that waited past its timeout for the other class to end: it never ran.
func timedOut(req *wire.StartRequest, class string) wire.Output {
	other := "a GPG-signing push"
	if class == ClassGPG {
		other = "the credentialed commands"
	}
	why := "the timeout passed while it waited for " + other + " of this Sandbox Effector to end"
	if req.Kind == wire.KindCommand {
		return wire.Output{Outcome: wire.OutcomeTimeout, Command: &wire.CommandResult{Tail: why + "; it did not run\n"}}
	}
	return wire.Output{Outcome: wire.OutcomeRejected, Reason: why + "; nothing was pushed",
		Push: &wire.PushResult{Stage: "sign"}}
}

func (r *Runner) run(ctx context.Context, req *wire.StartRequest) wire.Output {
	switch req.Kind {
	case wire.KindPush:
		return r.Push.Run(ctx, req)
	case wire.KindCommand:
		if r.CommandPod != nil {
			return r.CommandPod.Run(ctx, req)
		}
		return r.Command.Run(ctx, req)
	case wire.KindDispatch:
		return r.Dispatch.Run(ctx, req)
	case wire.KindMcp:
		return r.Mcp.Run(ctx, req)
	}
	return r.HTTP.Run(ctx, req)
}
