package wire

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// The routes of a pinned Script (ADR-0068, ADR-0090): its programs and its file calls run in one Command
// pod with no secret, which the Effector of the Workspace drives. The Instance Effector serves none of
// them. They are apart from `/effects/<id>`: the function of the Script runs in a script pod, so the
// Script itself is no Effect of the Effector.
//
//	POST   /scripts/<id>             ScriptOpen: take the Command pod and check out the commit. 202, or 200
//	                                 when the Effector holds the id already.
//	GET    /scripts/<id>             ScriptState: a long poll, which holds up to 25 s while it is `opening`.
//	DELETE /scripts/<id>             The Script ended: kill each program, and forget each call.
//	POST   /scripts/<id>/calls/<n>   A call: a program or a file call. 202, or 200 when <n> is held already:
//	                                 a second POST starts nothing. A call waits while the Script is `opening`.
//	GET    /scripts/<id>/calls/<n>   ScriptCallState: a long poll, as above.
//	DELETE /scripts/<id>/calls/<n>   The Orchestrator read the answer, or it does not want it: forget the
//	                                 call. A program that still runs is killed first.
//	GET    /scripts/<id>/calls/<n>/stream   What a program writes, while it runs (stream.go).
//
// Each DELETE leaves a mark: a POST that comes after it starts nothing, and its answer is `unknown`. A call that is
// deleted holds none of the Effector's memory, so the Orchestrator deletes each one that it read. <n> is the
// number of the request on the wire of the function's pod.
//
// <id> names ONE run of the Script, and it opens one time: a POST of an id that ended gives `ended`, also with the
// value of another Command object, because a DELETE that came first knows no value. So the first run has the id of the
// Effect, and each further run of an `idempotent` Script (ADR-0090) has the id of the Effect, a dot and the number of
// the run: `<effect>.2`, with a Command object of its own.
//
// A POST of a call gets 429 above the bounds of one Script, and nothing starts and no number is taken, so the same
// POST can come again: MaxScriptPrograms programs that did not end, and MaxScriptInFlight bytes in flight. A
// program counts for two times its maxOutput and a read for its maxOutput, with the bytes of the request, until they
// end; then a call counts for the bytes of its answer, until it is deleted. A call that is alone is never above.
// The Effector reads the body of a POST that can start nothing (an id or a number as above) and holds none of it, so
// its answer does not tell whether the body was malformed.
//
// An id or a number that the Effector does not hold gets 404 with `unknown`. A stopping Effector takes no new Script
// (503), and it takes each call of the Scripts that it holds.
//
// The body of a POST of a call, and the answer of a GET of one, are a HEAD and BYTES: 4 bytes, the length of
// the head as an unsigned big-endian number; then the head, which is JSON; then raw bytes to the end. Each
// other body is JSON alone. So no byte of a program is base64, and the Effector parses none of them. The
// bytes of a program's request are its stdin, those of a write are the content; those of a program's answer
// are its stdout and then its stderr, and those of a read's answer are the content.
//
// The TypeScript side writes the same shapes with zod (effector-wire.ts). The golden fixtures are
// `script.*.json` in packages/custodian/testdata/wire: each one is a JSON body or a head.

const (
	// ScriptsPath is the path of these routes on the Effector of a Sandbox's Custodian.
	ScriptsPath = "/scripts/"

	// MaxScriptHead is the most bytes of a head.
	MaxScriptHead = 1 << 20
	// MaxScriptOutput is the most bytes that one call can keep of each of `stdout` and `stderr`, and the
	// most bytes of a file that a call reads or writes, and of a stdin (ADR-0090: 16 MiB).
	MaxScriptOutput = 16 << 20
	// MaxScriptCallBody is the most bytes of the body of a POST of a call. It is above maxRequestBody of
	// the server, 4 MiB, which stays the bound of each other route.
	MaxScriptCallBody = 4 + MaxScriptHead + MaxScriptOutput
	// MaxScriptAnswer is the most bytes of the answer of a GET of a call: a head, a stdout and a stderr.
	MaxScriptAnswer = 4 + MaxScriptHead + 2*MaxScriptOutput
	// MaxScriptInFlight is the most bytes that the calls of one Script hold in the Effector together (ADR-0090). Only
	// a call that is alone can hold more: a program with a stdin and two streams of 16 MiB holds 48 MiB, and its
	// buffers can be a quarter larger. So 8 pinned Scripts, the most of one Effector, hold about 480 MiB of the 1 GiB
	// of its container at the most, and their streams 80 MiB more (stream.go): 1 MiB for each of 64 programs that
	// run, and 16 MiB for those that ended. The Orchestrator keeps the same bound, so the bodies that are still on
	// the wire are few.
	MaxScriptInFlight = 32 << 20
	// MaxScriptPrograms is how many programs of one Script run at one time (ADR-0090).
	MaxScriptPrograms = 8
	// MaxScriptCall is the largest number of a call: the most requests of one Script.
	MaxScriptCall = 10_000
	// MaxScriptPath is the most bytes of a path.
	MaxScriptPath = 4096
)

