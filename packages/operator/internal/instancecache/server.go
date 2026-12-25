/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/snapwich/jr2/packages/operator/internal/logline"
)

// The headers that the cache reads from a caller. A Custodian's `proxy` sets
// each one and first removes each header of these names that its Sandbox
// sent. The cache reads no other header of the request but Git-Protocol,
// Content-Type and Content-Encoding.
const (
	// HeaderRepo carries the url of the Repo, as the Workspace's facts or its
	// Workspace object state it (ADR-0053). The cache derives the identity
	// and the key from it.
	HeaderRepo = "Jr2-Repo-Url"
	// HeaderBase carries the Binding's base of the Repo's first Repo Slot,
	// from the Workspace's facts. It picks the `.lfsconfig` that names the
	// LFS server (ADR-0051). Absent, the cache reads the Repo's HEAD.
	HeaderBase = "Jr2-Repo-Base"
)

// Limits are the cache's bounds for a hostile caller. A Sandbox's requests
// arrive through its Custodian's `proxy`, so each value here bounds what one
// Sandbox can make the cache do.
type Limits struct {
	// MaxBody bounds a request body, before and after its gzip.
	MaxBody int64
	// MaxWants and MaxHaves bound the lines of one fetch request; MaxLines
	// bounds all its lines.
	MaxWants, MaxHaves, MaxLines int
	// UploadPack bounds one `git upload-pack`, from its start to the last
	// byte of its answer.
	UploadPack time.Duration
	// BodyRead bounds the read of a request body.
	BodyRead time.Duration
	// PerCaller bounds the requests of one caller that run at once, and
	// Total those of all callers. A request waits at most QueueWait for a
	// place, then gets 429.
	PerCaller, Total int
	QueueWait        time.Duration
	// Rate and Burst bound the requests of one caller in time: a token
	// bucket of Burst, filled at Rate a second.
	Rate  float64
	Burst int
	// ConnsPerCaller and Conns bound the open connections.
	ConnsPerCaller, Conns int
	// MaxBatch bounds the objects of one LFS batch request.
	MaxBatch int
	// AskBudget is how long a request waits for the ask's fetch before the
	// cache answers from what it holds (ADR-0053).
	AskBudget time.Duration
	// FetchTimeout and CloneTimeout bound the cache's own fetch and clone.
	FetchTimeout, CloneTimeout time.Duration
	// LFSBudget bounds the cache's download of the objects of one batch
	// from the Repo's LFS server.
	LFSBudget time.Duration
	// MaxRepoBytes bounds the size of one Repo's folder: its bare
	// repository and its LFS objects. A fetch or an LFS ask that passes it
	// is stopped, and a Repo past it is fetched no more.
	MaxRepoBytes int64
	// MaxLFSObject bounds the size of one LFS object that the cache asks
	// a server for; a pointer above it is refused before the ask.
	MaxLFSObject int64
	// MinFreeBytes is the free space of the cache's volume that a remote
	// operation leaves; one that would go below it is stopped.
	MinFreeBytes int64
	// RemoteFetchesAtOnce is how many Repos the cache fetches at once
	// (ADR-0051: four, a kit value). It is the count of each of two pools:
	// one for the Repos whose host the config names exactly, one for the
	// per-run urls that only a wider entry admits, so a per-run url to a
	// slow remote never holds a bound Repo's fetch. A Repo holds at most
	// one place, because it takes its lock first.
	RemoteFetchesAtOnce int
}

// DefaultLimits are the kit's values.
func DefaultLimits() Limits {
	return Limits{
		MaxBody:             4 << 20,
		MaxWants:            20000,
		MaxHaves:            50000,
		MaxLines:            80000,
		UploadPack:          10 * time.Minute,
		BodyRead:            30 * time.Second,
		PerCaller:           4,
		Total:               32,
		QueueWait:           30 * time.Second,
		Rate:                10,
		Burst:               60,
		ConnsPerCaller:      32,
		Conns:               1024,
		MaxBatch:            100,
		AskBudget:           2 * time.Minute,
		FetchTimeout:        5 * time.Minute,
		CloneTimeout:        20 * time.Minute,
		LFSBudget:           5 * time.Minute,
		RemoteFetchesAtOnce: 4,
		MaxRepoBytes:        5 << 30,
		MaxLFSObject:        2 << 30,
		MinFreeBytes:        1 << 30,
	}
}

