package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

const readAt = "?offset="

type streamed struct {
	status int
	wire.Stream
	text string
}

// stream asks one time for the stream of path, with the query.
func (r *scriptRig) stream(path, query string) streamed {
	r.t.Helper()
	status, raw := r.send(http.MethodGet, path+"/stream"+query, nil)
	got := streamed{status: status}
	if status != http.StatusOK {
		got.text = string(raw)
		return got
	}
	text, err := wire.ReadHead(raw, &got.Stream)
	if err != nil {
		r.t.Fatalf("%s: %q: %v", path, raw, err)
	}
	got.text = string(text)
	return got
}

// streamUntil reads on from a position until the text has `until`, or to the end of the stream for "".
func (r *scriptRig) streamUntil(path string, at int64, until string) (text string, next int64) {
	r.t.Helper()
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); {
		got := r.stream(path, readAt+fmt.Sprint(at))
		if got.status != http.StatusOK || got.Dropped != 0 {
			r.t.Fatalf("at %d: %+v", at, got)
		}
		text, at = text+got.text, got.Next
		if got.Ended || until != "" && strings.Contains(text, until) {
			return text, at
		}
	}
	r.t.Fatalf("no end after %q", text)
	return "", 0
}

// command starts a command with the secret jira in $TOKEN, and gives its path.
func (r *scriptRig) command(id, text string) string {
	r.t.Helper()
	return r.commandWithTail(id, text, 100)
}

func (r *scriptRig) commandWithTail(id, text string, tail int) string {
	r.t.Helper()
	value := "the-value-of-the-pod-of-" + id
	r.startGuest(value)
	raw, err := json.Marshal(wire.StartRequest{Kind: wire.KindCommand, TimeoutMs: 60_000, Command: &wire.CommandPodSpec{
		Argv: []wire.PlainOrFile{{Plain: "sh"}, {Plain: "-c"}, {Plain: text}}, Tail: tail, Value: value,
		Secrets: map[string]wire.EnvRef{"TOKEN": {Secret: "jira"}}}})
	if err != nil {
		r.t.Fatal(err)
	}
	if status, answer := r.send(http.MethodPost, "/effects/"+id, raw); status != http.StatusAccepted {
		r.t.Fatalf("%d %s", status, answer)
	}
	return "/effects/" + id
}

func (r *scriptRig) outcome(path string) wire.EffectState {
	r.t.Helper()
	for range 12 {
		_, raw := r.send(http.MethodGet, path, nil)
		var state wire.EffectState
		if err := wire.Decode(bytes.NewReader(raw), &state); err != nil {
			r.t.Fatal(err)
		}
		if state.State != wire.StateRunning {
			return state
		}
	}
	r.t.Fatal("no outcome")
	return wire.EffectState{}
}

// waitsFor is a shell line that waits for the file `name`, which go makes.
func (r *scriptRig) waitsFor(name string) (line string, release func()) {
	file := filepath.Join(r.tmp, name)
	return "while [ ! -e " + file + " ]; do sleep 0.02; done; ", func() {
		if err := os.WriteFile(file, nil, 0o600); err != nil {
			r.t.Fatal(err)
		}
	}
}

// ADR-0067: what a program writes comes while it runs, for a command and for a program of a pinned Script. A reader that
// gives the position that it has goes on there, one that gives none goes on where the last reader was, and a part whose
// answer was lost comes again.
func TestAStreamGoesOnFromThePositionOfItsReader(t *testing.T) {
	for name, start := range map[string]func(r *scriptRig, text string) string{
		"a command": func(r *scriptRig, text string) string { return r.command("c", text) },
		"a program of a Script": func(r *scriptRig, text string) string {
			r.open()
			r.post("s", 1, sh(text), "")
			return "/scripts/s/calls/1"
		},
	} {
		r := newScriptRig(t)
		wait, release := r.waitsFor("go-on")
		path := start(r, "echo one; echo two >&2; "+wait+"echo three")
		text, next := r.streamUntil(path, 0, "two\n")
		if len(text) != 8 || !strings.Contains(text, "one\n") || next != 8 {
			t.Fatalf("%s: %q to %d", name, text, next)
		}
		release()
		// The answer can be lost, so the same position gives the same text again. A new Orchestrator has no position: it
		// goes on at 8, the last one that a reader gave.
		for _, query := range []string{readAt + "8", readAt + "8", ""} {
			if got := r.stream(path, query); got.text != "three\n" || got.Next != 14 || got.Dropped != 0 {
				t.Fatalf("%s: %+v", name, got)
			}
		}
		if got := r.stream(path, readAt+"14"); got.text != "" || !got.Ended || got.Next != 14 {
			t.Fatalf("%s: %+v", name, got)
		}
	}
}

