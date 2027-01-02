// Package wire holds the Effector's wire types (ADR-0068), written by hand. The TypeScript side
// (`@jr2/orchestrator`, effector-wire.ts) writes the same shapes with zod, and the golden fixtures
// in packages/custodian/testdata/wire keep the two equal: Go decodes each request fixture and encodes each
// response fixture; TypeScript encodes the requests and decodes the responses. There is no code
// generator. A decode refuses an unknown field.
package wire

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"regexp"
	"slices"
	"strings"
)

// The kinds an Effector runs. The Instance Effector runs `http` with no Worktree file, a
// `dispatch` to another Orchestrator (ADR-0071) and an `mcp` request to a remote MCP server
// (ADR-0079); the Effector of a Sandbox's Custodian runs `push`, `command` and an `http` whose body
// is a Worktree file (ADR-0067, one kind, whose body decides the placement).
const (
	KindHTTP     = "http"
	KindPush     = "push"
	KindCommand  = "command"
	KindDispatch = "dispatch"
	KindMcp      = "mcp"
)

// Outcomes of an http Effect. Every outcome is output (ADR-0067).
const (
	OutcomeResponse    = "response"
	OutcomeUnreachable = "unreachable"
	OutcomeRefused     = "refused"
	OutcomeUnknown     = "unknown"
	// A push's outcomes besides `unknown`.
	OutcomePushed   = "pushed"
	OutcomeRejected = "rejected"
	OutcomeDiverged = "diverged"
	// A command's outcomes besides `unknown`.
	OutcomeExited  = "exited"
	OutcomeTimeout = "timeout"
	OutcomeKilled  = "killed"
	// OutcomeNotStarted is a command whose program did not run, with the reason: the Effector's word,
	// apart from what a program wrote. The Orchestrator gives it to the Machine as `exited` 127.
	OutcomeNotStarted = "not-started"
	// A dispatch's outcomes besides `refused` (with the door's status and report), `unreachable`
	// and `unknown` (ADR-0071): the run was accepted, or — with `wait` — it ended or the wait did.
	OutcomeStarted = "started"
	OutcomeSettled = "settled"
	// OutcomeAbsent answers a key-only ask when no run has the key: nothing was started. The TS
	// driver makes it the invoke's error, the slot's schema refusal; a Machine never reads it.
	OutcomeAbsent = "absent"
	// An mcp Effect's outcomes besides `refused`, `unreachable` and `unknown` (ADR-0079): the
	// server answered, or it asked for input, which jr2 does not give.
	OutcomeReturned      = "returned"
	OutcomeInputRequired = "input-required"
)

// ErrStopped is the cause that a command's run is cancelled with when the Orchestrator
// sends `DELETE /effects/<id>`: the state that invoked it exited, or the run was cancelled
// (ADR-0067). The command's process group gets SIGTERM, then SIGKILL past a grace.
var ErrStopped = errors.New("the Effect was stopped: the state that invoked it exited")

// StoppedBeforeStart is the reason of a command stopped before its program started
// (ADR-0067): it settles `unknown`, and it did not run.
const StoppedBeforeStart = "its state exited before the command started; it did not run"

// A pushed squash's `squashed`: the one commit it published is signed, or not.
const (
	SquashedSigned   = "signed"
	SquashedUnsigned = "unsigned"
)

// States of one Effect as a replica answers for it.
const (
	StateRunning = "running"
	StateSettled = "settled"
	StateUnknown = "unknown"
	// StateDropped answers `DELETE /effects/<id>/outcome`: the outcome of an http or an mcp Effect is gone (ADR-0090).
	StateDropped = "dropped"
)

// Methods an http Effect may send.
var methods = map[string]bool{
	"GET": true, "HEAD": true, "POST": true, "PUT": true, "PATCH": true, "DELETE": true, "OPTIONS": true,
}

// Headers the Effector sets itself, which a definition may not.
var framing = map[string]bool{
	"host": true, "content-length": true, "transfer-encoding": true, "connection": true,
	"upgrade": true, "te": true, "trailer": true, "keep-alive": true,
}

// TextPart is one part of a Text: literal text, or the value of a secret the Effector holds.
// Exactly one field is set.
type TextPart struct {
	Text   *string `json:"text,omitempty"`
	Secret *string `json:"secret,omitempty"`
}

// Text is a string the Effector builds: the `text` template of the definition, where a secret is
// a part and never a value on the wire.
type Text []TextPart

// SecretRef names one secret.
type SecretRef struct {
	Secret string `json:"secret"`
}

// Basic is `basic(user, password)`.
type Basic struct {
	User     Text `json:"user"`
	Password Text `json:"password"`
}

// Auth is the Authorization header the Effector builds. Exactly one field is set.
type Auth struct {
	Bearer *SecretRef `json:"bearer,omitempty"`
	Basic  *Basic     `json:"basic,omitempty"`
	Text   Text       `json:"text,omitempty"`
}

// Body is the request body: JSON, text, or a Worktree file. At most one field is set; absent, no
// body.
type Body struct {
	JSON json.RawMessage `json:"json,omitempty"`
	Text *string         `json:"text,omitempty"`
	File *FileRef        `json:"file,omitempty"`
}

// FileRef is a file of a Worktree: the Worktree, relative to the work root (`/work`), and the
// file, relative to the Worktree. Both are opened beneath, with no symlink (package beneath).
//
// SHA256 is the sha256 that the author expects, or nil (null on the wire) when the definition names
// none. The field is always there: a start without it is malformed, so an expected value that is lost
// is never "no check". A value that is not 64 lowercase hex characters is no malformed start: an
// Agent's param can give it, so it is output, `refused` with nothing sent (ADR-0067).
type FileRef struct {
	Worktree    string  `json:"worktree"`
	Path        string  `json:"path"`
	ContentType string  `json:"contentType,omitempty"`
	SHA256      *string `json:"sha256"`
}

