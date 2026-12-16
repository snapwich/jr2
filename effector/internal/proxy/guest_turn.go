package proxy

// The model route of a guest harness (ADR-0059, ADR-0086). A guest harness runs in the Sandbox, so
// it cannot use the Harness's loopback listener. For each of its Turns the Harness registers a token
// on that listener, and the guest harness calls its model at GuestModelName with that token:
//
//	POST   /_jr2/guest-turns       {"id":ID,"token":T,"target":"model-<provider>","standIn":S,"models":[M,...]}
//	                               201 {}; 400 a bad shape (also a target that is not model-*, or a
//	                               standIn that is not the target's); 404 no such target, or no
//	                               guestModel in the config; 409 the id or the token is registered
//	                               already; 429 maxGuestTurns tokens are live
//	DELETE /_jr2/guest-turns/<id>  200 {"byModel":{M:{"input":n,"output":n,"cacheRead":n,"cacheWrite":n,
//	                               "requests":n}},"failed":{"limit":n,"other":n}}; 404 no such id
//	DELETE /_jr2/guest-turns       200 {}: each live token is withdrawn, as a DELETE of each id would
//	                               do. The Harness of a Custodian calls it when it starts, before it
//	                               admits a Turn, so that no token of a Turn that a restart cut stays live.
//	                               It answers 200 {} also with no guestModel in the config: no token is live.
//
// A POST after SIGTERM gets 503: `proxy` is stopping (DrainGuestTurns).
//
// After the DELETE the token is refused: a request that waits in the line gets 401, and a request
// in flight is cancelled (its upstream call ends). A request whose client does not read its answer
// ends guestCutGrace later. The DELETE waits for those requests to end, at most GuestDrain, before
// it gives the usage.
//
// At https://GuestModelName (only with `guestModel` in the config) `proxy` serves `POST /v1/messages`
// and `POST /v1/messages/count_tokens`, and nothing else: another path gets 403, another method
// 405. The token is in `x-api-key` (or `Authorization: Bearer`); none, or one that is not live, gets
// 401. The request's `model` must be one of the Turn's models, else 403 that names them. A request
// whose `tools` has a server tool of a type that starts with `web_search`, `web_fetch`,
// `mcp_toolset` or `code_execution`, or that has `mcp_servers`, gets 403: Workspace code that holds
// the token could otherwise reach past the Fence through the model's servers, or run code there
// that the token count does not show (refusedServers). A `max_tokens` that is not an integer from 1
// to GuestMaxTokens, and a request to `/v1/messages` with no `max_tokens`, get 400: the count of a
// call that the withdrawal cuts reads it. Each refusal is Anthropic's error JSON. The call goes to
// the registered target's URL, with the Stand-in in `x-api-key`, so the swap of the target puts the
// key on; the Sandbox cannot choose the upstream. At most GuestRunning requests of one token run at a time, and
// GuestWaiting more wait in order; beyond those, 429. The usage of each answer of
// `/v1/messages` is counted by the request's `model`, as `proxy` reads it from the upstream: a
// stream's `message_start` and `message_delta`, or the `usage` of a JSON answer. A count of tokens
// is not usage. `proxy` reads the answer at the upstream's pace, not at the client's, so the count
// does not depend on the client: the bytes go to the client through a buffer of guestAnswerBuffer
// bytes. A client that stops reading until the buffer is full has its answer ended, and a client
// that goes away ends nothing; `proxy` reads the upstream's answer to its end all the same, and the
// request keeps its place in the line until then. Only the withdrawal of the token cancels the call.
// A stream gives its output only in its `message_delta`, at its end, and the upstream bills the
// output that the model made before a cut. So a call of `/v1/messages` that the withdrawal cuts
// before its last usage comes, or before its answer comes, is counted with its `max_tokens` as its
// output: the most that it can have spent. The count is then high, and never low. The input of an
// answer that the cut stops before its usage comes is not known, and is not counted.
//
// `failed` counts the calls of the Turn, to either path, that failed upstream (ADR-0087): `limit`
// those whose upstream answered 429 or 529, and `other` those whose upstream answered another
// status of 500 or more, those that got no answer (the dial guard refused the target, the upstream
// could not be reached, or it did not answer), and those whose answer ended before its end while
// the token was live. A call that the withdrawal of the token ended, a call whose client went away
// before an answer came, and a call that `proxy` refused itself are not counted. The Harness reads
// `failed` as the one source of a guest harness's provider error: the text of the guest harness
// comes from the Sandbox.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"math"
	"mime"
	"net"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// GuestModelName is the name where a guest harness calls its model (ADR-0086). `.internal` is the
// top-level domain for private use, so the name resolves nowhere else.
const GuestModelName = "model.jr2.internal"

// jr2Domain is the domain of jr2's own names. No entry of the Egress list and no Held secret names
// one, and no wildcard carries one (ADR-0084).
const jr2Domain = "jr2.internal"

// RouteGuestTurns is the route of the Harness's listener where it registers and withdraws the token
// of a Turn of a guest harness. An id of a target never starts with `_`, so no target has this path.
const RouteGuestTurns = "/_jr2/guest-turns"

