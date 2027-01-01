package server

// The routes of a pinned Script (ADR-0068, ADR-0090), which internal/wire/script.go states. A Script is not an Effect
// of this Effector: its function runs in a script pod, and only its programs and its file calls come here. Package
// commandkind runs them in the Script's Command pod. This file holds each Script by its id and each call by its
// number:
//
//   - A call starts at most one time. A second POST of a number starts nothing: it gives the state of the call, or
//     `unknown` when the call is deleted.
//   - Each DELETE leaves a mark, so a POST that was still on the wire starts nothing.
//   - A Script ends with its DELETE, or when its pod's connection ends. Each program of it is then gone, no call
//     starts, and its pod cannot connect again.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/commandkind"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// errScriptEnded is the cause of the end of each open and each call of a Script that ended or was deleted.
var errScriptEnded = errors.New("the Script or the call ended")

// The reasons of the states that this file makes.
const (
	notHeld       = "this Effector does not hold it"
	endedByDelete = "the Orchestrator ended the Script"
	endedEarly    = "the Script ended before its start came; nothing started"
	podGone       = "the connection to the Command pod ended"
)

// How a Script ended, in the log: the one word of `reason=`. The reason of its state can hold the words of a pod, of
// the Sandbox or of a remote, so it goes only into the scrubbed answers, and never to the log (ADR-0068).
const (
	logDeleted    = "deleted"
	logPodGone    = "pod-gone"
	logOpenFailed = "open-failed"
)

// script is one pinned Script. The mu of the Server holds it.
type script struct {
	state, reason string
	// opened is closed when the Script left `opening`.
	opened chan struct{}
	// ctx ends with the Script.
	ctx context.Context
	end context.CancelCauseFunc
	pod *commandkind.Script

	calls map[int]*scriptCall
	// gone are the numbers of the calls that were deleted.
	gone map[int]bool
	// deleted says that the Orchestrator ended it, and endedAt is when it ended.
	deleted bool
	endedAt time.Time
}

// scriptCall is one call.
type scriptCall struct {
	program bool
	// stream is what a program writes, nil for a file call.
	stream *stream
	// holds is how many bytes it can hold, and how many it holds once it settled.
	holds int
	stop  context.CancelCauseFunc
	// done is closed when it settled. state and bytes do not change after that.
	done  chan struct{}
	state wire.ScriptCallState
	bytes [][]byte
}

func newScript() *script {
	sc := &script{state: wire.ScriptOpening, opened: make(chan struct{}), calls: map[int]*scriptCall{},
		gone: map[int]bool{}}
	sc.ctx, sc.end = context.WithCancelCause(context.Background())
	return sc
}

// scriptRoute is the id and the number of the path of a Script's route: n is 0 for a route of the Script itself.
func scriptRoute(path string) (id string, n int, ok bool) {
	rest, ok := strings.CutPrefix(path, wire.ScriptsPath)
	if !ok {
		return "", 0, false
	}
	id, number, isCall := strings.Cut(rest, "/calls/")
	if !wire.ValidEffectID(id) {
		return "", 0, false
	}
	if isCall {
		n, err := strconv.Atoi(number)
		if err != nil || n < 1 || n > wire.MaxScriptCall || strconv.Itoa(n) != number {
			return "", 0, false
		}
		return id, n, true
	}
	return id, 0, true
}

// maxBody is the most bytes of the body of r.
func (s *Server) maxBody(r *http.Request) int64 {
	if s.opts.Scripts != nil && r.Method == http.MethodPost {
		if _, n, ok := scriptRoute(r.URL.Path); ok && n > 0 {
			return wire.MaxScriptCallBody
		}
	}
	return maxRequestBody
}

// serveScript serves a route of a pinned Script.
func (s *Server) serveScript(w http.ResponseWriter, r *http.Request, id string, n int, body []byte) {
	reply := func(status int, v any) { s.reply(w, status, v) }
	replyCall := func(status int, state wire.ScriptCallState, bytes [][]byte) { s.replyCall(w, status, state, bytes) }
	switch {
	case r.Method == http.MethodPost && n == 0:
		s.openScript(reply, id, body)
	case r.Method == http.MethodPost:
		s.startCall(reply, replyCall, id, n, body)
	case r.Method == http.MethodGet && n == 0:
		s.pollScript(r.Context(), reply, id)
	case r.Method == http.MethodGet:
		s.pollCall(r.Context(), replyCall, id, n)
	case r.Method == http.MethodDelete && n == 0:
		s.deleteScript(reply, id)
	case r.Method == http.MethodDelete:
		s.deleteCall(replyCall, id, n)
	default:
		reply(http.StatusMethodNotAllowed, wire.Refusal{Error: "POST, GET or DELETE"})
	}
}

