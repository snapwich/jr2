package proxy

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/http/httputil"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/dialguard"
)

// The schemes of an upstream, and the name of the Harness's listener (in the config's `listen` and
// as the port in a log line).
const (
	schemeHTTP    = "http"
	schemeHTTPS   = "https"
	listenHarness = "harness"
	listenHTTP    = "http"
)

// methods are what an Intercepted host is sent. TRACE is not: a server that answers it echoes the
// request, the swapped value among it, back to the Agent (ADR-0059).
var methods = []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"}

// call is one request that `proxy` makes for a caller: where it goes and what the log says.
type call struct {
	label  string // the target in the log and in each answer: a name, name:port or a target's id
	scheme string
	host   string
	port   int
	path   string // the normal path, with the target's base before it
	// rawPath is the path as the client wrote it, its dot segments removed, for a host where jr2
	// does not judge the path; "" sends path, encoded again.
	rawPath string
	query   string
	exact   bool
	// harness says that the Harness's listener made the call. With exact, it chooses the pool.
	harness bool
	// cache says that the call goes to the Instance's cache, for the Repo repo (ADR-0053). turn is
	// the connection's fetch turn, for a git-upload-pack; turnHeld says that the answer holds it.
	cache    bool
	repo     *repo
	turn     *connTurn
	turnHeld bool
	// guest is the call of a guest harness's model, whose answers are counted (guest_turn.go).
	guest *guestCall
	// extra are more key=value pairs of the log line.
	extra []string

	mu      sync.Mutex
	sent    bool
	tlsErr  error
	status  int
	secrets []string
}

type callKey struct{}

func (c *call) setStatus(n int) {
	c.mu.Lock()
	c.status = n
	c.mu.Unlock()
}

// refuse answers a request that `proxy` refused, and logs it. The body names the target and the
// reason, never a value.
func (s *Server) refuse(w http.ResponseWriter, label, port string, status int, reason, text string, extra ...string) {
	s.log.Refuse("action", "refuse", "target", label, "port", port, "reason", reason, "status", strconv.Itoa(status))
	for i := 0; i+1 < len(extra); i += 2 {
		w.Header().Set(extra[i], extra[i+1])
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Connection", "close")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, "jr2 custodian: "+text+"\n")
}

// cleanPath reads the path of a request as an upstream would (ADR-0059): an encoded `.` or `\`
// and a control byte are refused, `\` is read as `/`, a segment whose part before `;` is `.` or
// `..` is a dot segment (Tomcat reads `..;` as `..`), and the dot segments are removed. judged says
// that jr2 judges the path on this host (a Held secret's `paths`, a Repo's routes, a target of the
// config): there an encoded `/` and a double-encoded `.`, `/` or `\` (`%252e`, `%25%32%65`) are refused too, so
// no upstream reads a path other than the one that jr2 judged. On another host an encoded `/` is
// part of its segment, as an npm registry (`/@scope%2fpkg`) and GitLab (`group%2frepo`) read it.
//
// p is the decoded path, which `paths` and the Repo routes judge. raw is the same path as the client
// wrote it, its dot segments removed: on a host where jr2 does not judge the path, the upstream gets
// raw, so an encoded `/` is neither decoded nor encoded again.
func cleanPath(path string, judged bool) (p, raw string, err error) {
	if !strings.HasPrefix(path, "/") {
		return "", "", errors.New("the path does not start with /")
	}
	low := strings.ToLower(path)
	refused := []string{"%2e", "%5c"}
	if judged {
		refused = append(refused, "%2f")
	}
	for _, e := range refused {
		if strings.Contains(low, e) {
			return "", "", errors.New("an encoded /, . or \\ in the path")
		}
	}
	dec, err := url.PathUnescape(path)
	if err != nil {
		return "", "", errors.New("the path is not valid percent-encoding")
	}
	if judged {
		// The path decoded once shows each double-encoded form, also one whose hex digits are
		// encoded (`%25%32%65` is `%2e`). An encoded `%` before `25` is a third encoding.
		lowDec := strings.ToLower(dec)
		for _, e := range []string{"%2e", "%2f", "%5c", "%25"} {
			if strings.Contains(lowDec, e) {
				return "", "", errors.New("a double-encoded /, . or \\ in the path")
			}
		}
	}
	for _, c := range []byte(dec) {
		if c < 0x20 || c == 0x7f {
			return "", "", errors.New("a control byte in the path")
		}
	}
	// A `\` here is the client's own byte: `%5c` is refused above.
	segs := strings.Split(strings.ReplaceAll(path, "\\", "/")[1:], "/")
	out := make([]string, 0, len(segs))
	for i, seg := range segs {
		d, _ := url.PathUnescape(seg)
		base, _, _ := strings.Cut(d, ";")
		last := i == len(segs)-1
		switch base {
		case ".":
			if last {
				out = append(out, "")
			}
			continue
		case "..":
			if len(out) > 0 {
				out = out[:len(out)-1]
			}
			if last {
				out = append(out, "")
			}
			continue
		}
		out = append(out, seg)
	}
	raw = encodeRest("/" + strings.Join(out, "/"))
	p, _ = url.PathUnescape(raw)
	return p, raw, nil
}

// encodeRest encodes each byte of a raw path that a URL's path must hold encoded (`{`, `"`, a byte
// above 0x7f) and keeps each `%XX` as it is. Go's URL drops a RawPath that holds such a byte and
// encodes the decoded path again, which makes an encoded `/` a real one; the result of encodeRest is
// a RawPath that Go keeps, so an encoded `/` goes upstream as the client wrote it (ADR-0059).
func encodeRest(raw string) string {
	var b strings.Builder
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c == '%' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' ||
			strings.IndexByte("-._~!$&'()*+,;=:@/[]", c) >= 0 {
			b.WriteByte(c)
			continue
		}
		const hex = "0123456789ABCDEF"
		b.Write([]byte{'%', hex[c>>4], hex[c&15]})
	}
	return b.String()
}

