package commandkind

// A pinned Script (ADR-0068, ADR-0090): each program and each file call of it runs in one Command pod with no
// secret, on a clean clone of the commit that its input names. The pod and the clone are made as those of a command
// with a `pin` are (pod.go), and each program starts in the same way. Package server holds the Script by its id and
// each call by its number, so a call starts at most one time. EVERY ANSWER IS THE POD'S WORD.
//
// A path of a call, with each link resolved, is in one of the folders of the Script: the clone, the TMPDIR of its
// programs, or /tmp. The guest agent then opens it with no link on the way: a file beneath that folder, and the
// folder that a program starts in. So a program that puts a link there in the meantime makes the call fail, and the
// guest agent opens no file of its own.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/guestwire"
	"github.com/snapwich/jr2/packages/custodian/internal/proxy"
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// Script is a pinned Script whose Command pod is ready.
type Script struct {
	r       *PodRunner
	pod     *guestwire.Conn
	pathEnv string
	release func()
	once    sync.Once
	// writes counts the files that a write made before it moved each one to its name.
	writes atomic.Int64
}

// theProgram is a program of a Script in the words of an outcome.
const theProgram = "the program"

// stagingDir is the folder beneath the pod's work folder where a write makes its file, before it moves it to its name.
const stagingDir = "write"

// mostMs is the longest timeout that a time.Duration holds.
const mostMs = math.MaxInt64 / int64(time.Millisecond)

// withTimeout is ctx with a timeout of ms milliseconds, whose cause is why.
func withTimeout(ctx context.Context, ms int, why *timedOut) (context.Context, context.CancelFunc) {
	return context.WithTimeoutCause(ctx, time.Duration(min(int64(ms), mostMs))*time.Millisecond, why)
}

// ScriptFault says why an open that the wire takes can never start, or "".
func (r *PodRunner) ScriptFault(open *wire.ScriptOpen) string {
	if _, err := proxy.RepoHTTPSURL(open.URL); err != nil {
		return "the Repo's url is not one that the Repo cache takes: " + err.Error()
	}
	return ""
}

// OpenScript takes the Command pod of a pinned Script and checks its commit out there. It gives nil and the reason when
// it could not. ctx bounds the open alone. The caller closes the Script.
func (r *PodRunner) OpenScript(ctx context.Context, open *wire.ScriptOpen) (*Script, string) {
	run, cancel := withTimeout(ctx, open.TimeoutMs, &timedOut{what: "the open of the Script",
		before: "the clone was ready"})
	defer cancel()
	release, err := r.reserve(open.Value)
	if err != nil {
		return nil, err.Error()
	}
	s, why := r.openScript(run, open)
	if why != "" {
		release()
		return nil, why
	}
	s.release = release
	return s, ""
}

func (r *PodRunner) openScript(run context.Context, open *wire.ScriptOpen) (*Script, string) {
	sandbox, err := r.Sandbox(run)
	if err != nil {
		return nil, failure(run, "the Sandbox's guest agent is not connected", err)
	}
	pod, err := r.enter(run, open.Value)
	if err != nil {
		return nil, err.Error()
	}
	why := ""
	if err := pod.Mkdir(run, r.podRoot(), stagingDir); err != nil {
		why = failure(run, "the Command pod's folders could not be made", err)
	} else {
		_, why = r.fill(run, sandbox, pod, &wire.CommandPodSpec{
			Clone: &wire.CommandClone{Repo: open.Repo, URL: open.URL, Pin: open.Pin}})
	}
	if why != "" {
		if pod.IsDone() && run.Err() == nil {
			why = "the Command pod's connection ended before the clone was ready (" + why + ")"
		}
		return nil, why
	}
	return &Script{r: r, pod: pod, pathEnv: pod.Path(run)}, ""
}

// Done is closed when the connection to the pod ended: the guest agent then ends each program, and no call can run.
func (s *Script) Done() <-chan struct{} { return s.pod.Done() }

// Close ends the use of the pod. Its connection ends, so its guest agent ends each program, and it cannot connect
// again.
func (s *Script) Close() { s.once.Do(s.release) }

