// jr2-guest is the guest agent (ADR-0058, ADR-0084): jr2's one program in a Sandbox, and its first
// process. It dials the Harness in the Sandbox's Custodian over TLS, accepts only the Harness's
// key, gives its pod's value, and serves the Harness's calls (package guest). It links no kind of
// the Effector: it holds no secret, so it needs none of their code.
//
// At its start it sets umask 002, empties /dev/shm, and starts its memory guard (ADR-0061). Before
// it starts any program it binds the abstract socket that its probe asks (package guestprobe,
// ADR-0063), and decides the seat of each program that it starts: /opt/jr2/bin last on PATH, and
// git's system level at jr2's default identity where ADR-0037 says so (guest.SeatOf).
//
// With arguments it is a person's verb, not the guest agent (person): `jr2-guest shell [-- command]`
// and `jr2-guest relay <host:port>`, which `jr2 workspace shell` and `jr2 workspace forward` run by
// `kubectl exec` (ADR-0009, ADR-0076).
//
// Config is by env (package guest): JR2_GUEST_HARNESS, JR2_GUEST_HARNESS_KEY,
// JR2_GUEST_HARNESS_VALUE, JR2_GUEST_EFFECTOR, JR2_GUEST_EFFECTOR_KEY, JR2_GUEST_EFFECTOR_VALUE.
// It dials the Harness and the Effector of its Custodian, each in a loop of its own and with the
// value of that listener (ADR-0068, ADR-0084); with only the Effector's group set (a Command pod),
// the Effector alone. A config that is missing or wrong ends it at once with exit 1 and one line on
// stderr. Else it runs until a signal ends it: it never exits because a peer is away.
package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"

	"github.com/snapwich/jr2/packages/custodian/internal/guest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestprobe"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
	"github.com/snapwich/jr2/packages/custodian/internal/reaper"
	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
)

func main() {
	os.Exit(run())
}

