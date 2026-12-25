// Package connector is the connector that the Effector serves on the pod's loopback for one call
// of git and git-lfs (ADR-0068): their `http.proxy`. git and git-lfs do not dial for themselves:
// each connection that they open is a CONNECT (for https) or a request in absolute form (for http)
// to this connector, which dials the target through the dial guard (ADR-0059). So the guard judges
// the dials of git and git-lfs as it judges the Effector's own.
//
// The connector reads no proxy from the environment and forwards to no other proxy. A request
// that is not a CONNECT and not an http request in absolute form is refused: only a client that
// was told to use a proxy sends one, so a request of another form is not git's.
package connector

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/dialguard"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
)

// maxConns bounds the connections of one connector at once: one call of git opens a few.
const maxConns = 16

// maxHead bounds the bytes of a request's head (its request line and its headers) that the
// connector reads. A head of git or git-lfs is far smaller; an http.extraHeader with a token
// is some kilobytes.
const maxHead = 64 << 10

// headTimeout bounds the read of a request's head, and dialTimeout each dial.
const (
	headTimeout = 30 * time.Second
	dialTimeout = 30 * time.Second
)

// Options configure one connector.
type Options struct {
	// Guard judges each dial. nil is the zero Guard.
	Guard *dialguard.Guard
	// Lookup gives the addresses of a name. nil is dialguard.SystemLookup: the name as it is written.
	Lookup dialguard.Lookup
	// Exact says, for each host, whether the config names it exactly (ADR-0059): the push url's
	// own host, or the Repo cache's address. nil is never.
	Exact func(host string) bool
	// Log, when set, gets one log line (package logline) for each dial that the connector refuses.
	Log func(line string)
}

// Connector is one connector, for one call.
type Connector struct {
	ln    net.Listener
	opts  Options
	wg    sync.WaitGroup
	slots chan struct{}
	// ctx ends each dial in flight when Close cancels it.
	ctx    context.Context
	cancel context.CancelFunc

	mu      sync.Mutex
	conns   map[net.Conn]struct{}
	closed  bool
	refused []string
}

// Start serves a connector on 127.0.0.1, on a port that the kernel gives.
func Start(opts Options) (*Connector, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	if opts.Guard == nil {
		opts.Guard = &dialguard.Guard{}
	}
	c := &Connector{ln: ln, opts: opts, slots: make(chan struct{}, maxConns), conns: map[net.Conn]struct{}{}}
	c.ctx, c.cancel = context.WithCancel(context.Background())
	c.wg.Go(c.accept)
	return c, nil
}

// URL is the value of `http.proxy` for git and git-lfs.
func (c *Connector) URL() string { return "http://" + c.ln.Addr().String() }

// Refused are the words of each dial that the guard refused, or whose lookup failed, in order:
// what a call's reason names when git or git-lfs failed on it.
func (c *Connector) Refused() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.refused...)
}

// Close stops the connector, ends each dial in flight, and ends each connection that it carries.
func (c *Connector) Close() {
	_ = c.ln.Close()
	c.cancel()
	c.mu.Lock()
	c.closed = true
	for conn := range c.conns {
		_ = conn.Close()
	}
	c.mu.Unlock()
	c.wg.Wait()
}

func (c *Connector) track(conn net.Conn) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		_ = conn.Close()
		return false
	}
	c.conns[conn] = struct{}{}
	return true
}

func (c *Connector) untrack(conn net.Conn) {
	c.mu.Lock()
	delete(c.conns, conn)
	c.mu.Unlock()
	_ = conn.Close()
}

func (c *Connector) refuse(words string) {
	c.mu.Lock()
	if len(c.refused) < 16 && !slices.Contains(c.refused, words) {
		c.refused = append(c.refused, words)
	}
	c.mu.Unlock()
	if c.opts.Log != nil {
		c.opts.Log(logline.Line("connector", "action", "refuse", "error", words))
	}
}

func (c *Connector) accept() {
	for {
		conn, err := c.ln.Accept()
		if err != nil {
			return
		}
		select {
		case c.slots <- struct{}{}:
		default:
			_ = conn.Close()
			continue
		}
		c.wg.Go(func() {
			defer func() { <-c.slots }()
			if c.track(conn) {
				defer c.untrack(conn)
				c.serve(conn)
			}
		})
	}
}