// Do runs one call to its end, and gives its state and the bytes of its answer in parts. When ctx ends, the process
// group of a program ends, and the state is `unknown`.
func (s *Script) Do(ctx context.Context, call *wire.ScriptCall, body []byte) (wire.ScriptCallState, [][]byte) {
	switch call.Call {
	case wire.CallProgram:
		return s.program(ctx, call, body)
	case wire.CallRead:
		content, err := s.read(ctx, call.Path, call.MaxOutput)
		if err != nil {
			return s.fileFault(err), nil
		}
		return settled(wire.ScriptAnswer{Call: wire.CallRead, Size: new(len(content))}), [][]byte{content}
	case wire.CallWrite:
		if err := s.write(ctx, call.Path, body); err != nil {
			return s.fileFault(err), nil
		}
		return settled(wire.ScriptAnswer{Call: wire.CallWrite}), nil
	}
	exists := true
	if _, _, err := s.find(ctx, s.abs(call.Path)); absent(err) {
		exists = false
	} else if err != nil {
		return s.fileFault(err), nil
	}
	return settled(wire.ScriptAnswer{Call: wire.CallExists, Exists: &exists}), nil
}

func settled(answer wire.ScriptAnswer) wire.ScriptCallState {
	return wire.ScriptCallState{State: wire.StateSettled, Answer: &answer}
}

func (s *Script) unknown(reason string) wire.ScriptCallState {
	return wire.ScriptCallState{State: wire.StateUnknown, Reason: s.r.Held.Scrubber().String(reason)}
}

// --- Programs ----------------------------------------------------------------------------------------

// program runs one program. Each stream of its output is scrubbed as it comes, BEFORE it is cut (ADR-0068).
func (s *Script) program(ctx context.Context, call *wire.ScriptCall, stdin []byte) (wire.ScriptCallState, [][]byte) {
	notStarted := func(reason string) wire.ScriptCallState {
		return settled(wire.ScriptAnswer{Call: wire.CallProgram, Outcome: wire.NotStarted,
			Reason: s.r.Held.Scrubber().String(reason)})
	}
	cwd, why, err := s.folder(ctx, call.Cwd)
	switch {
	case why != "":
		return notStarted(why), nil
	case err != nil:
		return s.unknown("the Command pod did not say whether the folder is there, and the program did not start: " +
			guestwire.Words(err.Error(), 300)), nil
	}
	podRoot := s.r.podRoot()
	spawn := guestwire.Spawn{Argv: call.Argv, Cwd: cwd, CwdNoLink: true, Env: map[string]string{"PATH": s.pathEnv,
		"HOME": path.Join(podRoot, homeDir), "TMPDIR": path.Join(podRoot, tmpDir)}}
	maps.Copy(spawn.Env, call.Env)
	if call.Stdin {
		if spawn.Stdin = stdin; stdin == nil {
			spawn.Stdin = []byte{} // An empty stdin is one too.
		}
	}
	scrubber := s.r.Held.Scrubber()
	stdout, stderr := newHalves(call.MaxOutput, scrubber), newHalves(call.MaxOutput, scrubber)
	run, cancel := withTimeout(ctx, call.TimeoutMs, &timedOut{what: theProgram, before: "the program started"})
	defer cancel()
	end := program(run, s.pod, theProgram, spawn, func(stream guestpb.OutputStream, data []byte) {
		if stream == guestpb.OutputStream_OUTPUT_STREAM_STDERR {
			stderr.write(data)
		} else {
			stdout.write(data)
		}
	})
	switch end.outcome {
	case wire.OutcomeUnknown:
		return s.unknown(end.reason), nil
	case wire.OutcomeNotStarted:
		return notStarted(end.reason), nil
	}
	out, outSize, outCut := stdout.take()
	errs, errsSize, errsCut := stderr.take()
	return settled(wire.ScriptAnswer{Call: wire.CallProgram, Outcome: end.outcome, Code: end.code, Signal: end.signal,
		Stdout: new(outSize), Stderr: new(errsSize), Cut: new(outCut || errsCut)}), append(out, errs...)
}

// folder is the folder that a program starts in, with each link resolved: cwd, or the clone when it is "". why says
// that no program can start there, and err that the pod did not tell.
func (s *Script) folder(ctx context.Context, cwd string) (folder, why string, err error) {
	kind, at, err := s.find(ctx, s.abs(cwd))
	if err == nil && kind != guestpb.StatKind_STAT_KIND_DIRECTORY {
		return "", "no folder " + guestwire.Words(cwd, 200) + ": it is a file", nil
	}
	var said *guestwire.Error
	switch {
	case absent(err):
		return "", "no folder " + guestwire.Words(cwd, 200), nil
	case errors.As(err, &said):
		return "", said.Message, nil
	case err != nil:
		return "", "", err
	}
	return at.full(), "", nil
}