// Options are the cache's own facts.
type Options struct {
	// CacheDir is the root of the cache's volume.
	CacheDir string
	// SecretsDir holds one folder for each clone Secret that the pod mounts.
	SecretsDir string
	// ScratchDir is a folder of the pod's own (an emptyDir): HOME, TMPDIR,
	// the copies of ssh keys, the temporary repositories of an LFS ask.
	ScratchDir string
	// Config is the list of git.credentials, names only.
	Config Config
	Limits Limits
	// AllowLoopback permits a loopback address on a port, for a test whose
	// remotes are on 127.0.0.1. nil permits none: such a url is a way to make
	// the cache ask its own pod, which no NetworkPolicy covers.
	AllowLoopback func(port string) bool
	// LocalCallers permits a caller on an address of the cache's own pod,
	// for a test whose stand-in for `proxy` connects from 127.0.0.2. nil
	// permits none: such a caller is git or git-lfs of the cache itself.
	LocalCallers func(ip netip.Addr) bool
	// LFSHref gives the url of an object's download in a batch answer; nil
	// is the Repo's own https url (ADR-0053). A test sets it to the address
	// of the stand-in for `proxy`.
	LFSHref func(repo Repo, oid string) string
	// Now is the clock; nil is time.Now.
	Now func() time.Time
	// Logf is where the cache writes each of its log lines, each one a
	// line of the log form (ADR-0087) as the one argument of "%s"; nil is
	// stderr.
	Logf func(format string, args ...any)
}

// Server is the Instance's cache: one pod that serves git's fetch and Git
// LFS downloads to the Custodians of its Instance (ADR-0051, ADR-0053).
type Server struct {
	opts       Options
	cfg        Config
	ctx        context.Context
	stop       context.CancelFunc
	wg         sync.WaitGroup
	asks       asker
	namedSlots chan struct{}
	runSlots   chan struct{}
	total      chan struct{}
	callers    *callers
	lfs        lfsFlights
	indexMu    sync.Mutex
	indexes    map[string]*lfsIndex
	stateMu    sync.Mutex
	staleMu    sync.Mutex
	stale      map[string]string
	// own are the addresses of the pod's interfaces, read at the start: a
	// connection from one of them is the pod's own.
	own []netip.Addr
	// cluster is the config's clusterCidrs, read.
	cluster []netip.Prefix
	// capKey is the config's capabilityKey, read; nil when the config has
	// none, and then the cache serves no request (capability.go).
	capKey ed25519.PublicKey
}

// NewServer checks the options and makes the cache's folders.
func NewServer(o Options) (*Server, error) {
	if o.CacheDir == "" || o.ScratchDir == "" {
		return nil, errors.New("the cache needs its CacheDir and its ScratchDir")
	}
	if o.Limits == (Limits{}) {
		o.Limits = DefaultLimits()
	}
	cluster, err := parseCIDRs(o.Config.ClusterCIDRs)
	if err != nil {
		return nil, err
	}
	var capKey ed25519.PublicKey
	if o.Config.CapabilityKey != "" {
		if capKey, err = ParseCapabilityKey(o.Config.CapabilityKey); err != nil {
			return nil, err
		}
	}
	ctx, stop := context.WithCancel(context.Background())
	s := &Server{
		capKey:     capKey,
		cluster:    cluster,
		opts:       o,
		cfg:        o.Config,
		ctx:        ctx,
		stop:       stop,
		asks:       asker{running: map[string]*round{}, next: map[string]*round{}},
		namedSlots: make(chan struct{}, max(o.Limits.RemoteFetchesAtOnce, 1)),
		runSlots:   make(chan struct{}, max(o.Limits.RemoteFetchesAtOnce, 1)),
		total:      make(chan struct{}, max(o.Limits.Total, 1)),
		callers:    newCallers(o.Limits),
		lfs:        lfsFlights{m: map[string]*lfsFlight{}, failed: map[string]lfsFailure{}},
		indexes:    map[string]*lfsIndex{},
		stale:      map[string]string{},
		own:        ownAddrs(),
	}
	if err := s.prepare(); err != nil {
		stop()
		return nil, err
	}
	return s, nil
}

// Close stops the rounds that run and waits for them.
func (s *Server) Close() {
	s.stop()
	s.wg.Wait()
}

func (s *Server) now() time.Time {
	if s.opts.Now != nil {
		return s.opts.Now()
	}
	return time.Now()
}

// log writes one line of the family jr2.instance-cache, with the pairs kv
// (logline.Line).
func (s *Server) log(kv ...any) {
	s.write(logline.Line(logFamily, kv...))
}

// logFamily is the family of the cache's log lines.
const logFamily = "instance-cache"

// keyAction is the key of the word that names what a line tells.
const keyAction = "action"

// keyRepo is the key of the Repo's key on a line.
const keyRepo = "key"

func (s *Server) write(text string) {
	if s.opts.Logf != nil {
		s.opts.Logf("%s", text)
		return
	}
	_, _ = fmt.Fprintln(os.Stderr, text)
}

// HTTPServer is the http.Server of the cache, with the bounds of a hostile
// caller on its connections.
func (s *Server) HTTPServer() *http.Server {
	return &http.Server{
		Handler:           s,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
		ErrorLog:          log.New(logWriter{s}, "", 0),
	}
}