// UnmarshalJSON reads a FileRef strictly, and refuses one with no sha256.
func (f *FileRef) UnmarshalJSON(raw []byte) error {
	type plain FileRef
	if err := strict(raw, (*plain)(f)); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return err
	}
	if _, ok := fields["sha256"]; !ok {
		return errors.New("body.file has no sha256: it is null when the definition names none")
	}
	return nil
}

// RepoRef is where one Repo Slot's repositories are in the Sandbox (ADR-0004, ADR-0051): the
// Agent's common git dir and its Worktree, relative to the work root.
type RepoRef struct {
	GitDir   string `json:"gitDir"`
	Worktree string `json:"worktree"`
}

// Pair is one push's published commit and the Agent's commit it was made from: what a ledger push
// row that published holds, and the `pair` fallback reads. Squashed is that push's own `squashed`:
// what its published commit is, which a later push that maps the same commit names.
type Pair struct {
	Published string `json:"published"`
	Source    string `json:"source"`
	Squashed  string `json:"squashed,omitempty"`
}

// PushSpec is a push's part of a start: the branch of the cut's settled row to the Repo Slot's
// Binding (ADR-0075).
type PushSpec struct {
	Repo   RepoRef `json:"repo"`
	URL    string  `json:"url"`
	Branch string  `json:"branch"`
	// Credential names the `git.credentials` entry whose push credential this spends, by its
	// match; absent, the Effector takes the entry of its config the url falls under — the longest
	// match, as ADR-0051's fence. The config holds the files; the url must fall under the entry.
	Credential string  `json:"credential,omitempty"`
	Pin        string  `json:"pin,omitempty"`
	Sign       bool    `json:"sign,omitempty"`
	Squash     *string `json:"squash,omitempty"`
	Force      bool    `json:"force,omitempty"`
	// Fresh says that the remote must not hold the branch: its cut had `expect: "new"`, and no push of
	// the run published the branch yet (ADR-0075). The cut checked it in the Agents' domain, which can
	// write the cut's answer; the push checks it again with a lease on no branch.
	Fresh bool `json:"fresh,omitempty"`
	// Base is the Binding's base, where the Binding names one (ADR-0051): the push fetches it from
	// the Instance's Repo cache, or from the remote, and reads the LFS server from `.lfsconfig` at
	// that commit. Absent, the cache's HEAD.
	Base string `json:"base,omitempty"`
	// Pairs is every pair the ledger holds for the Workspace's Repo Slot (ADR-0067), oldest push
	// first: each push row that published. Omitted when there is none; never empty.
	Pairs []Pair `json:"pairs,omitempty"`
}

// EnvRef is one variable of a command's `secrets`: a secret's value, or its file's path.
type EnvRef struct {
	Secret string `json:"secret"`
	Path   bool   `json:"path,omitempty"`
}

// DispatchedBy is which run starts a run (ADR-0071): the caller's run and slot, its ledger row id
// (`effect`, the door's idempotency key), the dispatched run's depth in the chain — one below its
// caller, stated by the caller, so at least 1 — and the caller's Instance as opaque text, set on
// the wire since the caller is foreign by construction. The Effector sends it as the
// `jr2-dispatched-by` header and reads none of it.
type DispatchedBy struct {
	Run      string `json:"run"`
	Slot     string `json:"slot"`
	Effect   string `json:"effect"`
	Depth    int    `json:"depth"`
	Instance string `json:"instance"`
}

// McpCall is an mcp start's `tools/call`: the tool, and its arguments, a JSON object.
type McpCall struct {
	Tool      string          `json:"tool"`
	Arguments json.RawMessage `json:"arguments"`
}

// McpRead is an mcp start's `resources/read`.
type McpRead struct {
	URI string `json:"uri"`
}

// McpPrompt is an mcp start's `prompts/get`: the prompt, and its arguments, each a string.
type McpPrompt struct {
	Name      string            `json:"name"`
	Arguments map[string]string `json:"arguments"`
}

// McpSpec is an mcp start's part (ADR-0079): the server by its name — the Effector reads its url
// and the name of its secret from effector.json — and exactly one request.
type McpSpec struct {
	Server string     `json:"server"`
	Call   *McpCall   `json:"call,omitempty"`
	Read   *McpRead   `json:"read,omitempty"`
	Prompt *McpPrompt `json:"prompt,omitempty"`
}