// answer writes a status line with no body and ends the connection. The words go in the reason
// phrase, which a Go client (git-lfs) puts in its error.
func answer(conn net.Conn, code int, words string) {
	words = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, words)
	_, _ = fmt.Fprintf(conn, "HTTP/1.1 %d %s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", code, words)
}

// serve carries one connection of git or git-lfs.
func (c *Connector) serve(conn net.Conn) {
	_ = conn.SetReadDeadline(time.Now().Add(headTimeout))
	head := &headReader{r: conn, left: maxHead}
	br := bufio.NewReaderSize(head, 4096)
	req, err := http.ReadRequest(br)
	if err != nil {
		if head.left == 0 {
			answer(conn, http.StatusRequestHeaderFieldsTooLarge,
				fmt.Sprintf("the head of the request is larger than %d bytes", maxHead))
		}
		return
	}
	// The head is read: the bytes after it (a tunnel's, a body) are not bounded here.
	head.left = -1
	var host, port string
	switch {
	case req.Method == http.MethodConnect:
		host, port, err = net.SplitHostPort(req.Host)
	case req.URL.Scheme == "http" && req.URL.Host != "":
		host, port = req.URL.Hostname(), req.URL.Port()
		if port == "" {
			port = "80"
		}
	default:
		answer(conn, http.StatusMethodNotAllowed, "the connector carries CONNECT and an http request in absolute form alone")
		return
	}
	n, perr := strconv.Atoi(port)
	if err != nil || host == "" || perr != nil || n < 1 || n > 65535 {
		answer(conn, http.StatusBadRequest, "the connector reads no host and port in the request")
		return
	}
	exact := c.opts.Exact != nil && c.opts.Exact(host)
	ctx, cancel := context.WithTimeout(c.ctx, dialTimeout)
	up, err := c.opts.Guard.Dial(ctx, c.opts.Lookup, host, n, exact)
	cancel()
	if err != nil {
		var le *dialguard.LookupError
		switch {
		case dialguard.IsRefused(err):
			words := fmt.Sprintf("%s for %s", err.Error(), net.JoinHostPort(host, port))
			c.refuse(words)
			answer(conn, http.StatusForbidden, words)
		case errors.As(err, &le):
			c.refuse(le.Error())
			answer(conn, http.StatusBadGateway, le.Error())
		default:
			answer(conn, http.StatusBadGateway, "the connector could not connect to "+net.JoinHostPort(host, port))
		}
		return
	}
	if !c.track(up) {
		return
	}
	defer c.untrack(up)
	_ = conn.SetReadDeadline(time.Time{})
	if req.Method == http.MethodConnect {
		if _, err := io.WriteString(conn, "HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
			return
		}
		pipe(conn, br, up)
		return
	}
	// One request for each connection: a second one could name another host, which this upstream
	// is not.
	for k := range req.Header {
		if strings.HasPrefix(strings.ToLower(k), "proxy-") {
			req.Header.Del(k)
		}
	}
	req.Host = req.URL.Host
	req.Close = true
	if err := req.Write(up); err != nil {
		return
	}
	_, _ = io.Copy(conn, up)
}

// headReader reads at most left bytes of r, then gives io.EOF; left -1 is no bound.
type headReader struct {
	r    io.Reader
	left int64
}

func (h *headReader) Read(p []byte) (int, error) {
	if h.left == 0 {
		return 0, io.EOF
	}
	if h.left > 0 && int64(len(p)) > h.left {
		p = p[:h.left]
	}
	n, err := h.r.Read(p)
	if h.left > 0 {
		h.left -= int64(n)
	}
	return n, err
}

// pipe copies both ways until one side ends, then ends both.
func pipe(client net.Conn, br *bufio.Reader, up net.Conn) {
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(up, br); done <- struct{}{} }()
	go func() { _, _ = io.Copy(client, up); done <- struct{}{} }()
	<-done
	_ = client.Close()
	_ = up.Close()
	<-done
}
