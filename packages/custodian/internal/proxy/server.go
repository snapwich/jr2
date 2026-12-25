package proxy

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/dialguard"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
)

// Options are the bounds of a Server and the seams of its tests. No config sets a seam.
type Options struct {
	Stdout io.Writer
	KeyDir string
	// MaxConns bounds the connections of the ports of the Sandbox together. Default 1024.
	MaxConns int
	// IdleTimeout ends a stream that moved no byte for so long. Default 1 h (ADR-0059).
	IdleTimeout time.Duration
	// HelloTimeout bounds the read of the first request or the ClientHello. Default 10 s.
	HelloTimeout time.Duration
	// RawWait is the wait for a first byte on a port that has a raw host (ADR-0084: about 2 s).
	RawWait time.Duration
	// DNSRate and DNSBurst bound the queries of the resolver. Default 500 a second, burst 1000.
	DNSRate, DNSBurst int

	// Lookup replaces the system's lookup of an upstream's name (a test seam).
	Lookup dialguard.Lookup
	// GuardExempt are addresses that the dial guard passes (a test seam: its upstreams are on
	// loopback).
	GuardExempt []netip.Prefix
	// GuardOwn gives the addresses that the dial guard reads as the pod's own (a test seam: nil is
	// the addresses of the pod's interfaces, dialguard.Guard.Own).
	GuardOwn func() ([]netip.Addr, error)
	// UpstreamPort gives the port where an upstream of host:port listens (a test seam). It does
	// not apply to the cache, whose config states its port.
	UpstreamPort func(host string, port int) int

	// TurnWait is the longest wait of a fetch for its Repo's turn (ADR-0075: 30 s). TurnIdle is
	// how long a connection keeps a turn with no answer open. Defaults 30 s and 2 s.
	TurnWait, TurnIdle time.Duration
}

type infoKey struct{}

// connKey is the key of the connection of the Sandbox beneath TLS, in the context of a request.
type connKey struct{}

// Server is one `proxy`.
type Server struct {
	rules *Rules
	opts  Options
	log   *Log
	guard *dialguard.Guard
	ca    *CA
	roots *x509.CertPool

	pools *pools
	proxy *httputil.ReverseProxy

	conns   chan struct{}
	ready   atomic.Bool
	mu      sync.Mutex
	addrs   map[string]string
	closers []io.Closer
	servers []*http.Server
	dnsRate *bucket
	stop    chan struct{}
	wg      sync.WaitGroup

	interceptL *chanListener
	httpL      *chanListener

	turns     turns
	connTurns connTurns
	guest     guestTurns
	// guestBytes bounds the bytes of the bodies of the requests to the model in flight (maxGuestInFlight).
	guestBytes *byteBudget
	// guestAnswers bounds the bytes of the model's answers that wait for their clients (guestAnswerShared).
	guestAnswers *byteBudget
	// refusals are the counts of RouteRefusals (ADR-0087).
	refusals refusalCounts
}

// New checks what a Server needs: the roots and the bundle, and the Sandbox's CA.
func New(r *Rules, o Options) (*Server, error) {
	if o.Stdout == nil {
		o.Stdout = os.Stdout
	}
	if o.MaxConns == 0 {
		o.MaxConns = 1024
	}
	if o.IdleTimeout == 0 {
		o.IdleTimeout = time.Hour
	}
	if o.HelloTimeout == 0 {
		o.HelloTimeout = 10 * time.Second
	}
	if o.RawWait == 0 {
		o.RawWait = 2 * time.Second
	}
	if o.DNSRate == 0 {
		o.DNSRate, o.DNSBurst = 500, 1000
	}
	if o.TurnWait == 0 {
		o.TurnWait = 30 * time.Second
	}
	if o.TurnIdle == 0 {
		o.TurnIdle = 2 * time.Second
	}
	s := &Server{
		rules:        r,
		opts:         o,
		log:          NewLog(o.Stdout),
		guard:        &dialguard.Guard{Cluster: r.cluster, TestExempt: o.GuardExempt, Own: o.GuardOwn},
		conns:        make(chan struct{}, o.MaxConns),
		addrs:        map[string]string{},
		dnsRate:      newBucket(o.DNSRate, o.DNSBurst),
		stop:         make(chan struct{}),
		guest:        guestTurns{byID: map[string]*guestTurn{}, byHash: map[[32]byte]*guestTurn{}},
		guestBytes:   &byteBudget{free: maxGuestInFlight},
		guestAnswers: &byteBudget{free: guestAnswerShared},
	}
	s.refusals.boot = newBoot()
	roots, err := loadRoots(r.cfg.Roots, r.cfg.CABundle)
	if err != nil {
		return nil, err
	}
	s.roots = roots
	if r.sandbox {
		ca, err := OpenCA(o.KeyDir, r.InterceptedNames())
		if err != nil {
			return nil, err
		}
		s.ca = ca
	}
	s.pools = s.newPools()
	s.proxy = s.newReverseProxy()
	return s, nil
}