func TestAReaderThatWaitsGetsTheEndOfTheProgram(t *testing.T) {
	r := newScriptRig(t)
	wait, release := r.waitsFor("end")
	path := r.command("c", wait+"exit 3")
	time.AfterFunc(300*time.Millisecond, release)
	from := time.Now()
	if got := r.stream(path, readAt+"0"); !got.Ended || got.text != "" || got.Next != 0 {
		t.Fatalf("%+v", got)
	}
	if time.Since(from) > r.srv.opts.Hold-time.Second {
		t.Fatal("the reader waited for the hold, not for the end")
	}
	if state := r.outcome(path); *state.Output.Command.Code != 3 {
		t.Fatalf("%+v", state.Output)
	}
	// A command whose pod never comes has a stream that ends too, with nothing.
	raw := bytes.ReplaceAll(exampleOf(t, "command.start-secret-on-the-tip.json"), []byte("npm-token"), []byte("jira"))
	raw = bytes.ReplaceAll(raw, []byte(`"tail": 0`), []byte(`"tail": 100`))
	if status, answer := r.send(http.MethodPost, "/effects/none", raw); status != http.StatusAccepted {
		t.Fatalf("%d %s", status, answer)
	}
	r.send(http.MethodDelete, "/effects/none", nil)
	if got := r.stream("/effects/none", ""); !got.Ended || got.text != "" {
		t.Fatalf("%+v", got)
	}
}

// The stream of a command that runs counts in the bound on the answers (room.go), because the Effector keeps it with the
// answer. After the end of the command it has the bound of the streams that ended, and only the outcome counts there.
func TestTheStreamOfACommandCountsInTheBoundWhileItRuns(t *testing.T) {
	r := newScriptRig(t)
	r.srv.opts.MaxHeld = 3 * wire.MaxStreamHeld
	wait, release := r.waitsFor("end")
	path := r.command("one", "head -c 3000000 /dev/zero | tr '\\0' a; "+wait)
	waitFor(t, func() bool { return r.stream(path, "").Dropped > 1<<20 })
	start := func(id string) (int, string) {
		value := "the-value-of-the-pod-of-" + id
		raw, err := json.Marshal(wire.StartRequest{Kind: wire.KindCommand, TimeoutMs: 60_000,
			Command: &wire.CommandPodSpec{Argv: []wire.PlainOrFile{{Plain: "true"}}, Tail: 100, Value: value,
				Secrets: map[string]wire.EnvRef{"TOKEN": {Secret: "jira"}}}})
		if err != nil {
			t.Fatal(err)
		}
		status, answer := r.send(http.MethodPost, "/effects/"+id, raw)
		return status, string(answer)
	}
	if status, answer := start("two"); status != http.StatusTooManyRequests || !strings.Contains(answer, "512 MiB") {
		t.Fatalf("while the first one runs: %d %s", status, answer)
	}
	release()
	if state := r.outcome(path); state.State != wire.StateSettled {
		t.Fatalf("%+v", state)
	}
	if got := r.stream(path, ""); !got.Ended && got.text == "" {
		t.Fatalf("the stream went with the end: %+v", got)
	}
	r.startGuest("the-value-of-the-pod-of-two")
	if status, answer := start("two"); status != http.StatusAccepted {
		t.Fatalf("after the end of the first one: %d %s", status, answer)
	}
}

