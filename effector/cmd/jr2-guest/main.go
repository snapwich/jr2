// jr2-guest is the guest agent (ADR-0058, ADR-0084): jr2's one program in a Sandbox, and its first
// process. It dials the Harness in the Sandbox's Custodian over TLS, accepts only the Harness's
// key, gives its pod's value, and serves the Harness's calls (package guest). It links no kind of
// the Effector: it holds no secret, so it needs none of their code.
//
// Config is by env (package guest): JR2_GUEST_HARNESS, JR2_GUEST_HARNESS_KEY, JR2_GUEST_VALUE. A
// config that is missing or wrong ends it at once with exit 1 and one line on stderr. Else it runs
// until a signal ends it: it never exits because the Harness is away.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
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
		_, _ = fmt.Fprintln(os.Stderr, "jr2-guest: no arguments; the config is the env JR2_GUEST_HARNESS, JR2_GUEST_HARNESS_KEY and JR2_GUEST_VALUE")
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
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	var opts spawner.Options
	// As PID 1, each process whose parent ends becomes the guest agent's child: it reaps them, and
	// never a child that it started itself, whose status os/exec takes.
	if os.Getpid() == 1 {
		orphans := reaper.NewOrphans()
		opts = spawner.Options{Start: orphans.Start, Wait: orphans.Wait}
		go orphans.Run(ctx.Done())
	}
	guest.Run(ctx, cfg, opts, os.Stderr)
	return 0
}