func loadRoots(roots, bundle string) (*x509.CertPool, error) {
	var pool *x509.CertPool
	if roots != "" {
		pool = x509.NewCertPool()
		b, err := os.ReadFile(roots)
		if err != nil || !pool.AppendCertsFromPEM(b) {
			return nil, fmt.Errorf("roots: %s holds no PEM certificate", roots)
		}
	} else {
		p, err := x509.SystemCertPool()
		if err != nil {
			p = x509.NewCertPool()
		}
		pool = p
	}
	if bundle != "" {
		b, err := os.ReadFile(bundle)
		if err != nil || !pool.AppendCertsFromPEM(b) {
			return nil, fmt.Errorf("caBundle: %s holds no PEM certificate", bundle)
		}
	}
	return pool, nil
}

// Addr is the bound address of a listener: "dns", "tls", "http", "port:<n>", "keys", "health",
// "harness".
func (s *Server) Addr(name string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.addrs[name]
}

// CA is the Sandbox's CA, or nil on the Instance Custodian.
func (s *Server) CA() *CA { return s.ca }

func (s *Server) listenTCP(name, addr string) (net.Listener, error) {
	l, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("listen.%s: %v", name, err)
	}
	s.mu.Lock()
	s.addrs[name] = l.Addr().String()
	s.closers = append(s.closers, l)
	s.mu.Unlock()
	return l, nil
}

func (s *Server) serveHTTP(l net.Listener, h http.Handler, connCtx func(context.Context, net.Conn) context.Context,
	connState func(net.Conn, http.ConnState)) {
	srv := &http.Server{
		Handler:           h,
		ReadHeaderTimeout: 30 * time.Second,
		IdleTimeout:       5 * time.Minute,
		MaxHeaderBytes:    64 << 10,
		// One HTTP/2 connection of a Sandbox opens at most this many streams, so at most this many
		// calls to upstreams at once.
		HTTP2:       &http.HTTP2Config{MaxConcurrentStreams: 100},
		ErrorLog:    log.New(io.Discard, "", 0),
		ConnContext: connCtx,
		ConnState:   connState,
	}
	s.mu.Lock()
	s.servers = append(s.servers, srv)
	s.mu.Unlock()
	s.wg.Go(func() { _ = srv.Serve(l) })
}

