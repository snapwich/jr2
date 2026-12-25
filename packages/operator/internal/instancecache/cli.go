/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/snapwich/jr2/packages/operator/internal/logline"
)

// Usage is the cache program's own help. `jr2 up`, `jr2 status` and `jr2 gc`
// run it through `kubectl exec`, with the rights of the person who runs them:
// the cache has no Role, and the Orchestrator has no way to it (ADR-0051).
const Usage = `usage: manager instance-cache <command> [flags]

  serve              serve git's fetch and Git LFS downloads to the Custodians of the Instance
  probe <url>...     state each url as a binding of a registered Machine, and check that it reaches
                     (git ls-remote); one JSON line for each url
  status             one JSON line for each Repo that the cache knows: its last fetch or git's error
  gc --hold <identity>... [--ttl 168h]
                     remove each Repo that no held Assembly binds and that no Custodian asked for
                     within the TTL; one JSON line for each Repo that it removed
`

// Main is the `instance-cache` subcommand of the operator binary.
func Main(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 || !slices.Contains([]string{cmdServe, "probe", "status", "gc"}, args[0]) {
		_, _ = fmt.Fprint(stderr, Usage)
		return 2
	}
	fs := flag.NewFlagSet("instance-cache "+args[0], flag.ContinueOnError)
	fs.SetOutput(stderr)
	cacheDir := fs.String("cache-dir", "/cache", "The root of the cache's volume.")
	secretsDir := fs.String("secrets-dir", "/var/run/jr2/git", "The folder of the mounted clone Secrets, one folder each.")
	scratchDir := fs.String("scratch-dir", "/tmp/jr2", "A folder of the pod's own: HOME, TMPDIR, copies of ssh keys.")
	configPath := fs.String("config", "/etc/jr2/cache/config.json", "The cache's config: git.credentials, names only.")
	listen := fs.String("listen", ":8080", "The address that `serve` listens on.")
	ttl := fs.Duration("ttl", 7*24*time.Hour, "For gc: a Repo that no Custodian asked for within it is removed.")
	var hold multiFlag
	fs.Var(&hold, "hold", "For gc: an identity that a held Assembly binds (repeat).")
	if err := fs.Parse(args[1:]); err != nil {
		return 2
	}
	// fail writes the error that ends the program. `serve` is the cache's
	// pod, so its error is a log line (ADR-0087). `probe`, `status` and `gc`
	// answer the person who runs `jr2` (through `kubectl exec`), so theirs
	// stays a sentence.
	fail := func(step string, err error) {
		if args[0] == cmdServe {
			logline.Write(stderr, logFamily, keyAction, "exit", "step", step, "error", err)
			return
		}
		_, _ = fmt.Fprintf(stderr, "instance-cache: %v\n", err)
	}
	cfg, err := LoadConfig(*configPath)
	if err != nil && (!errors.Is(err, os.ErrNotExist) || args[0] == cmdServe) {
		fail("config", err)
		return 1
	}
	o := Options{
		CacheDir: *cacheDir, SecretsDir: *secretsDir, ScratchDir: *scratchDir, Config: cfg, Limits: DefaultLimits(),
		Logf: func(format string, a ...any) { _, _ = fmt.Fprintf(stderr, format+"\n", a...) },
	}
	s, err := NewServer(o)
	if err != nil {
		fail("start", err)
		return 1
	}
	defer s.Close()
	out := json.NewEncoder(stdout)
	switch args[0] {
	case cmdServe:
		return s.serve(*listen, stderr)
	case "probe":
		for _, raw := range fs.Args() {
			_ = out.Encode(s.Probe(raw))
		}
		return 0
	case "status":
		for _, st := range s.Status() {
			_ = out.Encode(st)
		}
		return 0
	case "gc":
		removed, err := s.GC(hold, *ttl)
		for _, st := range removed {
			_ = out.Encode(st)
		}
		if err != nil {
			fail("gc", err)
			return 1
		}
	}
	return 0
}

func (s *Server) serve(addr string, stderr io.Writer) int {
	ln, err := s.Listen("tcp", addr)
	if err != nil {
		logline.Write(stderr, logFamily, keyAction, "exit", "step", "listen", "error", err)
		return 1
	}
	srv := s.HTTPServer()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	go func() {
		<-ctx.Done()
		shut, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_ = srv.Shutdown(shut)
	}()
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		logline.Write(stderr, logFamily, keyAction, "exit", "step", "serve", "error", err)
		return 1
	}
	return 0
}

type multiFlag []string

func (m *multiFlag) String() string     { return strings.Join(*m, ",") }
func (m *multiFlag) Set(v string) error { *m = append(*m, v); return nil }

// ProbeResult is one line of `probe`.
type ProbeResult struct {
	URL      string `json:"url"`
	Identity string `json:"identity,omitempty"`
	Key      string `json:"key,omitempty"`
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
}