// The kinds of a call.
const (
	CallProgram = "program"
	CallRead    = "read"
	CallWrite   = "write"
	CallExists  = "exists"
	// CallFailed is an answer alone: a file call that the guest agent could not do.
	CallFailed = "failed"

	// NotStarted is the outcome of a program that did not start: it is not found, or its folder is not there.
	// The reason is the Effector's word, so it is apart from what a program wrote.
	NotStarted = "not-started"
)

// The states of a Script are these and StateUnknown. Those of a call are StateRunning, StateSettled and
// StateUnknown.
const (
	ScriptOpening = "opening"
	ScriptReady   = "ready"
	ScriptEnded   = "ended"
)

// ScriptOpen is the body of `POST /scripts/<id>`: the Repo and the commit as a `command` start names them,
// and the random value of the Command object, by which the Effector knows the pod.
type ScriptOpen struct {
	Repo RepoRef `json:"repo"`
	URL  string  `json:"url"`
	Pin  string  `json:"pin"`
	// Value is the random value of the Command object (ADR-0068). It is never a secret's value.
	Value string `json:"value"`
	// TimeoutMs bounds the wait for the pod and the checkout.
	TimeoutMs int `json:"timeoutMs"`
}

// ScriptState is the answer of each route of a Script itself. `ended` and `unknown` have a reason: the pod
// did not start, the commit is not there, the connection to the pod ended, or the Effector does not hold it.
type ScriptState struct {
	Script string `json:"script"`
	State  string `json:"state"`
	Reason string `json:"reason,omitempty"`
}