// StartRequest is the body of `POST /effects/<id>`. A `dispatch` (ADR-0071) is flat, as the TS
// shape is: it shares `url` (the target's origin) and `auth` (the bearer) with http, and adds
// `workflow`, `input` (the run's body, whole), `dispatchedBy` and `wait`. `keyOnly` in place of
// `input` makes it a key-only ask: the slot's schema refused the body, so no body is sent.
type StartRequest struct {
	Kind   string   `json:"kind"`
	Method string   `json:"method,omitempty"`
	URL    Text     `json:"url,omitempty"`
	Path   []string `json:"path,omitempty"`
	// Query is an http start's query parameters, each key and value as it is, not encoded.
	Query        map[string]string `json:"query,omitempty"`
	Headers      map[string]Text   `json:"headers,omitempty"`
	Auth         *Auth             `json:"auth,omitempty"`
	Body         *Body             `json:"body,omitempty"`
	Push         *PushSpec         `json:"push,omitempty"`
	Command      *CommandPodSpec   `json:"command,omitempty"`
	Mcp          *McpSpec          `json:"mcp,omitempty"`
	Workflow     string            `json:"workflow,omitempty"`
	Input        json.RawMessage   `json:"input,omitempty"`
	KeyOnly      bool              `json:"keyOnly,omitempty"`
	DispatchedBy *DispatchedBy     `json:"dispatchedBy,omitempty"`
	// OnBehalfOf is the first Caller of the calling run's chain (ADR-0071, ADR-0078). A dispatch
	// sends it as the `jr2-on-behalf-of` header; the door records it and does not check it.
	OnBehalfOf string `json:"onBehalfOf,omitempty"`
	// Title is the run's title (ADR-0009), as the value of the `jr2-title` header: the Orchestrator
	// percent-encodes it, and a dispatch sends it as it is.
	Title string `json:"title,omitempty"`
	// Wait is a pointer so that `false`, which the TS shape requires, survives a round trip.
	Wait *bool `json:"wait,omitempty"`
	// TimeoutMs bounds the Effect. An mcp start may leave it out (0): the server's timeout in
	// effector.json applies (ADR-0079).
	TimeoutMs int64 `json:"timeoutMs,omitempty"`
	// MaxBody bounds the body of the answer. The Orchestrator always sends it: the place of the
	// Effect sets its default (ADR-0067). At most MaxHTTPBody for an http start.
	MaxBody int `json:"maxBody,omitempty"`
}

// Replica names the pod that holds an Effect, and where to poll it.
type Replica struct {
	Name    string `json:"name"`
	Address string `json:"address"`
}

// EffectState is every answer of `POST` and `GET /effects/<id>`.
type EffectState struct {
	Effect  string  `json:"effect"`
	Replica Replica `json:"replica"`
	State   string  `json:"state"`
	// Pinned is the commit a push or a command with a clone runs against, read when it started
	// (the Agent's branch tip, or the pin): the Orchestrator writes it to the ledger's intent row.
	Pinned string `json:"pinned,omitempty"`
	// Run is the run a dispatch started, once the door answered and while its wait runs: the
	// Orchestrator writes it to the ledger's intent row (ADR-0071).
	Run    string  `json:"run,omitempty"`
	Output *Output `json:"output,omitempty"`
}

// Refusal is the body of an answer that started nothing: a malformed request (400), or a replica
// that is stopping (503).
type Refusal struct {
	Error   string   `json:"error"`
	Replica *Replica `json:"replica,omitempty"`
}

// Response is the `response` outcome: the status, the headers, and the body when it is text.
type Response struct {
	Status      int               `json:"status"`
	Headers     map[string]string `json:"headers"`
	ContentType string            `json:"contentType"`
	Size        int64             `json:"size"`
	Body        *string           `json:"body,omitempty"`
	Truncated   bool              `json:"truncated,omitempty"`
	// SHA256 is the sha256 of the bytes of a file body, as the Effector held and sent them (ADR-0067).
	SHA256 string `json:"sha256,omitempty"`
}

// PushResult is a push's outcome beside its name: `pushed` (published, source, and what the remote
// held before), `rejected` (the stage, git's words in detail), `diverged` (the published commit
// and the Agent's tip that could not be paired).
type PushResult struct {
	Published string `json:"published,omitempty"`
	Source    string `json:"source,omitempty"`
	Previous  string `json:"previous,omitempty"`
	// Via says how the new commits were found after a signed push: ancestry, pair, or cherry.
	Via string `json:"via,omitempty"`
	// Unchanged: the remote already held the published commit; nothing was sent.
	Unchanged bool `json:"unchanged,omitempty"`
	// NewCommits is how many commits the published commit adds to what jr2 found held — the remote's
	// branch and the Repo cache's refs (ADR-0067). 0: jr2 found the published commit already held,
	// so it counted no new commit. Always
	// sent on `pushed`, 0 included; an older Effector sends none, and the Orchestrator takes that.
	NewCommits int `json:"newCommits"`
	// Squashed says the published commit is one squashed commit, and whether it is signed
	// (SquashedSigned, SquashedUnsigned); "" for signed copies of the Agent's commits, or its own.
	Squashed string `json:"squashed,omitempty"`
	// Bundle is the published commits that are not the Agent's own, base64, for the sync step
	// (ADR-0067): commit objects only.
	Bundle string `json:"bundle,omitempty"`
	Stage  string `json:"stage,omitempty"`
	Detail string `json:"detail,omitempty"`
}

// McpResult is an mcp Effect's `returned` (ADR-0079): `isError` for a call alone, the text, the
// structured value when there is one, and whether the Effector cut either.
type McpResult struct {
	IsError    *bool           `json:"isError,omitempty"`
	Text       string          `json:"text"`
	Structured json.RawMessage `json:"structured,omitempty"`
	Truncated  bool            `json:"truncated,omitempty"`
}

// Output is an Effect's outcome. Every outcome is output (ADR-0067). `response` carries a
// Response; a push's outcomes a PushResult; a command's a
// CommandPodOutput, whose Outcome, OK and Reason the encoder sets; a dispatch's (ADR-0071)
// Run, Status and Result (the callee Machine's output, raw JSON), or a refusal's HTTPStatus and
// Report; every other outcome a reason. A dispatch `refused` is told from an http one by its
// Report: non-nil, it is the door's.
type Output struct {
	Outcome  string
	Response *Response
	Reason   string
	Push     *PushResult
	Command  *CommandPodOutput
	// Run is the run a dispatch started; Status its status as the door served it (`settled`).
	Run    string
	Status string
	// Result is the callee Machine's output: absent when the door served none.
	Result     json.RawMessage
	HTTPStatus int
	Report     []string
	// Mcp is an mcp Effect's `returned` (ADR-0079).
	Mcp *McpResult
}