// replyCall writes a head and its bytes. The bytes were scrubbed before they were cut and counted.
func (s *Server) replyCall(w http.ResponseWriter, status int, state wire.ScriptCallState, bytes [][]byte) {
	head, err := wire.Encode(state)
	if err != nil {
		s.reply(w, http.StatusInternalServerError, wire.Refusal{Error: "the answer could not be encoded"})
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.WriteHeader(status)
	_, _ = w.Write(wire.Head(s.opts.Scrubber().Bytes(head)))
	for _, part := range bytes {
		_, _ = w.Write(part)
	}
}

func malformed(err error) wire.Refusal {
	return wire.Refusal{Error: "the request is malformed: " + err.Error()}
}

// stateOfScript is the answer for a Script. Called with mu held.
func (sc *script) stateOfScript(id string) wire.ScriptState {
	return wire.ScriptState{Script: id, State: sc.state, Reason: sc.reason}
}

func (s *Server) openScript(reply func(int, any), id string, body []byte) {
	var open wire.ScriptOpen
	err := wire.Decode(strings.NewReader(string(body)), &open)
	if err == nil {
		err = open.Validate()
	}
	if err != nil {
		reply(http.StatusBadRequest, malformed(err))
		return
	}
	if fault := s.opts.Scripts.ScriptFault(&open); fault != "" {
		reply(http.StatusBadRequest, wire.Refusal{Error: fault})
		return
	}
	s.mu.Lock()
	if sc, ok := s.scripts[id]; ok {
		state := sc.stateOfScript(id)
		s.mu.Unlock()
		reply(http.StatusOK, state)
		return
	}
	if s.stopping {
		s.mu.Unlock()
		reply(http.StatusServiceUnavailable, wire.Refusal{Error: "stopping", Replica: &s.opts.Replica})
		return
	}
	sc := newScript()
	s.scripts[id] = sc
	state := sc.stateOfScript(id)
	s.mu.Unlock()
	s.opts.Log.Print(logline.Line("effector", "action", "script-open", "effect", id))
	go s.runScript(id, sc, &open)
	reply(http.StatusAccepted, state)
}

// runScript opens the Script, and ends it when its pod's connection ends.
func (s *Server) runScript(id string, sc *script, open *wire.ScriptOpen) {
	pod, why := s.opts.Scripts.OpenScript(sc.ctx, open)
	if pod == nil {
		s.endScript(id, sc, logOpenFailed, why)
		return
	}
	s.mu.Lock()
	if sc.state != wire.ScriptOpening {
		// It ended in the meantime, and nothing else knows this pod.
		s.mu.Unlock()
		pod.Close()
		return
	}
	sc.pod, sc.state = pod, wire.ScriptReady
	close(sc.opened)
	s.mu.Unlock()
	s.opts.Log.Print(logline.Line("effector", "action", "script-ready", "effect", id))
	select {
	case <-pod.Done():
		s.endScript(id, sc, logPodGone, podGone)
	case <-sc.ctx.Done():
	}
}

// endScript ends a Script that did not end yet: no call starts after it, and each program that runs ends. It waits
// until each call settled, and then closes the connection of the pod. how is the word of the log, and reason is that of
// the state. When it is logDeleted, the Orchestrator asked for it: the answers of the calls go too.
func (s *Server) endScript(id string, sc *script, how, reason string) {
	s.mu.Lock()
	first := sc.state != wire.ScriptEnded
	if first {
		if sc.state == wire.ScriptOpening {
			defer close(sc.opened)
		}
		sc.state, sc.reason, sc.endedAt = wire.ScriptEnded, reason, time.Now()
	}
	sc.end(errScriptEnded)
	running := make([]*scriptCall, 0, len(sc.calls))
	for _, c := range sc.calls {
		running = append(running, c)
	}
	if how == logDeleted {
		sc.deleted, sc.calls = true, map[int]*scriptCall{}
	}
	pod := sc.pod
	s.notify()
	s.mu.Unlock()
	if pod != nil {
		for _, c := range running {
			<-c.done
		}
		pod.Close()
	}
	if first {
		s.opts.Log.Print(logline.Line("effector", "action", "script-ended", "effect", id, "reason", how))
	}
}

func (s *Server) pollScript(ctx context.Context, reply func(int, any), id string) {
	s.mu.Lock()
	sc, ok := s.scripts[id]
	s.mu.Unlock()
	if !ok {
		reply(http.StatusNotFound, wire.ScriptState{Script: id, State: wire.StateUnknown, Reason: notHeld})
		return
	}
	if !s.held(ctx, sc.opened) {
		return
	}
	s.mu.Lock()
	state := sc.stateOfScript(id)
	s.mu.Unlock()
	reply(http.StatusOK, state)
}

// held waits for done, at most the hold of a poll. It says false when the caller went away.
func (s *Server) held(ctx context.Context, done <-chan struct{}) bool {
	hold := time.NewTimer(s.opts.Hold)
	defer hold.Stop()
	select {
	case <-done:
	case <-hold.C:
	case <-ctx.Done():
		return false
	}
	return true
}

func (s *Server) deleteScript(reply func(int, any), id string) {
	s.mu.Lock()
	sc, ok := s.scripts[id]
	if !ok {
		sc = newScript()
		close(sc.opened)
		sc.end(errScriptEnded)
		sc.state, sc.reason, sc.deleted, sc.endedAt = wire.ScriptEnded, endedEarly, true, time.Now()
		s.scripts[id] = sc
	}
	s.mu.Unlock()
	if !ok {
		s.opts.Log.Print(logline.Line("effector", "action", "script-end-kept", "effect", id))
		reply(http.StatusNotFound, wire.ScriptState{Script: id, State: wire.StateUnknown, Reason: notHeld})
		return
	}
	s.endScript(id, sc, logDeleted, endedByDelete)
	s.mu.Lock()
	state := sc.stateOfScript(id)
	s.mu.Unlock()
	reply(http.StatusOK, state)
}

// unknownCall is the state of a call whose end this Effector cannot tell.
func unknownCall(format string, args ...any) wire.ScriptCallState {
	return wire.ScriptCallState{State: wire.StateUnknown, Reason: fmt.Sprintf(format, args...)}
}

// absentCall is the state of a call that this Effector does not hold. Called with mu held.
func (sc *script) absentCall(n int) wire.ScriptCallState {
	switch {
	case sc.gone[n]:
		return unknownCall("call %d was deleted: nothing starts again, and how it ended is not known", n)
	case sc.state == wire.ScriptEnded:
		return unknownCall("the Script ended (%s): call %d does not start", sc.reason, n)
	}
	return unknownCall("call %d did not come to this Effector", n)
}

// needs is how many bytes a call can hold: what came with it, and the most of its answer.
func needs(call *wire.ScriptCall, body []byte) int {
	if call.Call == wire.CallProgram {
		return len(body) + 2*call.MaxOutput
	}
	return len(body) + call.MaxOutput
}

// busy says why one call more is above the bounds of the Script, or "". Called with mu held.
func (sc *script) busy(call *wire.ScriptCall, need int) string {
	programs := 0
	for _, c := range sc.calls {
		if c.program && !isClosed(c.done) {
			programs++
		}
	}
	if call.Call == wire.CallProgram && programs >= wire.MaxScriptPrograms {
		return fmt.Sprintf("%d programs of this Script run now; nothing started", programs)
	}
	return sc.full(need)
}

// full says why need bytes more are above what the calls of the Script can hold together, or "". Called with mu held.
func (sc *script) full(need int) string {
	holds := 0
	for _, c := range sc.calls {
		holds += c.holds
	}
	if holds > 0 && holds+need > wire.MaxScriptInFlight {
		return fmt.Sprintf("the calls of this Script hold %d bytes of the %d that they can hold together; nothing started",
			holds, wire.MaxScriptInFlight)
	}
	return ""
}

func isClosed(done <-chan struct{}) bool {
	select {
	case <-done:
		return true
	default:
		return false
	}
}

// standing is the answer to a POST of a call that can start nothing, whatever its body is: the Script is not held or
// ended, or the number is held or was deleted. The status is 0 when the call can start. Called with mu held.
func (s *Server) standing(id string, n int) (status int, state wire.ScriptCallState, bytes [][]byte) {
	sc, ok := s.scripts[id]
	if !ok {
		return http.StatusNotFound, unknownCall("%s: call %d does not start", notHeld, n), nil
	}
	if c, ok := sc.calls[n]; ok {
		if isClosed(c.done) {
			return http.StatusOK, c.state, c.bytes
		}
		return http.StatusOK, wire.ScriptCallState{State: wire.StateRunning}, nil
	}
	if sc.gone[n] || sc.state == wire.ScriptEnded {
		return http.StatusOK, sc.absentCall(n), nil
	}
	return 0, wire.ScriptCallState{}, nil
}

// withNoBody is the answer to a request whose body the Effector does not have to hold, or nil: a POST of a call that
// can start nothing, or whose length alone is above what its Script can hold.
func (s *Server) withNoBody(w http.ResponseWriter, r *http.Request) (answer func()) {
	id, n, ok := scriptRoute(r.URL.Path)
	if !ok || n == 0 || s.opts.Scripts == nil || r.Method != http.MethodPost || r.URL.RawQuery != "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if status, state, bytes := s.standing(id, n); status != 0 {
		return func() { s.replyCall(w, status, state, bytes) }
	}
	// The head does not count, and its length is not known yet.
	if why := s.scripts[id].full(int(r.ContentLength) - wire.MaxScriptHead); why != "" {
		return func() { s.reply(w, http.StatusTooManyRequests, wire.Refusal{Error: why}) }
	}
	return nil
}

