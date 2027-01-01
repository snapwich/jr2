package server

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/snapwich/jr2/packages/custodian/internal/httpkind"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// The memory of the answers (ADR-0068). The Effector holds the outcome of each Effect until the
// Orchestrator drops it, and it reads the answers of many Effects at one time. Its container has one
// limit (ADR-0060), and when the kernel ends the process, each Effect in flight is lost. So all of
// them have one bound together, MaxHeld. An Effect counts from its start with the most that its answer
// can take (mostOf), and from its end with what the answer took (sizeOf). The stream of a command counts
// too while the command runs. The streams of the programs that ended have a bound of their own
// (wire.MaxStreamsEnded), and so have the calls of a pinned Script (wire.MaxScriptInFlight). A start above the bound
// starts nothing and gets 429, and the Orchestrator sends it again. An Effect that started is never
// ended for this bound, and no outcome is dropped for it.
//
// The answer to a poll is written in parts (replyState): the JSON of a body can be six times the body,
// and one whole copy of it for each poll would pass the limit that this bound keeps.

// MaxHeld is the most bytes of the answers that an Effector holds and reads at one time. A call of a Query
// has a body of 4 MiB and counts with 5 MiB and flightCost, so 101 of the 128 calls that the 16 Queries of an
// Instance can have in flight (functions.maxQueryPods) have room at one time.
const MaxHeld = 512 << 20

const (
	// flightCost is what an Effect in flight takes beside its answer: its connection and its buffers.
	flightCost = 64 << 10
	// heldCost is what an outcome takes beside its text.
	heldCost = 4 << 10
	// mcpCost is what the read of an mcp answer takes beside its result (package mcpkind).
	mcpCost = 4 << 20
	// streamCost is what the stream of a command that runs takes at most: the text that no reader has, and as
	// much that went and is still in its array (stream.forget).
	streamCost = 2 * wire.MaxStreamHeld
	// partSize is the most bytes of a text that the answer to a poll encodes at one time.
	partSize = 64 << 10
)

// fullRefusal is the 429's text. The Orchestrator shows it as the reason of a wait.
const fullRefusal = "the answers that the Effector holds and reads are at their bound of 512 MiB together"

// mostOf is the most bytes that an Effect can take until it settles. An answer of a dispatch has no
// bound before it comes that would leave room for another: its wait can take hours, so it counts with
// flightCost, and with its result from its end.
func mostOf(req *wire.StartRequest, body int) int64 {
	cost := int64(flightCost + body)
	switch req.Kind {
	case wire.KindHTTP:
		cost += int64(req.MaxBody) + httpkind.MaxHeaderBytes
	case wire.KindMcp:
		// The text and the structured value each have the bound.
		cost += mcpCost + 2*int64(req.MaxBody)
	case wire.KindCommand:
		if streams(req) {
			cost += streamCost
		}
		if req.Command != nil {
			// A character is at most 4 bytes.
			cost += 2 * 4 * int64(req.Command.Tail)
			if req.Command.MaxOutput != nil {
				cost += int64(*req.Command.MaxOutput)
			}
		}
	}
	return cost
}

// sizeOf is what a settled outcome takes.
func sizeOf(out *wire.Output) int64 {
	n := heldCost + len(out.Reason) + len(out.Result)
	for _, line := range out.Report {
		n += len(line)
	}
	if r := out.Response; r != nil {
		n += len(r.ContentType)
		for name, value := range r.Headers {
			n += len(name) + len(value)
		}
		if r.Body != nil {
			n += len(*r.Body)
		}
	}
	if m := out.Mcp; m != nil {
		n += len(m.Text) + len(m.Structured)
	}
	if p := out.Push; p != nil {
		n += len(p.Detail) + len(p.Bundle)
	}
	if c := out.Command; c != nil {
		for _, text := range []*string{c.Stdout, c.Stderr} {
			if text != nil {
				n += len(*text)
			}
		}
	}
	return int64(n)
}