// ADR-0068: a program that writes far more than the bound, with no reader, runs to its end with the output that it has
// with a reader. The Effector holds the last MaxStreamHeld bytes, and says how many went.
func TestAProgramWithNoReaderIsNotHeldAndItsStreamIsBounded(t *testing.T) {
	r := newScriptRig(t)
	r.open()
	const line, lines = 64, 200_000
	text := fmt.Sprintf(`yes "$(printf '%%0%dd' 7)" | head -n %d; echo end`, line-1, lines)
	call := sh(text)
	call.MaxOutput = 200
	ran := r.run("s", 1, call, "")
	want := strings.Repeat("0", line-2) + "7\nend\n"
	if !ran.ok() || !strings.HasSuffix(ran.stdout(), want) || !*ran.Answer.Cut || len(ran.stdout()) != 200 {
		t.Fatalf("%s", ran)
	}
	got := r.stream("/scripts/s/calls/1", "")
	const all = line*lines + 4
	if got.Dropped != all-wire.MaxStreamHeld || got.Next != got.Dropped+wire.MaxStreamPart || got.Ended {
		t.Fatalf("dropped %d, next %d, ended %v", got.Dropped, got.Next, got.Ended)
	}
	rest, next := r.streamUntil("/scripts/s/calls/1", got.Next, "")
	if next != all || len(got.text)+len(rest) != wire.MaxStreamHeld || !strings.HasSuffix(rest, want) {
		t.Fatalf("%d bytes to %d", len(rest), next)
	}
	// Deleted with its call.
	r.call("DELETE", "s", 1, nil)
	if got := r.stream("/scripts/s/calls/1", ""); got.status != http.StatusNotFound {
		t.Fatalf("%+v", got)
	}
}

// ADR-0068: the scrub of the stream is that of the outcome. The two halves of the secret come as two writes, with a
// reader that waits for each byte; the second case has a write to stderr between them, and the third has one half on each,
// which is no value there or here: the first half waits for the next bytes of its own stream. In `two-sides` the first
// half does not wait, because the byte after it can start a value too, so only the joined text has the value.
func TestASecretIsNotInTheStream(t *testing.T) {
	const halves = `a=$(printf %.9s "$TOKEN"); b=${TOKEN#$a}; `
	for id, c := range map[string]struct{ text, want string }{
		"one-stream": {`printf "tok=$a"; sleep 0.2; printf "$b"; echo .`, "tok=[secret:jira].\n"},
		"between":    {`printf "tok=$a"; sleep 0.2; printf err. >&2; sleep 0.2; printf "$b"; echo .`, "tok=err.[secret:jira].\n"},
		"half-each":  {`printf "$a"; sleep 0.2; printf "$b" >&2; sleep 0.2; echo .`, heldSecret[9:] + heldSecret[:9] + ".\n"},
		"two-sides":  {`printf "$a$(printf %.1s "$TOKEN")"; sleep 0.2; printf "$b" >&2; sleep 0.2; echo .`, "[secret:jira]t.\n"},
		"cut-short":  {`printf "$a"`, heldSecret[:9]},
	} {
		r := newScriptRig(t)
		path := r.command(id, halves+c.text)
		text, _ := r.streamUntil(path, 0, "")
		if text != c.want {
			t.Errorf("%s: %q, want %q", id, text, c.want)
		}
		if out := r.outcome(path).Output.Command; strings.Contains(*out.Stdout+*out.Stderr, heldSecret) {
			t.Errorf("%s: %+v", id, out)
		}
	}
}

// ADR-0068: with `tail: 0`, no byte of what a command writes leaves its Effector, because the scrubber does not find a
// changed form of a secret. The Effector holds no stream for it, while it runs and after, and a reader is told so.
func TestACommandWithNoTailHasNoStream(t *testing.T) {
	r := newScriptRig(t)
	// The stream of a command that runs would take 2 MiB of the bound.
	r.srv.opts.MaxHeld = wire.MaxStreamHeld
	wait, release := r.waitsFor("end")
	wrote := filepath.Join(r.tmp, "wrote")
	changed := `printf %s "$TOKEN" | rev; printf %s "$TOKEN" | rev >&2; : > ` + wrote + "; "
	path := r.commandWithTail("c", changed+wait+"exit 3", 0)
	waitFor(t, func() bool { _, err := os.Stat(wrote); return err == nil })
	refused := func(when string) {
		t.Helper()
		for _, query := range []string{"", readAt + "0"} {
			got := r.stream(path, query)
			if got.status != http.StatusNotFound || !strings.Contains(got.text, "`tail: 0`") {
				t.Errorf("%s: %+v", when, got)
			}
		}
		r.srv.mu.Lock()
		defer r.srv.mu.Unlock()
		if e := r.srv.effects["c"]; e.stream != nil || e.cost >= streamCost {
			t.Errorf("%s: the Effector holds a stream, or counts one: %d bytes", when, e.cost)
		}
	}
	refused("while it runs")
	release()
	out := r.outcome(path).Output.Command
	if out == nil || *out.Code != 3 || *out.Stdout != "" || *out.Stderr != "" {
		t.Fatalf("%+v", out)
	}
	refused("after its end")
	// A stop that came before its start is no such command, and it has no stream either.
	r.send(http.MethodDelete, "/effects/early", nil)
	if got := r.stream("/effects/early", ""); got.status != http.StatusNotFound || strings.Contains(got.text, "tail") {
		t.Fatalf("%+v", got)
	}
}