// gate is the check of one request toward an Intercepted host or a target of the Harness, and the
// swap (ADR-0059). It gives false when it answered the request itself.
type gate struct {
	label string
	port  string
	bound []*secret
	open  bool
	path  string // the normal path, for `paths`
}

func (s *Server) check(w http.ResponseWriter, r *http.Request, g gate, c *call) bool {
	creds := slices.Clone(CredentialHeaders)
	for _, sec := range g.bound {
		for _, h := range sec.headers {
			if !slices.Contains(creds, h) {
				creds = append(creds, h)
			}
		}
	}
	sent := false
	for _, h := range creds {
		vs := r.Header.Values(h)
		if len(vs) > 1 {
			s.refuse(w, g.label, g.port, http.StatusBadRequest, "credential", g.label+" got header "+h+" more than once")
			return false
		}
		if len(vs) == 1 {
			sent = true
		}
	}
	done := map[string]bool{}
	var names []string
	for _, sec := range g.bound {
		for _, h := range sec.headers {
			if done[h] {
				continue
			}
			v := r.Header.Get(h)
			if v == "" {
				continue
			}
			out, need, err := sec.swap(v)
			if !need {
				continue
			}
			if errors.Is(err, errGuessBound) {
				s.refuse(w, g.label, g.port, http.StatusTooManyRequests, "guesses",
					g.label+" got more than "+strconv.Itoa(guessBurst)+" Basic credentials of "+sec.name+
						" that were wrong: "+strconv.Itoa(guessRate)+" more is checked each second",
					"Retry-After", "1")
				return false
			}
			if err != nil {
				s.log.Refuse("action", "refuse", "target", g.label, "port", g.port, "secret", sec.name,
					"reason", "value", "status", "503")
				w.Header().Set("Content-Type", "text/plain; charset=utf-8")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = io.WriteString(w, "jr2 custodian: "+err.Error()+"\n")
				return false
			}
			if !sec.pathAllowed(g.path) {
				s.refuse(w, g.label, g.port, http.StatusForbidden, "path", sec.name+" may not be sent to this path of "+g.label)
				return false
			}
			r.Header.Set(h, out)
			done[h] = true
			names = append(names, sec.name)
		}
	}
	for _, h := range creds {
		if !done[h] {
			r.Header.Del(h)
		}
	}
	if len(names) == 0 && !g.open && len(g.bound) > 0 {
		if !sent {
			for _, sec := range g.bound {
				if sec.basic {
					s.refuse(w, g.label, g.port, http.StatusUnauthorized, "basic", g.label+" needs a credential",
						"WWW-Authenticate", `Basic realm="jr2"`)
					return false
				}
			}
		}
		var wanted, where []string
		for _, sec := range g.bound {
			wanted = append(wanted, sec.name)
			for _, h := range sec.headers {
				if !slices.Contains(where, h) {
					where = append(where, h)
				}
			}
		}
		s.refuse(w, g.label, g.port, http.StatusForbidden, "stand-in",
			g.label+" needs the stand-in of "+strings.Join(wanted, ", ")+" in "+strings.Join(where, ", "))
		return false
	}
	c.secrets = names
	return true
}