func (s *Server) startCall(reply func(int, any), replyCall func(int, wire.ScriptCallState, [][]byte), id string, n int,
	raw []byte) {
	var call wire.ScriptCall
	body, err := wire.ReadHead(raw, &call)
	if err == nil {
		err = call.Validate()
	}
	if err == nil {
		err = call.CheckBytes(body)
	}
	if err != nil {
		reply(http.StatusBadRequest, malformed(err))
		return
	}
	s.mu.Lock()
	if status, state, bytes := s.standing(id, n); status != 0 {
		s.mu.Unlock()
		replyCall(status, state, bytes)
		return
	}
	sc := s.scripts[id]
	need := needs(&call, body)
	if why := sc.busy(&call, need); why != "" {
		s.mu.Unlock()
		reply(http.StatusTooManyRequests, wire.Refusal{Error: why})
		return
	}
	c := &scriptCall{program: call.Call == wire.CallProgram, holds: need, done: make(chan struct{})}
	ctx, stop := context.WithCancelCause(sc.ctx)
	c.stop = stop
	if c.program {
		c.stream = newStream(s.opts.Scrubber())
		ctx = wire.WithOutput(ctx, c.stream.write)
	}
	sc.calls[n] = c
	s.mu.Unlock()
	go s.runCall(ctx, sc, c, &call, body)
	replyCall(http.StatusAccepted, wire.ScriptCallState{State: wire.StateRunning}, nil)
}