// The bounds of the route of a guest harness.
const (
	// GuestRunning is the most requests of one token that run at a time: the subagents of one model
	// answer run at the same time, so one at a time would make them wait in turn (ADR-0059).
	GuestRunning = 4
	// GuestWaiting is the most requests of one token that wait for a place; one more gets 429.
	GuestWaiting = 16
	// GuestMaxTokens is the largest `max_tokens` of a request: above the output limit of each model.
	// A call that the withdrawal cuts is counted with its `max_tokens`, so a bound keeps each count
	// true to what a model can spend, and no sum of counts can overflow.
	GuestMaxTokens = 1 << 20
	// GuestDrain is the longest time that a DELETE waits for the requests of its token to end.
	GuestDrain = 5 * time.Second
	// GuestStopDrain is the longest time that `proxy` serves on after SIGTERM while a token is live
	// (DrainGuestTurns). Kubernetes sends SIGTERM to each container of the pod at once, and the
	// Turn of a guest harness withdraws its token when the guest harness stops at the step
	// boundary: at most the Turn's grace (5 s) after the Turn ends, and the withdraw takes at most
	// 10 s, with the tries of the Harness. 25 s is within the pod's default grace of 30 s.
	GuestStopDrain = 25 * time.Second
	// maxGuestTurns is the most tokens that are live at a time: a Sandbox has one Turn of a guest
	// harness for each Agent that works in it.
	maxGuestTurns = 64
	// maxGuestModels is the most model ids of one Turn.
	maxGuestModels = 16
	// maxGuestRequest bounds the body of a request to the model: Anthropic's own bound.
	maxGuestRequest = 32 << 20
	// maxRegistration bounds the body of a registration.
	maxRegistration = 64 << 10
	// maxModelID bounds one model id.
	maxModelID = 256
	// minToken and maxToken bound a token: the Harness's is 32 random bytes, base64url (43).
	minToken, maxToken = 32, 512
	// maxUsageLine bounds one line of a stream that the count reads. A longer line is passed on
	// and not read: a line of usage is short.
	maxUsageLine = 64 << 10
	// maxUsageJSON bounds the JSON answer that the count keeps whole. Of a longer one it keeps the
	// last usageTail bytes, where Anthropic writes `usage`.
	maxUsageJSON = 16 << 20
	usageTail    = 64 << 10
)

// The paths of the route.
const (
	guestMessages = "/v1/messages"
	guestCount    = "/v1/messages/count_tokens"
)

var guestTurnID = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

var tokenText = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// ModelUsage is the usage of one model in one Turn of a guest harness.
type ModelUsage struct {
	Input      int64 `json:"input"`
	Output     int64 `json:"output"`
	CacheRead  int64 `json:"cacheRead"`
	CacheWrite int64 `json:"cacheWrite"`
	Requests   int64 `json:"requests"`
}

// guestTurns are the live tokens, by id and by the hash of the token. A token is looked up by its
// SHA-256, never compared as text, so the time of a lookup tells nothing of a live token.
type guestTurns struct {
	mu     sync.Mutex
	byID   map[string]*guestTurn
	byHash map[[32]byte]*guestTurn
	// ending counts the DELETEs that took their tokens out of the maps and have not yet given
	// their answer: the Harness reads the usage from it.
	ending int
	// stopping says that `proxy` got SIGTERM: it registers no token (DrainGuestTurns).
	stopping bool
	// changed closes when a DELETE has given its answer, and is made again: DrainGuestTurns waits
	// on it.
	changed chan struct{}
}

// answered says that a DELETE gave its answer: its bytes, of a known length (writeAnswer), are
// flushed, so a Close after it does not cut them.
func (g *guestTurns) answered(w http.ResponseWriter) {
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	g.ending--
	if g.changed != nil {
		close(g.changed)
		g.changed = nil
	}
}

// DrainGuestTurns registers no token from now on, and waits until no token is live, or until ctx
// ends: it says whether none is live. A token whose DELETE has not yet given its answer is live.
// Kubernetes sends SIGTERM to each container of the pod at once, so a Turn of a guest harness may
// still run, and its Harness withdraws the token after that. While
// the token is live, `proxy` serves its model calls and the withdraw, so the Settlement of the Turn
// has the usage that `proxy` counted (ADR-0086). With no live token it returns at once.
func (s *Server) DrainGuestTurns(ctx context.Context) bool {
	g := &s.guest
	for {
		g.mu.Lock()
		g.stopping = true
		live := len(g.byID) + g.ending
		if live == 0 {
			g.mu.Unlock()
			return true
		}
		if g.changed == nil {
			g.changed = make(chan struct{})
		}
		changed := g.changed
		g.mu.Unlock()
		select {
		case <-changed:
		case <-ctx.Done():
			s.log.Line("action", "guest-drain-ended", "live", strconv.Itoa(live))
			return false
		}
	}
}

// guestTurn is one live token.
type guestTurn struct {
	id      string
	hash    [32]byte
	target  *target
	standIn string
	models  []string
	// ctx ends when the token is withdrawn: each request of the token ends with it.
	ctx    context.Context
	cancel context.CancelFunc

	mu        sync.Mutex
	withdrawn bool
	// active counts the requests of the token that are in the line or run. drained closes when
	// the token is withdrawn and active is 0.
	active  int
	drained chan struct{}
	running int
	waiting []*guestWaiter
	usage   map[string]*ModelUsage
	failed  GuestFailed
}

// GuestFailed is the `failed` of the answer to a withdraw: the calls of the Turn that failed
// upstream (ADR-0087).
type GuestFailed struct {
	Limit int64 `json:"limit"`
	Other int64 `json:"other"`
}

// How a call of a guest harness failed upstream: not at all, by a limit, or otherwise.
const (
	failedNone = iota
	failedLimit
	failedOther
)

// upstreamStatus marks the call as failed when the upstream's status says so: 429 or 529 is a
// limit, another status of 500 or more is another failure.
func (g *guestCall) upstreamStatus(status int) {
	switch {
	case status == http.StatusTooManyRequests || status == 529:
		g.failed = failedLimit
	case status >= 500:
		g.failed = failedOther
	}
}

type guestWaiter struct {
	ready   chan struct{}
	granted bool
}

var (
	errGuestWithdrawn = errors.New("the token is withdrawn")
	errGuestFull      = errors.New("the line of the token is full")
)

func (g *guestTurns) lookup(token string) *guestTurn {
	h := sha256.Sum256([]byte(token))
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.byHash[h]
}

// enter counts a request of the token; false when the token is withdrawn.
func (t *guestTurn) enter() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.withdrawn {
		return false
	}
	t.active++
	return true
}

func (t *guestTurn) leave() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.active--
	if t.withdrawn && t.active == 0 {
		close(t.drained)
	}
}

// acquire takes a place to run, in order. It gives errGuestWithdrawn when the token is withdrawn
// first, errGuestFull when GuestWaiting requests wait already, or ctx's error when the client went
// away first: then the request leaves the line.
func (t *guestTurn) acquire(ctx context.Context) error {
	t.mu.Lock()
	if t.withdrawn {
		t.mu.Unlock()
		return errGuestWithdrawn
	}
	if t.running < GuestRunning && len(t.waiting) == 0 {
		t.running++
		t.mu.Unlock()
		return nil
	}
	if len(t.waiting) >= GuestWaiting {
		t.mu.Unlock()
		return errGuestFull
	}
	wt := &guestWaiter{ready: make(chan struct{})}
	t.waiting = append(t.waiting, wt)
	t.mu.Unlock()
	var err error
	select {
	case <-wt.ready:
		return nil
	case <-t.ctx.Done():
		err = errGuestWithdrawn
	case <-ctx.Done():
		err = ctx.Err()
	}
	t.mu.Lock()
	if wt.granted {
		t.mu.Unlock()
		t.release()
		return err
	}
	t.waiting = slices.DeleteFunc(t.waiting, func(x *guestWaiter) bool { return x == wt })
	t.mu.Unlock()
	return err
}

