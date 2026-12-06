// jr2-guest is the guest agent (ADR-0058, ADR-0084): jr2's one program in a Sandbox, and its first
// process. It dials the Harness in the Sandbox's Custodian over TLS, accepts only the Harness's
// key, gives its pod's value, and serves the Harness's calls (package guest). It links no kind of
// the Effector: it holds no secret, so it needs none of their code.
//
// At its start it sets umask 002, empties /dev/shm, and starts its memory guard (ADR-0061).
//
// Config is by env (package guest): JR2_GUEST_HARNESS, JR2_GUEST_HARNESS_KEY, JR2_GUEST_EFFECTOR,
// JR2_GUEST_EFFECTOR_KEY, JR2_GUEST_VALUE. It dials the Harness and the Effector of its Custodian,
// each in a loop of its own (ADR-0068); with only the Effector pair set (a Command pod), the
// Effector alone. A config that is missing or wrong ends it at once with exit 1 and one line on
// stderr. Else it runs until a signal ends it: it never exits because a peer is away.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"sync"
	"syscall"

	"github.com/snapwich/jr2/effector/internal/guest"
	"github.com/snapwich/jr2/effector/internal/reaper"
	"github.com/snapwich/jr2/effector/internal/spawner"
)

func main() {
	os.Exit(run())
}

func run() int {
	if len(os.Args) != 1 {
		_, _ = fmt.Fprintln(os.Stderr, "jr2-guest: no arguments; the config is the env JR2_GUEST_HARNESS, "+
			"JR2_GUEST_HARNESS_KEY, JR2_GUEST_EFFECTOR, JR2_GUEST_EFFECTOR_KEY and JR2_GUEST_VALUE")
		return 1
	}
	cfg, err := guest.ConfigFromEnv(os.Getenv)
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "jr2-guest: %v\n", err)
		return 1
	}
	if err := guest.NotDumpable(); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "jr2-guest: %v\n", err)
		return 1
	}
	// umask 002 before any process starts, so each process of the Agent inherits it: what an Agent
	// writes outside a repo tree lands group-writable for the pod's work group. Inside the trees the
	// attach's default ACL governs (ADR-0005). The Harness set it for itself while it ran in the
	// Sandbox (startup.ts); the guest agent is now the parent of every process there (ADR-0084).
	syscall.Umask(0o002)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	pid1 := os.Getpid() == 1
	kills := guest.NewKills()
	opts := spawner.Options{Attach: kills.Attach}
	// As PID 1, each process whose parent ends becomes the guest agent's child: it reaps them, and
	// never a child that it started itself, whose status os/exec takes.
	if pid1 {
		orphans := reaper.NewOrphans()
		opts.Start, opts.Wait = orphans.Start, orphans.Wait
		go orphans.Run(ctx.Done())
	}
	// The memory guard (ADR-0061, layer 4): from the start, with or without a call running. Its
	// kills go to the Harness on the connection, and wait in a bounded list while none is live.
	guest.StartGuard(guest.GuardConfigFromEnv(os.Getenv, pid1), kills, os.Getpid(),
		func(line string) { _, _ = fmt.Fprintf(os.Stderr, "guest agent: %s\n", line) }, ctx.Done())
	var loops sync.WaitGroup
	if cfg.Effector != "" {
		// The Effector's connection: the same frames, no event. Its spawns share the reaper of
		// orphans, as PID 1 has one.
		effOpts := effectorOptions(cfg, opts)
		loops.Go(func() { guest.RunEffector(ctx, cfg, effOpts, os.Stderr) })
	}
	if cfg.Harness != "" {
		loops.Go(func() { guest.Run(ctx, cfg, opts, os.Stderr) })
	}
	loops.Wait()
	return 0
}

// effectorOptions are the spawner's options on the Effector's connection: the reaper of opts, no
// event, and the pod's secret files only in a Command pod, the guest agent that dials the Effector
// alone (ADR-0068). A Sandbox holds no secret file, and its guest agent reads none: a spawn there
// that names a secretEnv is refused.
func effectorOptions(cfg guest.Config, opts spawner.Options) spawner.Options {
	eff := spawner.Options{Start: opts.Start, Wait: opts.Wait}
	if cfg.Harness == "" {
		eff.SecretsDir = guest.SecretsDir
	}
	return eff
}