// halves keeps one stream of a program to a bound: a longer one has its first half and its last half of the bound. It
// scrubs the stream before that. The connection's reader writes it, and the program's end reads it.
type halves struct {
	mu          sync.Mutex
	scrub       *scrub.Stream
	first, last int
	// head is the first half. tail is a ring of the last half: when it is full, its oldest byte is at `oldest`.
	head, tail []byte
	oldest     int
	size       int64
}

func newHalves(most int, s *scrub.Scrubber) *halves {
	return &halves{scrub: s.Stream(), first: most / 2, last: most - most/2}
}

func (h *halves) write(p []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.keep(h.scrub.Write(p))
}

func (h *halves) keep(p []byte) {
	h.size += int64(len(p))
	n := min(len(p), h.first-len(h.head))
	h.head, p = append(h.head, p[:n]...), p[n:]
	n = min(len(p), h.last-len(h.tail))
	h.tail, p = append(h.tail, p[:n]...), p[n:]
	for len(p) > 0 {
		n = copy(h.tail[h.oldest:], p)
		h.oldest, p = (h.oldest+n)%h.last, p[n:]
	}
}

// take is what the stream keeps, in parts and with no copy, the count of its bytes, and whether it is not the whole
// stream.
func (h *halves) take() (kept [][]byte, size int, cut bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.keep(h.scrub.Flush())
	size = len(h.head) + len(h.tail)
	return [][]byte{h.head, h.tail[h.oldest:], h.tail[:h.oldest]}, size, h.size > int64(size)
}

// --- Files -------------------------------------------------------------------------------------------

// place is a path beneath a root of the guest agent's safe file operations. rel is "" for the root itself.
type place struct{ root, rel string }

func (p place) full() string { return path.Join(p.root, p.rel) }

// abs is the absolute path of a path of a call, which is relative to the clone. It has no `.` and no `..`.
func (s *Script) abs(p string) string {
	if path.IsAbs(p) {
		return path.Clean(p)
	}
	return path.Join(s.r.podRoot(), checkoutDir, p)
}

// within gives the place of an absolute path that is in one of the Script's folders.
func (s *Script) within(p string) (place, bool) {
	podRoot, tmp := s.r.podRoot(), s.r.Tmp
	if tmp == "" {
		tmp = "/tmp"
	}
	for _, f := range []struct{ root, dir string }{{podRoot, checkoutDir}, {podRoot, tmpDir}, {tmp, ""}} {
		folder := path.Join(f.root, f.dir)
		if p == folder || strings.HasPrefix(p, folder+"/") {
			return place{root: f.root, rel: strings.TrimPrefix(strings.TrimPrefix(p, f.root), "/")}, true
		}
	}
	return place{}, false
}

// outside is the error of a path that is in none of the Script's folders.
func (s *Script) outside(p string) error {
	return &guestwire.Error{Code: "EACCES", Message: guestwire.Words(p, 200) + " is not in the clone of the commit, in " +
		path.Join(s.r.podRoot(), tmpDir) + " or in /tmp: a pinned Script uses no other folder (ADR-0090)"}
}

// find gives the kind and the place of what is at the absolute path p, with each link resolved.
func (s *Script) find(ctx context.Context, p string) (guestpb.StatKind, place, error) {
	if _, ok := s.within(p); !ok {
		return 0, place{}, s.outside(p)
	}
	kind, real, err := s.pod.Stat(ctx, p)
	if err != nil {
		return 0, place{}, err
	}
	at, ok := s.within(path.Clean(real))
	if !ok {
		return 0, place{}, s.outside(p)
	}
	return kind, at, nil
}

// absent says whether err is that nothing is at a path.
func absent(err error) bool { return guestwire.Is(err, "ENOENT") || guestwire.Is(err, "ENOTDIR") }

// fileFault is the state of a file call that failed: the guest agent's word, or `unknown` when none came.
func (s *Script) fileFault(err error) wire.ScriptCallState {
	var said *guestwire.Error
	if !errors.As(err, &said) {
		return s.unknown("the Command pod gave no answer to the file call: " + guestwire.Words(err.Error(), 300))
	}
	reason := said.Message
	if reason == "" {
		reason = said.Code
	}
	return settled(wire.ScriptAnswer{Call: wire.CallFailed, Error: said.Code, Reason: s.r.Held.Scrubber().String(reason)})
}

