/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Git LFS (ADR-0053): the cache serves a download alone, and only of an
// object that a pointer committed in the Repo names, with that pointer's
// size. It knows them from its own LFS index (index.go). An ask for any
// other object gets "not found" from the cache itself and makes no request
// to any server: so a Sandbox cannot send data out in made-up oids, and
// cannot get an object of another Repo. An upload gets 403: a push uploads.

const (
	lfsMediaType = "application/vnd.git-lfs+json"
	// lfsBodyLimit bounds a batch request: MaxBatch objects of about 100
	// bytes each fit in it many times.
	lfsBodyLimit = 256 << 10
	// lfsPointerVersion is the first line of a pointer that the cache writes
	// for its own ask.
	lfsPointerVersion = "version https://git-lfs.github.com/spec/v1"
)

type lfsObject struct {
	OID  string `json:"oid"`
	Size int64  `json:"size"`
}

type lfsBatchRequest struct {
	Operation string      `json:"operation"`
	Transfers []string    `json:"transfers"`
	Objects   []lfsObject `json:"objects"`
	HashAlgo  string      `json:"hash_algo"`
}

type lfsAction struct {
	Href   string            `json:"href"`
	Header map[string]string `json:"header,omitempty"`
}

type lfsError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type lfsAnswerObject struct {
	OID           string               `json:"oid"`
	Size          int64                `json:"size"`
	Authenticated bool                 `json:"authenticated,omitempty"`
	Actions       map[string]lfsAction `json:"actions,omitempty"`
	Error         *lfsError            `json:"error,omitempty"`
}

type lfsBatchAnswer struct {
	Transfer string            `json:"transfer"`
	Objects  []lfsAnswerObject `json:"objects"`
	HashAlgo string            `json:"hash_algo"`
}

// notCommitted is the cache's own answer for an object that no pointer of
// the Repo names. It is the same for an oid of another Repo and for an oid
// that names nothing, so the answer tells a Sandbox nothing of either.
const notCommitted = "not found: no pointer in a commit of this Repo names this object with this size"

func lfsFail(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", lfsMediaType)
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]string{"message": msg})
}

// serveLFSBatch answers a batch request of git-lfs. A download of an object
// in the index that the cache does not hold yet is fetched from the Repo's
// LFS server first, with the Repo's credential, and checked.
func (s *Server) serveLFSBatch(w http.ResponseWriter, r *http.Request, repo Repo) {
	if r.Method != http.MethodPost {
		lfsFail(w, http.StatusMethodNotAllowed, "jr2: POST only")
		return
	}
	if mt, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";"); strings.TrimSpace(mt) != lfsMediaType {
		lfsFail(w, http.StatusUnsupportedMediaType, "jr2: the body is not "+lfsMediaType)
		return
	}
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(s.opts.Limits.BodyRead))
	var req lfsBatchRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, lfsBodyLimit))
	if err := dec.Decode(&req); err != nil {
		lfsFail(w, http.StatusBadRequest, "jr2: the batch request does not read")
		return
	}
	_ = http.NewResponseController(w).SetReadDeadline(time.Time{})
	switch req.Operation {
	case "download":
	case "upload":
		lfsFail(w, http.StatusForbidden, "jr2: a push from a Sandbox does not upload large files; "+
			"the push Effect uploads them (ADR-0067)")
		return
	default:
		lfsFail(w, http.StatusBadRequest, "jr2: the operation is not download")
		return
	}
	if len(req.Transfers) > 0 && !slices.Contains(req.Transfers, "basic") {
		lfsFail(w, http.StatusBadRequest, "jr2: the cache offers the basic transfer alone")
		return
	}
	if req.HashAlgo != "" && req.HashAlgo != hashSHA256 {
		lfsFail(w, http.StatusConflict, "jr2: the cache knows sha256 alone")
		return
	}
	if len(req.Objects) == 0 || len(req.Objects) > s.opts.Limits.MaxBatch {
		lfsFail(w, http.StatusRequestEntityTooLarge,
			fmt.Sprintf("jr2: a batch holds 1 to %d objects", s.opts.Limits.MaxBatch))
		return
	}
	for _, o := range req.Objects {
		if !oidPattern.MatchString(o.OID) || o.Size < 0 {
			lfsFail(w, http.StatusUnprocessableEntity, "jr2: an object's oid is not 64 hex digits, or its size is below 0")
			return
		}
	}

	held := s.present(repo.Key)
	var idx *lfsIndex
	if held {
		idx = s.loadIndex(repo.Key)
	}
	var due []lfsObject
	failed := map[string]string{}
	maxObject := s.opts.Limits.MaxLFSObject
	for _, o := range req.Objects {
		if held && idx.holds(o.OID, o.Size) && !s.holdsLFS(repo.Key, o) && !slices.Contains(due, o) {
			// A pointer's size is the word of who can push: the cache asks
			// for no object past its bound.
			if maxObject > 0 && o.Size > maxObject {
				failed[o.OID] = fmt.Sprintf("the object's size of %d bytes is past the cache's bound of %d for one "+
					"LFS object", o.Size, maxObject)
				continue
			}
			due = append(due, o)
		}
	}
	if len(due) > 0 {
		maps.Copy(failed, s.getLFS(repo, r.Header.Get(HeaderBase), due))
	}
	ans := lfsBatchAnswer{Transfer: "basic", HashAlgo: hashSHA256}
	for _, o := range req.Objects {
		a := lfsAnswerObject{OID: o.OID, Size: o.Size}
		switch {
		case !held || !idx.holds(o.OID, o.Size):
			a.Error = &lfsError{Code: http.StatusNotFound, Message: notCommitted}
		case failed[o.OID] != "":
			a.Error = &lfsError{Code: http.StatusBadGateway,
				Message: "jr2: the cache does not hold the object and could not get it: " + failed[o.OID]}
		case !s.holdsLFS(repo.Key, o):
			a.Error = &lfsError{Code: http.StatusBadGateway, Message: "jr2: the cache does not hold the object"}
		default:
			a.Authenticated = true
			a.Actions = map[string]lfsAction{"download": {Href: s.lfsHref(repo, o.OID)}}
		}
		ans.Objects = append(ans.Objects, a)
	}
	w.Header().Set("Content-Type", lfsMediaType)
	_ = json.NewEncoder(w).Encode(ans)
}