// ScriptCall is the head of a call. Call names which one it is, and only its own fields are set.
type ScriptCall struct {
	Call string `json:"call"`
	// Argv, Env, Cwd, Stdin, TimeoutMs and MaxOutput are a program's. Cwd is absent for the clone. Stdin
	// says that the bytes are the stdin; false, the program has none and there are no bytes.
	Argv      []string          `json:"argv,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	Stdin     bool              `json:"stdin,omitempty"`
	TimeoutMs int               `json:"timeoutMs,omitempty"`
	// MaxOutput bounds each of `stdout` and `stderr` of a program, and the file of a read.
	MaxOutput int `json:"maxOutput,omitempty"`
	// Path is a file call's: relative to the clone, or absolute. With its links resolved it is in the clone, in the
	// TMPDIR of the programs or in /tmp, and so is Cwd. For another path a file call is `failed` with EACCES, and a
	// program is `not-started`.
	Path string `json:"path,omitempty"`
}

// ScriptAnswer is the head of the answer to a call. Call names which one it is.
type ScriptAnswer struct {
	Call string `json:"call"`
	// Outcome, Code, Signal, Stdout, Stderr and Cut are a program's. Stdout and Stderr are the count of the
	// bytes of each one in the bytes after the head. Cut: one of the two was longer than the bound, and it has
	// only its first half and its last half of the bound. A program that did not start is `not-started`, with
	// a Reason and none of the others.
	Outcome string `json:"outcome,omitempty"`
	Code    *int   `json:"code,omitempty"`
	Signal  string `json:"signal,omitempty"`
	Stdout  *int   `json:"stdout,omitempty"`
	Stderr  *int   `json:"stderr,omitempty"`
	Cut     *bool  `json:"cut,omitempty"`
	// Size is a read's: the count of the bytes after the head.
	Size *int `json:"size,omitempty"`
	// Exists is an `exists`'s.
	Exists *bool `json:"exists,omitempty"`
	// Error and Reason are a `failed`'s: the code of the guest agent, such as `ENOENT`, and its words. Reason
	// is a `not-started`'s too.
	Error  string `json:"error,omitempty"`
	Reason string `json:"reason,omitempty"`
}

// ScriptCallState is the head of the answer of each route of a call. `settled` has the answer, and the
// bytes come after the head. `unknown` has a reason: jr2 cannot tell how the call ended.
type ScriptCallState struct {
	State  string        `json:"state"`
	Answer *ScriptAnswer `json:"answer,omitempty"`
	Reason string        `json:"reason,omitempty"`
}

// scriptEnvName is the name of a variable of a program.
var scriptEnvName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// Validate refuses an open that the TypeScript shape refuses.
func (o *ScriptOpen) Validate() error {
	if err := o.Repo.validate(); err != nil {
		return err
	}
	switch {
	case o.URL == "":
		return errors.New("a script names the url of its Repo")
	case !fullSha.MatchString(o.Pin):
		return errors.New("a script's pin is a full commit id")
	case !commandValue.MatchString(o.Value):
		return errors.New("a script's value is 16 to 200 characters of the guest agent's alphabet")
	case o.TimeoutMs <= 0:
		return errors.New("a script's timeoutMs is above 0")
	}
	return nil
}

// Validate refuses a call that the TypeScript shape refuses: another kind, a field of another kind, or a
// value past its bound.
func (c *ScriptCall) Validate() error {
	program := c.Argv != nil || c.Env != nil || c.Cwd != "" || c.Stdin || c.TimeoutMs != 0
	switch c.Call {
	case CallProgram:
		if c.Path != "" {
			return errors.New("a program has no path")
		}
		if len(c.Argv) == 0 || c.Argv[0] == "" {
			return errors.New("a program's argv names a program")
		}
		for name := range c.Env {
			if !scriptEnvName.MatchString(name) {
				return fmt.Errorf("%q is no name of a variable", name)
			}
		}
		if c.TimeoutMs <= 0 {
			return errors.New("a program's timeoutMs is above 0")
		}
		for _, text := range c.Argv {
			if strings.ContainsRune(text, 0) {
				return errors.New("an argument holds a NUL")
			}
		}
		for _, text := range c.Env {
			if strings.ContainsRune(text, 0) {
				return errors.New("a variable holds a NUL")
			}
		}
		if len(c.Cwd) > MaxScriptPath || strings.ContainsRune(c.Cwd, 0) {
			return errors.New("a program's cwd is at most 4096 bytes with no NUL")
		}
	case CallRead, CallWrite, CallExists:
		if program {
			return errors.New("a file call has a path, and no field of a program")
		}
		if c.Path == "" || len(c.Path) > MaxScriptPath || strings.ContainsRune(c.Path, 0) {
			return errors.New("a file call's path is 1 to 4096 bytes with no NUL")
		}
	default:
		return fmt.Errorf("call %q is not program, read, write or exists", c.Call)
	}
	bounded := c.Call == CallProgram || c.Call == CallRead
	if bounded != (c.MaxOutput != 0) || c.MaxOutput < 0 || c.MaxOutput > MaxScriptOutput {
		return errors.New("maxOutput is 1 byte to 16 MiB, on a program and a read alone")
	}
	return nil
}

// CheckBytes refuses the bytes after the head of a call that the call cannot have.
func (c *ScriptCall) CheckBytes(body []byte) error {
	switch {
	case len(body) > MaxScriptOutput:
		return errors.New("the bytes of a call are at most 16 MiB")
	case len(body) > 0 && !c.Stdin && c.Call != CallWrite:
		return errors.New("only a write and a program with stdin have bytes after the head")
	}
	return nil
}

// headLength is the size of the length before a head.
const headLength = 4

// ReadHead decodes the head of a body that is a HEAD and BYTES into head, and gives the bytes, which are a part of raw.
func ReadHead(raw []byte, head any) ([]byte, error) {
	if len(raw) < headLength {
		return nil, errors.New("the body is shorter than the length of a head")
	}
	n := binary.BigEndian.Uint32(raw)
	rest := raw[headLength:]
	if n > MaxScriptHead || uint64(n) > uint64(len(rest)) {
		return nil, errors.New("the head is longer than 1 MiB, or than the body")
	}
	if err := Decode(bytes.NewReader(rest[:n]), head); err != nil {
		return nil, err
	}
	return rest[n:], nil
}

// Head is head, which is JSON, with its length before it: the start of a body that is a HEAD and BYTES.
func Head(head []byte) []byte {
	return append(binary.BigEndian.AppendUint32(make([]byte, 0, headLength+len(head)), uint32(len(head))), head...)
}
