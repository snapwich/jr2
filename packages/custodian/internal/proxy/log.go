package proxy

import (
	"io"
	"sync"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/logline"
)

// RefusalsPerSecond is the most refusal lines that `proxy` writes in one second (ADR-0084). The
// others are counted, and one line gives the count.
const RefusalsPerSecond = 20

// logFamily is the family of the lines of `proxy`: `jr2.custodian`.
const logFamily = "custodian"

// Log writes the lines of `proxy` (ADR-0059, "The log is a contract") in the log form of ADR-0087:
// `jr2.custodian action=… <facts>`, made by package logline, which quotes, escapes and cuts each
// value, so that a name from a Sandbox cannot add a pair or a line. It never writes a header value,
// a body, a path, a query, a value or a Stand-in: its callers give it names, ports, reasons and
// statuses alone.
type Log struct {
	mu      sync.Mutex
	w       io.Writer
	window  time.Time
	n       int
	dropped int
	now     func() time.Time
}

// NewLog writes to w.
func NewLog(w io.Writer) *Log { return &Log{w: w, now: time.Now} }

// Line writes one line that is not a refusal: no limit applies. kv is a key, then its value, and
// so on, in the order of the form: action= first.
func (l *Log) Line(kv ...string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.write(kv)
}

// Refuse writes one refusal line, unless this second already had RefusalsPerSecond of them.
func (l *Log) Refuse(kv ...string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	if now.Sub(l.window) >= time.Second {
		l.flushLocked()
		l.window = now
		l.n = 0
	}
	if l.n >= RefusalsPerSecond {
		l.dropped++
		return
	}
	l.n++
	l.write(kv)
}

// Flush writes the count of the refusals that the limit held back, if any. A ticker calls it, so
// the count is written also when no refusal follows.
func (l *Log) Flush() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.now().Sub(l.window) >= time.Second {
		l.flushLocked()
	}
}

func (l *Log) flushLocked() {
	if l.dropped > 0 {
		logline.Write(l.w, logFamily, "action", "refuse", "dropped", l.dropped)
		l.dropped = 0
	}
}

func (l *Log) write(kv []string) {
	args := make([]any, len(kv))
	for i, s := range kv {
		args[i] = s
	}
	logline.Write(l.w, logFamily, args...)
}
