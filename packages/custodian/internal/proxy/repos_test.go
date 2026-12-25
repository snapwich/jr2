package proxy

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cgi"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// The tests of a Repo's fetch through `proxy` (ADR-0053, ADR-0075). The cache is a stand-in, not
// packages/operator/internal/instancecache itself: that package is internal to the operator's Go module,
// which this module cannot import, and its server refuses a caller on loopback. The stand-in does
// what doc.go of instancecache states for each request that these tests make: it reads the Repo
// from Jr2-Repo-Url, refuses a path that is not that Repo's (404), a push (403), an LFS route other
// than the batch and the download (403) and a protocol other than v2 (400), serves git's fetch with
// the real `git http-backend`, and writes Jr2-Freshness, Jr2-Last-Fetched and Jr2-Stale-Reason
// (percent-encoded) on each answer to an `ls-refs`, before the first body byte.

type cacheSeen struct {
	Method, Path, Query string
	Header              http.Header
	LsRefs              bool
}

type fakeCache struct {
	t    *testing.T
	root string // GIT_PROJECT_ROOT: <root>/<identity path>.git is each bare repository
	l    net.Listener

	mu          sync.Mutex
	seen        []cacheSeen
	stale       string // "" answers fresh; else the reason of a stale answer
	lastFetched string
	hold        chan struct{} // when set, the next upload-pack answer waits on it after its headers
	held        chan struct{} // closed when that answer sent its headers
}

func newFakeCache(t *testing.T) *fakeCache {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	backend, err := exec.Command("git", "--exec-path").Output()
	if err != nil {
		t.Skip("git --exec-path failed")
	}
	f := &fakeCache{t: t, root: t.TempDir(), lastFetched: "2026-12-05T09:30:00Z"}
	h := &cgi.Handler{
		Path: filepath.Join(strings.TrimSpace(string(backend)), "git-http-backend"),
		Env:  []string{"GIT_PROJECT_ROOT=" + f.root, "GIT_HTTP_EXPORT_ALL=1", "HOME=" + f.root},
	}
	if _, err := os.Stat(h.Path); err != nil {
		t.Skip("git-http-backend is not installed")
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f.l = l
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { f.serve(w, r, h) })}
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { _ = srv.Close() })
	return f
}

func (f *fakeCache) addr() string { return f.l.Addr().String() }

func (f *fakeCache) got() []cacheSeen {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]cacheSeen(nil), f.seen...)
}

func (f *fakeCache) serve(w http.ResponseWriter, r *http.Request, backend http.Handler) {
	var body []byte
	if r.Body != nil {
		body, _ = io.ReadAll(io.LimitReader(r.Body, 4<<20))
	}
	plain := body
	if r.Header.Get("Content-Encoding") == "gzip" {
		if zr, err := gzip.NewReader(bytes.NewReader(body)); err == nil {
			plain, _ = io.ReadAll(zr)
		}
	}
	lsRefs := bytes.Contains(plain, []byte("command=ls-refs"))
	f.mu.Lock()
	f.seen = append(f.seen, cacheSeen{Method: r.Method, Path: r.URL.Path, Query: r.URL.RawQuery, Header: r.Header.Clone(), LsRefs: lsRefs})
	stale, last, hold, held := f.stale, f.lastFetched, f.hold, f.held
	f.mu.Unlock()

	rp, err := parseRepo(r.Header.Get(HeaderRepoURL))
	if err != nil {
		http.Error(w, "jr2: the Repo's url: "+err.Error(), http.StatusBadRequest)
		return
	}
	rest, ok := strings.CutPrefix(r.URL.Path, rp.path+".git")
	if !ok {
		rest, ok = strings.CutPrefix(r.URL.Path, rp.path)
	}
	if !ok {
		http.Error(w, "jr2: the path does not name the Repo that the request states", http.StatusNotFound)
		return
	}
	switch {
	case rest == "/git-receive-pack" || (rest == "/info/refs" && r.URL.Query().Get("service") == "git-receive-pack"):
		http.Error(w, "jr2: a push from a Sandbox is refused", http.StatusForbidden)
		return
	case rest == "/info/lfs/objects/batch":
		w.Header().Set("Content-Type", "application/vnd.git-lfs+json")
		_, _ = io.WriteString(w, `{"objects":[]}`)
		return
	case strings.HasPrefix(rest, "/info/lfs/objects/"):
		http.Error(w, "jr2: no such object", http.StatusNotFound)
		return
	case strings.HasPrefix(rest, "/info/lfs/"):
		http.Error(w, "jr2: downloads only", http.StatusForbidden)
		return
	case rest != "/info/refs" && rest != "/git-upload-pack":
		http.NotFound(w, r)
		return
	}
	if !strings.Contains(r.Header.Get("Git-Protocol"), "version=2") {
		http.Error(w, "jr2: the cache speaks git's protocol v2 alone", http.StatusBadRequest)
		return
	}
	if lsRefs {
		if stale == "" {
			w.Header().Set(HeaderFreshness, "fresh")
		} else {
			w.Header().Set(HeaderFreshness, "stale")
			w.Header().Set(HeaderStaleReason, encodeReason(stale))
		}
		w.Header().Set(HeaderLastFetched, last)
	}
	// The real backend gets the path of the Repo's folder under the root.
	r.URL.Path = rp.path + ".git" + rest
	r.Body = io.NopCloser(bytes.NewReader(body))
	r.ContentLength = int64(len(body))
	r.Header.Del("Transfer-Encoding")
	if hold != nil && rest == "/git-upload-pack" {
		f.mu.Lock()
		f.hold = nil
		f.mu.Unlock()
		hw := &holdWriter{ResponseWriter: w, hold: hold, held: held}
		backend.ServeHTTP(hw, r)
		return
	}
	backend.ServeHTTP(w, r)
}

// holdWriter sends the answer's headers and its first bytes, then waits.
type holdWriter struct {
	http.ResponseWriter
	hold, held chan struct{}
	once       sync.Once
}

func (h *holdWriter) Write(p []byte) (int, error) {
	n, err := h.ResponseWriter.Write(p)
	h.once.Do(func() {
		h.ResponseWriter.(http.Flusher).Flush()
		close(h.held)
		<-h.hold
	})
	return n, err
}

// encodeReason is the cache's encoding of Jr2-Stale-Reason: each byte outside 0x20-0x7E, and each
// `%`, as `%XX`.
func encodeReason(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		if c < 0x20 || c > 0x7e || c == '%' {
			fmt.Fprintf(&b, "%%%02X", c)
			continue
		}
		b.WriteByte(c)
	}
	return b.String()
}

// git runs git with no config of the host's, and fails the test on an error.
func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := gitOut(dir, args...)
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return out
}

func gitOut(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	home := filepath.Join(os.TempDir(), "jr2-proxy-test-home")
	_ = os.MkdirAll(home, 0o700)
	cmd.Env = append(os.Environ(), "HOME="+home, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_TERMINAL_PROMPT=0", "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t",
		"GIT_COMMITTER_EMAIL=t@t", "GIT_ASKPASS=/bin/false")
	out, err := cmd.CombinedOutput()
	return string(out), err
}

