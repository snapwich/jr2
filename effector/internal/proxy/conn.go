package proxy

import (
	"errors"
	"io"
	"net"
	"sync"
	"time"
)

// connInfo is what a connection of the Sandbox is for: its port and, once known, its name.
type connInfo struct {
	port int
	name string
}

// taggedConn carries a connection's info to the HTTP server that serves it.
type taggedConn struct {
	net.Conn
	info connInfo
}

func (c *taggedConn) NetConn() net.Conn { return c.Conn }

// limitedConn gives its place in the connection limit back once, at its first Close.
type limitedConn struct {
	net.Conn
	once    sync.Once
	release func()
}

func (c *limitedConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(c.release)
	return err
}

func (c *limitedConn) NetConn() net.Conn { return c.Conn }

// idleConn ends a stream that moved no byte for idle (ADR-0059: an idle stream has an hour). A
// deadline that a user of the connection sets still applies, when it is earlier.
type idleConn struct {
	net.Conn
	idle time.Duration
	mu   sync.Mutex
	rd   time.Time
	wd   time.Time
}

func newIdle(c net.Conn, idle time.Duration) *idleConn { return &idleConn{Conn: c, idle: idle} }

func earliest(set time.Time, d time.Duration) time.Time {
	t := time.Now().Add(d)
	if !set.IsZero() && set.Before(t) {
		return set
	}
	return t
}

func (c *idleConn) Read(p []byte) (int, error) {
	c.mu.Lock()
	_ = c.Conn.SetReadDeadline(earliest(c.rd, c.idle))
	c.mu.Unlock()
	return c.Conn.Read(p)
}

func (c *idleConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	_ = c.Conn.SetWriteDeadline(earliest(c.wd, c.idle))
	c.mu.Unlock()
	return c.Conn.Write(p)
}

func (c *idleConn) SetDeadline(t time.Time) error {
	c.mu.Lock()
	c.rd, c.wd = t, t
	c.mu.Unlock()
	return c.Conn.SetDeadline(t)
}

func (c *idleConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	c.rd = t
	c.mu.Unlock()
	return c.Conn.SetReadDeadline(t)
}

func (c *idleConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	c.wd = t
	c.mu.Unlock()
	return c.Conn.SetWriteDeadline(t)
}

func (c *idleConn) NetConn() net.Conn { return c.Conn }

func (c *replayConn) NetConn() net.Conn { return c.Conn }

// closeWrite ends the write side of c, through each wrapper, so a half close passes a tunnel.
func closeWrite(c net.Conn) {
	for c != nil {
		if cw, ok := c.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
			return
		}
		u, ok := c.(interface{ NetConn() net.Conn })
		if !ok {
			return
		}
		c = u.NetConn()
	}
}

// splice carries bytes both ways until both ends are done, and closes both.
func splice(a, b net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	one := func(dst, src net.Conn) {
		defer wg.Done()
		_, err := io.Copy(dst, src)
		if err != nil {
			// An error (an idle end, a reset) ends both ways.
			_ = a.Close()
			_ = b.Close()
			return
		}
		closeWrite(dst)
	}
	go one(a, b)
	go one(b, a)
	wg.Wait()
	_ = a.Close()
	_ = b.Close()
}

// chanListener is a net.Listener that serves the connections that `proxy` hands to it, after it
// read their first bytes.
type chanListener struct {
	ch   chan net.Conn
	done chan struct{}
	once sync.Once
	addr net.Addr
}

func newChanListener(addr net.Addr) *chanListener {
	return &chanListener{ch: make(chan net.Conn), done: make(chan struct{}), addr: addr}
}

func (l *chanListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.ch:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *chanListener) hand(c net.Conn) {
	select {
	case l.ch <- c:
	case <-l.done:
		_ = c.Close()
	}
}

func (l *chanListener) Close() error {
	l.once.Do(func() { close(l.done) })
	return nil
}

func (l *chanListener) Addr() net.Addr { return l.addr }

func isTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}