// Listen gives a listener that bounds the open connections, of each caller
// and of all.
func (s *Server) Listen(network, addr string) (net.Listener, error) {
	ln, err := net.Listen(network, addr)
	if err != nil {
		return nil, err
	}
	return s.callers.wrap(ln), nil
}

// logWriter takes the lines of the http.Server's own log. The text up to the
// stack trace of a panic is the error; the stack, when the text has one,
// follows the line on the next lines as the runtime wrote it. A panic's value
// can hold a newline, so the stack starts only at its `goroutine` line.
type logWriter struct{ s *Server }

func (w logWriter) Write(p []byte) (int, error) {
	first := strings.TrimSpace(string(p))
	stack := ""
	if i := strings.Index(first, "\ngoroutine "); i >= 0 {
		first, stack = first[:i], first[i+1:]
	}
	text := logline.Line(logFamily, keyAction, "http", "error", first)
	if stack != "" {
		text += "\n" + stack
	}
	w.s.write(text)
	return len(p), nil
}

// route is what a request path names under the Repo's path.
type route int

const (
	routeNone route = iota
	routeInfoRefs
	routeUploadPack
	routeReceivePack
	routeLFSBatch
	routeLFSObject
	routeLFSOther
)

// maxPath bounds the path of a request.
const maxPath = 1024

// ServeHTTP checks the caller, the Repo and the route, and serves.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	defer func() {
		// A request must not stop the cache, whatever it holds.
		if v := recover(); v != nil {
			s.log(keyAction, "panic", "where", "request", "error", fmt.Sprint(v))
			http.Error(w, "jr2: the cache failed on this request", http.StatusInternalServerError)
		}
	}()
	// The cache's NetworkPolicy admits the Custodians of the Instance
	// alone (ADR-0084), and each request carries its Custodian's capability:
	// the operator signed it for the Repos of that Custodian's Workspace, so
	// a Custodian gets only its own Repos (capability.go, ADR-0051).
	caller := callerOf(r.RemoteAddr)
	if s.ownCaller(caller) {
		// git-lfs in this pod downloads from the href, with the headers,
		// that an LFS server's batch answer names, and sends a loopback url
		// past the connector (guard.go). So a hostile LFS server could make
		// the cache's own git-lfs ask the cache for another Repo's object.
		// No Custodian connects from the pod's own address.
		http.Error(w, "jr2: the cache does not serve its own pod", http.StatusForbidden)
		return
	}
	if !s.callers.allow(caller, s.now()) {
		w.Header().Set("Retry-After", "1")
		http.Error(w, "jr2: too many requests from this Custodian", http.StatusTooManyRequests)
		return
	}
	capability, reason := s.readCapability(r.Header.Get(HeaderCapability))
	if reason != "" {
		http.Error(w, "jr2: "+reason, http.StatusForbidden)
		return
	}
	repo, err := ParseRepo(r.Header.Get(HeaderRepo))
	if err != nil {
		http.Error(w, "jr2: the Repo's url: "+err.Error(), http.StatusBadRequest)
		return
	}
	if !slices.Contains(capability.Repos, repo.Identity) {
		http.Error(w, "jr2: capability: the Custodian's capability does not name the Repo "+repo.Identity,
			http.StatusForbidden)
		return
	}
	if reason := s.admit(repo); reason != "" {
		http.Error(w, "jr2: "+reason, http.StatusForbidden)
		return
	}
	repo, reason = s.fixedURL(repo)
	if reason != "" {
		http.Error(w, "jr2: "+reason, http.StatusForbidden)
		return
	}
	rt, oid, ok := routeOf(r.URL.Path, r.URL.RawPath, repo)
	if !ok {
		http.Error(w, "jr2: the path does not name the Repo that the request states", http.StatusNotFound)
		return
	}
	switch rt {
	case routeReceivePack:
		http.Error(w, "jr2: a push from a Sandbox is refused; a Machine's push() publishes a branch (ADR-0067)",
			http.StatusForbidden)
		return
	case routeLFSOther:
		http.Error(w, "jr2: the cache serves Git LFS downloads only; the push Effect uploads (ADR-0053)",
			http.StatusForbidden)
		return
	}
	release, ok := s.enter(caller)
	if !ok {
		w.Header().Set("Retry-After", "5")
		http.Error(w, "jr2: the cache is busy for this Custodian", http.StatusTooManyRequests)
		return
	}
	defer release()
	switch rt {
	case routeInfoRefs:
		s.serveInfoRefs(w, r, repo)
	case routeUploadPack:
		s.serveUploadPack(w, r, repo)
	case routeLFSBatch:
		s.serveLFSBatch(w, r, repo)
	case routeLFSObject:
		s.serveLFSObject(w, r, repo, oid)
	default:
		http.NotFound(w, r)
	}
}