// Probe states a url as a binding of a registered Machine, so that the cache
// admits it with no entry (ADR-0051: a static binding is code that the
// Instance typechecked), and checks with `git ls-remote` that it reaches.
// Known is not warm: the probe clones nothing.
func (s *Server) Probe(raw string) ProbeResult {
	res := ProbeResult{URL: raw}
	r, err := ParseRepo(raw)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	res.Identity, res.Key = r.Identity, r.Key
	if reason := s.admitHost(r); reason != "" {
		res.Error = reason
		return res
	}
	ctx, cancel := context.WithTimeout(s.ctx, s.opts.Limits.FetchTimeout)
	defer cancel()
	unlock, err := s.lockRepo(ctx, r.Key)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	defer unlock()
	// The url comes from `jr2 up`, so the config names its host exactly
	// (ADR-0059): the probe states it bound before its dial.
	// A bound url is the one that the cache fetches the Repo by (fixedURL).
	s.updateState(r, func(st *State) { st.Repo, st.Bound = r, true })
	env, done, err := s.remoteEnv(ctx, r)
	if err == nil {
		_, err = s.git(ctx, "", env, "ls-remote", "--heads", "--", r.URL)
		done()
	}
	s.updateState(r, func(st *State) {
		st.Bound = true
		if err != nil {
			st.LastError = cut(err.Error())
		}
	})
	if err != nil {
		res.Error = cut(err.Error())
		return res
	}
	res.OK = true
	return res
}

// StatusLine is one line of `status`.
type StatusLine struct {
	State
	Present bool `json:"present"`
}

// Status is each Repo that the cache knows, in the order of its identity.
func (s *Server) Status() []StatusLine {
	files, _ := filepath.Glob(filepath.Join(s.opts.CacheDir, stateDir, "*.json"))
	var out []StatusLine
	for _, f := range files {
		key := strings.TrimSuffix(filepath.Base(f), ".json")
		if !keyPattern.MatchString(key) {
			continue
		}
		if st, ok := s.readState(key); ok {
			out = append(out, StatusLine{State: st, Present: s.present(key)})
		}
	}
	slices.SortFunc(out, func(a, b StatusLine) int { return strings.Compare(a.Identity, b.Identity) })
	return out
}

// GC removes each Repo whose identity is not held and that no Custodian
// asked for within ttl (ADR-0051: reachability plus age). Eviction removes a
// whole Repo, never an object inside one (ADR-0004). A Repo is removed under
// its lock and under the state's lock, and it is judged again there: a
// Custodian's ask that `serve` answered after the first judgment keeps it.
// A fetch that a Custodian makes later clones it again.
func (s *Server) GC(hold []string, ttl time.Duration) ([]StatusLine, error) {
	var removed []StatusLine
	var errs []error
	evict := func(st State) bool {
		if slices.Contains(hold, st.Identity) {
			return false
		}
		last := st.LastServed
		if last == nil {
			last = st.LastAttempt
		}
		return last == nil || s.now().Sub(*last) >= ttl
	}
	for _, line := range s.Status() {
		if !evict(line.State) {
			continue
		}
		if beforeEvict != nil {
			beforeEvict(line.Key)
		}
		ctx, cancel := context.WithTimeout(s.ctx, time.Minute)
		unlock, err := s.lockRepo(ctx, line.Key)
		cancel()
		if err != nil {
			errs = append(errs, fmt.Errorf("lock %s: %v", line.Key, err))
			continue
		}
		gone, err := s.remove(line.Key, func(st State, ok bool) bool { return ok && evict(st) })
		unlock()
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if gone {
			removed = append(removed, line)
		}
	}
	return removed, errors.Join(errs...)
}

// beforeEvict is a seam for a test alone: it runs between gc's first
// judgment of a Repo and its locks.
var beforeEvict func(key string)

// remove deletes the Repo's folder, its state and its index, when still
// says yes to the Repo's state as it reads under the state's lock. It holds
// the state's lock from that read to the end, so no update of the state
// comes between the judgment and the removal. The folder is renamed first,
// so a reader never sees half of it. The caller holds the Repo's lock.
func (s *Server) remove(key string, still func(st State, ok bool) bool) (bool, error) {
	unlock, err := s.lockState(key)
	if err != nil {
		return false, fmt.Errorf("lock the state of %s: %v", key, err)
	}
	defer unlock()
	if !still(s.readState(key)) {
		return false, nil
	}
	dir := s.repoDir(key)
	trash := dir + ".removing"
	if err := os.Rename(dir, trash); err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	for _, p := range []string{trash, dir + cloningExt, s.stateFile(key), s.indexFile(key, ".lfs"),
		s.indexFile(key, ".tips")} {
		if err := os.RemoveAll(p); err != nil {
			return false, err
		}
	}
	s.dropIndex(key)
	return true, nil
}