// What each side held back leaves at the end, and it is no value there either.
func TestTheEndOfAStreamJoinsNoSecret(t *testing.T) {
	const value = "abcd-123-abcd" // Its end is its start.
	o := newStream(scrub.New(map[string]string{"k": value}))
	o.write(false, []byte(value[:9]))
	o.write(true, []byte(value[9:]))
	o.end()
	if head, text := readStream(t, o, 0); text != "[secret:k]" || !head.Ended {
		t.Fatalf("%+v %q", head, text)
	}
}

// ADR-0068: the Effector gathers little text before it answers, and not the reader before it asks: so the next ask can
// come at once, and says what the reader has.
func TestAnAnswerWithLittleTextGathersMore(t *testing.T) {
	r := newScriptRig(t)
	path := r.command("c", "echo one; sleep 60")
	r.streamUntil(path, 0, "one\n")
	from := time.Now()
	if got := r.stream(path, readAt+"0"); got.text != "one\n" || time.Since(from) < wire.StreamGather {
		t.Fatalf("%q after %s", got.text, time.Since(from))
	}
	r.send(http.MethodDelete, path, nil)
	r.outcome(path)

	// An ask that gathered for that long gets the first text at once. Much text, and the end, do not wait for it.
	o := newStream(scrub.New(nil))
	waits := func(gathered bool) bool { return o.waits(0, gathered) != nil }
	if !waits(false) || !waits(true) {
		t.Fatal("an answer with nothing")
	}
	o.write(false, []byte("one\n"))
	if !waits(false) || waits(true) {
		t.Fatal("an answer with little text")
	}
	o.write(false, make([]byte, wire.MuchStreamText-4))
	if waits(false) {
		t.Fatal("an answer with much text waits")
	}
	o = newStream(scrub.New(nil))
	o.end()
	if waits(false) {
		t.Fatal("the end waits")
	}
}

func TestTheRoutesOfAStreamRefuse(t *testing.T) {
	r := newScriptRig(t)
	r.open()
	r.run("s", 1, file(wire.CallExists, "a"), "")
	r.post("s", 3, sh("echo one"), "")
	const path = "/scripts/s/calls/3"
	r.streamUntil(path, 0, "")
	for _, c := range []struct {
		method, path string
		status       int
	}{
		{"GET", "/effects/other/stream", 404},
		{"GET", "/scripts/s/calls/1/stream", 404},
		{"GET", "/scripts/s/calls/2/stream", 404},
		{"GET", "/scripts/other/calls/1/stream", 404},
		{"GET", "/scripts/s/stream", 404},
		{"GET", path + "/stream?offset=5", 400},
		{"GET", path + "/stream?offset=-1", 400},
		{"GET", path + "/stream?offset=04", 400},
		{"GET", path + "/stream?offset=", 400},
		{"GET", path + "/stream?offset=1&a=b", 400},
		{"GET", path + "/stream?at=1", 400},
		{"POST", path + "/stream", 405},
		{"DELETE", path + "/stream", 405},
	} {
		status, raw := r.send(c.method, c.path, nil)
		var refusal wire.Refusal
		if err := wire.Decode(bytes.NewReader(raw), &refusal); status != c.status || err != nil || refusal.Error == "" {
			t.Errorf("%s %s: %d %s", c.method, c.path, status, raw)
		}
	}
}

func readStream(t *testing.T, o *stream, position int64) (wire.Stream, string) {
	t.Helper()
	at, ok := o.at(position)
	if !ok {
		t.Fatalf("no position %d", position)
	}
	head, text := o.part(at)
	return head, string(text)
}

// The examples of the wire are answers of a real stream.
func TestTheExamplesOfAStream(t *testing.T) {
	o := newStream(scrub.New(nil))
	head, _ := readStream(t, o, -1)
	sameJSON(t, "stream.answer-nothing-yet.json", head)
	o.write(false, []byte("one\n"))
	o.write(true, []byte("two\n"))
	head, text := readStream(t, o, -1)
	sameJSON(t, "stream.answer-start.json", head)
	if text != "one\ntwo\n" {
		t.Fatalf("%q", text)
	}
	o.write(false, bytes.Repeat([]byte("x"), 1<<20+(1<<19)-8))
	// The oldest 512 KiB went, and one answer has 128 KiB.
	head, _ = readStream(t, o, 0)
	if head != (wire.Stream{Next: 524288 + wire.MaxStreamPart, Dropped: 524288}) {
		t.Fatalf("%+v", head)
	}
	for at := head.Next; at < 1572864; at = head.Next {
		head, _ = readStream(t, o, at)
	}
	o.write(false, bytes.Repeat([]byte("x"), 1<<19+1))
	o.end()
	for !head.Ended {
		head, _ = readStream(t, o, head.Next)
	}
	sameJSON(t, "stream.answer-ended.json", head)
}