// release gives the place to the first request that waits, or frees it.
func (t *guestTurn) release() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.waiting) > 0 {
		wt := t.waiting[0]
		t.waiting = t.waiting[1:]
		wt.granted = true
		close(wt.ready)
		return
	}
	t.running--
}

// add adds the change d to the usage of model, and counts one more answer when answer is true.
func (t *guestTurn) add(model string, d guestUsage, answer bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	m := t.usage[model]
	if m == nil {
		m = &ModelUsage{}
		t.usage[model] = m
	}
	// A sum stops at the largest int64: it never wraps.
	m.Input = saturatingAdd(m.Input, d.input)
	m.Output = saturatingAdd(m.Output, d.output)
	m.CacheRead = saturatingAdd(m.CacheRead, d.cacheRead)
	m.CacheWrite = saturatingAdd(m.CacheWrite, d.cacheWrite)
	if answer {
		m.Requests++
	}
}

// fail counts one call that failed upstream as how (failedLimit or failedOther); failedNone counts
// nothing.
func (t *guestTurn) fail(how int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	switch how {
	case failedLimit:
		t.failed.Limit = saturatingAdd(t.failed.Limit, 1)
	case failedOther:
		t.failed.Other = saturatingAdd(t.failed.Other, 1)
	}
}

// saturatingAdd is a + b, with the largest int64 in place of a sum that overflows. The counts are of
// 0 or more, so a sum does not go below the smallest int64.
func saturatingAdd(a, b int64) int64 {
	if b > 0 && a > math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
}

// guestRegistration is the body of a registration.
type guestRegistration struct {
	ID      string   `json:"id"`
	Token   string   `json:"token"`
	Target  string   `json:"target"`
	StandIn string   `json:"standIn"`
	Models  []string `json:"models"`
}

// serveGuestTurns is RouteGuestTurns on the Harness's listener.
func (s *Server) serveGuestTurns(w http.ResponseWriter, r *http.Request, raw string) {
	rest, sub := strings.CutPrefix(raw, RouteGuestTurns+"/")
	switch {
	case !sub && r.Method == http.MethodDelete:
		// With no guestModel no token is live, and the answer is the same: the Harness calls it at
		// each start, whether or not the Instance has a guest harness.
		s.withdrawAllGuestTurns(w)
	case !s.rules.guestModel:
		harnessError(w, http.StatusNotFound, "this proxy serves no model of a guest harness: its config has no guestModel")
	case !sub && r.Method == http.MethodPost:
		s.registerGuestTurn(w, r)
	case sub && r.Method == http.MethodDelete:
		s.withdrawGuestTurn(w, rest)
	case sub:
		w.Header().Set("Allow", "DELETE")
		harnessError(w, http.StatusMethodNotAllowed, "DELETE only")
	default:
		w.Header().Set("Allow", "POST, DELETE")
		harnessError(w, http.StatusMethodNotAllowed, "POST or DELETE only")
	}
}

func harnessError(w http.ResponseWriter, status int, text string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, "jr2 custodian: "+text+"\n")
}