// runCall runs a call when its Script is ready.
func (s *Server) runCall(ctx context.Context, sc *script, c *scriptCall, call *wire.ScriptCall, body []byte) {
	select {
	case <-sc.opened:
	case <-ctx.Done():
	}
	s.mu.Lock()
	pod, state := sc.pod, unknownCall("the Script ended (%s): the call did not start", sc.reason)
	s.mu.Unlock()
	var bytes [][]byte
	if pod != nil && ctx.Err() == nil {
		state, bytes = pod.Do(ctx, call, body)
	}
	c.stop(nil)
	s.endStream(c.stream)
	s.mu.Lock()
	defer s.mu.Unlock()
	c.state, c.bytes, c.holds = state, bytes, 0
	for _, part := range bytes {
		c.holds += len(part)
	}
	close(c.done)
}

func (s *Server) pollCall(ctx context.Context, replyCall func(int, wire.ScriptCallState, [][]byte), id string, n int) {
	s.mu.Lock()
	sc, ok := s.scripts[id]
	if !ok {
		s.mu.Unlock()
		replyCall(http.StatusNotFound, unknownCall(notHeld), nil)
		return
	}
	c, ok := sc.calls[n]
	if !ok {
		state := sc.absentCall(n)
		s.mu.Unlock()
		replyCall(http.StatusNotFound, state, nil)
		return
	}
	s.mu.Unlock()
	if !s.held(ctx, c.done) {
		return
	}
	if !isClosed(c.done) {
		replyCall(http.StatusOK, wire.ScriptCallState{State: wire.StateRunning}, nil)
		return
	}
	replyCall(http.StatusOK, c.state, c.bytes)
}

// deleteCall forgets a call, and answers when its program has ended.
func (s *Server) deleteCall(replyCall func(int, wire.ScriptCallState, [][]byte), id string, n int) {
	s.mu.Lock()
	sc, ok := s.scripts[id]
	if !ok {
		s.mu.Unlock()
		replyCall(http.StatusNotFound, unknownCall(notHeld), nil)
		return
	}
	c, held := sc.calls[n]
	if held {
		// Until its program has ended it is held, and it counts for the bounds.
		s.mu.Unlock()
		c.stop(errScriptEnded)
		<-c.done
		s.mu.Lock()
		delete(sc.calls, n)
	}
	sc.gone[n] = true
	state := sc.absentCall(n)
	s.mu.Unlock()
	status := http.StatusOK
	if !held {
		status = http.StatusNotFound
	}
	replyCall(status, state, nil)
}

// sweepScripts drops each Script that ended long ago: no start of it or of a call is on the wire any more, and nobody
// came for its answers. Called with mu held.
func (s *Server) sweepScripts(now time.Time) {
	for id, sc := range s.scripts {
		if sc.state == wire.ScriptEnded && now.Sub(sc.endedAt) > max(s.opts.Retain, EarlyStopRetain) {
			delete(s.scripts, id)
		}
	}
}

// openScripts is how many Scripts the Orchestrator did not end. Called with mu held.
func (s *Server) openScripts() int {
	open := 0
	for _, sc := range s.scripts {
		if !sc.deleted {
			open++
		}
	}
	return open
}
