package proxy

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

// A fetch of a Repo goes to the Instance's cache (ADR-0053). This file holds the call to the cache,
// what `proxy` keeps of each answer's freshness, the fetch turn (ADR-0075) and the Harness's route
// that reads the freshness.

// The headers of the cache (packages/operator/internal/instancecache, doc.go). `proxy` sets the first three
// on each request to the cache, after it removed each header that the Sandbox sent; it reads the
// other three on the answer and removes each `Jr2-` header before it answers the Sandbox.
const (
	HeaderRepoURL     = "Jr2-Repo-Url"
	HeaderRepoBase    = "Jr2-Repo-Base"
	HeaderCapability  = "Jr2-Capability"
	HeaderFreshness   = "Jr2-Freshness"
	HeaderLastFetched = "Jr2-Last-Fetched"
	HeaderStaleReason = "Jr2-Stale-Reason"
)

// DefaultCachePort is the port of the cache's Service `jr2-repo-cache`.
const DefaultCachePort = 8080

// capabilityText is the shape of the pair's capability: base64url of its payload, a dot, base64url
// of its signature, with no padding (ADR-0051).
var capabilityText = regexp.MustCompile(`^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`)

// maxCapability bounds the capability's text: the cache reads at most this many bytes of it.
const maxCapability = 12 << 10

// FetchResults is how many results of a Repo's asks `proxy` keeps (ADR-0053: the last 16).
const FetchResults = 16

// maxReason bounds the text of a stale answer's reason that `proxy` keeps, after its decode.
const maxReason = 1024

// maxCacheBody bounds a request body that `proxy` sends to the cache. The cache takes at most
// 4 MiB (its MaxBody); this bound only stops a Sandbox from streaming without end through it.
const maxCacheBody = 16 << 20

// RouteFetches is the route of the Harness's listener that gives each Repo's count of asks and its
// last results. The path of a target starts with its id, and an id never starts with `_`.
const RouteFetches = "/_jr2/fetches"

// cacheHeaders are the headers of a Sandbox's request that the cache gets: git's and git-lfs's own.
// Every other header is removed, a credential header and each `Jr2-` header among them (ADR-0053).
var cacheHeaders = []string{"Git-Protocol", "Content-Type", "Content-Encoding", "Accept", "Accept-Encoding",
	"User-Agent"}

// FetchResult is the cache's word on one ask, as the Harness reads it.
type FetchResult struct {
	// Seq is the number of this ask among the Repo's asks: 1 for the first. The count before a
	// fetch and Seq after it tell which results are of that fetch.
	Seq uint64 `json:"seq"`
	// At is when `proxy` got the answer, RFC 3339 in UTC.
	At string `json:"at"`
	// Freshness is `fresh` or `stale`.
	Freshness string `json:"freshness"`
	// LastFetched is the time of the Repo's last remote fetch that landed, as the cache said it.
	// Empty when there was none.
	LastFetched string `json:"lastFetched,omitempty"`
	// Reason is git's error, or the cache's own, on a stale answer: decoded, with no control
	// character, at most 1024 bytes.
	Reason string `json:"reason,omitempty"`
	// Status is the HTTP status of the cache's answer.
	Status int `json:"status"`
}

// RepoFetches is what `proxy` keeps of one Repo.
type RepoFetches struct {
	Slot     string        `json:"slot"`
	URL      string        `json:"url"`
	Identity string        `json:"identity"`
	Count    uint64        `json:"count"`
	Results  []FetchResult `json:"results"`
}

// fetchLog is the count of a Repo's asks and its last FetchResults results.
type fetchLog struct {
	mu      sync.Mutex
	count   uint64
	results []FetchResult
}

func (l *fetchLog) add(res FetchResult) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.count++
	res.Seq = l.count
	l.results = append(l.results, res)
	if len(l.results) > FetchResults {
		l.results = append([]FetchResult(nil), l.results[len(l.results)-FetchResults:]...)
	}
}

func (l *fetchLog) read() (uint64, []FetchResult) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.count, append([]FetchResult{}, l.results...)
}

// readFreshness reads the cache's headers of one answer. ok is false when the answer carries no
// valid Jr2-Freshness: the cache did not ask the remote for it, so it is no result.
func readFreshness(h http.Header, status int, now time.Time) (FetchResult, bool) {
	res := FetchResult{At: now.UTC().Format(time.RFC3339), Status: status}
	switch f := h.Get(HeaderFreshness); f {
	case "fresh", "stale":
		res.Freshness = f
	default:
		return res, false
	}
	if lf := h.Get(HeaderLastFetched); lf != "" && len(lf) <= 64 {
		if t, err := time.Parse(time.RFC3339, lf); err == nil {
			res.LastFetched = t.UTC().Format(time.RFC3339)
		}
	}
	if res.Freshness == "stale" {
		raw := h.Get(HeaderStaleReason)
		if len(raw) > 64*maxReason {
			// The end holds the cause; a %XX that the cut splits makes the decode fail, and then
			// the text is kept as it came.
			raw = raw[len(raw)-64*maxReason:]
		}
		text, err := url.PathUnescape(raw)
		if err != nil {
			text = raw
		}
		res.Reason = cleanText(text, maxReason)
	}
	return res, true
}