// lfsHref is the url of an object's download, on the Repo's own https url,
// which a Sandbox's `proxy` sends to the cache (ADR-0053).
func (s *Server) lfsHref(repo Repo, oid string) string {
	if s.opts.LFSHref != nil {
		return s.opts.LFSHref(repo, oid)
	}
	return "https://" + repo.Identity + ".git/info/lfs/objects/" + oid
}

// serveLFSObject sends one object that the index names and the cache holds.
// It asks no server: a download comes after the batch that got the object.
func (s *Server) serveLFSObject(w http.ResponseWriter, r *http.Request, repo Repo, oid string) {
	if r.Method != http.MethodGet {
		lfsFail(w, http.StatusForbidden, "jr2: the cache serves Git LFS downloads only; the push Effect uploads (ADR-0053)")
		return
	}
	if !s.present(repo.Key) {
		lfsFail(w, http.StatusNotFound, notCommitted)
		return
	}
	idx := s.loadIndex(repo.Key)
	p := lfsObjectPath(s.repoDir(repo.Key), oid)
	info, err := os.Stat(p)
	if err != nil || !info.Mode().IsRegular() || !idx.holds(oid, info.Size()) {
		lfsFail(w, http.StatusNotFound, notCommitted)
		return
	}
	f, err := os.Open(p)
	if err != nil {
		lfsFail(w, http.StatusNotFound, notCommitted)
		return
	}
	defer func() { _ = f.Close() }()
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(s.opts.Limits.UploadPack))
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	_, _ = io.Copy(w, f)
}

func lfsObjectPath(dir, oid string) string {
	return filepath.Join(dir, "lfs", "objects", oid[0:2], oid[2:4], oid)
}

// holdsLFS reports that the cache holds the object with its size.
func (s *Server) holdsLFS(key string, o lfsObject) bool {
	info, err := os.Stat(lfsObjectPath(s.repoDir(key), o.OID))
	return err == nil && info.Mode().IsRegular() && info.Size() == o.Size
}

// lfsFlight is one object that the cache is getting from an LFS server; an
// ask for the same object waits for it.
type lfsFlight struct {
	done chan struct{}
	err  string
}

type lfsFlights struct {
	mu     sync.Mutex
	m      map[string]*lfsFlight
	failed map[string]lfsFailure
}

// lfsFailure is an object that the server could not give, and when.
type lfsFailure struct {
	reason string
	at     time.Time
}

// lfsRetry is how long the cache answers with the last failure of an
// object before it asks the server again.
const lfsRetry = time.Minute

