/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/snapwich/jr2/packages/operator/internal/logline"
)

// The layout of the cache's volume:
//
//	repos/<key>/          the bare repository of one Repo; git-lfs keeps its
//	                      objects in repos/<key>/lfs/objects (ADR-0051)
//	repos/<key>.cloning   the mark of a clone in progress: a folder with it is
//	                      a half clone, never served, removed at the next try
//	state/<key>.json      what the cache knows of the Repo (State)
//	index/<key>.lfs       the LFS index: "<oid> <size>" for each pointer that
//	                      a commit of the Repo holds
//	index/<key>.tips      the ref tips that the LFS index has read
//	locks/<key>           the Repo's lock, an flock that the server, `probe`
//	                      and `gc` take
//	known_hosts           the ssh host keys that the cache accepted at first
//	                      contact, for an entry with no known_hosts
const (
	reposDir   = "repos"
	stateDir   = "state"
	indexDir   = "index"
	locksDir   = "locks"
	cloningExt = ".cloning"
)

// State is what the cache knows of one Repo, in state/<key>.json. `jr2
// status` prints it.
type State struct {
	Repo
	// Bound is true when `jr2 up` stated the Repo as a binding of a
	// registered Machine (`probe`). A Repo that is not bound is admitted
	// only when an entry of git.credentials matches it (ADR-0051).
	Bound bool `json:"bound,omitempty"`
	// LastAttempt is when the last fetch from the remote started.
	LastAttempt *time.Time `json:"lastAttempt,omitempty"`
	// LastFetched is when the last fetch that landed started. A fetch's
	// stamp is its start, so an ask is answered only by a fetch that
	// started after it (ADR-0053).
	LastFetched *time.Time `json:"lastFetched,omitempty"`
	// LastError is git's words of the last failed fetch or probe; empty
	// after one that landed.
	LastError string `json:"lastError,omitempty"`
	// LastServed is when a Custodian last asked for the Repo's refs: the
	// age that eviction reads (ADR-0051).
	LastServed *time.Time `json:"lastServed,omitempty"`
}

// StateDir is the folder of the cache's own files on its volume.
func (o Options) StateDir() string { return o.CacheDir }

func (s *Server) repoDir(key string) string { return filepath.Join(s.opts.CacheDir, reposDir, key) }
func (s *Server) stateFile(key string) string {
	return filepath.Join(s.opts.CacheDir, stateDir, key+".json")
}
func (s *Server) indexFile(key, ext string) string {
	return filepath.Join(s.opts.CacheDir, indexDir, key+ext)
}

// prepare makes the folders of the layout.
func (s *Server) prepare() error {
	for _, d := range []string{reposDir, stateDir, indexDir, locksDir} {
		if err := os.MkdirAll(filepath.Join(s.opts.CacheDir, d), 0o700); err != nil {
			return err
		}
	}
	return os.MkdirAll(s.opts.ScratchDir, 0o700)
}