type responseJSON struct {
	Outcome string `json:"outcome"`
	Response
}

type returnedJSON struct {
	Outcome string `json:"outcome"`
	McpResult
}

type reasonJSON struct {
	Outcome string `json:"outcome"`
	Reason  string `json:"reason"`
}

type pushedJSON struct {
	Outcome   string `json:"outcome"`
	Published string `json:"published"`
	Source    string `json:"source"`
	Previous  string `json:"previous,omitempty"`
	Via       string `json:"via,omitempty"`
	Unchanged bool   `json:"unchanged,omitempty"`
	// NewCommits is always sent on `pushed`, 0 included: 0 is the answer that matters.
	NewCommits int    `json:"newCommits"`
	Squashed   string `json:"squashed,omitempty"`
	Bundle     string `json:"bundle,omitempty"`
}

type rejectedJSON struct {
	Outcome string `json:"outcome"`
	Stage   string `json:"stage"`
	Reason  string `json:"reason"`
	Detail  string `json:"detail,omitempty"`
}

type divergedJSON struct {
	Outcome   string `json:"outcome"`
	Reason    string `json:"reason"`
	Published string `json:"published"`
	Source    string `json:"source"`
}

type startedJSON struct {
	Outcome string `json:"outcome"`
	Run     string `json:"run"`
}

type absentJSON struct {
	Outcome string `json:"outcome"`
}

type settledJSON struct {
	Outcome string          `json:"outcome"`
	Run     string          `json:"run"`
	Status  string          `json:"status"`
	Output  json.RawMessage `json:"output,omitempty"`
}

// reportJSON is a dispatch `refused`: the door's status and its report (ADR-0071).
type reportJSON struct {
	Outcome string   `json:"outcome"`
	Status  int      `json:"status"`
	Report  []string `json:"report"`
}

// MarshalJSON writes one flat object per outcome.
func (o Output) MarshalJSON() ([]byte, error) {
	p := o.Push
	if p == nil {
		p = &PushResult{}
	}
	switch o.Outcome {
	case OutcomeResponse:
		if o.Response == nil {
			return nil, errors.New("wire: a response outcome without its response")
		}
		return Encode(responseJSON{Outcome: o.Outcome, Response: *o.Response})
	case OutcomePushed:
		return Encode(pushedJSON{Outcome: o.Outcome, Published: p.Published, Source: p.Source,
			Previous: p.Previous, Via: p.Via, Unchanged: p.Unchanged, NewCommits: p.NewCommits, Squashed: p.Squashed,
			Bundle: p.Bundle})
	case OutcomeRejected:
		return Encode(rejectedJSON{Outcome: o.Outcome, Stage: p.Stage, Reason: o.Reason, Detail: p.Detail})
	case OutcomeDiverged:
		return Encode(divergedJSON{Outcome: o.Outcome, Reason: o.Reason, Published: p.Published,
			Source: p.Source})
	case OutcomeExited, OutcomeTimeout, OutcomeKilled, OutcomeNotStarted:
		return o.marshalCommand()
	case OutcomeStarted:
		return Encode(startedJSON{Outcome: o.Outcome, Run: o.Run})
	case OutcomeSettled:
		return Encode(settledJSON{Outcome: o.Outcome, Run: o.Run, Status: o.Status, Output: o.Result})
	case OutcomeAbsent:
		return Encode(absentJSON{Outcome: o.Outcome})
	case OutcomeReturned:
		if o.Mcp == nil {
			return nil, errors.New("wire: a returned outcome without its result")
		}
		return Encode(returnedJSON{Outcome: o.Outcome, McpResult: *o.Mcp})
	case OutcomeRefused:
		if o.Report != nil {
			return Encode(reportJSON{Outcome: o.Outcome, Status: o.HTTPStatus, Report: o.Report})
		}
	}
	return Encode(reasonJSON{Outcome: o.Outcome, Reason: o.Reason})
}