// cleanText removes each control character and each byte that is not valid UTF-8, and cuts the
// text to n bytes, keeping its end, where git puts the cause.
func cleanText(s string, n int) string {
	var b strings.Builder
	for _, c := range strings.ToValidUTF8(s, "") {
		if c < 0x20 || c == 0x7f || (c >= 0x80 && c < 0xa0) {
			continue
		}
		b.WriteRune(c)
	}
	out := b.String()
	if len(out) > n {
		out = out[len(out)-n+3:]
		for len(out) > 0 && !utf8Start(out[0]) {
			out = out[1:]
		}
		out = "..." + out
	}
	return out
}

func utf8Start(c byte) bool { return c < 0x80 || c >= 0xc0 }

// serveRepo serves a request of the Sandbox on the path of a Repo of its Workspace (ADR-0053). It
// gives false when the request is not one of the cache's: then the Egress list decides it.
func (s *Server) serveRepo(w http.ResponseWriter, r *http.Request, label, port string, hp hostPort, p string) bool {
	rp, rt, rest := s.rules.matchRepo(hp, p, r.URL.RawQuery)
	if rp == nil {
		return false
	}
	switch rt {
	case routeNone:
		return false
	case routeReceivePack:
		s.refuse(w, label, port, http.StatusForbidden, "push",
			"a push from the Sandbox is refused: a Machine's push() publishes a branch (ADR-0067)")
		return true
	case routeLFSOther:
		s.refuse(w, label, port, http.StatusForbidden, "lfs",
			"the cache serves Git LFS downloads only: a Machine's push() uploads (ADR-0053)")
		return true
	}
	want := map[repoRoute]string{routeInfoRefs: http.MethodGet, routeUploadPack: http.MethodPost,
		routeLFSBatch: http.MethodPost, routeLFSObject: http.MethodGet}[rt]
	if r.Method != want && (r.Method != http.MethodHead || want != http.MethodGet) {
		s.refuse(w, label, port, http.StatusMethodNotAllowed, "method", "this route of a Repo takes "+want)
		return true
	}
	if s.rules.cache.host == "" {
		s.refuse(w, label, port, http.StatusBadGateway, "cache",
			"the Instance's cache is not in the config of proxy, so a fetch has no way")
		return true
	}
	hdr := http.Header{}
	for _, k := range cacheHeaders {
		if v := r.Header.Values(k); len(v) > 0 {
			hdr[k] = append([]string(nil), v...)
		}
	}
	hdr.Set(HeaderRepoURL, rp.url)
	if rp.base != "" {
		hdr.Set(HeaderRepoBase, rp.base)
	}
	if s.rules.capability != "" {
		hdr.Set(HeaderCapability, s.rules.capability)
	}
	r.Header = hdr
	if r.Body != nil {
		r.Body = http.MaxBytesReader(w, r.Body, maxCacheBody)
	}
	query := ""
	if rt == routeInfoRefs {
		query = "service=git-upload-pack"
	}
	c := &call{label: "jr2-repo-cache", scheme: schemeHTTP, host: s.rules.cache.host, port: s.rules.cache.port,
		path: rp.path + ".git" + rest, query: query, exact: true, cache: true, repo: rp}
	if rt == routeUploadPack {
		c.turn, _ = r.Context().Value(turnKey{}).(*connTurn)
	}
	s.forward(w, r, c, "cache")
	return true
}

// cacheAnswer reads the cache's answer before `proxy` sends it on: it keeps the freshness, removes
// each `Jr2-` header, and waits for the fetch turn (ADR-0075).
func (s *Server) cacheAnswer(res *http.Response, c *call) {
	if fr, ok := readFreshness(res.Header, res.StatusCode, time.Now()); ok {
		c.repo.results.add(fr)
	}
	for k := range res.Header {
		if len(k) >= 4 && strings.EqualFold(k[:4], "jr2-") {
			delete(res.Header, k)
		}
	}
	if c.turn != nil {
		c.turnHeld = s.turns.take(res.Request.Context(), c.turn, c.repo, s.opts.TurnWait)
	}
}

// serveFetches is RouteFetches: each Repo of the Workspace, its count of asks and its last results,
// in the order of the config, then of repos.json.
func (s *Server) serveFetches(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		http.Error(w, "jr2 custodian: GET only", http.StatusMethodNotAllowed)
		return
	}
	out := struct {
		Repos []RepoFetches `json:"repos"`
	}{Repos: []RepoFetches{}}
	for _, rp := range s.rules.repoList {
		n, res := rp.results.read()
		out.Repos = append(out.Repos, RepoFetches{Slot: rp.slot, URL: rp.url, Identity: rp.identity, Count: n,
			Results: res})
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(out)
}