// lockRepo takes the Repo's lock, an flock on a file of the volume, so that
// the server and a `probe` or a `gc` that `kubectl exec` starts in the same
// pod never write one Repo at once. It waits until ctx ends.
func (s *Server) lockRepo(ctx context.Context, key string) (func(), error) {
	f, err := os.OpenFile(filepath.Join(s.opts.CacheDir, locksDir, key), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	for {
		err := flock(f, syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() { _ = flock(f, syscall.LOCK_UN); _ = f.Close() }, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			_ = f.Close()
			return nil, err
		}
		select {
		case <-ctx.Done():
			_ = f.Close()
			return nil, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// readState gives the Repo's state; ok is false when the cache has none.
func (s *Server) readState(key string) (State, bool) {
	raw, err := os.ReadFile(s.stateFile(key))
	if err != nil {
		return State{}, false
	}
	var st State
	if json.Unmarshal(raw, &st) != nil || st.Key != key {
		return State{}, false
	}
	return st, true
}

// writeState replaces the Repo's state by a write to a temporary file of its
// own and a rename, so a reader sees the old state or the new one.
func (s *Server) writeState(st State) error {
	raw, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(s.stateFile(st.Key)), st.Key+".json.*.tmp")
	if err != nil {
		return err
	}
	_, err = f.Write(raw)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(f.Name(), s.stateFile(st.Key))
	}
	if err != nil {
		_ = os.Remove(f.Name())
	}
	return err
}

// lockState takes the state's own lock: an flock on a file of the volume,
// so the server and a `probe` or a `gc` that `kubectl exec` starts in the
// same pod (another process) never write one state at once. It is not the
// Repo's lock, which a fetch holds for minutes.
func (s *Server) lockState(key string) (func(), error) {
	s.stateMu.Lock()
	f, err := os.OpenFile(filepath.Join(s.opts.CacheDir, locksDir, key+".state"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		s.stateMu.Unlock()
		return nil, err
	}
	if err := flock(f, syscall.LOCK_EX); err != nil {
		_ = f.Close()
		s.stateMu.Unlock()
		return nil, err
	}
	return func() {
		_ = flock(f, syscall.LOCK_UN)
		_ = f.Close()
		s.stateMu.Unlock()
	}, nil
}

// flock is syscall.Flock, tried again when a signal interrupts it (EINTR).
func flock(f *os.File, how int) error {
	for {
		err := syscall.Flock(int(f.Fd()), how)
		if !errors.Is(err, syscall.EINTR) {
			return err
		}
	}
}

// updateState reads the state, applies change, and writes it, under the
// state's lock (lockState), so the server and a `probe` or a `gc` never lose
// each other's update, as a Bound that `probe` writes while the server
// writes LastServed.
func (s *Server) updateState(r Repo, change func(*State)) {
	s.changeState(r, true, change)
}

// changeState is updateState; with create false, it changes only a state
// that exists, and writes none for a Repo that the cache does not know.
func (s *Server) changeState(r Repo, create bool, change func(*State)) {
	unlock, err := s.lockState(r.Key)
	if err != nil {
		s.log(keyAction, "lock-state", keyRepo, r.Key, "error", err)
		return
	}
	defer unlock()
	st, ok := s.readState(r.Key)
	if !ok {
		if !create {
			return
		}
		// The first url that the cache admits is the one that it fetches
		// from, until `jr2 up` states a bound one (Probe). A later caller's
		// spelling never changes it (fixedURL).
		st = State{Repo: r}
	}
	change(&st)
	if err := s.writeState(st); err != nil {
		s.log(keyAction, "write-state", keyRepo, r.Key, "error", err)
	}
}

// served writes when a Custodian last asked for the Repo's refs (LastServed),
// in a state that exists: after `gc` removed the Repo, it writes no state
// again for it (ADR-0051).
func (s *Server) served(r Repo) {
	now := s.now()
	s.changeState(r, false, func(st *State) { st.LastServed = &now })
}

// fixedURL is the Repo as the cache fetches it: the url that `jr2 up` bound,
// else the first url that the cache admitted. Two spellings of one identity
// share one cache (ADR-0051), so the url of a later caller must not change
// the transport or the credential of every later fetch of the Repo: a
// spelling with another scheme or another user is refused, and one with the
// same scheme and user is fetched by the fixed url. reason is "" when the
// caller's url may use the Repo.
func (s *Server) fixedURL(r Repo) (Repo, string) {
	st, ok := s.readState(r.Key)
	if !ok || st.URL == "" || st.URL == r.URL {
		return r, ""
	}
	if st.Scheme != r.Scheme || urlUser(st.URL) != urlUser(r.URL) {
		return r, fmt.Sprintf("the cache fetches %s by an %s url with another user or scheme; "+
			"a url with a scheme or a user of its own is refused, so that it cannot change the transport "+
			"or the credential of the shared cache (ADR-0051)", r.Identity, st.Scheme)
	}
	return st.Repo, ""
}

// urlUser is the user that a Repo's url names, "" for none.
func urlUser(raw string) string {
	if strings.Contains(raw, "://") {
		u, err := url.Parse(raw)
		if err != nil || u.User == nil {
			return ""
		}
		return u.User.Username()
	}
	if m := scpStyle.FindStringSubmatch(raw); m != nil {
		return m[1]
	}
	return ""
}

// present reports a Repo whose clone is done.
func (s *Server) present(key string) bool {
	if _, err := os.Stat(filepath.Join(s.repoDir(key), "HEAD")); err != nil {
		return false
	}
	_, err := os.Stat(s.repoDir(key) + cloningExt)
	return errors.Is(err, os.ErrNotExist)
}

// pins are the config of every bare repository of the cache, written before
// its first fetch (ADR-0004): no automatic gc, no pruning, no maintenance,
// for the cache's own fetches and for a person who runs git in the pod. And
// protocol v2, so a fetch advertises only the refs that it asks for
// (ADR-0051). `fetch.unpackLimit=1` keeps each fetch as a pack: below git's
// default of 100 objects a fetch writes loose objects, and `repack -a -d -k`
// leaves those that no ref holds (a force push left them) loose until a
// second round, so the cache would consolidate again (consolidate.go).
var pins = [][2]string{
	{"gc.auto", "0"},
	{"gc.pruneExpire", gitNever},
	{"gc.reflogExpire", gitNever},
	{"gc.reflogExpireUnreachable", gitNever},
	{"maintenance.auto", gitFalse},
	{"fetch.writeCommitGraph", gitFalse},
	{"protocol.version", "2"},
	{"core.logAllRefUpdates", gitFalse},
	{"fetch.unpackLimit", "1"},
}

// The cache mirrors the remote's branches and tags into its own refs, so a
// clone from it sees each branch and tag of the remote. A fetch does not
// prune: a ref that the remote deleted stays, and so do its objects
// (ADR-0067).
var refspecs = []string{"+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"}

// pin writes each pin and the remote's url and refspecs that differ from
// what the config holds.
func (s *Server) pin(ctx context.Context, dir string, r Repo) error {
	for _, kv := range pins {
		if err := s.ensureConfig(ctx, dir, kv[0], []string{kv[1]}, []string{kv[0], kv[1]}); err != nil {
			return err
		}
	}
	// Every git call that takes the url puts `--` before it, and ParseRepo
	// refuses a url that starts with `-`: two locks on git reading the url
	// as an option.
	if err := s.ensureConfig(ctx, dir, "remote.origin.url", []string{r.URL},
		[]string{"--", "remote.origin.url", r.URL}); err != nil {
		return err
	}
	return s.ensureConfig(ctx, dir, "remote.origin.fetch", refspecs,
		[]string{"--replace-all", "remote.origin.fetch", refspecs[0]},
		[]string{"--add", "remote.origin.fetch", refspecs[1]})
}

// ensureConfig makes the repository's own config hold want for key, and
// writes only when it differs.
func (s *Server) ensureConfig(ctx context.Context, dir, key string, want []string, writes ...[]string) error {
	got, err := s.git(ctx, dir, nil, gitConfigCmd, "--local", "--get-all", key)
	if err == nil && slices.Equal(strings.Split(got, "\n"), want) {
		return nil
	}
	for _, args := range writes {
		if _, err := s.git(ctx, dir, nil, append([]string{gitConfigCmd, "--local"}, args...)...); err != nil {
			return err
		}
	}
	return nil
}

// clone makes the Repo's bare repository: an empty one, pinned before its
// first fetch, HEAD set to the remote's default branch, then the fetch. The
// mark brackets the clone, so a crash leaves a folder that is never served.
func (s *Server) clone(ctx context.Context, r Repo, env []string, check func() error) error {
	dir := s.repoDir(r.Key)
	mark := dir + cloningExt
	if err := os.WriteFile(mark, nil, 0o600); err != nil {
		return err
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	fail := func(err error) error {
		_ = os.RemoveAll(dir)
		_ = os.Remove(mark)
		return err
	}
	if _, err := s.git(ctx, "", nil, "init", "--bare", "--quiet", "--", dir); err != nil {
		return fail(err)
	}
	if err := s.pin(ctx, dir, r); err != nil {
		return fail(err)
	}
	if head, err := s.remoteHead(ctx, dir, env); err == nil && head != "" {
		if _, err := s.git(ctx, dir, nil, "symbolic-ref", "HEAD", head); err != nil {
			return fail(err)
		}
	}
	err := s.fetchRemote(ctx, dir, env)
	if berr := check(); berr != nil {
		err = berr
	}
	if err != nil {
		return fail(err)
	}
	if err := os.Remove(mark); err != nil {
		return fail(err)
	}
	return nil
}

// remoteHead is the branch that the remote's HEAD names, `refs/heads/<x>`,
// or "" when it names none.
func (s *Server) remoteHead(ctx context.Context, dir string, env []string) (string, error) {
	out, err := s.git(ctx, dir, env, "ls-remote", "--symref", "origin", "HEAD")
	if err != nil {
		return "", err
	}
	for line := range strings.SplitSeq(out, "\n") {
		ref, ok := strings.CutPrefix(line, "ref: ")
		if !ok {
			continue
		}
		ref, _, _ = strings.Cut(ref, "\t")
		if strings.HasPrefix(ref, "refs/heads/") && validRefName(ref) {
			return ref, nil
		}
	}
	return "", nil
}

// fetchRemote is the cache's fetch of its remote. No `--prune`, no auto gc
// and no auto maintenance: the cache deletes no object (ADR-0004).
func (s *Server) fetchRemote(ctx context.Context, dir string, env []string) error {
	_, err := s.git(ctx, dir, env, "fetch", "--quiet", "--no-auto-gc", "--no-auto-maintenance",
		"--no-write-fetch-head", "--no-recurse-submodules", "origin")
	return err
}

// errNotHeld is a Repo that the cache does not hold and could not clone.
var errNotHeld = errors.New("the cache does not hold the Repo")

// fetchRound is one fetch of the Repo from its remote: a clone when the cache
// does not hold it, else a fetch. Then the LFS index reads the new commits,
// and the consolidation of ADR-0004 runs when it is due. It runs under the
// Repo's lock, and at most RemoteFetchesAtOnce rounds run at once
// (ADR-0051), so one Repo's cold clone never holds another's fetch for long.
func (s *Server) fetchRound(r Repo) error {
	budget := s.opts.Limits.FetchTimeout
	if !s.present(r.Key) {
		budget = s.opts.Limits.CloneTimeout
	}
	// One budget bounds the wait for the lock, the wait for a place and the
	// fetch. The lock comes first, so a Repo never holds more than one
	// place, and no place is held by a round that only waits for its lock.
	ctx, cancel := context.WithTimeout(s.ctx, budget)
	defer cancel()
	unlock, err := s.lockRepo(ctx, r.Key)
	if err != nil {
		return fmt.Errorf("lock the Repo: %v", err)
	}
	defer unlock()
	// The round fetches by the Repo's fixed url, whatever spelling the ask
	// that started it used.
	if st, ok := s.readState(r.Key); ok && st.URL != "" && st.Identity == r.Identity {
		r = st.Repo
	}
	release, err := s.takeSlot(ctx, r)
	if err != nil {
		return err
	}
	started := s.now()
	s.updateState(r, func(st *State) { st.LastAttempt = &started })
	err = s.fetchLocked(ctx, r)
	// The index and the consolidation read the cache alone: the place is
	// for a remote operation.
	release()
	s.updateState(r, func(st *State) {
		if err != nil {
			st.LastError = cut(err.Error())
			return
		}
		st.LastFetched, st.LastError = &started, ""
	})
	if err != nil {
		return err
	}
	if err := s.indexLFS(ctx, r.Key); err != nil {
		s.log(append([]any{keyAction, "index-lfs", keyRepo, r.Key}, logline.Parts("error", err.Error())...)...)
	}
	s.consolidate(ctx, r.Key)
	return nil
}

// takeSlot waits, until ctx ends, for a place among the remote operations
// of the Repo's pool (Limits.RemoteFetchesAtOnce). The release may be called
// more than once.
func (s *Server) takeSlot(ctx context.Context, r Repo) (func(), error) {
	pool := s.runSlots
	if s.named(r) {
		pool = s.namedSlots
	}
	select {
	case pool <- struct{}{}:
		var once sync.Once
		return func() { once.Do(func() { <-pool }) }, nil
	case <-ctx.Done():
		return nil, fmt.Errorf("no place for a remote operation within the budget: %d run at once", cap(pool))
	}
}

func (s *Server) fetchLocked(ctx context.Context, r Repo) error {
	env, done, err := s.remoteEnv(ctx, r)
	if err != nil {
		return err
	}
	defer done()
	dir := s.repoDir(r.Key)
	if !s.present(r.Key) {
		ctx, check := s.bounded(ctx, dir)
		return s.clone(ctx, r, env, check)
	}
	// A Repo past its bound keeps what it holds (ADR-0004) and is fetched
	// no more; the cache serves it as it is, with the reason.
	if err := s.overBound(dir); err != nil {
		return err
	}
	if err := s.pin(ctx, dir, r); err != nil {
		return err
	}
	ctx, check := s.bounded(ctx, dir)
	err = s.fetchRemote(ctx, dir, env)
	if berr := check(); berr != nil {
		return berr
	}
	return err
}