// bare makes the bare repository of a Repo path in the cache, with one commit on main, and gives
// a work tree that pushes to it.
func (f *fakeCache) bare(t *testing.T, path string) string {
	t.Helper()
	dir := filepath.Join(f.root, path+".git")
	runGit(t, f.root, "init", "-q", "--bare", "-b", "main", dir)
	work := t.TempDir()
	runGit(t, work, "init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(work, "a.txt"), []byte("one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, work, "add", "a.txt")
	runGit(t, work, "commit", "-q", "-m", "one")
	runGit(t, work, "push", "-q", dir, "main")
	return work
}

// repoRig is a `proxy` with Repos of git.repo.test and the stand-in cache.
type repoRig struct {
	*rig
	cache *fakeCache
	caPEM string
}

func newRepoRig(t *testing.T, mutate func(cfg map[string]any, o *Options)) *repoRig {
	t.Helper()
	fc := newFakeCache(t)
	r := newRig(t, func(cfg map[string]any, o *Options) {
		cfg["cache"] = fc.addr()
		cfg["repos"] = []map[string]any{
			{"slot": "app", "url": "https://git.repo.test/acme/app.git", "base": "main"},
		}
		cfg["_runRepos"] = []map[string]any{
			{"slot": "lib", "url": "git@git.repo.test:acme/lib.git", "identity": "git.repo.test/acme/lib"},
		}
		if mutate != nil {
			mutate(cfg, o)
		}
	})
	ca := filepath.Join(t.TempDir(), "sandbox-ca.pem")
	if err := os.WriteFile(ca, r.srv.CA().CertPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	return &repoRig{rig: r, cache: fc, caPEM: ca}
}

// gitArgs are the options of a git in the Sandbox: the name git.repo.test resolves to the TLS port
// of `proxy`, as the Fence and the resolver make it in a pod, and the Host header has no port.
func (r *repoRig) gitArgs() []string {
	_, p, _ := net.SplitHostPort(r.srv.Addr("tls"))
	args := []string{
		"-c", "http.sslCAInfo=" + r.caPEM,
		"-c", "http.curloptResolve=git.repo.test:" + p + ":127.0.0.1",
		"-c", "http.version=HTTP/1.1",
		"-c", "protocol.version=2",
		"-c", "http.extraHeader=Host: git.repo.test",
		// A hostile Sandbox: a Repo url of its own choice, and a credential, on each request.
		"-c", "http.extraHeader=Jr2-Repo-Url: https://git.repo.test/acme/other.git",
		"-c", "http.extraHeader=Jr2-Freshness: fresh",
		"-c", "http.extraHeader=Authorization: Bearer jr2-held-GIT_TOKEN",
	}
	return args
}

func (r *repoRig) url(path string) string {
	_, p, _ := net.SplitHostPort(r.srv.Addr("tls"))
	return "https://git.repo.test:" + p + path
}

func (r *repoRig) fetches(t *testing.T) map[string]RepoFetches {
	t.Helper()
	res, err := http.Get("http://" + r.srv.Addr("harness") + RouteFetches)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	var out struct {
		Repos []RepoFetches `json:"repos"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	m := map[string]RepoFetches{}
	for _, rf := range out.Repos {
		m[rf.Slot] = rf
	}
	return m
}

// lsRefs is the body of git's `ls-refs` command in protocol v2.
const lsRefs = "0014command=ls-refs\n00010009peel\n0000"

func TestRepoCloneAndFetchGoToTheCache(t *testing.T) {
	r := newRepoRig(t, nil)
	work := r.cache.bare(t, "/acme/app")
	dir := filepath.Join(t.TempDir(), "app")
	runGit(t, "", append(r.gitArgs(), "clone", "-q", r.url("/acme/app.git"), dir)...)
	if b, err := os.ReadFile(filepath.Join(dir, "a.txt")); err != nil || string(b) != "one\n" {
		t.Fatalf("the clone holds %q, %v", b, err)
	}
	// A new commit on the remote: the fetch gets it.
	if err := os.WriteFile(filepath.Join(work, "a.txt"), []byte("two\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, work, "commit", "-q", "-am", "two")
	runGit(t, work, "push", "-q", filepath.Join(r.cache.root, "acme/app.git"), "main")
	runGit(t, dir, append(r.gitArgs(), "fetch", "-q", "origin")...)
	if got := strings.TrimSpace(runGit(t, dir, "log", "-1", "--format=%s", "origin/main")); got != "two" {
		t.Fatalf("origin/main is %q after the fetch", got)
	}
	seen := r.cache.got()
	if len(seen) < 4 {
		t.Fatalf("the cache saw %d requests", len(seen))
	}
	for _, s := range seen {
		if s.Header.Get(HeaderRepoURL) != "https://git.repo.test/acme/app.git" || s.Header.Get(HeaderRepoBase) != "main" {
			t.Fatalf("the cache saw the Repo %q, base %q", s.Header.Get(HeaderRepoURL), s.Header.Get(HeaderRepoBase))
		}
		if len(s.Header.Values(HeaderRepoURL)) != 1 || s.Header.Get(HeaderFreshness) != "" || s.Header.Get("Authorization") != "" {
			t.Fatalf("a header of the Sandbox reached the cache: %v", s.Header)
		}
		if !strings.HasPrefix(s.Path, "/acme/app.git/") {
			t.Fatalf("the cache saw the path %q", s.Path)
		}
	}
	f := r.fetches(t)["app"]
	if f.Count < 2 || f.Identity != "git.repo.test/acme/app" || f.URL != "https://git.repo.test/acme/app.git" {
		t.Fatalf("the fetches of app: %+v", f)
	}
	last := f.Results[len(f.Results)-1]
	if last.Freshness != "fresh" || last.LastFetched != "2026-12-05T09:30:00Z" || last.Seq != f.Count || last.Status != 200 {
		t.Fatalf("the last result: %+v", last)
	}
	r.logHas(t, "action=cache", "repo=app", "status=200")
}

// A per-run Repo (repos.json) is a Repo of the Workspace as a bound one is, with no base.
func TestARunRepoIsFetchedThroughTheCache(t *testing.T) {
	r := newRepoRig(t, nil)
	r.cache.bare(t, "/acme/lib")
	dir := filepath.Join(t.TempDir(), "lib")
	runGit(t, "", append(r.gitArgs(), "clone", "-q", r.url("/acme/lib"), dir)...)
	for _, s := range r.cache.got() {
		if s.Header.Get(HeaderRepoURL) != "git@git.repo.test:acme/lib.git" || len(s.Header.Values(HeaderRepoBase)) != 0 {
			t.Fatalf("the cache saw %v", s.Header)
		}
	}
	if f := r.fetches(t)["lib"]; f.Count == 0 {
		t.Fatalf("no result for lib: %+v", f)
	}
}

// A fetch in a clone that holds every ref sends `ls-refs` alone. A stale answer to it is the only
// word of a failed remote fetch: `proxy` keeps it, and the Sandbox sees none of the headers.
func TestAStaleLsRefsIsKeptAndNotShown(t *testing.T) {
	r := newRepoRig(t, nil)
	r.cache.bare(t, "/acme/app")
	dir := filepath.Join(t.TempDir(), "app")
	runGit(t, "", append(r.gitArgs(), "clone", "-q", r.url("/acme/app.git"), dir)...)
	before := r.fetches(t)["app"].Count
	r.cache.mu.Lock()
	r.cache.stale = "fatal: unable to access 'https://git.repo.test/acme/app.git/': Could not resolve host\n\x1b[31m100%"
	r.cache.lastFetched = "2026-12-04T08:00:00Z"
	r.cache.mu.Unlock()
	out := runGit(t, dir, append(r.gitArgs(), "fetch", "origin")...)
	if strings.Contains(out, "jr2") {
		t.Fatalf("git printed a word of jr2's: %s", out)
	}
	var sentLs int
	for _, s := range r.cache.got() {
		if s.LsRefs {
			sentLs++
		}
	}
	f := r.fetches(t)["app"]
	if f.Count != before+1 {
		t.Fatalf("count %d after %d", f.Count, before)
	}
	last := f.Results[len(f.Results)-1]
	if last.Freshness != "stale" || last.LastFetched != "2026-12-04T08:00:00Z" || last.Seq != before+1 ||
		last.Reason != "fatal: unable to access 'https://git.repo.test/acme/app.git/': Could not resolve host[31m100%" {
		t.Fatalf("the stale result: %+v", last)
	}
	// The answer that the Sandbox gets has no Jr2- header.
	c := r.client(false)
	req, _ := http.NewRequest("POST", "https://git.repo.test/acme/app.git/git-upload-pack", strings.NewReader(lsRefs))
	req.Header.Set("Git-Protocol", "version=2")
	req.Header.Set("Content-Type", "application/x-git-upload-pack-request")
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, res.Body)
	_ = res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("ls-refs: %d", res.StatusCode)
	}
	for k := range res.Header {
		if strings.HasPrefix(strings.ToLower(k), "jr2-") {
			t.Fatalf("the Sandbox got %s", k)
		}
	}
	if n := r.fetches(t)["app"].Count; n != before+2 {
		t.Fatalf("count %d", n)
	}
}

// Only the last 16 results are kept; the count goes on.
func TestTheResultsAreBounded(t *testing.T) {
	r := newRepoRig(t, nil)
	r.cache.bare(t, "/acme/app")
	c := r.client(false)
	for range 20 {
		req, _ := http.NewRequest("POST", "https://git.repo.test/acme/app/git-upload-pack", strings.NewReader(lsRefs))
		req.Header.Set("Git-Protocol", "version=2")
		req.Header.Set("Content-Type", "application/x-git-upload-pack-request")
		res, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		_ = res.Body.Close()
	}
	f := r.fetches(t)["app"]
	if f.Count != 20 || len(f.Results) != FetchResults || f.Results[0].Seq != 5 || f.Results[15].Seq != 20 {
		t.Fatalf("count %d, %d results, first %d", f.Count, len(f.Results), f.Results[0].Seq)
	}
}

func TestAPushIsRefusedWithTheReason(t *testing.T) {
	r := newRepoRig(t, nil)
	r.cache.bare(t, "/acme/app")
	dir := filepath.Join(t.TempDir(), "app")
	runGit(t, "", append(r.gitArgs(), "clone", "-q", r.url("/acme/app.git"), dir)...)
	runGit(t, dir, "commit", "-q", "--allow-empty", "-m", "mine")
	if out, err := gitOut(dir, append(r.gitArgs(), "push", "origin", "HEAD:main")...); err == nil {
		t.Fatalf("the push passed: %s", out)
	}
	n := len(r.cache.got())
	c := r.client(false)
	for _, u := range []string{
		"https://git.repo.test/acme/app.git/git-receive-pack",
		"https://git.repo.test/Acme/App.git/Git-Receive-Pack",
		"https://git.repo.test/acme/app/info/refs?service=git-receive-pack",
		"https://git.repo.test/acme/app/info/refs?x=1&service=git-receive-pack",
	} {
		code, body, _ := r.do(c, "POST", u, nil)
		if code != 403 || !strings.Contains(body, "a Machine's push() publishes a branch") {
			t.Fatalf("%s: %d %s", u, code, body)
		}
	}
	// An LFS upload, and the locks, are refused too.
	for _, u := range []string{
		"https://git.repo.test/acme/app.git/info/lfs/objects/" + strings.Repeat("a", 64) + "/verify",
		"https://git.repo.test/acme/app.git/info/lfs/locks/verify",
	} {
		if code, _, _ := r.do(c, "POST", u, nil); code != 403 {
			t.Fatalf("%s: %d", u, code)
		}
	}
	if got := len(r.cache.got()); got != n {
		t.Fatalf("a refused request reached the cache: %d then %d", n, got)
	}
	r.logHas(t, "reason=push", "status=403")
}

// A push, or a Git LFS route other than a download, is refused on a host of a Repo in every
// spelling that a forge reads as the same path: `//` (nginx merges it), a trailing `/`, a `;param`,
// a dot segment, and a path of no Repo of the Workspace. The host here is on the Egress list with
// a granted secret, so a request that the refusal missed would reach the remote with the real
// token (ADR-0053, ADR-0067).
func TestAPushIsRefusedInEachSpelling(t *testing.T) {
	r := newRepoRig(t, func(cfg map[string]any, _ *Options) {
		cfg["repos"] = []map[string]any{{"slot": "app", "url": "https://git.test/acme/app.git"}}
		cfg["_runRepos"] = []map[string]any{}
	})
	c := r.client(false)
	auth := map[string]string{"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte("x:jr2-held-GIT_TOKEN"))}
	oid := strings.Repeat("a", 64)
	for _, u := range []string{
		"/acme/app.git/git-receive-pack/",
		"/acme/app.git//git-receive-pack",
		"/acme/app.git/./git-receive-pack;x",
		"/acme/app.git;x/git-receive-pack",
		"/acme/app.git/info/refs/?service=git-receive-pack",
		"/acme/app.git//info/refs?service=git-receive-pack",
		"/acme/app.git/info/refs?service=git%2Dreceive-pack",
		"/acme//app.git/git-receive-pack",
		"/acme/other.git/git-receive-pack",
		"/acme/other.git/info/refs?service=git-receive-pack",
	} {
		code, body, _ := r.do(c, "POST", "https://git.test"+u, auth)
		if code != 403 || !strings.Contains(body, "a Machine's push() publishes a branch") {
			t.Fatalf("%s: %d %s", u, code, body)
		}
	}
	for _, u := range []string{
		"/acme/app.git//info/lfs/objects/" + oid + "/verify",
		"/acme/app.git/info/lfs;x/locks",
		"/acme/other//info/lfs/objects/batch",
		"/acme/other.git/info/lfs/objects/batch",
	} {
		code, body, _ := r.do(c, "POST", "https://git.test"+u, auth)
		if code != 403 || !strings.Contains(body, "Git LFS downloads only") {
			t.Fatalf("%s: %d %s", u, code, body)
		}
	}
	if n := len(r.up.got()); n != 0 {
		t.Fatalf("the remote got %d requests: %+v", n, r.up.got())
	}
	// A fetch in one of those spellings goes to the cache, in the canonical path.
	r.cache.bare(t, "/acme/app")
	code, _, _ := r.do(c, "GET", "https://git.test/acme//app.git/info/refs/?service=git-upload-pack",
		map[string]string{"Git-Protocol": "version=2"})
	if code != 200 || len(r.up.got()) != 0 {
		t.Fatalf("the fetch: %d, the remote got %d", code, len(r.up.got()))
	}
	if got := r.cache.got(); len(got) != 1 || got[0].Path != "/acme/app.git/info/refs" {
		t.Fatalf("the cache got %+v", got)
	}
}

// A per-run Repo whose path holds a bound Repo's path, or is under it, is refused and logged: it
// would take the bound Repo's requests (ADR-0053). The bound Repo's fetch still goes to the cache,
// and its push is still refused.
func TestAPerRunRepoCannotTakeTheRoutesOfAnother(t *testing.T) {
	r := newRepoRig(t, func(cfg map[string]any, _ *Options) {
		cfg["repos"] = []map[string]any{{"slot": "app", "url": "https://git.test/acme/app.git"}}
		cfg["_runRepos"] = []map[string]any{
			{"slot": "grp", "url": "https://git.test/acme", "identity": "git.test/acme"},
			{"slot": "sub", "url": "https://git.test/ACME/App/x", "identity": "git.test/ACME/App/x"},
			{"slot": "same", "url": "https://git.test/Acme/App", "identity": "git.test/Acme/App"},
		}
	})
	r.logHas(t, "action=refuse", "repo=grp", "reason=repo-url", "overlaps")
	r.logHas(t, "action=refuse", "repo=sub", "reason=repo-url")
	r.logHas(t, "action=refuse", "repo=same", "reason=repo-url")
	r.cache.bare(t, "/acme/app")
	c := r.client(false)
	auth := map[string]string{"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte("x:jr2-held-GIT_TOKEN"))}
	if code, body, _ := r.do(c, "POST", "https://git.test/acme/app.git/git-receive-pack", auth); code != 403 {
		t.Fatalf("the push: %d %s", code, body)
	}
	code, _, _ := r.do(c, "GET", "https://git.test/acme/app.git/info/refs?service=git-upload-pack",
		map[string]string{"Git-Protocol": "version=2"})
	if code != 200 || len(r.up.got()) != 0 || len(r.cache.got()) != 1 {
		t.Fatalf("the fetch: %d, remote %d, cache %d", code, len(r.up.got()), len(r.cache.got()))
	}
}

// matchRepo picks the Repo of the longest path, whatever the order of the Repos.
func TestTheLongestRepoPathWins(t *testing.T) {
	for _, order := range [][]string{{"https://h.test/acme", "https://h.test/acme/app"}, {"https://h.test/acme/app", "https://h.test/acme"}} {
		r := &Rules{entries: map[int]*portRules{}, repos: map[hostPort][]*repo{}, intercept: map[hostPort]bool{},
			interceptN: map[string]bool{}, portAddr: map[int]string{}}
		for i, u := range order {
			rp, err := parseRepo(u)
			if err != nil {
				t.Fatal(err)
			}
			rp.slot = fmt.Sprint(i)
			if err := r.addRepo("x", rp); err != nil {
				t.Fatal(err)
			}
		}
		rp, rt, rest := r.matchRepo(hostPort{"h.test", 443}, "/acme/app.git/info/refs", "service=git-upload-pack")
		if rp == nil || rp.path != "/acme/app" || rt != routeInfoRefs || rest != "/info/refs" {
			t.Fatalf("%v: %+v %v %q", order, rp, rt, rest)
		}
	}
}

// The Sandbox's own Jr2-Repo-Url is removed: the cache gets the Repo of the path.
func TestASandboxCannotNameAnotherRepo(t *testing.T) {
	r := newRepoRig(t, nil)
	r.cache.bare(t, "/acme/app")
	c := r.client(true)
	code, _, _ := r.do(c, "GET", "https://git.repo.test/acme/app.git/info/refs?service=git-upload-pack", map[string]string{
		"Git-Protocol": "version=2", HeaderRepoURL: "https://evil.test/acme/app.git", HeaderRepoBase: "--upload-pack=x",
		"Jr2-Other": "1", "X-Api-Key": "jr2-held-API_KEY", "Cookie": "a=b",
	})
	if code != 200 {
		t.Fatalf("info/refs: %d", code)
	}
	s := r.cache.got()[0]
	if s.Header.Get(HeaderRepoURL) != "https://git.repo.test/acme/app.git" || s.Header.Get(HeaderRepoBase) != "main" ||
		s.Header.Get("Jr2-Other") != "" || s.Header.Get("X-Api-Key") != "" || s.Header.Get("Cookie") != "" ||
		s.Query != "service=git-upload-pack" {
		t.Fatalf("the cache saw %+v", s)
	}
}

// ADR-0051: `proxy` gives the cache the pair's capability of its config on each request, and the
// Sandbox's own Jr2-Capability header is removed: a Sandbox can never give its own capability.
func TestTheCacheGetsThePairsCapabilityAndNeverTheSandboxs(t *testing.T) {
	const pairs = "eyJ2IjoxfQ.c2lnbmF0dXJl"
	r := newRepoRig(t, func(cfg map[string]any, _ *Options) { cfg["cacheCapability"] = pairs })
	r.cache.bare(t, "/acme/app")
	c := r.client(true)
	code, _, _ := r.do(c, "GET", "https://git.repo.test/acme/app.git/info/refs?service=git-upload-pack", map[string]string{
		"Git-Protocol": "version=2", HeaderCapability: "eyJ2Ijo5fQ.Zm9yZ2Vk",
	})
	if code != 200 {
		t.Fatalf("info/refs: %d", code)
	}
	s := r.cache.got()[0]
	if got := s.Header.Values(HeaderCapability); len(got) != 1 || got[0] != pairs {
		t.Fatalf("the cache saw the capability %q", got)
	}
}

// A capability that is not two base64url parts stops the start, and so does one with no cache.
func TestTheCacheCapabilityIsChecked(t *testing.T) {
	for _, bad := range []string{`"a b.c"`, `"abc"`, `"a.b\r\nX: y"`, `"a.b.c"`, `"a=.b"`} {
		cfg := `{"address":"10.96.4.17","cache":"10.96.7.9:8080","cacheCapability":` + bad + `}`
		if _, err := Parse([]byte(cfg)); err == nil {
			t.Errorf("%s is accepted", bad)
		}
	}
	if _, err := Parse([]byte(`{"address":"10.96.4.17","cacheCapability":"a.b"}`)); err == nil {
		t.Error("a capability with no cache is accepted")
	}
	if _, err := Parse([]byte(`{"address":"10.96.4.17","cache":"10.96.7.9:8080","cacheCapability":"eyJ2IjoxfQ.c2ln-_"}`)); err != nil {
		t.Error(err)
	}
}

// A path of a Repo that is not the Workspace's does not reach the cache. The host is an
// Intercepted host for its Repos alone, so the request is refused.
func TestAnotherRepoOfTheHostDoesNotReachTheCache(t *testing.T) {
	r := newRepoRig(t, func(cfg map[string]any, _ *Options) {
		cfg["_runRepos"] = []map[string]any{
			{"slot": "lib", "url": "git@git.repo.test:acme/lib.git", "identity": "git.repo.test/acme/lib"},
			{"slot": "bad", "url": "/srv/local/repo", "identity": "/srv/local/repo"},
			{"slot": "lie", "url": "https://git.repo.test/acme/x", "identity": "git.repo.test/acme/other"},
			{"slot": "addr", "url": "https://10.0.0.1/acme/x", "identity": "10.0.0.1/acme/x"},
		}
	})
	c := r.client(false)
	for _, u := range []string{
		"https://git.repo.test/acme/other.git/info/refs?service=git-upload-pack",
		"https://git.repo.test/acme/x.git/info/refs?service=git-upload-pack",
		"https://git.repo.test/acme/application.git/info/refs?service=git-upload-pack",
		"https://git.repo.test/acme/app.git/info/refs",
		"https://git.repo.test/acme/app.git/HEAD",
		"https://git.repo.test/acme/app.git/info/refs?service=git-upload-pack&x=1",
	} {
		code, body, _ := r.do(c, "GET", u, map[string]string{"Git-Protocol": "version=2"})
		if code != 403 || !strings.Contains(body, "not on the Egress list") {
			t.Fatalf("%s: %d %s", u, code, body)
		}
	}
	if n := len(r.cache.got()); n != 0 {
		t.Fatalf("the cache got %d requests", n)
	}
	r.logHas(t, "action=refuse", "repo=bad", "reason=repo-url")
	r.logHas(t, "repo=lie", "reason=repo-url")
	r.logHas(t, "repo=addr", "reason=repo-url")
	if _, ok := r.fetches(t)["lie"]; ok {
		t.Fatal("a Repo whose identity is a lie is kept")
	}
}

// Each other request to a Repo's host follows the Egress list: with an entry, it reaches the host,
// with its credential headers removed.
func TestOtherRequestsToARepoHostFollowTheList(t *testing.T) {
	r := newRepoRig(t, func(cfg map[string]any, _ *Options) {
		cfg["repos"] = []map[string]any{{"slot": "app", "url": "https://tunnel.test/acme/app.git"}}
		delete(cfg, "_runRepos")
	})
	r.cache.bare(t, "/acme/app")
	c := r.client(false)
	if code, body, _ := r.do(c, "GET", "https://tunnel.test/api/x", map[string]string{"Authorization": "Bearer t"}); code != 200 || body != "ok" {
		t.Fatalf("a request off the Repo's path: %d %s", code, body)
	}
	if got := r.up.last(t); got.Path != "/api/x" || got.Header.Get("Authorization") != "" {
		t.Fatalf("the host saw %+v", got)
	}
	if code, _, _ := r.do(c, "GET", "https://tunnel.test/acme/app.git/info/refs?service=git-upload-pack", map[string]string{"Git-Protocol": "version=2"}); code != 200 {
		t.Fatalf("info/refs: %d", code)
	}
	if n := len(r.cache.got()); n != 1 {
		t.Fatalf("the cache got %d requests", n)
	}
	// The Repo's host is now intercepted: the Sandbox's TLS ends at `proxy`, and plain HTTP to it
	// is refused.
	if code, _, _ := r.do(r.client(false), "GET", "http://tunnel.test/x", nil); code != 403 {
		t.Fatalf("plain HTTP to a Repo's host: %d", code)
	}
}

func TestLFSDownloadGoesToTheCache(t *testing.T) {
	r := newRepoRig(t, nil)
	c := r.client(false)
	req, _ := http.NewRequest("POST", "https://git.repo.test/acme/app.git/info/lfs/objects/batch",
		strings.NewReader(`{"operation":"download","objects":[]}`))
	req.Header.Set("Accept", "application/vnd.git-lfs+json")
	req.Header.Set("Content-Type", "application/vnd.git-lfs+json")
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != 200 || string(b) != `{"objects":[]}` {
		t.Fatalf("batch: %d %s", res.StatusCode, b)
	}
	oid := strings.Repeat("ab", 32)
	if code, _, _ := r.do(c, "GET", "https://git.repo.test/acme/app.git/info/lfs/objects/"+oid, nil); code != 404 {
		t.Fatalf("download: %d", code)
	}
	seen := r.cache.got()
	if len(seen) != 2 || seen[0].Path != "/acme/app.git/info/lfs/objects/batch" || seen[1].Path != "/acme/app.git/info/lfs/objects/"+oid ||
		seen[0].Header.Get("Accept") != "application/vnd.git-lfs+json" {
		t.Fatalf("the cache saw %+v", seen)
	}
	// A batch by GET is no route of the cache.
	if code, _, _ := r.do(c, "GET", "https://git.repo.test/acme/app.git/info/lfs/objects/batch", nil); code != 405 {
		t.Fatalf("GET batch: %d", code)
	}
}

func TestACacheThatIsDownGives502WithTheReason(t *testing.T) {
	r := newRepoRig(t, func(cfg map[string]any, _ *Options) {
		l, _ := net.Listen("tcp", "127.0.0.1:0")
		cfg["cache"] = l.Addr().String()
		_ = l.Close()
	})
	code, body, _ := r.do(r.client(false), "GET", "https://git.repo.test/acme/app.git/info/refs?service=git-upload-pack", nil)
	if code != 502 || !strings.Contains(body, "jr2-repo-cache could not be reached") {
		t.Fatalf("%d %s", code, body)
	}
	if f := r.fetches(t)["app"]; f.Count != 0 {
		t.Fatalf("a result with no answer: %+v", f)
	}
	// With no cache in the config, a fetch has no way.
	r2 := newRepoRig(t, func(cfg map[string]any, _ *Options) { delete(cfg, "cache") })
	code, body, _ = r2.do(r2.client(false), "GET", "https://git.repo.test/acme/app.git/info/refs?service=git-upload-pack", nil)
	if code != 502 || !strings.Contains(body, "cache is not in the config") {
		t.Fatalf("%d %s", code, body)
	}
}

// Two fetches of one Repo take turns (ADR-0075): the second answer waits until the first
// connection's answer ended and its turn went back.
func TestTwoFetchesOfARepoTakeTurns(t *testing.T) {
	r := newRepoRig(t, func(_ map[string]any, o *Options) {
		o.TurnIdle = 200 * time.Millisecond
		o.TurnWait = 20 * time.Second
	})
	r.cache.bare(t, "/acme/app")
	hold, held := make(chan struct{}), make(chan struct{})
	r.cache.mu.Lock()
	r.cache.hold, r.cache.held = hold, held
	r.cache.mu.Unlock()
	post := func(done chan<- time.Time) {
		c := r.client(false)
		req, _ := http.NewRequest("POST", "https://git.repo.test/acme/app.git/git-upload-pack", strings.NewReader(lsRefs))
		req.Header.Set("Git-Protocol", "version=2")
		req.Header.Set("Content-Type", "application/x-git-upload-pack-request")
		res, err := c.Do(req)
		if err != nil {
			t.Error(err)
			done <- time.Now()
			return
		}
		_, _ = io.Copy(io.Discard, res.Body)
		_ = res.Body.Close()
		done <- time.Now()
	}
	first, second := make(chan time.Time, 1), make(chan time.Time, 1)
	go post(first)
	select {
	case <-held:
	case <-time.After(10 * time.Second):
		t.Fatal("the first answer did not start")
	}
	go post(second)
	// The cache answers the second at once; `proxy` holds it in line.
	deadline := time.Now().Add(10 * time.Second)
	for len(r.cache.got()) < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	select {
	case <-second:
		t.Fatal("the second fetch did not wait for the first")
	case <-time.After(500 * time.Millisecond):
	}
	close(hold)
	end1 := <-first
	var end2 time.Time
	select {
	case end2 = <-second:
	case <-time.After(10 * time.Second):
		t.Fatal("the second fetch never got its turn")
	}
	if end2.Before(end1) {
		t.Fatal("the second answer ended before the first")
	}
}

// The turn only helps: a fetch that waited TurnWait goes on.
func TestATurnWaitsAtMostItsBound(t *testing.T) {
	r := newRepoRig(t, func(_ map[string]any, o *Options) { o.TurnWait = 300 * time.Millisecond })
	r.cache.bare(t, "/acme/app")
	hold, held := make(chan struct{}), make(chan struct{})
	defer close(hold)
	r.cache.mu.Lock()
	r.cache.hold, r.cache.held = hold, held
	r.cache.mu.Unlock()
	go func() {
		c := r.client(false)
		req, _ := http.NewRequest("POST", "https://git.repo.test/acme/app.git/git-upload-pack", strings.NewReader(lsRefs))
		req.Header.Set("Git-Protocol", "version=2")
		req.Header.Set("Content-Type", "application/x-git-upload-pack-request")
		if res, err := c.Do(req); err == nil {
			_, _ = io.Copy(io.Discard, res.Body)
			_ = res.Body.Close()
		}
	}()
	select {
	case <-held:
	case <-time.After(10 * time.Second):
		t.Fatal("the first answer did not start")
	}
	start := time.Now()
	c := r.client(false)
	req, _ := http.NewRequest("POST", "https://git.repo.test/acme/app.git/git-upload-pack", strings.NewReader(lsRefs))
	req.Header.Set("Git-Protocol", "version=2")
	req.Header.Set("Content-Type", "application/x-git-upload-pack-request")
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, res.Body)
	_ = res.Body.Close()
	if res.StatusCode != 200 || time.Since(start) < 250*time.Millisecond || time.Since(start) > 8*time.Second {
		t.Fatalf("status %d after %s", res.StatusCode, time.Since(start))
	}
}

// One connection keeps its turn from its `ls-refs` to its `fetch`, and gives it back when it
// closes.
func TestAConnectionKeepsItsTurnUntilItCloses(t *testing.T) {
	var tu turns
	rp := &repo{}
	a, b := &connTurn{}, &connTurn{}
	ctx := t.Context()
	if !tu.take(ctx, a, rp, time.Second) {
		t.Fatal("a did not take the turn")
	}
	tu.give(a, rp, time.Hour)
	if !tu.take(ctx, a, rp, 10*time.Millisecond) {
		t.Fatal("a lost its own turn")
	}
	tu.give(a, rp, time.Hour)
	if tu.take(ctx, b, rp, 50*time.Millisecond) {
		t.Fatal("b took a turn that a holds")
	}
	a.close()
	if !tu.take(ctx, b, rp, time.Second) {
		t.Fatal("b did not take the turn after a closed")
	}
	tu.give(b, rp, 10*time.Millisecond)
	if tu.take(ctx, a, rp, time.Second) {
		t.Fatal("a closed connection took a turn")
	}
	c := &connTurn{}
	if !tu.take(ctx, c, rp, time.Second) {
		t.Fatal("the idle turn of b did not go back")
	}
}

func TestTheFetchesRoute(t *testing.T) {
	r := newRepoRig(t, nil)
	h := "http://" + r.srv.Addr("harness")
	res, err := http.Get(h + RouteFetches)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	want := `{"repos":[{"slot":"app","url":"https://git.repo.test/acme/app.git","identity":"git.repo.test/acme/app","count":0,"results":[]},` +
		`{"slot":"lib","url":"git@git.repo.test:acme/lib.git","identity":"git.repo.test/acme/lib","count":0,"results":[]}]}` + "\n"
	if res.StatusCode != 200 || string(b) != want || res.Header.Get("Content-Type") != "application/json" {
		t.Fatalf("%d %s", res.StatusCode, b)
	}
	if res, err := http.Post(h+RouteFetches, "text/plain", nil); err != nil || res.StatusCode != 405 {
		t.Fatalf("POST: %v", err)
	}
	// The route is not reached on a port of the Sandbox.
	if code, _, _ := r.do(r.client(false), "GET", "https://git.repo.test"+RouteFetches, nil); code != 403 {
		t.Fatalf("the route on the Sandbox's port: %d", code)
	}
}

// parseRepo derives the identity that instancecache's ParseRepo derives (its identity_test.go).
func TestParseRepoAgreesWithTheCache(t *testing.T) {
	for raw, want := range map[string]string{
		"https://github.com/acme/app.git":       "github.com/acme/app",
		"https://GitHub.com/acme/App":           "github.com/acme/App",
		"https://github.com:443/acme/app.git/":  "github.com/acme/app",
		"https://git.corp:8443/team/repo.git":   "git.corp:8443/team/repo",
		"ssh://git@github.com:22/acme/app.git":  "github.com/acme/app",
		"git@github.com:acme/app.git":           "github.com/acme/app",
		"git+ssh://git@github.com/acme/app.git": "github.com/acme/app",
		"https://github.com/acme//./app.git":    "github.com/acme/app",
		"http://git.corp/acme/app":              "git.corp/acme/app",
	} {
		rp, err := parseRepo(raw)
		if err != nil || rp.identity != want {
			t.Fatalf("%s: %v %v", raw, rp, err)
		}
	}
	if rp, _ := parseRepo("https://git.corp:8443/team/repo.git"); rp.hp != (hostPort{"git.corp", 8443}) {
		t.Fatalf("an https port: %+v", rp.hp)
	}
	if rp, _ := parseRepo("ssh://git@git.corp:2222/team/repo.git"); rp.hp != (hostPort{"git.corp", 443}) {
		t.Fatalf("an ssh port: %+v", rp.hp)
	}
	for _, bad := range []string{"", "/srv/repo", "file:///srv/repo", "git://host/r", "-u", "https://h/a/../b",
		"https://h/a%2fb", "https://u:p@h/r", "https://h/r?x=1", "https://127.1/r", "https://localhost/r",
		"https://h/r b", "https://h/", "https://h/ré", "https://h/" + strings.Repeat("a", 600)} {
		if _, err := parseRepo(bad); err == nil {
			t.Fatalf("%q passed", bad)
		}
	}
}

func TestReadFreshnessIsBounded(t *testing.T) {
	now := time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)
	h := http.Header{}
	if _, ok := readFreshness(h, 200, now); ok {
		t.Fatal("no header is a result")
	}
	h.Set(HeaderFreshness, "maybe")
	if _, ok := readFreshness(h, 200, now); ok {
		t.Fatal("a wrong freshness is a result")
	}
	h.Set(HeaderFreshness, "stale")
	h.Set(HeaderLastFetched, "yesterday")
	h.Set(HeaderStaleReason, "a%0Ab%ZZ"+strings.Repeat("x", 10000)+"cause")
	res, ok := readFreshness(h, 503, now)
	if !ok || res.LastFetched != "" || res.Status != 503 || len(res.Reason) > maxReason ||
		!strings.HasPrefix(res.Reason, "...") || !strings.HasSuffix(res.Reason, "cause") || strings.ContainsAny(res.Reason, "\n") {
		t.Fatalf("%+v", res)
	}
	h.Set(HeaderStaleReason, "%E2%9C%93 ok%0D%0A")
	if res, _ := readFreshness(h, 200, now); res.Reason != "✓ ok" {
		t.Fatalf("%q", res.Reason)
	}
	if got := cleanText(strings.Repeat("✓", 600), 100); len(got) > 100 || !strings.HasPrefix(got, "...✓") {
		t.Fatalf("%q", got)
	}
}

func TestRepoConfigIsChecked(t *testing.T) {
	base := func(extra string) string {
		if extra == "" {
			return `{"address":"10.96.4.17"}`
		}
		return `{"address":"10.96.4.17",` + extra + `}`
	}
	for name, cfg := range map[string]string{
		"a bad url":            base(`"repos":[{"slot":"a","url":"/srv/x"}]`),
		"a bad slot":           base(`"repos":[{"slot":"-a","url":"https://h.test/x"}]`),
		"a bad base":           base(`"repos":[{"slot":"a","url":"https://h.test/x","base":"--upload-pack=x"}]`),
		"a base with ..":       base(`"repos":[{"slot":"a","url":"https://h.test/x","base":"a..b"}]`),
		"a reserved port":      base(`"repos":[{"slot":"a","url":"https://h.test:8443/x"}]`),
		"an unknown field":     base(`"repos":[{"slot":"a","url":"https://h.test/x","key":"k"}]`),
		"a bad cache":          base(`"cache":"http://x"`),
		"a target id with _":   base(`"targets":[{"id":"_jr2","url":"https://m.test"}]`),
		"a cache on instance":  `{"role":"instance","cache":"c.test"}`,
		"a raw host as a Repo": base(`"egress":[{"host":"h.test","port":2222,"raw":true}],"repos":[{"slot":"a","url":"https://h.test:2222/x"}]`),
	} {
		if _, err := Parse([]byte(cfg)); err == nil {
			t.Fatalf("%s passed", name)
		}
	}
	r, err := Parse([]byte(base(`"cache":"jr2-repo-cache.jr2.svc.cluster.local","repos":[{"slot":"a","url":"https://h.test:2443/x"}]`)))
	if err != nil {
		t.Fatal(err)
	}
	if r.cache != (hostPort{"jr2-repo-cache.jr2.svc.cluster.local", DefaultCachePort}) || r.portAddr[2443] != ":2443" || !r.Resolves("h.test") {
		t.Fatalf("%+v %v", r.cache, r.portAddr)
	}
	for name, data := range map[string]string{
		"not a list":       `{"slot":"a"}`,
		"an unknown field": `[{"slot":"a","url":"https://h.test/x","identity":"h.test/x","base":"main"}]`,
		"two values":       `[] []`,
		"a bad slot":       `[{"slot":"../x","url":"https://h.test/x","identity":"h.test/x"}]`,
		"too many":         "[" + strings.Repeat(`{"slot":"a","url":"https://h.test/x","identity":"h.test/x"},`, MaxRepos) + `{"slot":"a","url":"https://h.test/x","identity":"h.test/x"}]`,
		"too large":        strings.Repeat(" ", MaxReposBytes+1) + "[]",
	} {
		r, _ := Parse([]byte(base("")))
		if err := r.AddRunRepos([]byte(data), nil); err == nil {
			t.Fatalf("%s passed", name)
		}
	}
	// A port of a Custodian container is never a Repo's port, and a per-run Repo (Machine data)
	// opens no port: its https port is 443 or a port that the config already opens (ADR-0053).
	for _, p := range []int{8079, 8082} {
		if _, err := Parse([]byte(base(fmt.Sprintf(`"repos":[{"slot":"a","url":"https://h.test:%d/x"}]`, p)))); err == nil {
			t.Fatalf("a bound Repo on %d passed", p)
		}
	}
	pr, err := Parse([]byte(base(`"egress":[{"host":"other.test","port":2443}]`)))
	if err != nil {
		t.Fatal(err)
	}
	var refused []string
	runs := `[{"slot":"a","url":"https://h.test:8082/x","identity":"h.test:8082/x"},` +
		`{"slot":"b","url":"https://h.test:8079/x","identity":"h.test:8079/x"},` +
		`{"slot":"c","url":"https://h.test:2222/x","identity":"h.test:2222/x"},` +
		`{"slot":"d","url":"https://h.test:2443/x","identity":"h.test:2443/x"}]`
	if err := pr.AddRunRepos([]byte(runs), func(kv ...string) { refused = append(refused, kv[3]) }); err != nil {
		t.Fatal(err)
	}
	if strings.Join(refused, ",") != "a,b,c" || len(pr.repoList) != 1 || pr.repoList[0].slot != "d" {
		t.Fatalf("refused %v, kept %d", refused, len(pr.repoList))
	}
	for _, p := range pr.Ports() {
		if p != 80 && p != 443 && p != 2443 {
			t.Fatalf("a per-run Repo opened port %d: %v", p, pr.Ports())
		}
	}
	// Load reads repos.json beside the config.
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "proxy.json")
	_ = os.WriteFile(cfgPath, []byte(base("")), 0o600)
	_ = os.WriteFile(filepath.Join(dir, ReposFile), []byte(`[{"slot":"a","url":"https://h.test/x.git","identity":"h.test/x"}]`), 0o600)
	lr, err := Load(cfgPath)
	if err != nil || len(lr.repoList) != 1 || !lr.interceptN["h.test"] {
		t.Fatalf("Load: %v", err)
	}
	_ = os.WriteFile(filepath.Join(dir, ReposFile), []byte(`nope`), 0o600)
	if _, err := Load(cfgPath); err == nil {
		t.Fatal("a bad repos.json passed")
	}
	_ = os.Remove(filepath.Join(dir, ReposFile))
	if _, err := Load(cfgPath); err != nil {
		t.Fatalf("no repos.json: %v", err)
	}
}

// An encoded `/` is refused only on a host where jr2 judges the path: a host of a Held secret that
// has `paths`, a host of a bound or a per-run Repo (the cache's route among them), and a target of
// the config. On each other host it goes upstream as the client wrote it, so a scoped npm package
// (`/@scope%2fpkg`) and a GitLab project (`group%2frepo`) work. A dot segment, an encoded `.` or `\`
// and a control byte are refused on every host; a double-encoded `.`, `/` or `\` where jr2 judges
// the path (ADR-0059).
func TestAnEncodedSlashIsRefusedOnlyWhereJr2JudgesThePath(t *testing.T) {
	r := newRepoRig(t, func(cfg map[string]any, _ *Options) {
		cfg["_runRepos"] = []map[string]any{
			{"slot": "lib", "url": "git@git.run.test:acme/lib.git", "identity": "git.run.test/acme/lib"},
		}
	})
	c := r.client(false)
	key := map[string]string{"x-api-key": "jr2-held-API_KEY2"}
	pathKey := map[string]string{"Authorization": "Bearer jr2-held-PATH_KEY"}
	// Hosts where jr2 does not judge the path: the path goes upstream as the client wrote it.
	for _, k := range []struct {
		url string
		hdr map[string]string
	}{
		{"https://open.test/@scope%2fpkg", nil},
		{"https://open.test/api/v4/projects/group%2Frepo/merge_requests", nil},
		{"https://api.test/v1/a%2fb", key},
	} {
		code, body, _ := r.do(c, "GET", k.url, k.hdr)
		if code != 200 {
			t.Errorf("%s: %d %q, want 200", k.url, code, body)
			continue
		}
		u, _ := url.Parse(k.url)
		if got := r.up.last(t).URI; got != u.RawPath {
			t.Errorf("%s: the upstream got %q, want %q", k.url, got, u.RawPath)
		}
	}
	// Hosts where jr2 judges the path.
	n := len(r.up.got())
	judged := map[string]map[string]string{
		"https://paths.test/allowed/a%2fb":                                       pathKey,
		"https://git.repo.test/acme%2fapp.git/info/refs?service=git-upload-pack": nil,
		"https://git.repo.test/acme/app.git/info%2frefs?service=git-upload-pack": nil,
		"https://git.run.test/acme/lib.git%2finfo/refs?service=git-upload-pack":  nil,
	}
	// A `%` written as `%25` and followed by an encoded hex digit is a double-encoded form too:
	// `%25%32%65` decodes once to `%2e`. A `%25` that decodes to `%25` is a third encoding.
	for _, enc := range []string{"%252f", "%252e", "%255c", "%252F", "%255C", "%25%32%65", "%25%32%66",
		"%25%35%63", "%25%32e", "%25%32F", "%25%35C", "%2525%32%65", "%25%32%35%32%65"} {
		judged["https://paths.test/allowed/a"+enc+"b"] = pathKey
	}
	for u, hdr := range judged {
		if code, body, _ := r.do(c, "GET", u, hdr); code != 400 || !strings.Contains(body, "encoded") {
			t.Errorf("%s: %d %q, want 400", u, code, body)
		}
	}
	// A target of the config is a fixed route: an encoded `/` and a double-encoded one are refused.
	for _, p := range []string{"/model/a%2fb", "/model/a%252fb", "/model/a%252e%252e/b", "/model/a%25%32%65%25%32%65/b",
		"/model/a%25%32%66b"} {
		req, _ := http.NewRequest("GET", "http://"+r.srv.Addr("harness")+p, nil)
		req.Header.Set("x-api-key", "jr2-held-MODEL_KEY")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		if res.StatusCode != 400 {
			t.Errorf("the target's path %s: %d, want 400", p, res.StatusCode)
		}
	}
	if got := r.up.got(); len(got) != n {
		t.Fatalf("a refused path reached the upstream: %+v", got[n:])
	}
	if len(r.cache.got()) != 0 {
		t.Fatalf("a refused path reached the cache")
	}
	// The other refusals hold on every host.
	for _, u := range []string{"https://open.test/a%2e%2e/b", "https://open.test/a%5cb", "https://open.test/a%00b",
		"https://api.test/a/%2E/b"} {
		hdr := map[string]string(nil)
		if strings.HasPrefix(u, "https://api.test") {
			hdr = key
		}
		if code, body, _ := r.do(c, "GET", u, hdr); code != 400 {
			t.Errorf("%s: %d %q, want 400", u, code, body)
		}
	}
	// A dot segment is removed on every host, also beside an encoded `/` that goes as it was written.
	if code, _, _ := r.do(c, "GET", "https://open.test/x/../@scope%2fpkg", nil); code != 200 || r.up.last(t).URI != "/@scope%2fpkg" {
		t.Fatalf("a dot segment beside %%2f: %d %q", code, r.up.last(t).URI)
	}
}

// On a host where jr2 does not judge the path, an encoded `/` stays encoded also when the path holds
// a byte that a URL must encode (`{`, `"`, `|`, a byte above 0x7f): `proxy` encodes that byte alone,
// so the upstream gets `%2f`, never a `/` (ADR-0059).
func TestAnEncodedSlashStaysEncodedBesideAByteThatMustBeEncoded(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	for raw, want := range map[string]string{
		"/@scope%2fpkg/{x}":      "/@scope%2fpkg/%7Bx%7D",
		"/group%2frepo/a\"b":     "/group%2frepo/a%22b",
		"/a%2fb/c|d^e`f":         "/a%2fb/c%7Cd%5Ee%60f",
		"/a%2fb/\xc3\xa9":        "/a%2fb/%C3%A9",
		"/@scope%2fpkg/%7Bx%7D":  "/@scope%2fpkg/%7Bx%7D",
		"/a%2Fb/[x]:@!$&'()*+,;": "/a%2Fb/[x]:@!$&'()*+,;",
	} {
		req, _ := http.NewRequest("GET", "https://open.test/", nil)
		req.URL.Opaque = raw
		res, err := c.Do(req)
		if err != nil {
			t.Fatalf("%q: %v", raw, err)
		}
		_ = res.Body.Close()
		if res.StatusCode != 200 {
			t.Errorf("%q: %d, want 200", raw, res.StatusCode)
			continue
		}
		if got := r.up.last(t).URI; got != want {
			t.Errorf("%q: the upstream got %q, want %q", raw, got, want)
		}
	}
}

// ADR-0053, ADR-0068: the Repo's own https url, as the Harness's attach makes it (httpsUrlOf of
// packages/harness, repo-network.ts): the same cases give the same urls, and a url that the cache
// refuses has none.
func TestTheHTTPSURLOfARepoIsTheAttachs(t *testing.T) {
	for raw, want := range map[string]string{
		"https://github.com/acme/app.git":         "https://github.com/acme/app.git",
		"https://GitHub.com/acme/app":             "https://github.com/acme/app.git",
		"https://git.corp.example:8443/a/b.git":   "https://git.corp.example:8443/a/b.git",
		"https://git.corp.example:443/a/b":        "https://git.corp.example/a/b.git",
		"git@github.com:acme/app.git":             "https://github.com/acme/app.git",
		"ssh://git@git.corp.example:2222/a/b.git": "https://git.corp.example/a/b.git",
		"http://git.corp.example:8080/a/b":        "https://git.corp.example/a/b.git",
	} {
		got, err := RepoHTTPSURL(raw)
		if err != nil || got != want {
			t.Errorf("%s: got %q %v, want %q", raw, got, err, want)
		}
	}
	for _, bad := range []string{"", "-u", "file:///etc/passwd", "ext::sh -c id", "https://10.0.0.1/a/b",
		"https://github.com/a/../b", "https://github.com/a/b%2f", "https://u:p@github.com/a/b",
		"https://github.com/a/b?x=1", "https://github.com/", "https://gith ub.com/a",
		"https://github.com/" + strings.Repeat("a", 600)} {
		if got, err := RepoHTTPSURL(bad); err == nil {
			t.Errorf("%q: got %q, and no refusal", bad, got)
		}
	}
}
