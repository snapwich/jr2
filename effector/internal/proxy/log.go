package proxy

import (
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"
)

// RefusalsPerSecond is the most refusal lines that `proxy` writes in one second (ADR-0084). The
// others are counted, and one line gives the count.
const RefusalsPerSecond = 20

// Log writes the lines of `proxy` (ADR-0059, "The log is a contract"). Each line is
// `jr2.custodian ` and key=value pairs. It never writes a header value, a body, a path, a query, a
// value or a Stand-in: its callers give it names, ports, reasons and statuses alone.
type Log struct {
	mu      sync.Mutex
	w       io.Writer
	window  time.Time
	n       int
	dropped int
	now     func() time.Time
}

// Bare as a value writes its key alone, as the word `dns` of a line of the resolver.
const Bare = "\x00bare"

// NewLog writes to w.
func NewLog(w io.Writer) *Log { return &Log{w: w, now: time.Now} }

// Line writes one line that is not a refusal: no limit applies.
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
		l.write([]string{"action", "refuse", "dropped", strconv.Itoa(l.dropped)})
		l.dropped = 0
	}
}

func (l *Log) write(kv []string) {
	var b strings.Builder
	b.WriteString("jr2.custodian")
	for i := 0; i+1 < len(kv); i += 2 {
		b.WriteByte(' ')
		b.WriteString(kv[i])
		if kv[i+1] == Bare {
			continue
		}
		b.WriteByte('=')
		b.WriteString(escape(kv[i+1]))
	}
	b.WriteByte('\n')
	_, _ = io.WriteString(l.w, b.String())
}

// escape writes each byte outside the letters of a host name and a few safe marks as `\ddd`, so a
// name from a Sandbox cannot add a field or a line to the log (ADR-0059). The text is cut at 300
// bytes.
func escape(s string) string {
	if len(s) > 300 {
		s = s[:300]
	}
	var b strings.Builder
	for _, c := range []byte(s) {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9',
			c == '.', c == '-', c == '_', c == '*', c == ':', c == ',', c == '/':
			b.WriteByte(c)
		default:
			fmt.Fprintf(&b, "\\%03d", c)
		}
	}
	return b.String()
}