func (s *Server) registerGuestTurn(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxRegistration+1))
	if err != nil || len(body) > maxRegistration {
		harnessError(w, http.StatusBadRequest, "the registration cannot be read, or is larger than 64 KiB")
		return
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	var reg guestRegistration
	if err := dec.Decode(&reg); err != nil || dec.More() {
		harnessError(w, http.StatusBadRequest, "the registration is not one JSON object of id, token, target, "+
			"standIn and models")
		return
	}
	if fault := reg.fault(); fault != "" {
		harnessError(w, http.StatusBadRequest, fault)
		return
	}
	t := s.rules.targets[reg.Target]
	if t == nil {
		harnessError(w, http.StatusNotFound, "no target has the id "+strconv.Quote(reg.Target))
		return
	}
	if fault := standInFault(t, reg.StandIn); fault != "" {
		harnessError(w, http.StatusBadRequest, fault)
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	turn := &guestTurn{id: reg.ID, hash: sha256.Sum256([]byte(reg.Token)), target: t, standIn: reg.StandIn,
		models: slices.Compact(slices.Clone(reg.Models)), ctx: ctx, cancel: cancel, drained: make(chan struct{}),
		usage: map[string]*ModelUsage{}}
	g := &s.guest
	g.mu.Lock()
	if g.stopping {
		g.mu.Unlock()
		cancel()
		harnessError(w, http.StatusServiceUnavailable, "proxy is stopping (SIGTERM): it registers no token")
		return
	}
	_, idTaken := g.byID[reg.ID]
	_, tokenTaken := g.byHash[turn.hash]
	full := len(g.byID) >= maxGuestTurns
	if !idTaken && !tokenTaken && !full {
		g.byID[reg.ID] = turn
		g.byHash[turn.hash] = turn
	}
	g.mu.Unlock()
	switch {
	case idTaken || tokenTaken:
		cancel()
		harnessError(w, http.StatusConflict, "the id or the token is registered already")
		return
	case full:
		cancel()
		harnessError(w, http.StatusTooManyRequests, strconv.Itoa(maxGuestTurns)+" tokens are live already")
		return
	}
	s.log.Line("action", "guest-turn", "turn", reg.ID, "upstream", t.id, "models", strconv.Itoa(len(turn.models)))
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_, _ = io.WriteString(w, "{}\n")
}

// fault says what is wrong with the shape of a registration, or "".
func (reg *guestRegistration) fault() string {
	switch {
	case !guestTurnID.MatchString(reg.ID):
		return "id is not 1 to 128 characters of A-Z, a-z, 0-9, ., _ and -"
	case len(reg.Token) < minToken || len(reg.Token) > maxToken || !tokenText.MatchString(reg.Token):
		return "token is not " + strconv.Itoa(minToken) + " to " + strconv.Itoa(maxToken) + " characters of base64url"
	case !strings.HasPrefix(reg.Target, "model-"):
		return "target is not the target of a model provider (model-<provider>)"
	case len(reg.Models) == 0 || len(reg.Models) > maxGuestModels:
		return "models is not 1 to " + strconv.Itoa(maxGuestModels) + " model ids"
	}
	for _, m := range reg.Models {
		if m == "" || len(m) > maxModelID || strings.ContainsFunc(m, func(c rune) bool { return c < 0x20 || c == 0x7f }) {
			return "a model id is empty, longer than " + strconv.Itoa(maxModelID) + " bytes, or holds a control byte"
		}
	}
	return ""
}

// standInFault says what is wrong with the Stand-in of a registration for the target t, or "": it
// must be the Stand-in of a secret of t, and a target with a secret needs one.
func standInFault(t *target, standIn string) string {
	if standIn == "" {
		if len(t.secrets) > 0 {
			return "the target " + t.id + " holds a key, and the registration has no standIn"
		}
		return ""
	}
	for _, sec := range t.secrets {
		if sec.standIn == standIn {
			return ""
		}
	}
	return "standIn is not the Stand-in of a secret of the target " + t.id
}

func (s *Server) withdrawGuestTurn(w http.ResponseWriter, id string) {
	g := &s.guest
	g.mu.Lock()
	t := g.byID[id]
	if t != nil {
		delete(g.byID, id)
		delete(g.byHash, t.hash)
		g.ending++
	}
	g.mu.Unlock()
	if t == nil {
		harnessError(w, http.StatusNotFound, "no token has the id "+strconv.Quote(id))
		return
	}
	defer g.answered(w)
	wait, stop := context.WithTimeout(context.Background(), GuestDrain)
	drained := t.withdraw(wait.Done())
	stop()
	t.mu.Lock()
	out := struct {
		ByModel map[string]ModelUsage `json:"byModel"`
		Failed  GuestFailed           `json:"failed"`
	}{ByModel: make(map[string]ModelUsage, len(t.usage)), Failed: t.failed}
	var requests int64
	for m, u := range t.usage {
		out.ByModel[m] = *u
		requests += u.Requests
	}
	t.mu.Unlock()
	s.log.Line("action", "guest-turn-end", "turn", id, "requests", strconv.FormatInt(requests, 10),
		"drained", strconv.FormatBool(drained))
	b, _ := json.Marshal(out)
	writeAnswer(w, append(b, '\n'))
}

// writeAnswer writes a JSON answer of a DELETE with its Content-Length. So the answer is whole on
// the wire when answered flushes it: a chunked answer ends after the handler returns, and a Close
// in that gap would cut it.
func writeAnswer(w http.ResponseWriter, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	_, _ = w.Write(body)
}

// withdrawAllGuestTurns withdraws each live token, as a DELETE of each id would: the Harness of a
// Custodian calls it when it starts, so that no token of a Turn that a restart cut stays live.
// It waits for the requests of the tokens to end, at most GuestDrain in all.
func (s *Server) withdrawAllGuestTurns(w http.ResponseWriter) {
	g := &s.guest
	g.mu.Lock()
	all := make([]*guestTurn, 0, len(g.byID))
	for id, t := range g.byID {
		all = append(all, t)
		delete(g.byID, id)
		delete(g.byHash, t.hash)
	}
	g.ending++
	g.mu.Unlock()
	defer g.answered(w)
	wait, stop := context.WithTimeout(context.Background(), GuestDrain)
	defer stop()
	for _, t := range all {
		t.cancelAll()
	}
	for _, t := range all {
		drained := t.withdraw(wait.Done())
		s.log.Line("action", "guest-turn-end", "turn", t.id, "reason", "all", "drained", strconv.FormatBool(drained))
	}
	writeAnswer(w, []byte("{}\n"))
}

// cancelAll marks the token withdrawn and cancels its requests, and does not wait.
func (t *guestTurn) cancelAll() {
	t.mu.Lock()
	if !t.withdrawn {
		t.withdrawn = true
		if t.active == 0 {
			close(t.drained)
		}
	}
	t.mu.Unlock()
	t.cancel()
}

// withdraw withdraws the token and waits for its requests to end, or until timeout closes: it says
// whether they ended.
func (t *guestTurn) withdraw(timeout <-chan struct{}) bool {
	t.cancelAll()
	select {
	case <-t.drained:
		return true
	case <-timeout:
		return false
	}
}

// guestRefuse answers a request of the Sandbox to GuestModelName with Anthropic's error JSON, and
// logs it. The text names no value.
func (s *Server) guestRefuse(w http.ResponseWriter, status int, kind, reason, text string) {
	s.log.Refuse("action", "refuse", "target", GuestModelName, "port", "443", "reason", reason,
		"status", strconv.Itoa(status))
	writeAnthropicError(w, status, kind, "jr2 custodian: "+text)
}

func writeAnthropicError(w http.ResponseWriter, status int, kind, text string) {
	body, _ := json.Marshal(map[string]any{"type": "error", "error": map[string]string{"type": kind, "message": text}})
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(append(body, '\n'))
}

// reasonBody is the reason of a refusal of a body that cannot be read.
const reasonBody = "body"

// The kinds of Anthropic's errors that the route answers.
const (
	errAuthentication = "authentication_error"
	errPermission     = "permission_error"
	errRateLimit      = "rate_limit_error"
	errInvalid        = "invalid_request_error"
)

// guestCall is what a call of the route counts.
type guestCall struct {
	turn  *guestTurn
	model string
	// messages says that the call is to `/v1/messages`, whose answers are counted.
	messages bool
	// client is the context of the Sandbox's request: it lives on when the token is withdrawn.
	client context.Context
	// endAnswer ends the client's answer at once: the pump calls it when the client does not read.
	endAnswer func()
	// cut says that the pump ended the client's answer.
	cut atomic.Bool
	// maxTokens is the request's `max_tokens`: the most output that the call can spend.
	maxTokens int64
	// unanswered says that the withdrawal of the token ended the call before an answer came.
	unanswered atomic.Bool
	// done closes when the pump of the answer has read the upstream to its end. It is set in the
	// handler's goroutine (ModifyResponse runs there), and nil when no answer came.
	done chan struct{}
	// The pump sets these before done closes. answerOK says that the answer is 2xx. withdrawnCut
	// says that the withdrawal of the token ended the read, and final that the answer's last usage
	// came first. output is the output that was counted. brokenAnswer says that the upstream's
	// answer ended before its end while the token was live.
	answerOK, withdrawnCut, final, brokenAnswer bool
	output                                      int64
	// failed is how the call failed upstream (failedNone, failedLimit, failedOther). It is set in
	// the handler's goroutine: by ModifyResponse, or by the ErrorHandler.
	failed int
}

// settle waits until the pump has read the upstream's answer to its end, so that the request keeps
// its place in the line, and the DELETE its drain, until the usage is counted. Then it counts a call
// that the withdrawal of the token cut before its last usage came: a stream gives its output only
// at its end, so the output that the model made before the cut is not in what came. That call is
// counted with the most output that it can have spent, its `max_tokens`.
func (g *guestCall) settle() {
	if g.done != nil {
		<-g.done
	}
	failed := g.failed
	if failed == failedNone && g.brokenAnswer {
		failed = failedOther
	}
	g.turn.fail(failed)
	if !g.messages {
		return
	}
	answered := g.done != nil
	cut := g.unanswered.Load()
	if answered {
		cut = g.answerOK && g.withdrawnCut && !g.final
	}
	if !cut {
		return
	}
	g.turn.add(g.model, guestUsage{output: max(g.maxTokens-g.output, 0)}, !answered)
}

// serveGuestModel serves one request of the Sandbox to GuestModelName, its TLS ended.
func (s *Server) serveGuestModel(w http.ResponseWriter, r *http.Request) {
	host := strings.ToLower(r.Host)
	if h, p, err := net.SplitHostPort(host); err == nil && p == "443" {
		host = h
	}
	if strings.TrimSuffix(host, ".") != GuestModelName {
		s.guestRefuse(w, http.StatusMisdirectedRequest, errInvalid, "host", "Host does not name "+GuestModelName)
		return
	}
	path, query, _ := strings.Cut(r.RequestURI, "?")
	if path != guestMessages && path != guestCount {
		s.guestRefuse(w, http.StatusForbidden, errPermission, "path",
			GuestModelName+" serves POST "+guestMessages+" and POST "+guestCount+" alone")
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		s.guestRefuse(w, http.StatusMethodNotAllowed, errInvalid, "method", path+" takes POST alone")
		return
	}
	if r.Header.Get("Upgrade") != "" {
		s.guestRefuse(w, http.StatusNotImplemented, errInvalid, "upgrade", GuestModelName+" takes no protocol upgrade")
		return
	}
	for k := range r.Header {
		if strings.Contains(k, "_") {
			s.guestRefuse(w, http.StatusBadRequest, errInvalid, "header", "a header name with _")
			return
		}
	}
	token, ok := guestToken(r.Header)
	var turn *guestTurn
	if ok {
		turn = s.guest.lookup(token)
	}
	if turn == nil || !turn.enter() {
		s.guestRefuse(w, http.StatusUnauthorized, errAuthentication, "token",
			"the token is not live: the token of a guest harness lives for one Turn")
		return
	}
	defer turn.leave()
	switch err := turn.acquire(r.Context()); {
	case errors.Is(err, errGuestWithdrawn):
		s.guestRefuse(w, http.StatusUnauthorized, errAuthentication, "token", "the token was withdrawn: its Turn ended")
		return
	case errors.Is(err, errGuestFull):
		w.Header().Set("Retry-After", "1")
		s.guestRefuse(w, http.StatusTooManyRequests, errRateLimit, "line",
			strconv.Itoa(GuestRunning)+" requests of this Turn run and "+strconv.Itoa(GuestWaiting)+" wait")
		return
	case err != nil:
		// The client went away while it waited: nobody reads an answer.
		s.log.Line("action", "guest", "target", GuestModelName, "method", r.Method, "status", "499", "turn", turn.id,
			"reason", "line")
		return
	}
	defer turn.release()
	defer cutWrites(w, r, turn.ctx)()
	// A read of the body ends at once when the token is withdrawn.
	rc := http.NewResponseController(w)
	stopRead := whileLive(turn.ctx, func() { _ = rc.SetReadDeadline(time.Now()) })
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxGuestRequest))
	if stopRead() {
		_ = rc.SetReadDeadline(time.Time{})
	}
	if turn.ctx.Err() != nil {
		// The token was withdrawn while the body came: the read was cut, or the request is late.
		s.guestRefuse(w, http.StatusUnauthorized, errAuthentication, "token", "the token was withdrawn: its Turn ended")
		return
	}
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			s.guestRefuse(w, http.StatusRequestEntityTooLarge, errInvalid, "size", "the request is larger than 32 MiB")
		}
		return
	}
	model, maxTokens, status, kind, reason, text := judgeGuestRequest(body, turn.models)
	if status == 0 && path == guestMessages && maxTokens == 0 {
		status, kind, reason, text = http.StatusBadRequest, errInvalid, reasonBody, "max_tokens is required"
	}
	if status != 0 {
		s.guestRefuse(w, status, kind, reason, text)
		return
	}
	// The call ends when the token is withdrawn, and not when the client goes away: the usage that
	// the upstream gives after that is counted too (countUsage).
	client := r.Context()
	ctx, cancel := context.WithCancel(context.WithoutCancel(client))
	defer cancel()
	stop := context.AfterFunc(turn.ctx, cancel)
	defer stop()
	gc := &guestCall{turn: turn, model: model, messages: path == guestMessages, client: client,
		endAnswer: endAnswer(w, r), maxTokens: maxTokens}
	// It runs before cancel: the call lives until the pump has read the answer to its end. It runs
	// before turn.leave, so the DELETE's drain waits for its count.
	defer gc.settle()
	r = r.WithContext(ctx)
	r.Body = io.NopCloser(bytes.NewReader(body))
	r.ContentLength = int64(len(body))
	r.TransferEncoding = nil
	// The token never goes upstream: the Stand-in takes its place, and the target's swap puts the
	// key on. Each other credential header is removed by the check.
	r.Header.Del("X-Api-Key")
	r.Header.Del("Authorization")
	if turn.standIn != "" {
		r.Header.Set("X-Api-Key", turn.standIn)
	}
	// The answer is read for its usage, so it must come as plain bytes: the pool asks for gzip
	// itself and gives the answer decoded.
	r.Header.Del("Accept-Encoding")
	t := turn.target
	c := &call{label: GuestModelName, scheme: t.scheme, host: t.host, port: t.port, path: t.base + path, query: query,
		exact: true, extra: []string{"turn", turn.id, "upstream", t.id, "model", model},
		guest: gc}
	g := gate{label: GuestModelName, port: "443", bound: t.secrets, open: len(t.secrets) == 0, path: c.path}
	if !s.check(w, r, g, c) {
		return
	}
	s.forward(w, r, c, "guest")
}

