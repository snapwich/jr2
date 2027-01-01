package main

// The program of the Trial "A query pod is closed" (ADR-0089): `jr2-probe function-trial <targets> <port>`. The
// Trial's pod has the composition of a query pod, and runs this program in the place of the function. Four things
// happen there:
//
//   - it dials each target of the JSON list as the Fence's Trial does (fence.go): from its first instant, again and
//     again for some seconds, and one last time. A query pod has no peer, so each target is of the clause `outside`;
//   - it serves the port of a function's wire, so that the CLI can show that a pod in the place of the Orchestrator
//     gets an answer there, and that another pod gets none (standin.go: each peer that arrives has a line too);
//   - it makes each call that jr2's filter must refuse (package syscallfilter): an AF_VSOCK socket by each way of the
//     architecture, a ring of io_uring and a new user namespace. No NetworkPolicy sees vsock. The Trial's pod starts
//     this program through jr2-launch, as a query pod starts the function, so the filter is the one of a live pod;
//   - it reads what the pod holds: a ServiceAccount token, the service links and a variable of jr2's.
//
// It writes one line of all that to stdout, and serves the port until it is stopped. The CLI reads the line from the
// log, because the pod must live while the other pods dial it. A script pod runs the same program in the namespace of
// an Instance, and there the CLI judges the dials alone (ADR-0084).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/syscallfilter"
)

// functionWord is the first word of the Trial's line. The CLI reads the line after it
// (packages/cli/src/converge/query-trial.ts), and packages/cli/testdata/trial-lines.cases.json holds the two sides
// equal.
const functionWord = "jr2.function-trial"

// functionResult is the line of the Trial.
type functionResult struct {
	Dials []fenceSeen          `json:"dials"`
	Calls []syscallfilter.Call `json:"calls"`
	// Holds is each thing that the pod holds and that a query pod must not hold.
	Holds []string `json:"holds"`
}

func functionLine(r functionResult) (string, error) {
	b, err := json.Marshal(r)
	if err != nil {
		return "", err
	}
	return functionWord + " " + string(b), nil
}

// lockedWriter keeps the lines of the peers and the line of the Trial apart.
type lockedWriter struct {
	mu  sync.Mutex
	out io.Writer
}

func (w *lockedWriter) Write(b []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.out.Write(b)
}

func runFunctionTrial(raw, port string, out, stderr io.Writer) int {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	return functionTrial(ctx, raw, port, "", &lockedWriter{out: out}, stderr, defaultFenceTimes)
}

// functionTrial runs the Trial, and serves port at host ("": each address of the pod) until ctx ends. It returns 1 when
// the port cannot be served, or ends, and 2 for arguments that it cannot read.
func functionTrial(ctx context.Context, raw, port, host string, out, stderr io.Writer, times fenceTimes) int {
	start := time.Now()
	fail := func(code int, err error) int {
		_, _ = fmt.Fprintf(stderr, "jr2-probe function-trial: %v\n", err)
		return code
	}
	targets, err := readFenceTargets(raw)
	if err != nil {
		return fail(2, err)
	}
	for _, t := range targets {
		if t.Clause != clauseOutside {
			return fail(2, fmt.Errorf("the target %q has the clause %s, and the pod of a function may reach nothing",
				t.Name, t.Clause))
		}
	}
	ports, err := readStandInPorts("tcp/" + port)
	if err != nil {
		return fail(2, err)
	}
	served := make(chan error, 1)
	go func() { served <- serveStandIn(ctx, ports, host, out) }()
	result := functionResult{Dials: fence(targets, times, start), Calls: syscallfilter.Calls("/proc/self/exe", childWord),
		Holds: podHolds()}
	line, err := functionLine(result)
	if err != nil {
		return fail(1, err)
	}
	_, _ = fmt.Fprintln(out, line)
	if err := <-served; err != nil {
		return fail(1, err)
	}
	return 0
}

// childWord is the word before the name of a call, for the process that makes it.
const childWord = "function-trial-call"

// secretsDirs are where the kubelet mounts the token of a ServiceAccount, by each of the two names of the folder.
var secretsDirs = []string{"/var/run/secrets", "/run/secrets"}

func podHolds() []string { return holdsOf(os.Environ(), secretsDirs) }

// holdsOf says what the pod holds and a query pod must not: each file below dirs, each variable of a Service but the
// API server's own, which the kubelet gives to each pod, and each variable of jr2's. It names them, and reads no value.
func holdsOf(env, dirs []string) []string {
	holds := []string{}
	for _, e := range env {
		name, _, _ := strings.Cut(e, "=")
		service, isService := strings.CutSuffix(name, "_SERVICE_HOST")
		if (isService && service != "KUBERNETES") || strings.HasPrefix(name, "JR2_") {
			holds = append(holds, "the variable "+name)
		}
	}
	slices.Sort(holds)
	for _, dir := range dirs {
		_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
			switch {
			case errors.Is(err, os.ErrNotExist):
				return nil
			case err != nil:
				holds = append(holds, path+", which it cannot read")
				return nil
			case !d.IsDir():
				holds = append(holds, "the file "+path)
			}
			return nil
		})
	}
	const most = 10
	if len(holds) > most {
		holds = append(holds[:most], fmt.Sprintf("%d more", len(holds)-most))
	}
	return holds
}