// The fetch turn (ADR-0075): `proxy` carries one fetch of a Repo at a time for its Sandbox. It
// sees connections, not git processes, so a turn belongs to the connection that took it: it is
// taken when the cache's first answer to a `git-upload-pack` of that connection came (so a dead
// remote makes nobody wait in line), and it is held while that connection's next answers come
// (git's `ls-refs`, then its `fetch`), to the end of the last one. It is given back when the
// connection closes, or when no answer of it is open for TurnIdle. Another connection's answer
// waits for it at most TurnWait, then goes on at once: the turn only helps, and must not fail a
// fetch.

type turnKey struct{}

// turns holds the turn of each Repo.
type turns struct {
	mu sync.Mutex
	m  map[*repo]chan struct{}
}

func (t *turns) of(rp *repo) chan struct{} {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.m == nil {
		t.m = map[*repo]chan struct{}{}
	}
	ch := t.m[rp]
	if ch == nil {
		ch = make(chan struct{}, 1)
		t.m[rp] = ch
	}
	return ch
}

// connTurn is what one connection of the Sandbox holds.
type connTurn struct {
	mu     sync.Mutex
	closed bool
	held   map[*repo]*hold
}

type hold struct {
	ch    chan struct{}
	open  int
	timer *time.Timer
}

// take gives the connection the Repo's turn, or counts one more open answer under the turn that
// it holds. It waits at most wait. It gives true when the caller must call give at the end of the
// answer.
func (t *turns) take(ctx context.Context, ct *connTurn, rp *repo, wait time.Duration) bool {
	ct.mu.Lock()
	if ct.closed {
		ct.mu.Unlock()
		return false
	}
	if h := ct.held[rp]; h != nil {
		h.open++
		if h.timer != nil {
			h.timer.Stop()
			h.timer = nil
		}
		ct.mu.Unlock()
		return true
	}
	ct.mu.Unlock()
	ch := t.of(rp)
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case ch <- struct{}{}:
	case <-timer.C:
		return false
	case <-ctx.Done():
		return false
	}
	ct.mu.Lock()
	defer ct.mu.Unlock()
	if ct.closed {
		<-ch
		return false
	}
	if h := ct.held[rp]; h != nil {
		// Another answer of this connection took the turn while this one waited.
		<-ch
		h.open++
		if h.timer != nil {
			h.timer.Stop()
			h.timer = nil
		}
		return true
	}
	if ct.held == nil {
		ct.held = map[*repo]*hold{}
	}
	ct.held[rp] = &hold{ch: ch, open: 1}
	return true
}

// give ends one answer under the turn. When no answer of the connection is open, the turn goes
// back after idle, unless the connection's next answer comes first.
func (t *turns) give(ct *connTurn, rp *repo, idle time.Duration) {
	ct.mu.Lock()
	defer ct.mu.Unlock()
	h := ct.held[rp]
	if h == nil {
		return
	}
	h.open--
	if h.open > 0 {
		return
	}
	h.timer = time.AfterFunc(idle, func() {
		ct.mu.Lock()
		defer ct.mu.Unlock()
		if ct.held[rp] == h && h.open == 0 {
			delete(ct.held, rp)
			<-h.ch
		}
	})
}

// close gives back each turn of a connection that closed.
func (ct *connTurn) close() {
	ct.mu.Lock()
	defer ct.mu.Unlock()
	ct.closed = true
	for rp, h := range ct.held {
		if h.timer != nil {
			h.timer.Stop()
		}
		delete(ct.held, rp)
		<-h.ch
	}
}

// connTurns maps each open connection of the intercept server to what it holds.
type connTurns struct {
	mu sync.Mutex
	m  map[net.Conn]*connTurn
}

func (c *connTurns) open(conn net.Conn) *connTurn {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[net.Conn]*connTurn{}
	}
	ct := &connTurn{}
	c.m[conn] = ct
	return ct
}

func (c *connTurns) state(conn net.Conn, st http.ConnState) {
	if st != http.StateClosed && st != http.StateHijacked {
		return
	}
	c.mu.Lock()
	ct := c.m[conn]
	delete(c.m, conn)
	c.mu.Unlock()
	if ct != nil {
		ct.close()
	}
}

// cacheAddr reads the config's `cache`: host or host:port, default port DefaultCachePort.
func cacheAddr(s string) (hostPort, error) {
	if s == "" {
		return hostPort{}, nil
	}
	h, p, err := splitHostPort(s)
	if err != nil {
		return hostPort{}, err
	}
	if p == 0 {
		p = DefaultCachePort
	}
	if n, ok := normalName(h); ok && n == h {
		return hostPort{h, p}, nil
	}
	if a, err := netip.ParseAddr(strings.Trim(h, "[]")); err == nil && !a.IsUnspecified() {
		return hostPort{a.String(), p}, nil
	}
	return hostPort{}, errors.New("it is not a lowercase host name or an address")
}