// common checks each request toward an Intercepted host or a target of the Harness: the method,
// a protocol upgrade, a header name with `_`, and the path. It gives the normal path and the query.
func (s *Server) common(w http.ResponseWriter, r *http.Request, label, port string,
	judged bool) (string, string, bool) {
	if !slices.Contains(methods, r.Method) {
		s.refuse(w, label, port, http.StatusMethodNotAllowed, "method",
			label+" takes GET, HEAD, POST, PUT, PATCH, DELETE or OPTIONS here")
		return "", "", false
	}
	if r.Header.Get("Upgrade") != "" {
		s.refuse(w, label, port, http.StatusNotImplemented, "upgrade", label+" takes no protocol upgrade here")
		return "", "", false
	}
	for k := range r.Header {
		if strings.Contains(k, "_") {
			s.refuse(w, label, port, http.StatusBadRequest, "header", "a header name with _")
			return "", "", false
		}
	}
	raw := r.RequestURI
	if raw == "*" || !strings.HasPrefix(raw, "/") {
		s.refuse(w, label, port, http.StatusBadRequest, "path", "the request target is not a path")
		return "", "", false
	}
	raw, _, _ = strings.Cut(raw, "?")
	p, raw, err := cleanPath(raw, judged)
	if err != nil {
		s.refuse(w, label, port, http.StatusBadRequest, "path", err.Error())
		return "", "", false
	}
	return p, raw, true
}

// serveIntercept serves one request of a Sandbox toward an Intercepted host, its TLS ended.
func (s *Server) serveIntercept(w http.ResponseWriter, r *http.Request) {
	info, _ := r.Context().Value(infoKey{}).(connInfo)
	if info.name == GuestModelName {
		// Only a config with guestModel makes the name an Intercepted host, on 443 alone.
		s.serveGuestModel(w, r)
		return
	}
	label := info.name
	if info.port != 443 {
		label = net.JoinHostPort(info.name, strconv.Itoa(info.port))
	}
	port := strconv.Itoa(info.port)
	hp := hostPort{info.name, info.port}
	p, raw, ok := s.common(w, r, label, port, s.rules.judged(hp))
	if !ok {
		return
	}
	host := strings.ToLower(r.Host)
	if h, hp, err := net.SplitHostPort(host); err == nil && hp == port {
		host = h
	}
	host = strings.TrimSuffix(host, ".")
	// Each permitted name has one address, so a client could send two names on one connection; each
	// leaf names one host, and a request for another name gets 421 (ADR-0059).
	if host != info.name {
		s.refuse(w, label, port, http.StatusMisdirectedRequest, "host", "Host does not name "+label)
		return
	}
	if s.serveRepo(w, r, label, port, hp, p) {
		return
	}
	if len(s.rules.repos[hp]) > 0 && !s.rules.open[hp] && len(s.rules.bound[hp]) == 0 {
		// The host is an Intercepted host for its Repos alone: no entry and no granted secret
		// permits it (ADR-0053).
		s.refusals.egress.Add(1)
		s.refuse(w, label, port, http.StatusForbidden, "not-listed",
			label+" is reached only for a fetch of a Repo of the Workspace; it is not on the Egress list")
		return
	}
	c := &call{label: label, scheme: schemeHTTPS, host: info.name, port: info.port, path: p, query: r.URL.RawQuery,
		exact: true}
	if !s.rules.judged(hp) {
		c.rawPath = raw
	}
	if !s.check(w, r, gate{label: label, port: port, bound: s.rules.bound[hp], open: s.rules.open[hp], path: p}, c) {
		return
	}
	s.forward(w, r, c, "intercept")
}