// maxLFSFailures bounds the failures that the cache keeps; past it, they are
// forgotten, which costs only a request to the server.
const maxLFSFailures = 10000

// getLFS gets the objects from the Repo's LFS server, each once however many
// asks want it at the same time, within LFSBudget, and gives the reason for
// each object that it could not get.
func (s *Server) getLFS(repo Repo, base string, objs []lfsObject) map[string]string {
	out := map[string]string{}
	var mine []lfsObject
	waits := map[string]*lfsFlight{}
	s.lfs.mu.Lock()
	for _, o := range objs {
		k := repo.Key + "/" + o.OID
		// An object that the server could not give a moment ago is not
		// asked for again before lfsRetry: each ask of a Sandbox would
		// otherwise be a request to the server.
		if fail, ok := s.lfs.failed[k]; ok && s.now().Sub(fail.at) < lfsRetry {
			out[o.OID] = fail.reason
			continue
		}
		delete(s.lfs.failed, k)
		if f := s.lfs.m[k]; f != nil {
			waits[o.OID] = f
			continue
		}
		f := &lfsFlight{done: make(chan struct{})}
		s.lfs.m[k] = f
		waits[o.OID] = f
		mine = append(mine, o)
	}
	s.lfs.mu.Unlock()
	if len(mine) > 0 {
		s.wg.Go(func() {
			var reason string
			if err := s.safely(func() error {
				if r := s.fetchLFS(repo, base, mine); r != "" {
					return errors.New(r)
				}
				return nil
			}); err != nil {
				reason = err.Error()
			}
			s.lfs.mu.Lock()
			for _, o := range mine {
				f := s.lfs.m[repo.Key+"/"+o.OID]
				delete(s.lfs.m, repo.Key+"/"+o.OID)
				if reason == "" {
					if err := s.checkLFS(repo.Key, o); err != nil {
						f.err = err.Error()
					}
				} else {
					f.err = reason
				}
				if f.err != "" {
					if len(s.lfs.failed) >= maxLFSFailures {
						clear(s.lfs.failed)
					}
					s.lfs.failed[repo.Key+"/"+o.OID] = lfsFailure{reason: f.err, at: s.now()}
				}
				close(f.done)
			}
			s.lfs.mu.Unlock()
		})
	}
	// One deadline for every wait: once it passes, each object that is not
	// done is answered at once.
	ctx, cancel := context.WithTimeout(s.ctx, s.opts.Limits.LFSBudget)
	defer cancel()
	for oid, f := range waits {
		select {
		case <-f.done:
			if f.err != "" {
				out[oid] = f.err
			}
		case <-ctx.Done():
			out[oid] = "the download did not end within the cache's budget of " + s.opts.Limits.LFSBudget.String()
		}
	}
	return out
}

