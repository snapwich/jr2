// jr2-probe is the one exec probe of jr2's containers (ADR-0063): a small static program on Go's
// standard library alone, so that a probe of a Kit image is not a `node` process, and so that the
// probe of the `sandbox` container runs on any C library (ADR-0037). The kubelet's HTTP and TCP
// probes reach no pod behind the Fence (ADR-0084), so each probe runs in its own container.
//
//	jr2-probe http <url>             one GET to <url>, with a 1 s bound: 0 on a 2xx status. It
//	                                 follows no redirect and uses no proxy of the env.
//	jr2-probe unix <socket> <path>   one GET of <path> over the unix socket <socket>: 0 on a 2xx
//	                                 status. The probe of the Docker daemon: `unix
//	                                 /var/run/docker.sock /_ping` (ADR-0085).
//	jr2-probe tcp <host:port>        one TCP connect, with a 1 s bound: 0 when it connects.
//	jr2-probe guest                  the probe of the `sandbox` container and of a Command pod's
//	                                 `command` container (ADR-0063): 0 when the guest agent says that
//	                                 it holds each connection to its Custodian. It asks the guest
//	                                 agent on its abstract socket, and believes only pid 1 of the
//	                                 container, with the probe's own uid (package guestprobe), so
//	                                 Workspace code, which runs as the same uid, cannot answer for it.
//	jr2-probe fence <targets>        the program of the Fence's Trial (ADR-0084), not a probe: it dials
//	                                 each target of the JSON list from its first instant and again for
//	                                 some seconds, and writes one line of what each got, with a verdict,
//	                                 to the termination message and to stdout (fence.go). 0 when it wrote
//	                                 it.
//	jr2-probe fence-stand-in <ports> what stands for a Custodian in that Trial, not a probe: it serves
//	                                 each port (`udp/53,tcp/443`) until it is stopped (standin.go).
//	jr2-probe fence-stand-in-ready <ports>
//	                                 the probe of that container: 0 when each port answers.
//	jr2-probe function-trial <targets> <port>
//	                                 the program of the Trial of a query pod (ADR-0089), not a probe: it dials
//	                                 each target as `fence` does, makes each call that the filter of
//	                                 jr2-launch must refuse, writes one line of what it got to stdout, and serves the
//	                                 port until it is stopped (function_trial.go).
//	jr2-probe function-trial-call <call>
//	                                 the process of one such call, which function-trial starts.
//
// Exit codes: 0 ready, 1 not ready (one line on stderr says why), 2 a wrong call.
package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/guestprobe"
	"github.com/snapwich/jr2/packages/custodian/internal/syscallfilter"
)

// timeout bounds each probe. The kubelet's exec probe has a timeout of its own (1 s by default),
// and a probe that outlives it counts as a failure there anyway.
const timeout = time.Second

const usage = "usage: jr2-probe http <url> | unix <socket> <path> | tcp <host:port> | guest | fence <targets> | " +
	"fence-stand-in <ports> | fence-stand-in-ready <ports> | function-trial <targets> <port> | function-trial-call <call>"

func main() {
	os.Exit(run(os.Args[1:], os.Stderr))
}

func run(args []string, stderr io.Writer) int {
	if len(args) == 0 {
		_, _ = fmt.Fprintln(stderr, usage)
		return 2
	}
	if args[0] == "fence" && len(args) == 2 {
		return runFence(args[1], os.Stdout, stderr, fenceTermination, defaultFenceTimes)
	}
	if args[0] == "fence-stand-in" && len(args) == 2 {
		return runStandIn(args[1], os.Stdout, stderr)
	}
	if args[0] == "function-trial" && len(args) == 3 {
		return runFunctionTrial(args[1], args[2], os.Stdout, stderr)
	}
	if args[0] == childWord && len(args) == 2 {
		return syscallfilter.RunChild(args[1], os.Stdout)
	}
	var err error
	switch {
	case args[0] == "fence-stand-in-ready" && len(args) == 2:
		err = standInReady(args[1])
	case args[0] == "http" && len(args) == 2:
		err = probeHTTP(args[1])
	case args[0] == "unix" && len(args) == 3:
		err = probeUnix(args[1], args[2])
	case args[0] == protoTCP && len(args) == 2:
		err = probeTCP(args[1])
	case args[0] == "guest" && len(args) == 1:
		err = guestprobe.Ask(guestprobe.Name, guestprobe.GuestAgent(os.Getuid()), timeout)
	default:
		_, _ = fmt.Fprintln(stderr, usage)
		return 2
	}
	if err == nil {
		return 0
	}
	_, _ = fmt.Fprintf(stderr, "jr2-probe %s: %v\n", args[0], err)
	if _, ok := err.(usageError); ok {
		return 2
	}
	return 1
}

// usageError is a wrong call: an argument or an env value that no probe can use.
type usageError struct{ msg string }

func (e usageError) Error() string { return e.msg }

// get sends one GET with the client and judges its status.
func get(client *http.Client, target string) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return usageError{err.Error()}
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	_ = res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("the answer is %s", res.Status)
	}
	return nil
}

func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

func probeHTTP(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return usageError{fmt.Sprintf("%q is not an http or https url", raw)}
	}
	client := &http.Client{
		Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
		CheckRedirect: noRedirect,
	}
	return get(client, u.String())
}

func probeUnix(socket, path string) error {
	if !strings.HasPrefix(socket, "/") || !strings.HasPrefix(path, "/") {
		return usageError{"the socket and the path must each start with /"}
	}
	dialer := &net.Dialer{Timeout: timeout}
	client := &http.Client{
		Transport: &http.Transport{
			Proxy:             nil,
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, "unix", socket)
			},
		},
		CheckRedirect: noRedirect,
	}
	return get(client, "http://unix"+path)
}

func probeTCP(addr string) error {
	if _, _, err := net.SplitHostPort(addr); err != nil {
		return usageError{fmt.Sprintf("%q is not host:port", addr)}
	}
	c, err := net.DialTimeout(protoTCP, addr, timeout)
	if err != nil {
		return err
	}
	return c.Close()
}