// serveHarness serves the Harness's listener: `/<id>/<rest>` goes to the URL of the target `id`
// (ADR-0059). The Harness cannot name a host.
func (s *Server) serveHarness(w http.ResponseWriter, r *http.Request) {
	// The id and the path end at the first `?`: a `/` in the query is the query's. The query goes
	// to the upstream from r.URL.
	raw, _, _ := strings.Cut(r.RequestURI, "?")
	if raw == RouteFetches {
		s.serveFetches(w, r)
		return
	}
	if raw == RouteRefusals {
		s.serveRefusals(w, r)
		return
	}
	if raw == RouteGuestTurns || strings.HasPrefix(raw, RouteGuestTurns+"/") {
		s.serveGuestTurns(w, r, raw)
		return
	}
	id, after, deeper := strings.Cut(strings.TrimPrefix(raw, "/"), "/")
	t := s.rules.targets[id]
	if t == nil {
		s.refuse(w, id, listenHarness, http.StatusNotFound, "no-target", "no target has the id "+strconv.Quote(id))
		return
	}
	r.RequestURI = "/" + after
	// A target of the config is a fixed route: jr2 judges its path.
	p, _, ok := s.common(w, r, t.id, listenHarness, true)
	if !ok {
		return
	}
	path := t.base + p
	if !deeper && t.base != "" {
		// `/<id>` alone is the target's URL as it is: an MCP server's url names its endpoint, and
		// `/mcp` is not `/mcp/` to every server (ADR-0059, ADR-0079).
		path = t.base
	}
	c := &call{label: t.id, scheme: t.scheme, host: t.host, port: t.port, path: path, query: r.URL.RawQuery,
		exact: true, harness: true}
	// `paths` are checked on the path that the upstream gets: the base, then the rest (ADR-0059).
	g := gate{label: t.id, port: listenHarness, bound: t.secrets, open: len(t.secrets) == 0, path: c.path}
	if !s.check(w, r, g, c) {
		return
	}
	s.forward(w, r, c, "intercept")
}

// serveTunnelHTTP serves plain HTTP on a port of the Sandbox: each request's `Host` names its
// target, and the Egress list decides it (ADR-0084). The request is carried; no header is changed
// but the hop-by-hop ones.
func (s *Server) serveTunnelHTTP(w http.ResponseWriter, r *http.Request) {
	info, _ := r.Context().Value(infoKey{}).(connInfo)
	port := strconv.Itoa(info.port)
	if r.Method == http.MethodConnect {
		s.refuse(w, "", port, http.StatusMethodNotAllowed, "method", "CONNECT is not carried")
		return
	}
	host := r.Host
	if h, hp, err := net.SplitHostPort(host); err == nil {
		if hp != port {
			s.refuse(w, h, port, http.StatusForbidden, "port", "the Host names port "+hp+" on port "+port)
			return
		}
		host = h
	}
	n, ok := normalName(host)
	if !ok {
		s.refuse(w, host, port, http.StatusBadRequest, "host", "the Host header is not a host name")
		return
	}
	if s.rules.interceptN[n] {
		s.refuse(w, n, port, http.StatusForbidden, "intercept", n+" is reached by TLS alone")
		return
	}
	v, exact := s.rules.Decide(n, info.port)
	if v != tunnel {
		s.refusals.egress.Add(1)
		s.refuse(w, n, port, http.StatusForbidden, "not-listed", n+" is not on the Egress list on port "+port)
		return
	}
	label := n
	if info.port != 80 {
		label = net.JoinHostPort(n, port)
	}
	c := &call{label: label, scheme: schemeHTTP, host: n, port: info.port, exact: exact}
	s.forward(w, r, c, "tunnel")
}

// forward makes the call c with the request r, and streams the answer back. It writes one log line.
func (s *Server) forward(w http.ResponseWriter, r *http.Request, c *call, action string) {
	trace := &httptrace.ClientTrace{
		TLSHandshakeDone: func(_ tls.ConnectionState, err error) {
			if err != nil {
				c.mu.Lock()
				c.tlsErr = err
				c.mu.Unlock()
			}
		},
		WroteHeaderField: func(string, []string) {
			c.mu.Lock()
			c.sent = true
			c.mu.Unlock()
		},
	}
	ctx := httptrace.WithClientTrace(context.WithValue(r.Context(), callKey{}, c), trace)
	// A deferred func: ServeHTTP panics with http.ErrAbortHandler when the copy of an answer fails,
	// and the Turn and the log line are due then too.
	defer func() {
		if c.turnHeld {
			s.turns.give(c.turn, c.repo, s.opts.TurnIdle)
		}
		c.mu.Lock()
		status := c.status
		c.mu.Unlock()
		kv := []string{"action", action, "target", c.label, "method", r.Method, "status", strconv.Itoa(status)}
		if action == "intercept" || action == "guest" {
			kv = append(kv, "secret", strings.Join(c.secrets, ","))
		}
		if c.repo != nil {
			kv = append(kv, "repo", c.repo.slot)
		}
		kv = append(kv, c.extra...)
		if c.guest != nil && c.guest.cut.Load() {
			kv = append(kv, "answer", "cut")
		}
		s.log.Line(kv...)
	}()
	s.proxy.ServeHTTP(w, r.WithContext(ctx))
}

