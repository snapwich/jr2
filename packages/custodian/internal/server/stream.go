package server

// The streams of the programs of Command pods, which internal/wire/stream.go states: one for each command that
// keeps a tail, and one for each program of a pinned Script.

import (
	"bytes"
	"context"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// stream is what a program wrote and no reader has yet, at most wire.MaxStreamHeld bytes. The connection's reader
// writes it, and never waits for a reader of the stream.
type stream struct {
	mu sync.Mutex
	// stdout and stderr are scrubbed each on its own, as the output of the outcome is, so a value is found also when bytes
	// of the other one came between its parts. What can be the start of a value waits for the next bytes of its own side.
	stdout, stderr side
	// joined scrubs the text of the two sides together: a value can be in it that is on neither side.
	joined *scrub.Stream

	// held is the text from the position `from`. gone is how many bytes of its array are before it, at most. read is the
	// largest position that a reader gave.
	held       []byte
	gone       int
	from, read int64
	ended      bool
	endedAt    time.Time
	// changed is closed when there is more text, and when the stream ended.
	changed chan struct{}
}

// side is stdout or stderr. partial is the start of a character whose other bytes did not come yet.
type side struct {
	scrub   *scrub.Stream
	partial []byte
}

const (
	noProgram = "this Effector holds no program there"
	noStream  = "this command has `tail: 0`: its Effector keeps nothing of what it writes, and it has no stream"
)

// streams says whether an Effect has a stream: a command does, but not one with `tail: 0`. Its author says that what
// the program writes can hold a secret in a form that no scrub finds, so no byte of it leaves the Effector (ADR-0068).
func streams(req *wire.StartRequest) bool {
	return req.Kind == wire.KindCommand && req.Command != nil && req.Command.Tail > 0
}

func newStream(s *scrub.Scrubber) *stream {
	return &stream{stdout: side{scrub: s.Stream()}, stderr: side{scrub: s.Stream()}, joined: s.Stream(),
		changed: make(chan struct{})}
}

// write takes one part of the program's output.
func (o *stream) write(stderr bool, part []byte) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.ended {
		return
	}
	from := &o.stdout
	if stderr {
		from = &o.stderr
	}
	o.hold(o.joined.Write(from.text(from.scrub.Write(part), false)))
}

// end takes what the scrubbers held back: the program ended.
func (o *stream) end() {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.ended {
		return
	}
	for _, from := range []*side{&o.stdout, &o.stderr} {
		o.hold(o.joined.Write(from.text(from.scrub.Flush(), true)))
	}
	o.hold(o.joined.Flush())
	o.ended, o.endedAt = true, time.Now()
	o.compact()
	o.wake()
}

// text is part as valid UTF-8. A character that is not whole yet waits for its other bytes, but not at the last part.
func (s *side) text(part []byte, last bool) []byte {
	part = append(s.partial, part...)
	whole := len(part)
	for i := len(part) - 1; !last && i >= 0 && i > len(part)-utf8.UTFMax; i-- {
		if utf8.RuneStart(part[i]) {
			if !utf8.FullRune(part[i:]) {
				whole = i
			}
			break
		}
	}
	s.partial = slices.Clone(part[whole:])
	return bytes.ToValidUTF8(part[:whole], []byte(string(utf8.RuneError)))
}

// hold keeps text for the reader, and lets the oldest go above the bound. Called with mu held.
func (o *stream) hold(text []byte) {
	if len(text) == 0 {
		return
	}
	o.held = append(o.held, text...)
	if over := len(o.held) - wire.MaxStreamHeld; over > 0 {
		o.forget(over)
	}
	o.wake()
}

// forget lets the first n bytes go, and what is left of a character after them. The memory of the bytes that went is at
// most that of the bytes that stay, and none after the end. Called with mu held.
func (o *stream) forget(n int) {
	for n < len(o.held) && !utf8.RuneStart(o.held[n]) {
		n++
	}
	o.from += int64(n)
	o.held, o.gone = o.held[n:], o.gone+n
	if o.ended || o.gone > len(o.held) {
		o.compact()
	}
}

// compact gives the held text an array of its own size. Called with mu held.
func (o *stream) compact() {
	o.held, o.gone = append([]byte(nil), o.held...), 0
}

// wake wakes each reader that waits. Called with mu held.
func (o *stream) wake() {
	close(o.changed)
	o.changed = make(chan struct{})
}

// at takes the position of a reader, or gives the one to go on from when it has none (-1). ok is false for a position
// that the stream did not come to.
func (o *stream) at(position int64) (at int64, ok bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if position < 0 {
		return o.read, true
	}
	if position > o.from+int64(len(o.held)) {
		return 0, false
	}
	o.read = max(o.read, position)
	if position > o.from {
		o.forget(int(position - o.from))
	}
	return position, true
}