// UnmarshalJSON reads one flat object, strictly.
func (o *Output) UnmarshalJSON(raw []byte) error {
	var head struct {
		Outcome string `json:"outcome"`
	}
	if err := json.Unmarshal(raw, &head); err != nil {
		return err
	}
	switch head.Outcome {
	case OutcomeResponse:
		return o.unmarshalResponse(raw)
	case OutcomeStarted, OutcomeSettled, OutcomeAbsent:
		return o.unmarshalDispatch(head.Outcome, raw)
	case OutcomeRefused:
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil {
			return err
		}
		if _, ok := fields["report"]; ok {
			return o.unmarshalDispatch(head.Outcome, raw)
		}
		var r reasonJSON
		if err := strict(raw, &r); err != nil {
			return err
		}
		*o = Output{Outcome: r.Outcome, Reason: r.Reason}
	case OutcomeReturned:
		var r returnedJSON
		if err := strict(raw, &r); err != nil {
			return err
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil {
			return err
		}
		if _, ok := fields["text"]; !ok {
			return errors.New("wire: a returned outcome with no text")
		}
		*o = Output{Outcome: OutcomeReturned, Mcp: &r.McpResult}
	case OutcomeUnreachable, OutcomeUnknown, OutcomeInputRequired:
		var r reasonJSON
		if err := strict(raw, &r); err != nil {
			return err
		}
		*o = Output{Outcome: r.Outcome, Reason: r.Reason}
	case OutcomePushed:
		var r pushedJSON
		if err := strict(raw, &r); err != nil {
			return err
		}
		*o = Output{Outcome: r.Outcome, Push: &PushResult{Published: r.Published, Source: r.Source,
			Previous: r.Previous, Via: r.Via, Unchanged: r.Unchanged, NewCommits: r.NewCommits, Squashed: r.Squashed,
			Bundle: r.Bundle}}
	case OutcomeRejected:
		var r rejectedJSON
		if err := strict(raw, &r); err != nil {
			return err
		}
		*o = Output{Outcome: r.Outcome, Reason: r.Reason, Push: &PushResult{Stage: r.Stage, Detail: r.Detail}}
	case OutcomeDiverged:
		var r divergedJSON
		if err := strict(raw, &r); err != nil {
			return err
		}
		*o = Output{Outcome: r.Outcome, Reason: r.Reason, Push: &PushResult{Published: r.Published, Source: r.Source}}
	case OutcomeExited, OutcomeTimeout, OutcomeKilled, OutcomeNotStarted:
		var r CommandPodOutput
		if err := strict(raw, &r); err != nil {
			return err
		}
		if err := r.Validate(); err != nil {
			return err
		}
		*o = Output{Outcome: r.Outcome, Reason: r.Reason, Command: &r}
	default:
		return fmt.Errorf("wire: unknown outcome %q", head.Outcome)
	}
	return nil
}

// unmarshalResponse reads an http Effect's `response`.
func (o *Output) unmarshalResponse(raw []byte) error {
	var r responseJSON
	if err := strict(raw, &r); err != nil {
		return err
	}
	if r.SHA256 != "" && !IsSHA256(r.SHA256) {
		return errors.New("wire: a response outcome whose sha256 is not 64 lowercase hex characters")
	}
	*o = Output{Outcome: OutcomeResponse, Response: &r.Response}
	return nil
}

// unmarshalDispatch reads a dispatch's own outcomes (ADR-0071): `started`, `settled`, `absent`,
// and the door's `refused`. Each field effector-wire.ts's DispatchOutputShape requires is required here
// too: Go would read an absent one as its zero value, and the TS side would call that answer
// malformed.
func (o *Output) unmarshalDispatch(outcome string, raw []byte) error {
	switch outcome {
	case OutcomeStarted:
		var r startedJSON
		if err := strict(raw, &r); err != nil {
			return err
		}
		if err := present(raw, outcome, "run"); err != nil {
			return err
		}
		*o = Output{Outcome: r.Outcome, Run: r.Run}
	case OutcomeSettled:
		var r settledJSON
		if err := strict(raw, &r); err != nil {
			return err
		}
		if err := present(raw, outcome, "run", "status"); err != nil {
			return err
		}
		*o = Output{Outcome: r.Outcome, Run: r.Run, Status: r.Status, Result: r.Output}
	case OutcomeAbsent:
		var r absentJSON
		if err := strict(raw, &r); err != nil {
			return err
		}
		*o = Output{Outcome: r.Outcome}
	default:
		var r reportJSON
		if err := strict(raw, &r); err != nil {
			return err
		}
		if r.Report == nil {
			return errors.New("wire: a dispatch refused outcome with no report")
		}
		if err := present(raw, outcome, "status"); err != nil {
			return err
		}
		*o = Output{Outcome: r.Outcome, HTTPStatus: r.Status, Report: r.Report}
	}
	return nil
}

// present refuses an outcome object that lacks one of keys, or holds null for it.
func present(raw []byte, outcome string, keys ...string) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return err
	}
	for _, k := range keys {
		if v, ok := fields[k]; !ok || string(bytes.TrimSpace(v)) == "null" {
			return fmt.Errorf("wire: a dispatch %s outcome with no %s", outcome, k)
		}
	}
	return nil
}

// Decode reads one JSON value into v, refusing an unknown field and trailing data.
func Decode(r io.Reader, v any) error {
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if dec.More() {
		return errors.New("wire: trailing data after the JSON value")
	}
	if _, err := dec.Token(); err != io.EOF {
		return errors.New("wire: trailing data after the JSON value")
	}
	return nil
}

func strict(raw []byte, v any) error { return Decode(bytes.NewReader(raw), v) }

// Encode writes v as JSON without HTML escaping, so a string is the bytes the scrubber matched.
func Encode(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

var (
	effectID   = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)
	secretName = regexp.MustCompile(`^[A-Za-z0-9._-]{1,253}$`)
	headerName = regexp.MustCompile("^[a-z0-9!#$%&'*+.^_`|~-]+$")
)

// ValidEffectID says whether id may name an Effect.
func ValidEffectID(id string) bool { return effectID.MatchString(id) && id != "." && id != ".." }

// ValidSecretName says whether name may name a secret (a file under the secrets mount).
func ValidSecretName(name string) bool {
	return secretName.MatchString(name) && !strings.HasPrefix(name, ".")
}

// Validate checks what a decode cannot: the kind, the method, the one-of fields, the names.
// What the Agent can cause (a path segment, a host the url names) is not checked here: that is
// output, never a refused request (ADR-0068).
func (r *StartRequest) Validate() error {
	if r.Kind == KindMcp {
		return r.validateMcp()
	}
	if r.Mcp != nil {
		return fmt.Errorf("a %s start carries an mcp part", r.Kind)
	}
	if r.TimeoutMs <= 0 {
		return errors.New("timeoutMs is not positive")
	}
	switch r.Kind {
	case KindHTTP:
		if r.Push != nil || r.Command != nil || r.dispatchSet() {
			return fmt.Errorf("a %s start carries a push, a command or a dispatch's fields", r.Kind)
		}
		return r.validateHTTP()
	case KindPush:
		if r.Push == nil || r.Command != nil || r.httpSet() || r.dispatchSet() {
			return errors.New("a push start carries exactly its push part")
		}
		return r.Push.validate()
	case KindCommand:
		if r.Command == nil || r.Push != nil || r.httpSet() || r.dispatchSet() {
			return errors.New("a command start carries exactly its command part")
		}
		return r.Command.validate()
	case KindDispatch:
		return r.validateDispatch()
	}
	return fmt.Errorf("kind %q is not one an Effector runs", r.Kind)
}