// notAFile is the error of a file call on something that is no regular file.
func notAFile(p string, kind guestpb.StatKind) error {
	if kind == guestpb.StatKind_STAT_KIND_DIRECTORY {
		return &guestwire.Error{Code: "EISDIR", Message: guestwire.Words(p, 200) + " is a folder"}
	}
	return &guestwire.Error{Code: "ENOTREG", Message: guestwire.Words(p, 200) + " is not a regular file"}
}

// read gives the content of a file of at most most bytes, scrubbed. It comes in parts, so its bound is not that of one
// frame of the guest agent.
func (s *Script) read(ctx context.Context, p string, most int) ([]byte, error) {
	kind, at, err := s.find(ctx, s.abs(p))
	if err != nil {
		return nil, err
	}
	if kind != guestpb.StatKind_STAT_KIND_FILE {
		return nil, notAFile(p, kind)
	}
	tooLarge := &guestwire.Error{Code: "ETOOLARGE",
		Message: fmt.Sprintf("%s is longer than %d bytes", guestwire.Words(p, 200), most)}
	from, err := s.pod.OpenStream(ctx, at.root, at.rel, int64(most))
	if err != nil {
		if guestwire.Is(err, tooLarge.Code) {
			err = tooLarge
		}
		return nil, err
	}
	defer func() { _ = from.Close() }()
	content, err := io.ReadAll(from)
	if guestwire.Is(err, tooLarge.Code) {
		return nil, tooLarge
	}
	if err != nil {
		return nil, err
	}
	// The name of a secret can be longer than its value.
	if content = s.r.Held.Scrubber().Bytes(content); len(content) > most {
		return nil, tooLarge
	}
	return content, nil
}

// write writes a file whole, and makes its missing folders. It makes a new file apart, and then moves it to its name
// in one step, so no program sees a part of it. The file is a new one with the mode of a file of `files`: the mode of
// one that was there is not kept.
func (s *Script) write(ctx context.Context, p string, content []byte) error {
	kind, at, err := s.find(ctx, s.abs(p))
	switch {
	case guestwire.Is(err, "ENOENT"):
		if at, err = s.newPlace(ctx, s.abs(p)); err != nil {
			return err
		}
	case err != nil:
		return err
	case kind != guestpb.StatKind_STAT_KIND_FILE:
		return notAFile(p, kind)
	}
	if dir := path.Dir(at.rel); dir != "." {
		if err := s.pod.Mkdir(ctx, at.root, dir); err != nil {
			return err
		}
	}
	staged := ".jr2-write-" + strconv.FormatInt(s.writes.Add(1), 10)
	if at.root == s.r.podRoot() {
		staged = path.Join(stagingDir, staged)
	}
	to, err := s.pod.CreateFile(ctx, at.root, staged, fileMode)
	if err != nil {
		return err
	}
	if _, err := to.Write(content); err != nil {
		to.Cancel()
		return err
	}
	if err := to.Close(); err != nil {
		return err
	}
	if err := s.pod.Replace(ctx, at.root, staged, at.rel); err != nil {
		if ctx.Err() == nil {
			_ = s.pod.Remove(ctx, at.root, staged)
		}
		return err
	}
	return nil
}

// newPlace is the place of a file that is not there: its nearest folder that is there, with its links resolved, and the
// names that are missing below that.
func (s *Script) newPlace(ctx context.Context, p string) (place, error) {
	missing := path.Base(p)
	for dir := path.Dir(p); ; dir = path.Dir(dir) {
		// It ends: a folder of the Script is there, or the path is above it and is refused.
		kind, at, err := s.find(ctx, dir)
		if guestwire.Is(err, "ENOENT") {
			missing = path.Join(path.Base(dir), missing)
			continue
		}
		if err != nil {
			return place{}, err
		}
		if kind != guestpb.StatKind_STAT_KIND_DIRECTORY {
			return place{}, &guestwire.Error{Code: "ENOTDIR", Message: guestwire.Words(dir, 200) + " is not a folder"}
		}
		return place{root: at.root, rel: path.Join(at.rel, missing)}, nil
	}
}