// admit is "" when the cache may fetch the Repo, else the reason it may not.
// A Repo that `jr2 up` stated as bound is admitted. Any other Repo is a
// per-run url, which must match an entry of git.credentials (ADR-0051: the
// list is also the match; the cache refuses it again). A loopback or
// link-local host is refused: it names the cache's own pod or the node.
func (s *Server) admit(r Repo) string {
	if reason := s.admitHost(r); reason != "" {
		return reason
	}
	if st, ok := s.readState(r.Key); ok && st.Bound {
		return ""
	}
	if _, ok := s.cfg.entryFor(r.Identity); ok {
		return ""
	}
	return fmt.Sprintf("no git.credentials entry matches %q, and jr2 up did not state it as a binding", r.Identity)
}

// admitHost is "" unless the Repo's host is one that the dial guard would
// refuse whatever the config names: localhost, a number that the resolver
// reads as an address (`2130706433`, `127.1`), or a loopback, link-local or
// unspecified address. So the refusal comes before any work. A name that
// resolves to such an address, and a private address, are the dial guard's
// to judge at each dial (guard.go).
func (s *Server) admitHost(r Repo) string {
	host, port := hostPort(r)
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return "the Repo's host is the cache's own"
	}
	if numericHost(host) {
		return "the Repo's host is a number that names an address, not a DNS name"
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		p := dialPolicy{namedHost: host, loopback: s.opts.AllowLoopback, cluster: s.cluster}
		if reason := p.refuse(ip, port, host); reason != "" {
			return "the Repo's host is " + reason
		}
	}
	return ""
}

// routeOf reads a request path: the Repo's own path (with or without
// `.git`), then a route of git's smart HTTP or of Git LFS. A path that holds
// an escaped character, or that names another Repo, gives !ok.
func routeOf(path, rawPath string, r Repo) (route, string, bool) {
	if rawPath != "" || len(path) > maxPath {
		return routeNone, "", false
	}
	base := r.httpsPath()
	rest, ok := strings.CutPrefix(path, base+".git")
	if !ok {
		rest, ok = strings.CutPrefix(path, base)
	}
	if !ok {
		return routeNone, "", false
	}
	switch {
	case rest == "/info/refs":
		return routeInfoRefs, "", true
	case rest == "/git-upload-pack":
		return routeUploadPack, "", true
	case rest == "/git-receive-pack":
		return routeReceivePack, "", true
	case rest == "/info/lfs/objects/batch":
		return routeLFSBatch, "", true
	case strings.HasPrefix(rest, "/info/lfs/objects/"):
		oid := strings.TrimPrefix(rest, "/info/lfs/objects/")
		if oidPattern.MatchString(oid) {
			return routeLFSObject, oid, true
		}
		return routeLFSOther, "", true
	case strings.HasPrefix(rest, "/info/lfs/"):
		return routeLFSOther, "", true
	}
	return routeNone, "", false
}

// enter takes a place among the requests that run, of the caller and of
// all, and waits at most QueueWait for one.
func (s *Server) enter(caller string) (func(), bool) {
	timer := time.NewTimer(s.opts.Limits.QueueWait)
	defer timer.Stop()
	sem := s.callers.hold(caller)
	select {
	case sem <- struct{}{}:
	case <-timer.C:
		s.callers.busy(caller, -1)
		return nil, false
	}
	select {
	case s.total <- struct{}{}:
	case <-timer.C:
		<-sem
		s.callers.busy(caller, -1)
		return nil, false
	}
	return func() {
		<-s.total
		<-sem
		s.callers.busy(caller, -1)
	}, true
}

// ownCaller reports a caller on a loopback or unspecified address, or on an
// address of the pod's own interfaces: the cache's own git or git-lfs, never
// a Custodian.
func (s *Server) ownCaller(caller string) bool {
	ip, err := netip.ParseAddr(caller)
	if err != nil {
		// The address of a TCP connection always reads; one that does not
		// is not a Custodian's.
		return true
	}
	ip = ip.Unmap().WithZone("")
	if s.opts.LocalCallers != nil && s.opts.LocalCallers(ip) {
		return false
	}
	if ip.IsLoopback() || ip.IsUnspecified() {
		return true
	}
	return slices.Contains(s.own, ip)
}

// ownAddrs are the addresses of the pod's interfaces.
func ownAddrs() []netip.Addr {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}
	var out []netip.Addr
	for _, a := range addrs {
		if p, err := netip.ParsePrefix(a.String()); err == nil {
			out = append(out, p.Addr().Unmap().WithZone(""))
		}
	}
	return out
}

// callerOf is the address of the caller's connection. The cache never reads
// it from a header: a Sandbox can set a header through `proxy`, and it
// cannot set the address of its Custodian's connection.
func callerOf(remoteAddr string) string {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		return remoteAddr
	}
	return host
}