func (r *StartRequest) httpSet() bool {
	return r.Method != "" || r.URL != nil || r.Path != nil || r.Query != nil || r.Headers != nil ||
		r.Auth != nil || r.Body != nil || r.MaxBody != 0
}

func (r *StartRequest) dispatchSet() bool {
	return r.Workflow != "" || r.Input != nil || r.KeyOnly || r.DispatchedBy != nil || r.Wait != nil ||
		r.OnBehalfOf != "" || r.Title != ""
}

// onBehalfOf is a claim a header can carry: printable ASCII, at most what the door takes.
// effector-wire.ts's DispatchStartShape holds the same rule.
var onBehalfOf = regexp.MustCompile(`^[\x20-\x7e]{1,256}$`)

// title is a percent-encoded title: ASCII with no space. RE2 repeats at most 1000 times, so the
// bound is in two parts. effector-wire.ts's DispatchStartShape holds the same rule.
var title = regexp.MustCompile(`^[\x21-\x7e]{1,1000}[\x21-\x7e]{0,440}$`)

var (
	// WorkflowName is a Workflow's name as `jr2 run` names it (ADR-0071): a Machine's filename stem,
	// or `<wrapper>/<name>` for a named Chart. effector-wire.ts's WORKFLOW_NAME is the same rule.
	WorkflowName = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*(/[a-z0-9][a-z0-9-]*)?$`)
	// origin is a dispatch target: a scheme and a host (a DNS name or IPv4 address, or a bracketed
	// IPv6 address), a port when it is not the scheme's, and no path, query, fragment, userinfo or
	// other character no origin has. effector-wire.ts's ORIGIN is the same rule.
	origin = regexp.MustCompile(`^https?://(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:[0-9]{1,5})?$`)
)

// validateDispatch checks a dispatch start (ADR-0071): only url and auth of http's fields, the
// url one text part that is an origin, the bearer named, a Workflow name, the input an object (or
// keyOnly and no input),
// and who dispatches it — a foreign caller, so its Instance is named.
func (r *StartRequest) validateDispatch() error {
	if r.Push != nil || r.Command != nil || r.Method != "" || r.Path != nil || r.Query != nil ||
		r.Headers != nil || r.Body != nil || r.MaxBody != 0 {
		return errors.New("a dispatch start carries http's url and auth alone, and no push or command")
	}
	if !WorkflowName.MatchString(r.Workflow) {
		return fmt.Errorf("workflow %q is not a Workflow name: a Machine's file stem, or <wrapper>/<name>", r.Workflow)
	}
	if err := r.validateDispatchTarget(); err != nil {
		return err
	}
	if r.KeyOnly {
		if r.Input != nil {
			return errors.New("a dispatch's keyOnly ask carries no input")
		}
	} else if trimmed := bytes.TrimSpace(r.Input); len(trimmed) == 0 || trimmed[0] != '{' {
		return errors.New("a dispatch's input is a JSON object, the run's body, or keyOnly is set")
	}
	// Each field the door's header shape requires non-empty (http.ts): one empty here would be the
	// door's 400, which the author would read as a defect of the input, not of the wire. The effect
	// is a ledger row id, the door's idempotency key.
	if b := r.DispatchedBy; b == nil || b.Run == "" || b.Slot == "" || !ValidEffectID(b.Effect) ||
		b.Instance == "" || b.Depth < 1 {
		return errors.New("a dispatch's dispatchedBy names the caller's run, slot, effect, depth and instance")
	}
	if r.Wait == nil {
		return errors.New("a dispatch's wait is unset")
	}
	if r.OnBehalfOf != "" && !onBehalfOf.MatchString(r.OnBehalfOf) {
		return errors.New("a dispatch's onBehalfOf is printable ASCII, at most 256 characters")
	}
	if r.Title != "" && !title.MatchString(r.Title) {
		return errors.New("a dispatch's title is percent-encoded, at most 1440 characters")
	}
	return nil
}

// validateDispatchTarget checks where a dispatch goes and with what: the url one text part that is
// an origin, and the auth a bearer, the target's token.
func (r *StartRequest) validateDispatchTarget() error {
	if len(r.URL) != 1 || r.URL[0].Text == nil || r.URL[0].Secret != nil || !origin.MatchString(*r.URL[0].Text) {
		return errors.New("a dispatch url is one text part, an origin: http(s)://host[:port]")
	}
	if r.Auth == nil || r.Auth.Bearer == nil || r.Auth.Basic != nil || r.Auth.Text != nil {
		return errors.New("a dispatch's auth is a bearer, the target's token")
	}
	return r.Auth.validate()
}

// McpServerName is an MCP server's name (ADR-0079), as the `mcp` block of jr2.config.ts keys it.
// effector-wire.ts's MCP_SERVER is the same rule.
var McpServerName = regexp.MustCompile(`^[a-z][a-z0-9-]*$`)