// guestCutGrace is the time that a request whose token was withdrawn has to write its last bytes,
// such as its 401. Then its writes fail.
const guestCutGrace = time.Second

// endAnswer gives the func that ends the answer of the request r at once. Over HTTP/2 the request's
// stream is reset; over HTTP/1.1 the connection is the request's alone, and it closes.
func endAnswer(w http.ResponseWriter, r *http.Request) func() {
	rc := http.NewResponseController(w)
	conn, _ := r.Context().Value(connKey{}).(net.Conn)
	return func() {
		if r.ProtoMajor != 1 || conn == nil {
			_ = rc.SetWriteDeadline(time.Now())
			return
		}
		_ = conn.Close()
	}
}

// whileLive runs f when ctx ends, until the func that it gives is called. That func waits for f if
// f runs, and says whether f ran.
func whileLive(ctx context.Context, f func()) func() bool {
	var mu sync.Mutex
	ended, ran := false, false
	stop := context.AfterFunc(ctx, func() {
		mu.Lock()
		defer mu.Unlock()
		if !ended {
			ran = true
			f()
		}
	})
	return func() bool {
		stop()
		mu.Lock()
		defer mu.Unlock()
		ended = true
		return ran
	}
}

// cutWrites makes the writes of the request r end guestCutGrace after the token is withdrawn
// (ctx ends). A client that stops reading a stream would otherwise hold its request, and the
// DELETE, until the idle timeout. Over HTTP/2 the request's stream gets a write deadline. Over
// HTTP/1.1 the connection is the request's alone, and it closes: a write deadline alone is not
// enough there, as the close of TLS that follows a failed write waits 5 s more. The func that it
// gives ends this, when the request ends: then the next request of the connection is not cut.
func cutWrites(w http.ResponseWriter, r *http.Request, ctx context.Context) func() {
	rc := http.NewResponseController(w)
	conn, _ := r.Context().Value(connKey{}).(net.Conn)
	var done sync.Mutex
	ended := false
	stop := whileLive(ctx, func() {
		if r.ProtoMajor != 1 || conn == nil {
			_ = rc.SetWriteDeadline(time.Now().Add(guestCutGrace))
			return
		}
		time.AfterFunc(guestCutGrace, func() {
			done.Lock()
			defer done.Unlock()
			if !ended {
				_ = conn.Close()
			}
		})
	})
	return func() {
		if stop() && r.ProtoMajor != 1 {
			_ = rc.SetWriteDeadline(time.Time{})
		}
		done.Lock()
		ended = true
		done.Unlock()
	}
}

