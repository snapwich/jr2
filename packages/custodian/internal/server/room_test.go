package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/httpkind"
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// The bound on the answers that the Effector holds and reads (ADR-0068): a start above it starts nothing and gets 429, and
// no Effect in flight and no outcome goes for it.
func TestAStartAboveTheBoundOfTheAnswersGets429AndStartsWhenOneIsDropped(t *testing.T) {
	body := strings.Repeat("a", 3<<19)
	runner := &fakeRunner{release: make(chan struct{}),
		output: wire.Output{Outcome: wire.OutcomeResponse, Response: &wire.Response{Status: 200, Body: &body}}}
	s := New(Options{Runner: runner, Scrubber: always(scrub.New(nil)), MaxHeld: 13 << 19})
	srv := serveBoth(t, s)
	start := strings.Replace(startBody, `"maxBody":100`, `"maxBody":2097152`, 1)
	post := func(id string) answer { return call(t, srv.URL, "POST", "/effects/"+id, start, key) }
	for _, id := range []string{"e1", "e2"} {
		if a := post(id); a.status != http.StatusAccepted {
			t.Fatalf("%s: got %d %s", id, a.status, a.body)
		}
	}
	full := func(id string) {
		t.Helper()
		a := post(id)
		var refusal wire.Refusal
		if err := json.Unmarshal(a.body, &refusal); err != nil || a.status != http.StatusTooManyRequests {
			t.Fatalf("got %d %s", a.status, a.body)
		}
		sameJSON(t, "response.refusal-full.json", refusal)
	}
	// In flight, each one counts with the most that its answer can take.
	full("e3")
	if a := post("e1"); a.status != http.StatusOK {
		t.Fatalf("a second start of an Effect that runs: got %d %s", a.status, a.body)
	}
	waitFor(t, func() bool { return runner.runs.Load() == 2 })
	close(runner.release)
	for _, id := range []string{"e1", "e2"} {
		if a := state(t, call(t, srv.URL, "GET", "/effects/"+id, "", key)); a.State != wire.StateSettled {
			t.Fatalf("got %+v", a)
		}
	}
	// Settled, each one counts with its 1.5 MiB, also when it was read.
	if a := post("e3"); a.status != http.StatusAccepted {
		t.Fatalf("got %d %s", a.status, a.body)
	}
	call(t, srv.URL, "GET", "/effects/e3", "", key)
	full("e4")
	call(t, srv.URL, "DELETE", "/effects/e1/outcome", "", key)
	if a := post("e4"); a.status != http.StatusAccepted {
		t.Fatalf("got %d %s", a.status, a.body)
	}
	for _, id := range []string{"e2", "e3", "e4"} {
		call(t, srv.URL, "GET", "/effects/"+id, "", key)
		if d := call(t, srv.URL, "DELETE", "/effects/"+id+"/outcome", "", key); d.status != http.StatusOK {
			t.Fatalf("%s is not there: %d %s", id, d.status, d.body)
		}
	}
	if s.taken != 0 {
		t.Fatalf("%d bytes stay counted", s.taken)
	}
}

func TestOneEffectAloneAlwaysStarts(t *testing.T) {
	s := New(Options{Runner: &fakeRunner{release: make(chan struct{})}, Scrubber: always(scrub.New(nil)), MaxHeld: 10})
	srv := serveBoth(t, s)
	if a := call(t, srv.URL, "POST", "/effects/e1", startBody, key); a.status != http.StatusAccepted {
		t.Fatalf("got %d %s", a.status, a.body)
	}
}

// An answer that goes out in parts has the bytes of the whole one, and no secret, also one that two parts have.
func TestAnAnswerInPartsIsTheSameAnswer(t *testing.T) {
	const secret = "the-jira-secret-value"
	s := New(Options{Scrubber: always(scrub.New(map[string]string{"jira": secret}))})
	fill := func(unit string, n int) string { return strings.Repeat(unit, n/len(unit)+1) }
	texts := map[string]string{
		"plain":        fill("a", 3*partSize),
		"control":      fill("\x01\x1f\n\t\"\\", 2*partSize),
		"characters":   "a" + fill("é€😀<>&", 3*partSize),
		"a separator":  "ab" + fill("\u2028", 2*partSize),
		"secret":       fill(secret+" ", 3*partSize),
		"over the cut": strings.Repeat("a", partSize-7) + secret + fill("b", partSize),
		"a mark":       fill(`jr2-part-0123","text":"`, 2*partSize),
	}
	for name, text := range texts {
		t.Run(name, func(t *testing.T) {
			structured, err := wire.Encode(map[string]string{"value": text})
			if err != nil {
				t.Fatal(err)
			}
			isError := false
			for _, out := range []wire.Output{
				{Outcome: wire.OutcomeResponse, Response: &wire.Response{Status: 200, Headers: map[string]string{"a": "b"},
					ContentType: "text/plain", Size: 7, Body: &text, Truncated: true}},
				{Outcome: wire.OutcomeReturned, Mcp: &wire.McpResult{IsError: &isError, Text: text, Structured: structured}},
			} {
				st := wire.EffectState{Effect: "e1", State: wire.StateSettled, Output: &out}
				whole, parts := httptest.NewRecorder(), httptest.NewRecorder()
				s.reply(whole, http.StatusOK, st)
				s.replyState(parts, http.StatusOK, st)
				if !bytes.Equal(whole.Body.Bytes(), parts.Body.Bytes()) {
					t.Fatalf("%s: %d bytes and %d bytes differ", out.Outcome, whole.Body.Len(), parts.Body.Len())
				}
				if strings.Contains(parts.Body.String(), secret) {
					t.Fatal("the secret left")
				}
			}
		})
	}
}

// What an http call takes when it settled is never more than what it counted with in flight: a body at maxBody, and headers
// at their bound.
func TestASettledCallTakesNoMoreThanItCountedWith(t *testing.T) {
	for _, maxBody := range []int{1 << 10, 4 << 20} {
		body := strings.Repeat("a", maxBody)
		out := wire.Output{Outcome: wire.OutcomeResponse, Response: &wire.Response{Status: 200, Body: &body,
			Headers: map[string]string{"x-long": strings.Repeat("a", httpkind.MaxHeaderBytes-6)}}}
		most := mostOf(&wire.StartRequest{Kind: wire.KindHTTP, MaxBody: maxBody}, 0)
		if size := sizeOf(&out); size > most {
			t.Errorf("maxBody %d: settled %d bytes, in flight %d", maxBody, size, most)
		}
	}
}