// validateMcp checks an mcp start (ADR-0079): its mcp part alone, beside a timeout (0: the
// server's) and maxBody; a server name; exactly one request, whose arguments are an object.
func (r *StartRequest) validateMcp() error {
	if r.Push != nil || r.Command != nil || r.dispatchSet() || r.Method != "" || r.URL != nil || r.Path != nil ||
		r.Query != nil || r.Headers != nil || r.Auth != nil || r.Body != nil {
		return errors.New("an mcp start carries its mcp part, a timeout and maxBody alone")
	}
	if r.TimeoutMs < 0 {
		return errors.New("timeoutMs is negative")
	}
	if r.MaxBody <= 0 || r.MaxBody > MaxHTTPBody {
		return fmt.Errorf("maxBody is not 1 to %d bytes", MaxHTTPBody)
	}
	m := r.Mcp
	if m == nil {
		return errors.New("an mcp start carries no mcp part")
	}
	if !McpServerName.MatchString(m.Server) {
		return fmt.Errorf("mcp.server %q is not a server name", m.Server)
	}
	set := 0
	if m.Call != nil {
		set++
		if m.Call.Tool == "" {
			return errors.New("mcp.call.tool is empty")
		}
		if trimmed := bytes.TrimSpace(m.Call.Arguments); len(trimmed) == 0 || trimmed[0] != '{' {
			return errors.New("mcp.call.arguments is not a JSON object")
		}
	}
	if m.Read != nil {
		set++
		if m.Read.URI == "" {
			return errors.New("mcp.read.uri is empty")
		}
	}
	if m.Prompt != nil {
		set++
		if m.Prompt.Name == "" {
			return errors.New("mcp.prompt.name is empty")
		}
		if m.Prompt.Arguments == nil {
			return errors.New("mcp.prompt.arguments is not an object")
		}
	}
	if set != 1 {
		return errors.New("an mcp start carries exactly one of call, read, prompt")
	}
	return nil
}

var gitRef = regexp.MustCompile(`^[A-Za-z0-9._/-]+$`)

// ValidBranch says whether name is a branch jr2 pushes or reads as data.
func ValidBranch(name string) bool {
	return gitRef.MatchString(name) && !strings.Contains(name, "..") && !strings.HasPrefix(name, "/") &&
		!strings.HasPrefix(name, "-") && !strings.HasSuffix(name, "/") && !strings.HasSuffix(name, ".lock")
}

// fullSha is a full commit id: sha-1 (40 hex) or sha-256 (64 hex), so that a SHA-256 Repo pins and
// pairs with its own ids (ADR-0080).
var fullSha = regexp.MustCompile(`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`)

// relative says whether p is a path relative to a root, with no `..` component.
func relative(p string) bool {
	return p != "" && !strings.HasPrefix(p, "/") && !slices.Contains(strings.Split(p, "/"), "..") &&
		!strings.ContainsRune(p, 0)
}

func (r *RepoRef) validate() error {
	for _, p := range []string{r.GitDir, r.Worktree} {
		if !relative(p) {
			return fmt.Errorf("repo path %q is not relative to the work root", p)
		}
	}
	return nil
}

func (p *PushSpec) validate() error {
	if err := p.Repo.validate(); err != nil {
		return err
	}
	if p.URL == "" || strings.HasPrefix(p.URL, "-") {
		return errors.New("push.url is empty or begins with -")
	}
	if !ValidBranch(p.Branch) {
		return fmt.Errorf("push.branch %q is not a branch name", p.Branch)
	}
	if p.Pin != "" && !fullSha.MatchString(p.Pin) {
		return fmt.Errorf("push.pin %q is not a full commit id", p.Pin)
	}
	if p.Squash != nil && strings.TrimSpace(*p.Squash) == "" {
		return errors.New("push.squash is an empty message")
	}
	if len(p.Base) > 255 || strings.HasPrefix(p.Base, "-") || strings.ContainsAny(p.Base, "\x00\r\n") {
		return fmt.Errorf("push.base %q is not a base name: at most 255 bytes, no leading -, no NUL or newline", p.Base)
	}
	if p.Pairs != nil && len(p.Pairs) == 0 {
		return errors.New("push.pairs is empty: with no pair, it is omitted")
	}
	for i, pair := range p.Pairs {
		if !fullSha.MatchString(pair.Published) || !fullSha.MatchString(pair.Source) {
			return fmt.Errorf("push.pairs[%d] is not two full commit ids", i)
		}
		if pair.Squashed != "" && pair.Squashed != SquashedSigned && pair.Squashed != SquashedUnsigned {
			return fmt.Errorf("push.pairs[%d].squashed %q is not %q or %q", i, pair.Squashed, SquashedSigned,
				SquashedUnsigned)
		}
	}
	return nil
}

var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// MaxCommandTail is the most characters that a command keeps of each of its two streams. The Effector holds the
// bytes of the tail in memory while the command runs (4 bytes for each character at most), and the
// output is the Command pod's, so the bound is the wire's, not the author's alone (ADR-0067). A tail
// of 0 keeps none: the author's choice for a command whose argv runs a file of the commit, whose
// output can hold a secret in a form that no scrubber knows (ADR-0068); the output then holds how the
// command ended alone.
const MaxCommandTail = 64 << 10

// commandValue is what a Command object's value may hold: what a guest agent's hello may give
// (package guest), and long enough that no pod guesses it.
var commandValue = regexp.MustCompile(`^[A-Za-z0-9._~+/=-]{16,200}$`)

// MaxHTTPBody is the most bytes of an answer that an http or an mcp start may ask for: 16 MiB (ADR-0067).
// effector-wire.ts's MAX_HTTP_BODY_BYTES is the same number.
const MaxHTTPBody = 16 << 20

var sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)

// IsSHA256 says whether s is a sha256 as jr2 writes one: 64 lowercase hex characters.
func IsSHA256(s string) bool { return sha256Hex.MatchString(s) }