func run() int {
	if len(os.Args) > 1 {
		return person(os.Args[1], os.Args[2:])
	}
	cfg, err := guest.ConfigFromEnv(os.Getenv)
	if err != nil {
		logline.Write(os.Stderr, "guest", "action", "exit", "step", "config", "error", err)
		return 1
	}
	// An fd that the container runtime left open is no program's: none goes past exec, from the
	// image's git that SeatOf asks to each program of the Agent.
	spawner.CloseOnExecInherited()
	if err := guest.NotDumpable(); err != nil {
		logline.Write(os.Stderr, "guest", "action", "exit", "step", "dumpable", "error", err)
		return 1
	}
	// The probe's socket, bound before any program starts (package guestprobe, ADR-0063): the
	// probe believes only pid 1 of this container, which is this process.
	probeName, err := guestprobe.NameFrom(os.Getenv)
	if err != nil {
		logline.Write(os.Stderr, "guest", "action", "exit", "step", "probe", "error", err)
		return 1
	}
	status, err := guestprobe.Listen(probeName)
	if err != nil {
		logline.Write(os.Stderr, "guest", "action", "exit", "step", "probe", "error", err,
			"msg", "another process of the pod holds it, so the probe could never pass (ADR-0063)")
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
	// What each program that this process starts gets in its env (ADR-0037): decided once, from the
	// image's env and the image's git, before any program of the Harness or the Effector runs.
	// A Command pod's guest agent serves the Effector alone, whose git has its own rules: it asks
	// the image's git nothing.
	seat := spawner.Seat{Bin: guest.OptBin}
	if cfg.Harness != "" {
		start := imageEnv(os.Environ())
		seat = guest.SeatOf(start, guest.RegularFile, guest.ImageGit(start))
	}
	// The own process of each guest harness, which the guard spares unless it holds the memory
	// (ADR-0061): only the Harness's spawns can be one, so the Effector's options do not carry it.
	spared := guest.NewSpared()
	opts := spawner.Options{Attach: kills.Attach, Seat: seat, GuestHarness: spared.Mark}
	held := guest.NewHeld(cfg)
	go guestprobe.Serve(ctx, status, held.State)
	// As PID 1, each process whose parent ends becomes the guest agent's child: it reaps them, and
	// never a child that it started itself, whose status os/exec takes.
	if pid1 {
		orphans := reaper.NewOrphans()
		opts.Start, opts.Wait = orphans.Start, orphans.Wait
		go orphans.Run(ctx.Done())
	}
	// The memory guard (ADR-0061, layer 4): from the start, with or without a call running. Its
	// kills go to the Harness on the connection, and wait in a bounded list while none is live.
	guest.StartGuard(guest.GuardConfigFromEnv(os.Getenv, pid1), kills, os.Getpid(), spared,
		func(line string) { _, _ = io.WriteString(os.Stderr, line+"\n") }, ctx.Done())
	var loops sync.WaitGroup
	if cfg.Effector != "" {
		// The Effector's connection: the same frames, no event. Its spawns share the reaper of
		// orphans, as PID 1 has one.
		effOpts := effectorOptions(cfg, opts)
		loops.Go(func() { guest.RunEffector(ctx, cfg, effOpts, os.Stderr, &held.Effector) })
	}
	if cfg.Harness != "" {
		loops.Go(func() { guest.Run(ctx, cfg, opts, os.Stderr, &held.Harness) })
	}
	loops.Wait()
	return 0
}

// person runs a verb of a person (ADR-0009, ADR-0076), a process of its own beside the guest agent:
// `shell [-- command]` becomes the shell or the command, and `relay <host:port>` joins stdin and
// stdout to one connection to a port of the pod's loopback.
func person(verb string, args []string) int {
	var err error
	switch {
	case verb == "shell":
		err = guest.Shell(args) // returns only on an error
	case verb == "relay" && len(args) == 1:
		// The relay runs in the Sandbox beside the Agent's processes, with a person's connection on
		// its fds: not dumpable, as the guest agent is, so that no process of the same uid can read
		// or write them (ADR-0058). The shell needs nothing: its exec makes the process dumpable
		// again, and it is the person's shell in the Sandbox.
		if err = guest.NotDumpable(); err == nil {
			err = guest.Relay(args[0], os.Stdin, os.Stdout)
		}
	default:
		err = fmt.Errorf("usage: jr2-guest, with no arguments (the guest agent; its config is the env %s, %s, "+
			"%s, %s, %s and %s), jr2-guest shell [-- command [arg...]], or jr2-guest relay <host:port>",
			guest.EnvHarness, guest.EnvKey, guest.EnvHarnessValue, guest.EnvEffector, guest.EnvEffectorKey,
			guest.EnvEffectorValue)
	}
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "jr2-guest %s: %v\n", verb, err)
		return 1
	}
	return 0
}

// effectorOptions are the spawner's options on the Effector's connection: the reaper of opts, no
// event, and the pod's secret files only in a Command pod, the guest agent that dials the Effector
// alone (ADR-0068). A Sandbox holds no secret file, and its guest agent reads none: a spawn there
// that has a `secret_env` is refused.
//
// The Effector's spawns get PATH's suffix and no git identity of jr2's: the Effector's git and a
// Command pod's have their own committer rules (ADR-0037, ADR-0068).
func effectorOptions(cfg guest.Config, opts spawner.Options) spawner.Options {
	eff := spawner.Options{Start: opts.Start, Wait: opts.Wait, Seat: spawner.Seat{Bin: opts.Seat.Bin}}
	if cfg.Harness == "" {
		eff.SecretsDir = guest.SecretsDir
	}
	return eff
}

// imageEnv is env as a map: the image's env, as the kubelet started this process with it. An entry
// with no `=` is left out.
func imageEnv(env []string) map[string]string {
	out := make(map[string]string, len(env))
	for _, e := range env {
		if name, value, ok := strings.Cut(e, "="); ok && name != "" {
			out[name] = value
		}
	}
	return out
}