// room says whether an Effect with this cost can start now. One Effect alone always can. The first
// refusal after a start is one log line, because the Orchestrator asks again and again. Called with mu
// held.
func (s *Server) room(cost int64) bool {
	if s.taken == 0 || s.taken+cost <= s.opts.MaxHeld {
		s.full = false
		return true
	}
	if !s.full {
		s.full = true
		s.opts.Log.Print(logline.Line("effector", "action", "full", "held_mib", strconv.FormatInt(s.taken>>20, 10)))
	}
	return false
}

// count sets what e takes. Called with mu held.
func (s *Server) count(e *effect, cost int64) {
	s.taken += cost - e.cost
	e.cost = cost
}

// forget lets one Effect go. Called with mu held.
func (s *Server) forget(id string) {
	if e, ok := s.effects[id]; ok {
		s.count(e, 0)
		delete(s.effects, id)
	}
}

// part is one long text of an answer: what stands for it in the JSON, and the text.
type part struct {
	mark string
	text string
	// raw is a text that is JSON already.
	raw bool
}

// replyState writes the state of an Effect. A long text of its outcome goes out in parts, each encoded
// and scrubbed alone, so an answer takes the memory of one part. The bytes are those that reply writes.
func (s *Server) replyState(w http.ResponseWriter, status int, state wire.EffectState) {
	short, parts := shorten(state)
	if len(parts) == 0 {
		s.reply(w, status, state)
		return
	}
	raw, err := wire.Encode(short)
	if err != nil {
		s.reply(w, status, state)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	out := &scrubbed{w: w, stream: s.opts.Scrubber().Stream()}
	rest := string(raw)
	for _, p := range parts {
		mark := p.mark
		if p.raw {
			mark = `"` + mark + `"`
		}
		before, after, _ := strings.Cut(rest, mark)
		out.write([]byte(before))
		out.text(p)
		rest = after
	}
	out.write([]byte(rest))
	out.end()
}

// shorten gives the state with a mark in the place of each long text, and these texts in the order that
// the JSON has them. A mark is random, so no other text of the answer has it.
func shorten(state wire.EffectState) (wire.EffectState, []part) {
	if state.Output == nil {
		return state, nil
	}
	var parts []part
	mark := func(text string, raw bool) string {
		var random [16]byte
		_, _ = rand.Read(random[:])
		p := part{mark: "jr2-part-" + hex.EncodeToString(random[:]), text: text, raw: raw}
		parts = append(parts, p)
		return p.mark
	}
	out := *state.Output
	if out.Response != nil && out.Response.Body != nil && len(*out.Response.Body) > partSize {
		r := *out.Response
		r.Body = new(mark(*r.Body, false))
		out.Response = &r
	}
	if out.Mcp != nil {
		m := *out.Mcp
		if len(m.Text) > partSize {
			m.Text = mark(m.Text, false)
		}
		if len(m.Structured) > partSize {
			// The scrubber wrote this value, so it is JSON with no space between its parts.
			m.Structured = json.RawMessage(`"` + mark(string(m.Structured), true) + `"`)
		}
		out.Mcp = &m
	}
	state.Output = &out
	return state, parts
}

// scrubbed writes an answer in parts through the last pass of the scrubber. After a write that failed
// it writes no more: the client is gone.
type scrubbed struct {
	w      io.Writer
	stream interface {
		Write(chunk []byte) []byte
		Flush() []byte
	}
	err error
}

func (o *scrubbed) write(chunk []byte) {
	if o.err == nil {
		_, o.err = o.w.Write(o.stream.Write(chunk))
	}
}

func (o *scrubbed) end() {
	if o.err == nil {
		_, o.err = o.w.Write(o.stream.Flush())
	}
}

// text writes a long text. A part of a string ends at the end of a character, so its JSON is the same
// as in the JSON of the whole.
func (o *scrubbed) text(p part) {
	for text := p.text; len(text) > 0 && o.err == nil; {
		end := min(partSize, len(text))
		for back := 0; end < len(text) && back < utf8.UTFMax && !utf8.RuneStart(text[end]); back++ {
			end--
		}
		chunk := []byte(text[:end])
		if !p.raw {
			encoded, err := wire.Encode(text[:end])
			if err != nil {
				o.err = err
				return
			}
			chunk = encoded[1 : len(encoded)-1]
		}
		o.write(chunk)
		text = text[end:]
	}
}