// A character whose bytes come apart, or between two writes of the other stream, stays whole; and no answer and no drop
// cuts one.
func TestAStreamCutsNoCharacter(t *testing.T) {
	o := newStream(scrub.New(nil))
	const euro = "\u20ac"
	o.write(false, []byte(euro[:1]))
	o.write(true, []byte("e"))
	o.write(false, []byte(euro[1:]+euro[:2]))
	o.write(true, []byte{'!', 0xff})
	o.end()
	if _, text := readStream(t, o, 0); text != "e"+euro+"!\ufffd\ufffd" {
		t.Fatalf("%q", text)
	}
	o = newStream(scrub.New(nil))
	o.write(false, []byte(strings.Repeat(euro, wire.MaxStreamHeld/3+9)))
	head, text := readStream(t, o, 0)
	if strings.Trim(text, euro) != "" || head.Dropped%3 != 0 || head.Next-head.Dropped != int64(len(text)) || len(text) < wire.MaxStreamPart-3 {
		t.Fatalf("%+v with %d bytes", head, len(text))
	}
}

// The streams that nobody reads stay until their outcomes go, but together they have a bound: the first that ended goes
// first.
func TestTheStreamsOfProgramsThatEndedHaveABound(t *testing.T) {
	s, _ := newServer(t, &fakeRunner{})
	const more = 3
	streams := make([]*stream, wire.MaxStreamsEnded/wire.MaxStreamHeld+more)
	for i := range streams {
		o := newStream(scrub.New(nil))
		streams[i] = o
		s.mu.Lock()
		s.effects[fmt.Sprint(i)] = &effect{kind: wire.KindCommand, stream: o}
		s.mu.Unlock()
		o.write(false, make([]byte, wire.MaxStreamHeld))
		s.endStream(o)
	}
	for i, o := range streams {
		head, _ := readStream(t, o, 0)
		if gone := head.Ended && head.Dropped == wire.MaxStreamHeld; gone != (i < more) {
			t.Errorf("stream %d: %+v", i, head)
		}
	}
}

// The bound is of the memory: a stream that grew, and that its reader read but for its last line, keeps no more than that
// line.
func TestAStreamKeepsNoMemoryOfTheTextThatWent(t *testing.T) {
	s, _ := newServer(t, &fakeRunner{})
	heap := func() int64 {
		var stats runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&stats)
		return int64(stats.HeapAlloc)
	}
	before := heap()
	kept := make([]*stream, 3*wire.MaxStreamsEnded/wire.MaxStreamHeld)
	for i := range kept {
		o := newStream(scrub.New(nil))
		kept[i] = o
		s.mu.Lock()
		s.effects[fmt.Sprint(i)] = &effect{kind: wire.KindCommand, stream: o}
		s.mu.Unlock()
		for range 64 {
			o.write(false, make([]byte, 32<<10))
		}
		head, _ := readStream(t, o, 0)
		for head.Next < 2<<20 {
			head, _ = readStream(t, o, head.Next)
		}
		o.write(false, []byte("the last line\n"))
		s.endStream(o)
		if head, text := readStream(t, o, head.Next); !head.Ended || text != "the last line\n" {
			t.Fatalf("%+v %q", head, text)
		}
	}
	if grew := heap() - before; grew > 2<<20 {
		t.Errorf("%d streams with one line each hold %d MiB", len(kept), grew>>20)
	}
	runtime.KeepAlive(kept)
}

func TestOnlyTheProgramOfTheContextGetsTheHook(t *testing.T) {
	wire.OutputHook(context.Background())(false, []byte("x"))
	got := ""
	ctx := wire.WithOutput(context.Background(), func(stderr bool, part []byte) { got += fmt.Sprint(stderr, string(part)) })
	wire.OutputHook(ctx)(true, []byte("x"))
	if got != "truex" {
		t.Fatal(got)
	}
}