func (s *Server) newReverseProxy() *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			c := pr.In.Context().Value(callKey{}).(*call)
			u := &url.URL{Scheme: c.scheme, Host: c.host}
			if (c.scheme == schemeHTTPS && c.port != 443) || (c.scheme == schemeHTTP && c.port != 80) {
				u.Host = net.JoinHostPort(c.host, strconv.Itoa(c.port))
			}
			if c.path != "" {
				u.Path, u.RawPath = c.path, c.rawPath
				u.RawQuery = c.query
			} else {
				// A tunneled request: its target as it came.
				u.Path, u.RawPath, u.RawQuery = pr.In.URL.Path, pr.In.URL.RawPath, pr.In.URL.RawQuery
			}
			pr.Out.URL = u
			pr.Out.Host = u.Host
			pr.Out.Header.Del("Proxy-Connection")
		},
		Transport:     s.pools,
		FlushInterval: -1,
		ErrorLog:      log.New(io.Discard, "", 0),
		ModifyResponse: func(res *http.Response) error {
			c := res.Request.Context().Value(callKey{}).(*call)
			c.setStatus(res.StatusCode)
			if c.guest != nil {
				c.guest.upstreamStatus(res.StatusCode)
			}
			if c.cache {
				s.cacheAnswer(res, c)
				return nil
			}
			if c.guest != nil && c.guest.messages {
				countUsage(res, c.guest, s.guestAnswers)
			}
			if c.scheme == schemeHTTPS || c.path != "" {
				// A client of an Intercepted host does not try QUIC (ADR-0084).
				res.Header.Del("Alt-Svc")
			}
			return nil
		},
		ErrorHandler: s.upstreamError,
	}
}

// upstreamError answers a call that got no valid answer: 403 when the dial guard refused each
// address, else 502 with one of the two texts of ADR-0059.
func (s *Server) upstreamError(w http.ResponseWriter, r *http.Request, err error) {
	c := r.Context().Value(callKey{}).(*call)
	if c.guest != nil && c.guest.turn.ctx.Err() != nil {
		// The withdrawal ended the call before an answer came; the model may have spent already.
		c.guest.unanswered.Store(true)
	}
	if c.guest != nil && c.guest.turn.ctx.Err() != nil && c.guest.client.Err() == nil {
		// The token was withdrawn before an answer came: the client still waits, and gets 401.
		c.setStatus(http.StatusUnauthorized)
		writeAnthropicError(w, http.StatusUnauthorized, errAuthentication,
			"jr2 custodian: the token was withdrawn: its Turn ended")
		return
	}
	if r.Context().Err() != nil || (c.guest != nil && c.guest.client.Err() != nil) {
		// The client went away: nobody reads an answer.
		c.setStatus(499)
		return
	}
	if dialguard.IsRefused(err) {
		s.refusals.dialGuard.Add(1)
		if c.guest != nil {
			// The call did not reach the provider (ADR-0087).
			c.guest.failed = failedOther
		}
		c.setStatus(http.StatusForbidden)
		s.log.Refuse("action", "refuse", "target", c.label, "reason", "guard")
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, "jr2 custodian: "+c.label+" has an address that the dial guard refuses\n")
		return
	}
	c.mu.Lock()
	sent, tlsErr := c.sent, c.tlsErr
	c.mu.Unlock()
	if c.guest != nil {
		// No answer came: the call failed on its way to the provider, or the provider did not
		// answer (ADR-0087).
		c.guest.failed = failedOther
	}
	c.setStatus(http.StatusBadGateway)
	var text string
	if !sent {
		text = c.label + " could not be reached: " + unreachable(err, tlsErr)
	} else {
		text = c.label + " did not answer; the request may have reached it: " + plainReason(err)
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusBadGateway)
	_, _ = io.WriteString(w, "jr2 custodian: "+text+"\n")
}