// checkLFS checks a downloaded object against its oid and size, and removes
// one that does not match (ADR-0051: the server cannot change what a file
// holds).
func (s *Server) checkLFS(key string, o lfsObject) error {
	p := lfsObjectPath(s.repoDir(key), o.OID)
	f, err := os.Open(p)
	if err != nil {
		return errors.New("the server gave no object")
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil || n != o.Size || hex.EncodeToString(h.Sum(nil)) != o.OID {
		_ = os.Remove(p)
		return errors.New("the object that the server gave does not match its oid and size")
	}
	return nil
}

// fetchLFS gets the objects into the cache's lfs/objects with one `git lfs
// fetch`, under the Repo's lock, and gives git-lfs's words when it fails.
// git-lfs fetches what a commit's tree points to, so the cache writes a
// commit whose tree holds one pointer for each object, in a temporary
// object folder that reads the cache's objects as an alternate: the cache's
// own object store gains nothing.
func (s *Server) fetchLFS(repo Repo, base string, objs []lfsObject) string {
	// One budget bounds the wait for the lock, the wait for a place and the
	// download; the lock comes first, so the asks of one Repo hold at most
	// one place.
	ctx, cancel := context.WithTimeout(s.ctx, s.opts.Limits.LFSBudget)
	defer cancel()
	unlock, err := s.lockRepo(ctx, repo.Key)
	if err != nil {
		return "lock the Repo: " + err.Error()
	}
	defer unlock()
	release, err := s.takeSlot(ctx, repo)
	if err != nil {
		return err.Error()
	}
	defer release()
	dir := s.repoDir(repo.Key)
	var want int64
	for _, o := range objs {
		want += o.Size
	}
	if err := s.overBound(dir); err != nil {
		return err.Error()
	}
	if l := s.opts.Limits.MaxRepoBytes; l > 0 && dirBytes(dir)+want > l {
		return fmt.Sprintf("the objects of %d bytes would take the Repo past the cache's bound of %d for one Repo",
			want, l)
	}
	endpoint, err := s.lfsEndpoint(ctx, dir, repo, base)
	if err != nil {
		return err.Error()
	}
	// git-lfs sends no loopback url through a proxy, so the guard judges the
	// LFS server's host here too, before git-lfs runs. Its dials of a name
	// go through the connector, which judges each address again.
	if err := s.guardLFSServer(ctx, endpoint, repo); err != nil {
		return err.Error()
	}
	// The Repo's token goes only to an LFS server under the Repo's own path
	// (ADR-0051). An ssh server is the Repo's own host, with its key.
	token := repo.Scheme != schemeHTTPS || repo.underOwnPath(endpoint)
	env, done, err := s.remoteEnvWith(ctx, repo, token)
	if err != nil {
		return err.Error()
	}
	defer done()
	tmp, err := os.MkdirTemp(s.opts.ScratchDir, "lfs-ask-")
	if err != nil {
		return err.Error()
	}
	defer func() { _ = os.RemoveAll(tmp) }()
	if err := os.MkdirAll(filepath.Join(tmp, "objects"), 0o700); err != nil {
		return err.Error()
	}
	files := make([]string, 0, len(objs))
	for _, o := range objs {
		file := filepath.Join(tmp, o.OID)
		if err := os.WriteFile(file, fmt.Appendf(nil, "%s\noid sha256:%s\nsize %d\n", lfsPointerVersion, o.OID, o.Size),
			0o600); err != nil {
			return err.Error()
		}
		files = append(files, file)
	}
	env = append(env,
		"GIT_OBJECT_DIRECTORY="+filepath.Join(tmp, "objects"),
		"GIT_ALTERNATE_OBJECT_DIRECTORIES="+filepath.Join(dir, "objects"),
		"GIT_INDEX_FILE="+filepath.Join(tmp, "index"),
		"GIT_AUTHOR_NAME=jr2", "GIT_AUTHOR_EMAIL=jr2@localhost",
		"GIT_COMMITTER_NAME=jr2", "GIT_COMMITTER_EMAIL=jr2@localhost",
	)
	out, err := s.git(ctx, dir, env, append([]string{"hash-object", "-w", "--"}, files...)...)
	if err != nil {
		return out
	}
	blobs := strings.Fields(out)
	if len(blobs) != len(objs) {
		return "git hash-object gave a wrong count of ids"
	}
	args := []string{"update-index", "--add"}
	for i, o := range objs {
		args = append(args, "--cacheinfo", "100644,"+blobs[i]+","+o.OID)
	}
	if out, err := s.git(ctx, dir, env, args...); err != nil {
		return out
	}
	tree, err := s.git(ctx, dir, env, "write-tree")
	if err != nil {
		return tree
	}
	commit, err := s.git(ctx, dir, env, "commit-tree", tree, "-m", "jr2: LFS ask")
	if err != nil {
		return commit
	}
	// git-lfs downloads into lfs/tmp; a download that it did not end,
	// as one that the bound stopped, must not stay there and count.
	defer func() { _ = os.RemoveAll(filepath.Join(dir, "lfs", "tmp")) }()
	ctx, check := s.bounded(ctx, dir)
	out, err = s.git(ctx, dir, env,
		"-c", "lfs.url="+endpoint,
		"-c", "http.followRedirects=false",
		"-c", "lfs.sshtransfer=negotiate",
		"-c", "lfs.ssh.automultiplex=false",
		"-c", "lfs.fetchinclude=",
		"-c", "lfs.fetchexclude=",
		"lfs", "fetch", "origin", commit)
	if berr := check(); berr != nil {
		return berr.Error()
	}
	if err != nil {
		return cut(out)
	}
	return ""
}

// baseName is the shape of a Binding's base that the cache reads: a branch,
// a tag or a commit, with no option, no range and no reflog.
var baseName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._/-]{0,254}$`)

// lfsEndpoint is the LFS server of the Repo: the one that `.lfsconfig` names
// at the Binding's base, else the one that git-lfs derives from the url
// (ADR-0051). Who can push to the base writes its `.lfsconfig`, so the cache
// accepts an http(s) server, or an ssh one on the host of an ssh Repo's url,
// and never a path of its own disk. git reads `.lfsconfig` with no include.
func (s *Server) lfsEndpoint(ctx context.Context, dir string, repo Repo, base string) (string, error) {
	name := "HEAD"
	if base != "" {
		if !baseName.MatchString(base) || strings.Contains(base, "..") || strings.Contains(base, "@{") ||
			strings.HasSuffix(base, ".lock") {
			return "", fmt.Errorf("the base %q is not a branch, a tag or a commit", base)
		}
		name = base
	}
	commit, err := s.git(ctx, dir, nil, "rev-parse", "--verify", "--quiet", "--end-of-options", name+"^{commit}")
	if err != nil || commit == "" {
		return derivedLFSURL(repo), nil
	}
	blob, err := s.git(ctx, dir, nil, "rev-parse", "--verify", "--quiet", "--end-of-options", commit+":.lfsconfig")
	if err != nil || blob == "" {
		return derivedLFSURL(repo), nil
	}
	for _, k := range []string{"lfs.url", "remote.origin.lfsurl"} {
		value, err := s.git(ctx, dir, nil, gitConfigCmd, "--no-includes", "--blob", blob, "--get", k)
		if err != nil || value == "" {
			continue
		}
		if !lfsServerAllowed(value, repo) {
			return "", fmt.Errorf(".lfsconfig at %s names %s %q: the cache accepts an http(s) LFS server, "+
				"or an ssh one on the host of the Repo's ssh url", name, k, value)
		}
		return value, nil
	}
	return derivedLFSURL(repo), nil
}

// derivedLFSURL is the LFS server that git-lfs derives from the Repo's url:
// `<url>.git/info/lfs` for http(s), the url itself for ssh.
func derivedLFSURL(repo Repo) string {
	if repo.Scheme == schemeSSH {
		return repo.URL
	}
	trimmed := strings.TrimSuffix(repo.URL, "/")
	if path.Ext(trimmed) == ".git" {
		return trimmed + "/info/lfs"
	}
	return trimmed + ".git/info/lfs"
}

// lfsServerAllowed reports an LFS server that the cache may use: http(s) on
// any host (the Repo's token goes only to a server under the Repo's own path,
// so another host or another path gets no token), or ssh on the host of an ssh Repo's url
// (git-lfs runs ssh with the Repo's key). A path, `file://`, a `<helper>::`
// form and each other scheme are refused.
func lfsServerAllowed(raw string, repo Repo) bool {
	if strings.HasPrefix(raw, "-") || strings.ContainsAny(raw, "\x00\r\n\t ") {
		return false
	}
	if before, _, ok := strings.Cut(raw, "://"); ok {
		u, err := url.Parse(raw)
		if err != nil || u.Hostname() == "" || strings.HasPrefix(u.Hostname(), "-") {
			return false
		}
		switch strings.ToLower(before) {
		case schemeHTTP, schemeHTTPS:
			return true
		case schemeSSH:
			return repo.Scheme == schemeSSH && strings.EqualFold(u.Hostname(), repoHost(repo))
		}
		return false
	}
	m := scpStyle.FindStringSubmatch(raw)
	if m == nil || strings.HasPrefix(m[3], "//") || !hostPattern.MatchString(strings.ToLower(m[2])) {
		return false
	}
	return repo.Scheme == schemeSSH && strings.EqualFold(m[2], repoHost(repo))
}

// guardLFSServer judges the host of an http(s) LFS server as the dial guard
// does: a private address only for the Repo's own host that the config names
// exactly, never a loopback or link-local one (ADR-0059). An ssh server is
// the Repo's own host (lfsServerAllowed), which remoteEnv judges.
func (s *Server) guardLFSServer(ctx context.Context, endpoint string, repo Repo) error {
	u, err := url.Parse(endpoint)
	if err != nil || (u.Scheme != schemeHTTP && u.Scheme != schemeHTTPS) {
		return nil
	}
	host, port := strings.ToLower(u.Hostname()), u.Port()
	if port == "" {
		port = defaultPorts[u.Scheme]
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return fmt.Errorf("%w %s: the LFS server is the cache's own pod", errGuard, host)
	}
	if _, err := resolveGuarded(ctx, host, port, s.policyFor(repo)); err != nil {
		return fmt.Errorf("the LFS server: %w", err)
	}
	return nil
}

func repoHost(repo Repo) string {
	host, _, _ := strings.Cut(repo.Identity, "/")
	if h, _, ok := strings.Cut(host, ":"); ok {
		return h
	}
	return host
}