func (r *StartRequest) validateHTTP() error {
	if !methods[r.Method] {
		return fmt.Errorf("method %q is not one an http Effect may send", r.Method)
	}
	if len(r.URL) == 0 {
		return errors.New("url is empty")
	}
	if err := r.URL.validate("url"); err != nil {
		return err
	}
	for name, value := range r.Headers {
		if !headerName.MatchString(name) {
			return fmt.Errorf("header %q is not a lowercase header name", name)
		}
		if framing[name] || strings.HasPrefix(name, "proxy-") {
			return fmt.Errorf("header %q frames or routes the request; the Effector sets it", name)
		}
		if err := value.validate("headers." + name); err != nil {
			return err
		}
	}
	if r.Auth != nil {
		if err := r.Auth.validate(); err != nil {
			return err
		}
	}
	if r.Body != nil {
		set := 0
		for _, b := range []bool{r.Body.JSON != nil, r.Body.Text != nil, r.Body.File != nil} {
			if b {
				set++
			}
		}
		if set > 1 {
			return errors.New("body sets more than one of json, text, file")
		}
		if f := r.Body.File; f != nil && !relative(f.Worktree) {
			return fmt.Errorf("body.file.worktree %q is not relative to the work root", f.Worktree)
		}
	}
	if r.MaxBody <= 0 || r.MaxBody > MaxHTTPBody {
		return fmt.Errorf("maxBody is not 1 to %d bytes", MaxHTTPBody)
	}
	return nil
}

func (a *Auth) validate() error {
	set := 0
	if a.Bearer != nil {
		set++
		if !ValidSecretName(a.Bearer.Secret) {
			return fmt.Errorf("auth.bearer names %q, which is no secret name", a.Bearer.Secret)
		}
	}
	if a.Basic != nil {
		set++
		if err := a.Basic.User.validate("auth.basic.user"); err != nil {
			return err
		}
		if err := a.Basic.Password.validate("auth.basic.password"); err != nil {
			return err
		}
	}
	if a.Text != nil {
		set++
		if err := a.Text.validate("auth.text"); err != nil {
			return err
		}
	}
	if set != 1 {
		return errors.New("auth sets not exactly one of bearer, basic, text")
	}
	return nil
}

func (t Text) validate(at string) error {
	for i, part := range t {
		if (part.Text == nil) == (part.Secret == nil) {
			return fmt.Errorf("%s[%d] is not exactly one of text, secret", at, i)
		}
		if part.Secret != nil && !ValidSecretName(*part.Secret) {
			return fmt.Errorf("%s[%d] names %q, which is no secret name", at, i, *part.Secret)
		}
	}
	return nil
}

// Secrets lists every secret the request names, in order, once each: of a command, those of its
// `secrets` and those in a `text` of its `files`. A push names its
// credential's files through the Effector's config, not here.
func (r *StartRequest) Secrets() []string {
	var names []string
	seen := map[string]bool{}
	if r.Command != nil {
		for _, name := range slices.Sorted(maps.Keys(r.Command.Secrets)) {
			if s := r.Command.Secrets[name].Secret; !seen[s] {
				seen[s] = true
				names = append(names, s)
			}
		}
	}
	add := func(t Text) {
		for _, part := range t {
			if part.Secret != nil && !seen[*part.Secret] {
				seen[*part.Secret] = true
				names = append(names, *part.Secret)
			}
		}
	}
	if r.Command != nil {
		for _, file := range r.Command.Files {
			if file.Text != nil {
				add(*file.Text)
			}
		}
	}
	add(r.URL)
	for _, name := range slices.Sorted(maps.Keys(r.Headers)) {
		add(r.Headers[name])
	}
	if r.Auth != nil {
		if r.Auth.Bearer != nil {
			add(Text{{Secret: &r.Auth.Bearer.Secret}})
		}
		if r.Auth.Basic != nil {
			add(r.Auth.Basic.User)
			add(r.Auth.Basic.Password)
		}
		add(r.Auth.Text)
	}
	return names
}

// The HMAC algorithms of a `mac` check (ADR-0068): the ones a Hook kind's `mac` verifier can name.
const (
	MacSHA256 = "sha256"
	MacSHA1   = "sha1"
	MacSHA512 = "sha512"
)

// MacPath is the route of a `mac` check on the Instance Effector.
const MacPath = "/mac"

// MacRequest is a `mac` check (ADR-0068, ADR-0078): the Hook's door sends the bytes that the
// service signed and the signature, and names the secret and the algorithm. The Effector computes
// the HMAC of the bytes with that secret and compares it with the signature. Both byte fields are
// base64 on the wire (padded, the standard alphabet), as encoding/json writes a []byte.
type MacRequest struct {
	Secret    string `json:"secret"`
	Alg       string `json:"alg"`
	Bytes     []byte `json:"bytes"`
	Signature []byte `json:"signature"`
}

// MacAnswer is the answer to a `mac` check: whether the HMAC is the signature, and nothing more.
// It carries no HMAC and no form of the secret.
type MacAnswer struct {
	Match bool `json:"match"`
}

// Validate checks what a decode cannot: the secret's name and the algorithm. A signature of the
// wrong length is not a refused request: it is "no match".
func (r *MacRequest) Validate() error {
	if !ValidSecretName(r.Secret) {
		return fmt.Errorf("secret %q is not a secret name", r.Secret)
	}
	switch r.Alg {
	case MacSHA256, MacSHA1, MacSHA512:
		return nil
	}
	return fmt.Errorf("alg %q is not sha256, sha1 or sha512", r.Alg)
}