// unreachable says why no byte of a request was sent, in words that a user can act on (ADR-0059).
func unreachable(err, tlsErr error) string {
	var le *dialguard.LookupError
	if errors.As(err, &le) {
		return "the lookup of the name failed"
	}
	if tlsErr == nil {
		var ce interface{ Timeout() bool }
		if errors.As(err, &ce) && ce.Timeout() {
			return "the connect timed out"
		}
		if errors.Is(err, syscall.ECONNREFUSED) {
			return "the connect was refused"
		}
		return "the connect failed"
	}
	var ua x509.UnknownAuthorityError
	var he x509.HostnameError
	var ci x509.CertificateInvalidError
	var ve *tls.CertificateVerificationError
	if errors.As(tlsErr, &ua) || errors.As(tlsErr, &he) || errors.As(tlsErr, &ci) || errors.As(tlsErr, &ve) {
		return "the Custodian does not trust the certificate of the host, or the certificate is not for this name " +
			"(a private CA must be in harness.caBundle)"
	}
	// A remote alert of crypto/tls is of an unexported type ("remote error: tls: ..."); AlertError
	// is the QUIC form.
	var ae tls.AlertError
	if errors.As(tlsErr, &ae) || strings.Contains(tlsErr.Error(), "remote error: tls:") {
		return "the host may not accept TLS 1.2 or later with an ECDHE cipher suite, which is all that the Custodian offers"
	}
	if errors.Is(tlsErr, io.EOF) || errors.Is(tlsErr, syscall.ECONNRESET) || errors.Is(tlsErr, io.ErrUnexpectedEOF) {
		return "the host closed the connection before the TLS handshake ended"
	}
	return "the TLS handshake failed"
}

func plainReason(err error) string {
	switch {
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return "the connection closed before an answer"
	case errors.Is(err, syscall.ECONNRESET):
		return "the connection was reset"
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return "no byte came for too long"
	}
	return "the answer was not valid HTTP"
}

// pools are the upstream connections of `proxy`, one pool for each trust. The dial guard judges a
// connection when it is dialed, and a pooled connection keeps that verdict, so a call never reuses
// a connection that a call of another trust dialed (ADR-0059: a `*.` entry and `["*"]` never reach
// a private address, also on a connection that the Harness's exact target opened). The Harness has
// a pool of its own also so that the Sandbox cannot fill the connections to the Harness's model.
type pools struct {
	harness, exact, wild, cache *http.Transport
}

func (s *Server) newPools() *pools {
	cache := s.newTransport(true)
	// The cache is one Service of the cluster, named in the config: its address is in a cluster
	// CIDR, which an exact dial passes. Its port is the config's own, never the UpstreamPort
	// seam's. One Sandbox opens at most 16 connections to it.
	cache.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
		h := s.rules.cache
		c, err := s.guard.Dial(ctx, s.opts.Lookup, h.host, h.port, true)
		if err != nil {
			return nil, err
		}
		return newIdle(c, s.opts.IdleTimeout), nil
	}
	cache.MaxConnsPerHost = 16
	return &pools{harness: s.newTransport(true), exact: s.newTransport(true), wild: s.newTransport(false), cache: cache}
}

func (p *pools) RoundTrip(r *http.Request) (*http.Response, error) {
	c, _ := r.Context().Value(callKey{}).(*call)
	switch {
	case c == nil:
		return nil, errors.New("a call with no context")
	case c.cache:
		return p.cache.RoundTrip(r)
	case c.harness:
		return p.harness.RoundTrip(r)
	case c.exact:
		return p.exact.RoundTrip(r)
	}
	return p.wild.RoundTrip(r)
}

func (p *pools) CloseIdleConnections() {
	p.harness.CloseIdleConnections()
	p.exact.CloseIdleConnections()
	p.wild.CloseIdleConnections()
	p.cache.CloseIdleConnections()
}

// newTransport is one pool. Its dial guard verdict is the pool's own exact, never the call's, so a
// call in a wrong pool cannot change what the guard permits.
func (s *Server) newTransport(exact bool) *http.Transport {
	return &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) {
			host, ps, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, errors.New("bad dial address")
			}
			port, _ := strconv.Atoi(ps)
			return s.dial(ctx, host, port, exact)
		},
		TLSClientConfig:        &tls.Config{RootCAs: s.roots, MinVersion: tls.VersionTLS12},
		ForceAttemptHTTP2:      true,
		MaxIdleConns:           64,
		MaxIdleConnsPerHost:    8,
		MaxConnsPerHost:        256,
		IdleConnTimeout:        90 * time.Second,
		TLSHandshakeTimeout:    15 * time.Second,
		ExpectContinueTimeout:  time.Second,
		MaxResponseHeaderBytes: 1 << 20,
	}
}