// Start binds each listener and serves. It returns when each one listens: then `proxy` is ready
// (ADR-0059: its rules are read, it has each leaf, and it listens on each port).
func (s *Server) Start() error {
	cfg := s.rules.cfg.Listen
	if s.rules.sandbox {
		if err := s.startSandbox(cfg); err != nil {
			s.Close()
			return err
		}
	}
	hl, err := s.listenTCP(listenHarness, cfg.Harness)
	if err != nil {
		s.Close()
		return err
	}
	s.serveHTTP(hl, http.HandlerFunc(s.serveHarness), nil, nil)
	health, err := s.listenTCP("health", cfg.Health)
	if err != nil {
		s.Close()
		return err
	}
	s.serveHTTP(health, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" || !s.ready.Load() {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}), nil, nil)
	s.wg.Go(func() {
		t := time.NewTicker(time.Second)
		defer t.Stop()
		for {
			select {
			case <-t.C:
				s.log.Flush()
			case <-s.stop:
				return
			}
		}
	})
	s.ready.Store(true)
	held := make([]string, 0, len(s.rules.secrets))
	for n := range s.rules.secrets {
		held = append(held, n)
		if _, err := s.rules.secrets[n].Value(); err != nil {
			// A bad value does not hold the pod back: each request that needs it is refused, with
			// this line's cause (ADR-0059).
			s.log.Line("action", "refuse", "secret", n, "reason", "value", "error", err.Error())
		}
	}
	for _, kv := range s.rules.skippedN {
		s.log.Line(kv...)
	}
	// The names in parts: a long list keeps each name (package logline).
	ready := []string{"action", "ready"}
	for _, v := range logline.Parts("secrets", joinSorted(held)) {
		ready = append(ready, v.(string))
	}
	s.log.Line(append(ready, "hosts", strconv.Itoa(len(s.rules.intercept)),
		"repos", strconv.Itoa(len(s.rules.repoList)))...)
	return nil
}

func (s *Server) startSandbox(cfg Listen) error {
	udp, dl, err := listenDNS(cfg.DNS)
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.addrs["dns"] = udp.LocalAddr().String()
	s.addrs["dns-tcp"] = dl.Addr().String()
	s.closers = append(s.closers, udp, dl)
	s.mu.Unlock()
	s.wg.Go(func() { s.serveUDP(udp) })
	s.wg.Go(func() { s.serveTCP(dl) })

	keys, err := s.listenTCP("keys", cfg.Keys)
	if err != nil {
		return err
	}
	body, _ := json.Marshal(map[string]string{"ca": string(s.ca.CertPEM)})
	s.serveHTTP(keys, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/keys" || r.Method != http.MethodGet {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	}), nil, nil)

	tagCtx := func(ctx context.Context, c net.Conn) context.Context {
		if tc, ok := c.(*tls.Conn); ok {
			c = tc.NetConn()
		}
		if t, ok := c.(*taggedConn); ok {
			return context.WithValue(context.WithValue(ctx, infoKey{}, t.info), connKey{}, net.Conn(t))
		}
		return ctx
	}
	s.interceptL = newChanListener(&net.TCPAddr{})
	s.httpL = newChanListener(&net.TCPAddr{})
	s.closers = append(s.closers, s.interceptL, s.httpL)
	// A connection of an Intercepted host can hold a Repo's fetch turn until it closes (ADR-0075).
	turnCtx := func(ctx context.Context, c net.Conn) context.Context {
		return context.WithValue(tagCtx(ctx, c), turnKey{}, s.connTurns.open(c))
	}
	s.serveHTTP(s.interceptL, http.HandlerFunc(s.serveIntercept), turnCtx, s.connTurns.state)
	s.serveHTTP(s.httpL, http.HandlerFunc(s.serveTunnelHTTP), tagCtx, nil)

	for _, p := range s.rules.Ports() {
		var name, addr string
		switch p {
		case 443:
			name, addr = "tls", cfg.TLS
		case 80:
			name, addr = listenHTTP, cfg.HTTP
		default:
			name, addr = "port:"+strconv.Itoa(p), s.rules.portAddr[p]
		}
		l, err := s.listenTCP(name, addr)
		if err != nil {
			return err
		}
		s.wg.Go(func() { s.accept(l, p) })
	}
	return nil
}

// listenDNS binds UDP and TCP on one port. With port 0 (a test), the port that UDP got may be
// taken for TCP, so it tries again.
func listenDNS(addr string) (net.PacketConn, net.Listener, error) {
	h, p, _ := net.SplitHostPort(addr)
	for try := 0; ; try++ {
		udp, err := net.ListenPacket("udp", addr)
		if err != nil {
			return nil, nil, fmt.Errorf("listen.dns: %v", err)
		}
		tcpAddr := addr
		if p == "0" {
			_, bp, _ := net.SplitHostPort(udp.LocalAddr().String())
			tcpAddr = net.JoinHostPort(h, bp)
		}
		l, err := net.Listen("tcp", tcpAddr)
		if err == nil {
			return udp, l, nil
		}
		_ = udp.Close()
		if p != "0" || try == 20 {
			return nil, nil, fmt.Errorf("listen.dns: %v", err)
		}
	}
}

// Close stops each listener and each server.
func (s *Server) Close() {
	s.mu.Lock()
	closers, servers := s.closers, s.servers
	s.closers, s.servers = nil, nil
	s.mu.Unlock()
	select {
	case <-s.stop:
	default:
		close(s.stop)
	}
	for _, c := range closers {
		_ = c.Close()
	}
	for _, srv := range servers {
		_ = srv.Close()
	}
	s.pools.CloseIdleConnections()
}

// accept takes the connections of one port of the Sandbox, within the connection limit.
func (s *Server) accept(l net.Listener, port int) {
	for {
		c, err := l.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			time.Sleep(10 * time.Millisecond)
			continue
		}
		select {
		case s.conns <- struct{}{}:
		default:
			s.log.Refuse("action", "refuse", "port", strconv.Itoa(port), "reason", "limit")
			_ = c.Close()
			continue
		}
		lc := &limitedConn{Conn: c, release: func() { <-s.conns }}
		go s.handle(newIdle(lc, s.opts.IdleTimeout), port)
	}
}

// handle reads the first bytes of a connection of the Sandbox and decides it (ADR-0084).
func (s *Server) handle(conn net.Conn, port int) {
	pr := s.rules.entries[port]
	ps := strconv.Itoa(port)
	br := bufio.NewReaderSize(conn, 4096)
	wait := s.opts.HelloTimeout
	if pr.raw != "" {
		wait = s.opts.RawWait
	}
	_ = conn.SetReadDeadline(time.Now().Add(wait))
	first, err := br.Peek(1)
	if err != nil {
		if isTimeout(err) && pr.raw != "" {
			// A protocol where the server speaks first: the port's one raw host.
			_ = conn.SetReadDeadline(time.Time{})
			s.tunnel(conn, nil, br, pr.raw, port)
			return
		}
		s.log.Refuse("action", "refuse", "port", ps, "reason", "no-bytes")
		_ = conn.Close()
		return
	}
	_ = conn.SetReadDeadline(time.Now().Add(s.opts.HelloTimeout))
	switch {
	case first[0] == 0x16 && port != 80:
		s.handleTLS(conn, br, port)
	case port != 443 && looksHTTP(br):
		// Port 443 carries TLS alone: plain HTTP there carries no name that TLS checked, and a
		// Tunneled host would get bytes that it reads as TLS (ADR-0084).
		_ = conn.SetReadDeadline(time.Time{})
		s.httpL.hand(&taggedConn{Conn: replay(conn, nil, br), info: connInfo{port: port}})
	case pr.raw != "":
		_ = conn.SetReadDeadline(time.Time{})
		s.tunnel(conn, nil, br, pr.raw, port)
	default:
		s.log.Refuse("action", "refuse", "port", ps, "reason", "not-tls")
		_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
		_, _ = io.WriteString(conn, "jr2 custodian: port "+ps+" carries "+carries(port)+" only\n")
		_ = conn.Close()
	}
}

// carries names what a port of the Sandbox carries (ADR-0084): 443 TLS, 80 HTTP, each other port
// both (and its one raw host, if it has one).
func carries(port int) string {
	switch port {
	case 443:
		return "TLS"
	case 80:
		return "HTTP"
	}
	return "TLS and HTTP"
}

// looksHTTP says whether the first bytes are an HTTP request line's start: a method, a space, and
// a request target that HTTP/1.1 permits (RFC 9112 §3.2): `/`, `*`, or an absolute `http://` or
// `https://` URI. A method and a space alone are not enough: a text protocol that speaks neither
// TLS nor HTTP can start the same way (a Redis inline command `SET k v`, IRC's `CAP LS`), and its
// connection goes to the port's raw host (ADR-0084).
func looksHTTP(br *bufio.Reader) bool {
	n := 1
	for ; n <= 8; n++ {
		b, err := br.Peek(n)
		if err != nil {
			return false
		}
		c := b[n-1]
		if c == ' ' {
			if n == 1 {
				return false
			}
			break
		}
		if c < 'A' || c > 'Z' {
			return false
		}
	}
	if n > 8 {
		return false
	}
	b, err := br.Peek(n + 1)
	if err != nil {
		return false
	}
	if t := b[n]; t == '/' || t == '*' {
		return true
	}
	// `http://` or `https://`, read one byte at a time, so a line that differs early is not held
	// for bytes that never come.
	at := n
	if !peekFold(br, &at, "http") {
		return false
	}
	if b, err := br.Peek(at + 1); err != nil {
		return false
	} else if b[at] == 's' || b[at] == 'S' {
		at++
	}
	return peekFold(br, &at, "://")
}

// peekFold says whether the bytes from *at are want, in any case, and moves *at past them. It
// peeks one byte at a time and stops at the first that differs.
func peekFold(br *bufio.Reader, at *int, want string) bool {
	for i := range len(want) {
		b, err := br.Peek(*at + 1)
		if err != nil || !strings.EqualFold(string(b[*at]), want[i:i+1]) {
			return false
		}
		*at++
	}
	return true
}

func (s *Server) handleTLS(conn net.Conn, br *bufio.Reader, port int) {
	ps := strconv.Itoa(port)
	name, seen, err := readHello(conn, br)
	if err != nil {
		s.log.Refuse("action", "refuse", "port", ps, "reason", "hello")
		_ = conn.Close()
		return
	}
	n, ok := normalName(name)
	if !ok {
		s.log.Refuse("action", "refuse", "target", name, "port", ps, "reason", "no-name")
		writeAlert(conn, alertUnrecognizedNam)
		_ = conn.Close()
		return
	}
	v, _ := s.rules.Decide(n, port)
	switch v {
	case refuse:
		s.refusals.egress.Add(1)
		s.log.Refuse("action", "refuse", "target", n, "port", ps, "reason", "not-listed")
		writeAlert(conn, alertUnrecognizedNam)
		_ = conn.Close()
	case intercept:
		_ = conn.SetReadDeadline(time.Time{})
		leaf := s.ca.Leaf(n)
		tc := tls.Server(&taggedConn{Conn: replay(conn, seen, br), info: connInfo{port: port, name: n}}, &tls.Config{
			Certificates:           []tls.Certificate{*leaf},
			MinVersion:             tls.VersionTLS12,
			NextProtos:             []string{"h2", "http/1.1"},
			SessionTicketsDisabled: true,
		})
		// The handshake runs here, within the bound of a hello: the HTTP server would give it no
		// bound of its own, and a client that stops in it would hold its place in the limit.
		_ = conn.SetDeadline(time.Now().Add(s.opts.HelloTimeout))
		if err := tc.Handshake(); err != nil {
			s.log.Refuse("action", "refuse", "target", n, "port", ps, "reason", "handshake")
			_ = tc.Close()
			return
		}
		_ = conn.SetDeadline(time.Time{})
		s.interceptL.hand(tc)
	case tunnel:
		_ = conn.SetReadDeadline(time.Time{})
		s.tunnel(conn, seen, br, n, port)
	}
}

// tunnel dials name:port through the dial guard and carries the bytes (a Tunneled host, or a
// port's raw host).
func (s *Server) tunnel(conn net.Conn, seen []byte, br *bufio.Reader, name string, port int) {
	ps := strconv.Itoa(port)
	_, exact := s.rules.Decide(name, port)
	if s.rules.entries[port].raw == name {
		exact = true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	up, err := s.dial(ctx, name, port, exact)
	cancel()
	if err != nil {
		reason, alert := "unreachable", byte(alertInternalError)
		if dialguard.IsRefused(err) {
			reason, alert = "guard", alertAccessDenied
			s.refusals.dialGuard.Add(1)
		}
		s.log.Refuse("action", "refuse", "target", name, "port", ps, "reason", reason)
		if seen != nil {
			writeAlert(conn, alert)
		}
		_ = conn.Close()
		return
	}
	s.log.Line("action", "tunnel", "target", name, "port", ps)
	splice(replay(conn, seen, br), up)
}

// dial opens a connection to host:port through the dial guard.
func (s *Server) dial(ctx context.Context, host string, port int, exact bool) (net.Conn, error) {
	p := port
	if s.opts.UpstreamPort != nil {
		p = s.opts.UpstreamPort(host, port)
	}
	c, err := s.guard.Dial(ctx, s.opts.Lookup, host, p, exact)
	if err != nil {
		return nil, err
	}
	return newIdle(c, s.opts.IdleTimeout), nil
}

func joinSorted(xs []string) string {
	slices.Sort(xs)
	return strings.Join(xs, ",")
}