// waits is nil when an answer at a position can go, and else it is closed at the next change. gathered says that the
// ask waited for wire.StreamGather, so little text is enough.
func (o *stream) waits(at int64, gathered bool) <-chan struct{} {
	o.mu.Lock()
	defer o.mu.Unlock()
	more := o.from + int64(len(o.held)) - at // With the bytes that were dropped.
	if o.ended || more >= wire.MuchStreamText || gathered && more > 0 {
		return nil
	}
	return o.changed
}

// part is the answer at a position.
func (o *stream) part(at int64) (head wire.Stream, text []byte) {
	o.mu.Lock()
	defer o.mu.Unlock()
	// Another reader can have read on in the meantime: then the bytes between are not here either.
	head.Dropped = max(0, o.from-at)
	at += head.Dropped
	text = o.held[at-o.from:]
	if len(text) > wire.MaxStreamPart {
		n := wire.MaxStreamPart
		for n > wire.MaxStreamPart-utf8.UTFMax && !utf8.RuneStart(text[n]) {
			n--
		}
		text = text[:n]
	}
	text = slices.Clone(text)
	head.Next = at + int64(len(text))
	head.Ended = o.ended && head.Next == o.from+int64(len(o.held))
	return head, text
}

// endStream ends the stream of a program, and keeps the bound of the streams that ended. Called with no lock.
func (s *Server) endStream(o *stream) {
	if o == nil {
		return
	}
	o.end()
	s.mu.Lock()
	defer s.mu.Unlock()
	var ended []*stream
	see := func(o *stream) {
		if o == nil {
			return
		}
		o.mu.Lock()
		defer o.mu.Unlock()
		if o.ended && len(o.held) > 0 {
			ended = append(ended, o)
		}
	}
	for _, e := range s.effects {
		see(e.stream)
	}
	for _, sc := range s.scripts {
		for _, c := range sc.calls {
			see(c.stream)
		}
	}
	// The newest first: endedAt does not change after the end.
	slices.SortFunc(ended, func(a, b *stream) int { return b.endedAt.Compare(a.endedAt) })
	total := 0
	for _, o := range ended {
		o.mu.Lock()
		if total += cap(o.held); total > wire.MaxStreamsEnded {
			total -= cap(o.held)
			o.forget(len(o.held))
		}
		o.mu.Unlock()
	}
}

// streamOf is the stream of a path. isStream says that the path is one of a stream. o is nil when this Effector does
// not hold one there, and refusal is then the reason.
func (s *Server) streamOf(path string) (o *stream, refusal string, isStream bool) {
	path, isStream = strings.CutSuffix(path, "/stream")
	if !isStream {
		return nil, "", false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if id, n, ok := scriptRoute(path); ok && n > 0 {
		if sc := s.scripts[id]; sc != nil && sc.calls[n] != nil {
			return sc.calls[n].stream, noProgram, true
		}
		return nil, noProgram, true
	}
	if id, ok := strings.CutPrefix(path, "/effects/"); ok && s.effects[id] != nil {
		e := s.effects[id]
		// Each command that this replica started has one, but for `tail: 0`.
		if e.stream == nil && e.kind == wire.KindCommand && !e.early {
			return nil, noStream, true
		}
		return e.stream, noProgram, true
	}
	return nil, noProgram, true
}

// positionOf is the position of a query: -1 for none.
func positionOf(query string) (position int64, ok bool) {
	if query == "" {
		return -1, true
	}
	number, ok := strings.CutPrefix(query, "offset=")
	position, err := strconv.ParseInt(number, 10, 64)
	return position, ok && err == nil && position >= 0 && strconv.FormatInt(position, 10) == number
}

// serveStream answers one ask of a stream, or refuses it when there is none.
func (s *Server) serveStream(w http.ResponseWriter, r *http.Request, o *stream, refusal string) {
	if r.Method != http.MethodGet {
		s.reply(w, http.StatusMethodNotAllowed, wire.Refusal{Error: "GET"})
		return
	}
	if o == nil {
		s.reply(w, http.StatusNotFound, wire.Refusal{Error: refusal})
		return
	}
	position, ok := positionOf(r.URL.RawQuery)
	if ok {
		position, ok = o.at(position)
	}
	if !ok {
		s.reply(w, http.StatusBadRequest, wire.Refusal{
			Error: "the request is malformed: the query of a stream is `offset=` and a position that the stream came to"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), s.opts.Hold)
	defer cancel()
	gather := time.NewTimer(wire.StreamGather)
	defer gather.Stop()
	gathered := false
	for changed := o.waits(position, gathered); changed != nil && ctx.Err() == nil; changed = o.waits(position, gathered) {
		select {
		case <-changed:
		case <-gather.C:
			gathered = true
		case <-ctx.Done():
		}
	}
	if r.Context().Err() != nil {
		return
	}
	head, text := o.part(position)
	raw, err := wire.Encode(head)
	if err != nil {
		s.reply(w, http.StatusInternalServerError, wire.Refusal{Error: "the answer could not be encoded"})
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(wire.Head(raw))
	_, _ = w.Write(text)
}