// guestToken reads the token of a request: `x-api-key`, else `Authorization: Bearer <token>`.
func guestToken(h http.Header) (string, bool) {
	if vs := h.Values("X-Api-Key"); len(vs) > 0 {
		return vs[0], len(vs) == 1 && vs[0] != ""
	}
	vs := h.Values("Authorization")
	if len(vs) != 1 {
		return "", false
	}
	scheme, token, ok := strings.Cut(vs[0], " ")
	if !ok || !asciiEqualFold(scheme, "bearer") || token == "" {
		return "", false
	}
	return token, true
}

// judgeGuestRequest reads the body of a request to the model: its `model` must be one of models,
// its `max_tokens`, if it has one, an integer from 1 to GuestMaxTokens, and it may ask the model's servers to
// reach no network. It gives the model and the `max_tokens` (0: none), or the refusal.
func judgeGuestRequest(body []byte, models []string) (
	model string, maxTokens int64, status int, kind, reason, text string,
) {
	fields, err := jsonObject(body)
	if err != nil {
		return "", 0, http.StatusBadRequest, errInvalid, reasonBody, "the body is not one JSON object with no key twice"
	}
	admitted := "this Turn admits " + strings.Join(models, ", ")
	raw, ok := fields["model"]
	if !ok || json.Unmarshal(raw, &model) != nil || !slices.Contains(models, model) {
		what := "the model of the request is not a model of this Turn"
		if model != "" {
			what = "the model " + strconv.Quote(model) + " is not a model of this Turn"
		}
		return "", 0, http.StatusForbidden, errPermission, "model", what + ": " + admitted
	}
	// The count of a call that the withdrawal of its token cuts uses it (guestCall.settle), so it
	// must be a value that `proxy` reads as the upstream does.
	if raw, ok := fields["max_tokens"]; ok {
		if json.Unmarshal(raw, &maxTokens) != nil || maxTokens < 1 || maxTokens > GuestMaxTokens {
			return "", 0, http.StatusBadRequest, errInvalid, reasonBody,
				"max_tokens is not an integer from 1 to " + strconv.Itoa(GuestMaxTokens)
		}
	}
	if _, ok := fields["mcp_servers"]; ok {
		return "", 0, http.StatusForbidden, errPermission, "mcp-servers",
			"mcp_servers is refused: the model's servers would reach the network past the Egress list"
	}
	if raw, ok := fields["tools"]; ok {
		var tools []json.RawMessage
		if json.Unmarshal(raw, &tools) != nil {
			return "", 0, http.StatusBadRequest, errInvalid, reasonBody, "tools is not a list"
		}
		for _, tool := range tools {
			tf, err := jsonObject(tool)
			if err != nil {
				return "", 0, http.StatusBadRequest, errInvalid, reasonBody, "a tool is not a JSON object with no key twice"
			}
			var typ string
			if t, ok := tf["type"]; ok && json.Unmarshal(t, &typ) == nil {
				if why := refusedServerTool(typ); why != "" {
					return "", 0, http.StatusForbidden, errPermission, "server-tool",
						"the server tool " + strconv.Quote(typ) + " is refused: " + why
				}
			}
		}
	}
	return model, maxTokens, 0, "", "", ""
}

