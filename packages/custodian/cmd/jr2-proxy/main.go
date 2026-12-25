// jr2-proxy is `proxy`, the container of a Custodian that reads a Sandbox's traffic and holds each
// Held secret of its placement (ADR-0059, ADR-0084): the resolver, the ports of the Sandbox, the
// Harness's listener on loopback, `GET /keys` and `/healthz`. See package proxy for the config.
//
// Config is by env: JR2_PROXY_CONFIG names the config file, and JR2_KEY_DIR names the folder of
// this container alone where `proxy` keeps the Sandbox's CA and its leaves. The per-run Repos are
// the file repos.json beside the config file, which the operator writes (ADR-0053). A config that is
// missing or wrong ends it at once with exit 2 and one line on stderr; a listener that cannot bind
// ends it with exit 1. Else it runs until a signal ends it. Each line of its log has the log form
// of the family `jr2.custodian` (ADR-0087).
//
// `jr2-proxy healthcheck` is the exec readiness probe: it asks the `/healthz` of the config's
// health listener and exits 0 on a 2xx status.
//
// It links no kind of the Effector: it imports the standard library, the dial guard and package
// proxy alone.
package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/logline"
	"github.com/snapwich/jr2/packages/custodian/internal/proxy"
)

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	health := len(args) == 1 && args[0] == "healthcheck"
	rules, err := proxy.Load(os.Getenv(proxy.EnvConfig))
	if err != nil {
		if health {
			// The answer of the exec probe, not a line of the log.
			_, _ = fmt.Fprintf(os.Stderr, "jr2-proxy: %v\n", err)
		} else {
			logline.Write(os.Stderr, "custodian", "action", "exit", "step", "config", "error", err)
		}
		return 2
	}
	switch {
	case health:
		return healthcheck(rules.HealthAddr())
	case len(args) != 0:
		_, _ = fmt.Fprintln(os.Stderr,
			"usage: jr2-proxy [healthcheck]; the config is the env JR2_PROXY_CONFIG and JR2_KEY_DIR")
		return 2
	}
	srv, err := proxy.New(rules, proxy.Options{KeyDir: os.Getenv(proxy.EnvKeyDir)})
	if err != nil {
		logline.Write(os.Stderr, "custodian", "action", "exit", "step", "start", "error", err)
		return 2
	}
	if err := srv.Start(); err != nil {
		logline.Write(os.Stderr, "custodian", "action", "exit", "step", "listen", "error", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	<-ctx.Done()
	// A second signal ends `proxy` at once: the default action of the signal.
	stop()
	// A Turn of a guest harness may still run: its token keeps `proxy` up until the Harness
	// withdraws it, so the Turn's Settlement has the usage that `proxy` counted (ADR-0086).
	drain, cancel := context.WithTimeout(context.Background(), proxy.GuestStopDrain)
	srv.DrainGuestTurns(drain)
	cancel()
	srv.Close()
	return 0
}

// healthcheck asks /healthz of the health listener, with a 1 s bound.
func healthcheck(addr string) int {
	client := &http.Client{Timeout: time.Second, Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true}}
	res, err := client.Get("http://" + addr + "/healthz")
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "jr2-proxy healthcheck: %v\n", err)
		return 1
	}
	_ = res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		_, _ = fmt.Fprintf(os.Stderr, "jr2-proxy healthcheck: %s\n", res.Status)
		return 1
	}
	return 0
}
