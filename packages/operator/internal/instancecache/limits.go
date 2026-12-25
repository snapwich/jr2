/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"net"
	"sync"
	"time"
)

// maxCallers bounds the callers that the cache keeps a record of. Past it,
// the records of callers with nothing open are dropped.
const maxCallers = 4096

// callers holds what the cache bounds for each caller: its requests that run,
// its rate, its open connections. A caller is the address of a connection.
type callers struct {
	lim   Limits
	mu    sync.Mutex
	m     map[string]*callerState
	conns int
}

type callerState struct {
	sem    chan struct{}
	tokens float64
	last   time.Time
	conns  int
	busy   int
}

func newCallers(l Limits) *callers { return &callers{lim: l, m: map[string]*callerState{}} }

// get gives the caller's record; the caller of get holds c.mu.
func (c *callers) get(caller string) *callerState {
	st := c.m[caller]
	if st == nil {
		if len(c.m) >= maxCallers {
			for k, v := range c.m {
				if v.conns == 0 && v.busy == 0 {
					delete(c.m, k)
				}
			}
		}
		st = &callerState{sem: make(chan struct{}, max(c.lim.PerCaller, 1)), tokens: float64(c.lim.Burst)}
		c.m[caller] = st
	}
	return st
}

// allow takes one token of the caller's bucket.
func (c *callers) allow(caller string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	st := c.get(caller)
	if !st.last.IsZero() {
		st.tokens = min(float64(c.lim.Burst), st.tokens+now.Sub(st.last).Seconds()*c.lim.Rate)
	}
	st.last = now
	if st.tokens < 1 {
		return false
	}
	st.tokens--
	return true
}

// hold marks the caller busy, so its record is not dropped while it waits or
// runs, and gives its semaphore. The caller of hold ends with busy(-1).
func (c *callers) hold(caller string) chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	st := c.get(caller)
	st.busy++
	return st.sem
}

func (c *callers) busy(caller string, n int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.get(caller).busy += n
}

// wrap bounds the open connections of each caller and of all: a connection
// past a bound is closed at once.
func (c *callers) wrap(ln net.Listener) net.Listener { return &boundedListener{Listener: ln, c: c} }

type boundedListener struct {
	net.Listener
	c *callers
}

func (l *boundedListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		caller := callerOf(conn.RemoteAddr().String())
		l.c.mu.Lock()
		st := l.c.get(caller)
		if st.conns >= l.c.lim.ConnsPerCaller || l.c.conns >= l.c.lim.Conns {
			l.c.mu.Unlock()
			_ = conn.Close()
			continue
		}
		st.conns++
		l.c.conns++
		l.c.mu.Unlock()
		return &countedConn{Conn: conn, c: l.c, caller: caller}, nil
	}
}

type countedConn struct {
	net.Conn
	c      *callers
	caller string
	once   sync.Once
}

func (c *countedConn) Close() error {
	c.once.Do(func() {
		c.c.mu.Lock()
		c.c.get(c.caller).conns--
		c.c.conns--
		c.c.mu.Unlock()
	})
	return c.Conn.Close()
}