// refusedServers are the prefixes of the tool types that `proxy` refuses, each with its reason
// (ADR-0059). A prefix has no trailing `_`, so a type of a new version, or of no version, is
// refused too. Each is a server tool: the model's servers run it, not the guest harness. A server
// tool that reaches the network takes Workspace code that holds the token past the Fence. Code
// execution runs on the model provider's servers, outside the Sandbox and the Fence, and the
// provider bills its container time, which the token count does not show. jr2 refuses these types
// and not all types that it does not know: a new client tool of a guest harness must not stop each
// Turn.
var refusedServers = []struct{ prefix, why string }{
	{"web_search", "it reaches the web past the Egress list"},
	{"web_fetch", "it reaches the web past the Egress list"},
	{"mcp_toolset", "it reaches MCP servers past the Egress list"},
	{"code_execution", "it runs code on the model provider's servers, outside the Sandbox and the Egress list, " +
		"and its container time is not in the token count"},
}

// refusedServerTool is the reason that `proxy` refuses a tool of type typ, or "" when it does not.
func refusedServerTool(typ string) string {
	for _, r := range refusedServers {
		if strings.HasPrefix(typ, r.prefix) {
			return r.why
		}
	}
	return ""
}

// jsonObject reads one JSON object, its keys as written: a key that is there twice is an error, so
// that `proxy` and the upstream cannot read two different values of one key.
func jsonObject(b []byte) (map[string]json.RawMessage, error) {
	dec := json.NewDecoder(bytes.NewReader(b))
	tok, err := dec.Token()
	if err != nil || tok != json.Delim('{') {
		return nil, errors.New("not an object")
	}
	out := map[string]json.RawMessage{}
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return nil, err
		}
		key, ok := tok.(string)
		if !ok {
			return nil, errors.New("not a key")
		}
		if _, dup := out[key]; dup {
			return nil, errors.New("a key twice")
		}
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return nil, err
		}
		out[key] = v
	}
	if _, err := dec.Token(); err != nil {
		return nil, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("more than one value")
	}
	return out, nil
}

// guestUsage is the usage of one answer.
type guestUsage struct {
	input, output, cacheRead, cacheWrite int64
}

// wireUsage is Anthropic's `usage`; a field that is not there is nil.
type wireUsage struct {
	Input      *int64 `json:"input_tokens"`
	Output     *int64 `json:"output_tokens"`
	CacheRead  *int64 `json:"cache_read_input_tokens"`
	CacheWrite *int64 `json:"cache_creation_input_tokens"`
}

// apply sets each field that w has: the counts of a later event are totals, so the last wins.
func (u *guestUsage) apply(w *wireUsage) {
	if w == nil {
		return
	}
	set := func(dst *int64, src *int64) {
		if src != nil && *src >= 0 {
			*dst = *src
		}
	}
	set(&u.input, w.Input)
	set(&u.output, w.Output)
	set(&u.cacheRead, w.CacheRead)
	set(&u.cacheWrite, w.CacheWrite)
}

// guestAnswerBuffer is the most bytes of an answer that wait for its client. A client that keeps up
// never fills it; when it is full, the client's answer ends.
const guestAnswerBuffer = 1 << 20

// errAnswerCut ends the client's copy of an answer whose client did not read it.
var errAnswerCut = errors.New("the client did not read its answer")

// countUsage counts an answer of `/v1/messages`, and its usage as soon as `proxy` reads it. A
// goroutine reads the answer at the upstream's pace and gives the bytes to the client through an
// answerPump, so the count does not depend on the client: a client that stops reading, or that goes
// away, cannot keep the usage unread. A stream's usage is counted as each event comes; a JSON
// answer's when it ends, as its usage is at its end.
func countUsage(res *http.Response, g *guestCall) {
	g.turn.add(g.model, guestUsage{}, true)
	var u usageReader
	mt, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	switch mt {
	case "text/event-stream":
		u = &sseUsage{}
	case "application/json":
		u = &jsonUsage{}
	}
	p := &answerPump{done: make(chan struct{})}
	p.cond.L = &p.mu
	g.done = p.done
	g.answerOK = res.StatusCode/100 == 2
	go p.run(res.Body, u, g)
	res.Body = p
}

// usageReader reads the usage of an answer from its bytes.
type usageReader interface {
	write(b []byte)
	// now is the usage that was read so far, and end the usage when the answer ended.
	now() guestUsage
	end() guestUsage
	// final says that the answer's last usage came: a stream's `message_delta`, a JSON answer's
	// `usage`.
	final() bool
}

// answerPump is the body of an answer that the client reads: a buffer that a goroutine fills from
// the upstream at the upstream's pace.
type answerPump struct {
	done chan struct{}

	mu   sync.Mutex
	cond sync.Cond
	buf  []byte
	// err is how the upstream's answer ended (io.EOF when it ended whole).
	err error
	// cut says that the buffer was full: the client gets no more.
	cut bool
	// closed says that the client's copy ended.
	closed bool
}

// run reads the upstream's answer to its end, reads its usage and adds each change to the Turn,
// and puts the bytes in the buffer while the client reads them.
func (p *answerPump) run(up io.ReadCloser, u usageReader, g *guestCall) {
	defer close(p.done)
	defer func() { _ = up.Close() }()
	var counted guestUsage
	count := func(now guestUsage) {
		if now == counted {
			return
		}
		d := guestUsage{input: now.input - counted.input, output: now.output - counted.output,
			cacheRead: now.cacheRead - counted.cacheRead, cacheWrite: now.cacheWrite - counted.cacheWrite}
		counted = now
		g.turn.add(g.model, d, false)
	}
	chunk := make([]byte, 32<<10)
	for {
		n, err := up.Read(chunk)
		if n > 0 {
			if u != nil {
				u.write(chunk[:n])
				count(u.now())
			}
			p.mu.Lock()
			cutNow := false
			switch {
			case p.cut || p.closed:
			case len(p.buf)+n > guestAnswerBuffer:
				p.cut, cutNow, p.buf = true, true, nil
			default:
				p.buf = append(p.buf, chunk[:n]...)
			}
			p.cond.Broadcast()
			p.mu.Unlock()
			if cutNow {
				g.cut.Store(true)
				g.endAnswer()
			}
		}
		if err != nil {
			if u != nil {
				count(u.end())
				g.final = u.final()
			}
			g.output = counted.output
			g.withdrawnCut = !errors.Is(err, io.EOF) && g.turn.ctx.Err() != nil
			g.brokenAnswer = !errors.Is(err, io.EOF) && g.turn.ctx.Err() == nil
			p.mu.Lock()
			p.err = err
			p.cond.Broadcast()
			p.mu.Unlock()
			return
		}
	}
}

