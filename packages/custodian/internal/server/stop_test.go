package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// The stop route (ADR-0067, ADR-0068): `DELETE /effects/<id>` stops a command whose
// state exited, and a dispatch's wait (ADR-0071). It is signed like every request; a push and an
// http Effect are one request each and end on their own, so a DELETE on one answers as an unknown
// method does. `DELETE /effects/<id>/outcome` is the drop of an outcome (ADR-0090).

// stoppableRunner runs each Effect until its context is cancelled, and answers the cause it saw.
type stoppableRunner struct {
	fakeRunner
	causes chan error
}

func (f *stoppableRunner) Run(ctx context.Context, _ *wire.StartRequest) wire.Output {
	f.runs.Add(1)
	<-ctx.Done()
	f.causes <- context.Cause(ctx)
	return wire.Output{Outcome: wire.OutcomeExited, Command: &wire.CommandPodOutput{Signal: "SIGTERM",
		Stdout: new("stopped\n"), Stderr: new("")}}
}

func fixture(t *testing.T, name string) string {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/wire/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestADeleteStopsACommandAndAnswersItsOutcome(t *testing.T) {
	runner := &stoppableRunner{causes: make(chan error, 1)}
	_, srv := newServer(t, runner)
	if a := call(t, srv.URL, "POST", "/effects/c1", fixture(t, "command.start-secret-on-the-tip.json"), key); a.status != http.StatusAccepted {
		t.Fatalf("start: %d %s", a.status, a.body)
	}
	a := call(t, srv.URL, "DELETE", "/effects/c1", "", key)
	if !errors.Is(<-runner.causes, wire.ErrStopped) {
		t.Fatal("the command was not stopped by the DELETE")
	}
	s := state(t, a)
	if a.status != http.StatusOK || s.State != wire.StateSettled || s.Output.Outcome != wire.OutcomeExited ||
		s.Output.Command.Signal != "SIGTERM" {
		t.Fatalf("got %d %s", a.status, a.body)
	}
	// A DELETE on a settled command stops nothing more and answers its outcome again.
	again := call(t, srv.URL, "DELETE", "/effects/c1", "", key)
	if again.status != http.StatusOK || state(t, again).State != wire.StateSettled || runner.runs.Load() != 1 {
		t.Fatalf("got %d %s", again.status, again.body)
	}
}

func TestADeleteThatDoesNotProveTheKeyIsRefusedAndStopsNothing(t *testing.T) {
	runner := &stoppableRunner{causes: make(chan error, 1)}
	_, srv := newServer(t, runner)
	call(t, srv.URL, "POST", "/effects/c1", fixture(t, "command.start-secret-on-the-tip.json"), key)
	if a := send(t, srv.Plain, "DELETE", "/effects/c1", ""); a.status != http.StatusUnauthorized || len(a.body) != 0 {
		t.Errorf("no TLS: got %d %q", a.status, a.body)
	}
	if a := call(t, srv.URL, "DELETE", "/effects/c1", "", other); a.status != 0 {
		t.Errorf("another key: the handshake did not end it: %d %q", a.status, a.body)
	}
	select {
	case <-runner.causes:
		t.Fatal("a refused DELETE stopped the command")
	default:
	}
	call(t, srv.URL, "DELETE", "/effects/c1", "", key)
	<-runner.causes
}

func TestADeleteOnAPushOrAnHttpEffectAnswersAsAnUnknownMethod(t *testing.T) {
	for name, body := range map[string]string{
		"http": startBody,
		"push": fixture(t, "request.push-signed.json"),
	} {
		t.Run(name, func(t *testing.T) {
			runner := &fakeRunner{release: make(chan struct{}),
				output: wire.Output{Outcome: wire.OutcomeUnknown, Reason: "ran to its end"}}
			_, srv := newServer(t, runner)
			if a := call(t, srv.URL, "POST", "/effects/e1", body, key); a.status != http.StatusAccepted {
				t.Fatalf("start: %d %s", a.status, a.body)
			}
			put := call(t, srv.URL, "PUT", "/effects/e1", "", key)
			del := call(t, srv.URL, "DELETE", "/effects/e1", "", key)
			if del.status != http.StatusMethodNotAllowed || del.status != put.status || string(del.body) != string(put.body) {
				t.Fatalf("DELETE got %d %s; PUT got %d %s", del.status, del.body, put.status, put.body)
			}
			// The text names every method an Effect's path takes, the stop route included.
			if !strings.Contains(string(del.body), `"POST or GET; DELETE stops a command or a dispatch's wait"`) {
				t.Fatalf("405 text: %s", del.body)
			}
			// It runs on to its end.
			close(runner.release)
			if s := state(t, call(t, srv.URL, "GET", "/effects/e1", "", key)); s.State != wire.StateSettled {
				t.Fatalf("got %+v", s)
			}
		})
	}
}

// ADR-0090: the Orchestrator has the outcome of a call of a Query, so the Effector forgets it. A push keeps its own.
func TestADeleteOfTheOutcomeOfASettledHttpMcpOrDispatchDropsIt(t *testing.T) {
	for name, body := range map[string]string{
		"http":     startBody,
		"mcp":      fixture(t, "request.mcp-call.json"),
		"push":     fixture(t, "request.push-signed.json"),
		"dispatch": fixture(t, "request.dispatch-start.json"),
	} {
		t.Run(name, func(t *testing.T) {
			runner := &fakeRunner{release: make(chan struct{}),
				output: wire.Output{Outcome: wire.OutcomeUnknown, Reason: "ran to its end"}}
			close(runner.release)
			s, srv := newServer(t, runner)
			call(t, srv.URL, "POST", "/effects/e1", body, key)
			if a := state(t, call(t, srv.URL, "GET", "/effects/e1", "", key)); a.State != wire.StateSettled {
				t.Fatalf("got %+v", a)
			}
			// The stop route drops nothing.
			if stop := call(t, srv.URL, "DELETE", "/effects/e1", "", key); name != "dispatch" &&
				stop.status != http.StatusMethodNotAllowed {
				t.Fatalf("got %d %s", stop.status, stop.body)
			}
			del := call(t, srv.URL, "DELETE", "/effects/e1/outcome", "", key)
			if name == "push" {
				if del.status != http.StatusMethodNotAllowed || len(s.effects) != 1 {
					t.Fatalf("got %d %s", del.status, del.body)
				}
				return
			}
			if d := state(t, del); del.status != http.StatusOK || d.State != wire.StateDropped || d.Output != nil {
				t.Fatalf("got %d %s", del.status, del.body)
			}
			// A second drop, after a lost answer, keeps no stop: the next poll still says that nothing is held.
			for _, ask := range [][2]string{{"DELETE", "/effects/e1/outcome"}, {"GET", "/effects/e1"}} {
				got := call(t, srv.URL, ask[0], ask[1], "", key)
				if got.status != http.StatusNotFound || state(t, got).State != wire.StateUnknown || len(s.effects) != 0 {
					t.Fatalf("%v got %d %s", ask, got.status, got.body)
				}
			}
			// The same id is a new Effect now.
			if a := call(t, srv.URL, "POST", "/effects/e1", body, key); a.status != http.StatusAccepted {
				t.Fatalf("got %d %s", a.status, a.body)
			}
			waitFor(t, func() bool { return runner.runs.Load() == 2 })
		})
	}
}

// Only an outcome that is there can go: an Effect in flight, a command and a kept stop stay as they are.
func TestADropLeavesEachEffectThatHasNoOutcomeToDrop(t *testing.T) {
	runner := &stoppableRunner{causes: make(chan error, 2)}
	s, srv := newServer(t, runner)
	call(t, srv.URL, "POST", "/effects/h1", startBody, key)
	call(t, srv.URL, "POST", "/effects/c1", fixture(t, "command.start-secret-on-the-tip.json"), key)
	call(t, srv.URL, "DELETE", "/effects/kept", "", key)
	for _, id := range []string{"h1", "c1", "kept"} {
		del := call(t, srv.URL, "DELETE", "/effects/"+id+"/outcome", "", key)
		if del.status != http.StatusMethodNotAllowed {
			t.Fatalf("%s: got %d %s", id, del.status, del.body)
		}
		var refusal wire.Refusal
		if err := json.Unmarshal(del.body, &refusal); err != nil {
			t.Fatal(err)
		}
		sameJSON(t, "response.refusal-drop.json", refusal)
	}
	for _, method := range []string{"GET", "POST"} {
		if a := call(t, srv.URL, method, "/effects/h1/outcome", "", key); a.status != http.StatusMethodNotAllowed {
			t.Fatalf("%s: got %d %s", method, a.status, a.body)
		}
	}
	if len(s.effects) != 3 || len(runner.causes) != 0 {
		t.Fatalf("held %d, stopped %d", len(s.effects), len(runner.causes))
	}
}

func TestADeleteOfAnEffectThisReplicaDoesNotHoldSaysSo(t *testing.T) {
	_, srv := newServer(t, &fakeRunner{release: make(chan struct{})})
	a := call(t, srv.URL, "DELETE", "/effects/elsewhere", "", key)
	if s := state(t, a); a.status != http.StatusNotFound || s.State != wire.StateUnknown {
		t.Fatalf("got %d %s", a.status, a.body)
	}
}

// A fast exit can send the stop while the command's start is still on the wire (ADR-0067): the
// DELETE of an id this replica does not hold is kept, and the start that arrives after it runs
// nothing. It settles `unknown`, as a stop before the program started does.
func TestAStartThatArrivesAfterItsStopRunsNothing(t *testing.T) {
	runner := &stoppableRunner{causes: make(chan error, 1)}
	_, srv := newServer(t, runner)
	del := call(t, srv.URL, "DELETE", "/effects/c1", "", key)
	if s := state(t, del); del.status != http.StatusNotFound || s.State != wire.StateUnknown {
		t.Fatalf("DELETE got %d %s", del.status, del.body)
	}
	start := call(t, srv.URL, "POST", "/effects/c1", fixture(t, "command.start-secret-on-the-tip.json"), key)
	s := state(t, start)
	if start.status != http.StatusOK || s.State != wire.StateSettled || s.Output.Outcome != wire.OutcomeUnknown ||
		s.Output.Reason != wire.StoppedBeforeStart {
		t.Fatalf("start got %d %s", start.status, start.body)
	}
	if poll := state(t, call(t, srv.URL, "GET", "/effects/c1", "", key)); poll.State != wire.StateSettled ||
		poll.Output.Reason != wire.StoppedBeforeStart {
		t.Fatalf("poll got %+v", poll)
	}
	if runner.runs.Load() != 0 {
		t.Fatalf("the command ran %d times after its stop", runner.runs.Load())
	}
}

// Only a command has the stop route: a push or an http start whose id a DELETE named
// first runs as any start does.
func TestAStopKeptForAnUnknownIdLeavesAPushOrAnHttpStartAsItIs(t *testing.T) {
	for name, body := range map[string]string{
		"http": startBody,
		"push": fixture(t, "request.push-signed.json"),
	} {
		t.Run(name, func(t *testing.T) {
			runner := &fakeRunner{release: make(chan struct{}), output: wire.Output{Outcome: wire.OutcomeUnknown, Reason: "ran"}}
			close(runner.release)
			_, srv := newServer(t, runner)
			call(t, srv.URL, "DELETE", "/effects/e1", "", key)
			if a := call(t, srv.URL, "POST", "/effects/e1", body, key); a.status != http.StatusAccepted {
				t.Fatalf("start: %d %s", a.status, a.body)
			}
			waitFor(t, func() bool { return runner.runs.Load() == 1 })
		})
	}
}

// The kept stop outlives every start of its id that can still be on the wire: it is kept
// EarlyStopRetain, whatever Retain is.
func TestAStopKeptForAnUnknownIdOutlivesEarlyStopRetain(t *testing.T) {
	runner := &stoppableRunner{causes: make(chan error, 1)}
	s, srv := newServer(t, runner)
	s.opts.Retain = time.Second
	call(t, srv.URL, "DELETE", "/effects/c1", "", key)
	s.Sweep(time.Now().Add(EarlyStopRetain - time.Second))
	s.mu.Lock()
	_, kept := s.effects["c1"]
	s.mu.Unlock()
	if !kept {
		t.Fatal("the stop was dropped inside EarlyStopRetain")
	}
	s.Sweep(time.Now().Add(EarlyStopRetain + time.Second))
	s.mu.Lock()
	_, kept = s.effects["c1"]
	s.mu.Unlock()
	if kept {
		t.Fatal("the stop was kept past EarlyStopRetain")
	}
}

// waitRunner is a dispatch's wait as the server sees it: it runs until its context ends, and
// answers what a stopped wait answers.
type waitRunner struct {
	causes chan error
	waits  chan bool
}

func (w *waitRunner) Missing(*wire.StartRequest) string { return "" }
func (w *waitRunner) Pin(*wire.StartRequest) string     { return "" }
func (w *waitRunner) Run(ctx context.Context, req *wire.StartRequest) wire.Output {
	w.waits <- req.Wait != nil && *req.Wait
	if req.Wait == nil || !*req.Wait {
		return wire.Output{Outcome: wire.OutcomeStarted, Run: "run-1"}
	}
	<-ctx.Done()
	w.causes <- context.Cause(ctx)
	return wire.Output{Outcome: wire.OutcomeUnknown, Reason: "the wait for run run-1 was stopped"}
}

// A dispatch's wait is stopped as a command is (ADR-0071): its state exited, so the poll of the
// door with the target's token ends here, and the answer is its outcome.
func TestADeleteStopsADispatchsWaitAndAnswersItsOutcome(t *testing.T) {
	runner := &waitRunner{causes: make(chan error, 1), waits: make(chan bool, 1)}
	_, srv := newServer(t, runner)
	if a := call(t, srv.URL, "POST", "/effects/d1", fixture(t, "request.dispatch-wait.json"), key); a.status != http.StatusAccepted {
		t.Fatalf("start: %d %s", a.status, a.body)
	}
	<-runner.waits
	a := call(t, srv.URL, "DELETE", "/effects/d1", "", key)
	if !errors.Is(<-runner.causes, wire.ErrStopped) {
		t.Fatal("the wait was not stopped by the DELETE")
	}
	if s := state(t, a); a.status != http.StatusOK || s.State != wire.StateSettled ||
		s.Output.Outcome != wire.OutcomeUnknown {
		t.Fatalf("got %d %s", a.status, a.body)
	}
}

// A stop that came before its dispatch's start is kept: the start still goes to the door — it may
// be the one that started the run — and is not waited for (ADR-0071).
func TestADispatchStartAfterItsStopIsNotWaitedFor(t *testing.T) {
	runner := &waitRunner{causes: make(chan error, 1), waits: make(chan bool, 1)}
	_, srv := newServer(t, runner)
	call(t, srv.URL, "DELETE", "/effects/d1", "", key)
	if a := call(t, srv.URL, "POST", "/effects/d1", fixture(t, "request.dispatch-wait.json"), key); a.status != http.StatusAccepted {
		t.Fatalf("start: %d %s", a.status, a.body)
	}
	if waited := <-runner.waits; waited {
		t.Fatal("a dispatch stopped before its start waits")
	}
}