// Read gives the client the bytes in the buffer, and waits for more while there are none.
func (p *answerPump) Read(b []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for len(p.buf) == 0 && p.err == nil && !p.cut && !p.closed {
		p.cond.Wait()
	}
	switch {
	case p.cut || p.closed:
		return 0, errAnswerCut
	case len(p.buf) > 0:
		n := copy(b, p.buf)
		p.buf = p.buf[n:]
		if len(p.buf) == 0 {
			p.buf = nil
		}
		return n, nil
	default:
		return 0, p.err
	}
}

// Close ends the client's copy. The goroutine reads on to the upstream's end.
func (p *answerPump) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed, p.buf = true, nil
	p.cond.Broadcast()
	return nil
}

// sseUsage reads the usage of a stream of server-sent events, in any split of its bytes. It keeps
// one line at most maxUsageLine long; a longer line is not read. Only `data` lines count: the type
// of each event is in its JSON.
type sseUsage struct {
	line     []byte
	lineOver bool
	afterCR  bool
	data     []byte
	dataOver bool
	hasData  bool
	u        guestUsage
	delta    bool
}

func (p *sseUsage) write(b []byte) {
	for len(b) > 0 {
		if p.afterCR {
			p.afterCR = false
			if b[0] == '\n' {
				b = b[1:]
				continue
			}
		}
		i := bytes.IndexAny(b, "\r\n")
		if i < 0 {
			p.take(b)
			return
		}
		p.take(b[:i])
		p.afterCR = b[i] == '\r'
		b = b[i+1:]
		p.endLine()
	}
}

func (p *sseUsage) take(b []byte) {
	if p.lineOver {
		return
	}
	if len(p.line)+len(b) > maxUsageLine {
		p.lineOver = true
		p.line = p.line[:0]
		return
	}
	p.line = append(p.line, b...)
}

func (p *sseUsage) endLine() {
	line, over := p.line, p.lineOver
	p.line, p.lineOver = p.line[:0], false
	if over {
		return
	}
	if len(line) == 0 {
		p.dispatch()
		return
	}
	v, ok := bytes.CutPrefix(line, []byte("data:"))
	if !ok {
		return
	}
	v = bytes.TrimPrefix(v, []byte(" "))
	if p.dataOver {
		return
	}
	if len(p.data)+len(v)+1 > maxUsageLine {
		p.dataOver = true
		return
	}
	if p.hasData {
		p.data = append(p.data, '\n')
	}
	p.data = append(p.data, v...)
	p.hasData = true
}

// dispatch reads the event that a blank line ended.
func (p *sseUsage) dispatch() {
	data, over := p.data, p.dataOver
	p.data, p.dataOver, p.hasData = p.data[:0], false, false
	if over || len(data) == 0 {
		return
	}
	if !bytes.Contains(data, []byte(`"message_start"`)) && !bytes.Contains(data, []byte(`"message_delta"`)) {
		return
	}
	var ev struct {
		Type    string `json:"type"`
		Message struct {
			Usage *wireUsage `json:"usage"`
		} `json:"message"`
		Usage *wireUsage `json:"usage"`
	}
	if json.Unmarshal(data, &ev) != nil {
		return
	}
	switch ev.Type {
	case "message_start":
		p.u.apply(ev.Message.Usage)
	case "message_delta":
		p.u.apply(ev.Usage)
		p.delta = p.delta || ev.Usage != nil && ev.Usage.Output != nil
	}
}

func (p *sseUsage) now() guestUsage { return p.u }

func (p *sseUsage) final() bool { return p.delta }

// end gives the usage. An event whose data lines ended but whose blank line did not come (the
// stream was cut) is read too.
func (p *sseUsage) end() guestUsage {
	p.dispatch()
	return p.u
}

// jsonUsage reads the `usage` of a JSON answer. It keeps the answer whole up to maxUsageJSON;
// past that, the last usageTail bytes, where Anthropic writes `usage`.
type jsonUsage struct {
	buf  []byte
	over bool
	// read says that end read a `usage` with its output.
	read bool
}

func (j *jsonUsage) write(b []byte) {
	j.buf = append(j.buf, b...)
	if !j.over && len(j.buf) > maxUsageJSON {
		j.over = true
	}
	if j.over && len(j.buf) > 2*usageTail {
		// A new slice: the old one's memory goes.
		j.buf = append(make([]byte, 0, 2*usageTail), j.buf[len(j.buf)-usageTail:]...)
	}
}

// now is zero: the usage of a JSON answer is at its end.
func (j *jsonUsage) now() guestUsage { return guestUsage{} }

func (j *jsonUsage) final() bool { return j.read }

func (j *jsonUsage) end() guestUsage {
	var u guestUsage
	if !j.over {
		var ans struct {
			Usage *wireUsage `json:"usage"`
		}
		if json.Unmarshal(j.buf, &ans) == nil {
			u.apply(ans.Usage)
			j.read = ans.Usage != nil && ans.Usage.Output != nil
		}
		return u
	}
	i := bytes.LastIndex(j.buf, []byte(`"usage"`))
	if i < 0 {
		return u
	}
	rest := bytes.TrimLeft(j.buf[i+len(`"usage"`):], " \t\r\n")
	rest, ok := bytes.CutPrefix(rest, []byte(":"))
	if !ok {
		return u
	}
	var w wireUsage
	if json.NewDecoder(bytes.NewReader(rest)).Decode(&w) == nil {
		u.apply(&w)
		j.read = w.Output != nil
	}
	return u
}
