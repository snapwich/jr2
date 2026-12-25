package proxy

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// lfsObjects is the path of the LFS objects under a Repo's path.
const lfsObjects = "/info/lfs/objects/"

// schemeSSH is the scheme of a Repo url that git reaches by ssh.
const schemeSSH = "ssh"

// The Repos of the Workspace (ADR-0051, ADR-0053). `proxy` knows two kinds:
//
//   - The bound Repos: `repos` in the config, which `jr2 up` writes from the Workspace's facts.
//   - The per-run Repos: the file `repos.json` beside the config, which the operator writes from
//     the Workspace object's `repos` (packages/operator/internal/workspace: ReposKey, RepoEntry). The
//     Orchestrator runs Machine code, so each field of it is hostile data: its shape and its size
//     are checked here again. The ConfigMap that holds it is immutable, and so is the object's
//     `repos`, so `proxy` reads it one time, at its start.
//
// The host of each Repo is an Intercepted host of the Sandbox, on the port of its https url (443
// for a url of another scheme: the attach clones `https://<host>/<path>.git`). A request on the
// Repo's path for git's fetch service, or for a Git LFS download, goes to the Instance's cache.

// ReposFile is the name of the file of the per-run Repos, in the folder of the config file.
const ReposFile = "repos.json"

// MaxRepos bounds the Repos of one Workspace, of each kind. The Workspace object holds at most 32.
const MaxRepos = 64

// MaxReposBytes bounds the file of the per-run Repos.
const MaxReposBytes = 256 << 10

// maxRepoURL is the longest url of a Repo: the cache refuses a longer one (instancecache).
const maxRepoURL = 512

// RepoConfig is one bound Repo of the config.
type RepoConfig struct {
	// Slot is the Repo Slot's name, which the log names.
	Slot string `json:"slot"`
	// URL is the Repo's url, as the Workspace's facts state it. The cache gets it as Jr2-Repo-Url.
	URL string `json:"url"`
	// Base is the Binding's base of the Repo's first Repo Slot. The cache gets it as
	// Jr2-Repo-Base. Optional.
	Base string `json:"base"`
}

// RunRepo is one per-run Repo, as the operator writes it in repos.json.
type RunRepo struct {
	Slot     string `json:"slot"`
	URL      string `json:"url"`
	Identity string `json:"identity"`
}

// repo is one Repo of the Workspace, as `proxy` matches a request to it.
type repo struct {
	slot     string
	url      string
	base     string
	identity string // host[:port]/path, as the cache derives it
	path     string // "/" and the path of the identity: the request path, with or without `.git`
	hp       hostPort
	results  *fetchLog
}

var (
	repoHost    = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$`)
	repoSegment = regexp.MustCompile(`^[A-Za-z0-9._~-]+$`)
	repoScp     = regexp.MustCompile(`^(?:([A-Za-z0-9._-]+)@)?([^:/@]+):(.+)$`)
	slotName    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$`)
	// baseName is a branch name that git takes: no control byte, space, `~^:?*[\` or `..`.
	baseName = regexp.MustCompile(`^[A-Za-z0-9._/-]{1,255}$`)
)

// parseRepo reads a Repo's url as the cache's ParseRepo does (packages/operator/internal/instancecache,
// identity.go), so `proxy` and the cache derive one identity, and so one path, from one url. It
// is as strict: a url that the cache refuses is refused here.
//
//nolint:gocyclo // one branch for each form of a Repo url that git takes
func parseRepo(raw string) (*repo, error) {
	if raw == "" || len(raw) > maxRepoURL {
		return nil, fmt.Errorf("the url is empty or longer than %d bytes", maxRepoURL)
	}
	if strings.HasPrefix(raw, "-") {
		return nil, errors.New("the url starts with '-'")
	}
	for _, c := range raw {
		if c <= ' ' || c == 0x7f || c > 0x7e {
			return nil, errors.New("the url holds a space, a control character or a character that is not ASCII")
		}
	}
	var scheme, host, port, path string
	if before, _, found := strings.Cut(raw, "://"); found {
		u, err := url.Parse(raw)
		if err != nil {
			return nil, errors.New("the url does not parse")
		}
		switch strings.ToLower(before) {
		case schemeHTTPS, schemeHTTP:
			scheme = strings.ToLower(before)
		case schemeSSH, "git+ssh":
			scheme = schemeSSH
		default:
			return nil, fmt.Errorf("the scheme %q is not one that the cache fetches from (https, http, ssh)", before)
		}
		if u.Opaque != "" || u.RawQuery != "" || u.Fragment != "" || u.ForceQuery || u.RawPath != "" {
			return nil, errors.New("the url has a query, a fragment, an opaque part or an escaped character")
		}
		if _, ok := u.User.Password(); ok {
			return nil, errors.New("the url holds a password")
		}
		host, port, path = strings.ToLower(u.Hostname()), u.Port(), u.Path
	} else {
		m := repoScp.FindStringSubmatch(raw)
		if m == nil || strings.HasPrefix(m[3], "//") {
			return nil, errors.New("the url is neither <scheme>://… nor [user@]host:path")
		}
		scheme, host, path = schemeSSH, strings.ToLower(m[2]), m[3]
	}
	if !repoHost.MatchString(host) || len(host) > MaxName || isAddressLike(host) {
		return nil, fmt.Errorf("the url's host %q is not a DNS name", host)
	}
	defaults := map[string]string{schemeSSH: "22", schemeHTTPS: "443", schemeHTTP: "80"}
	if port == defaults[scheme] {
		port = ""
	}
	httpsPort := 443
	if port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 || len(port) > 5 {
			return nil, fmt.Errorf("the url's port %q is not a port", port)
		}
		if scheme == schemeHTTPS {
			httpsPort = n
		}
	}
	var segs []string
	for s := range strings.SplitSeq(path, "/") {
		switch {
		case s == "" || s == ".":
			continue
		case s == "..":
			return nil, errors.New("the url's path holds '..'")
		case !repoSegment.MatchString(s):
			return nil, errors.New("a segment of the url's path holds a character outside [A-Za-z0-9._~-]")
		}
		segs = append(segs, s)
	}
	if n := len(segs); n > 0 {
		last := segs[n-1]
		segs = segs[:n-1]
		if last != ".git" {
			segs = append(segs, strings.TrimSuffix(last, ".git"))
		}
	}
	joined := strings.Join(segs, "/")
	if joined == "" {
		return nil, errors.New("the url has no path")
	}
	hostID := host
	if port != "" {
		hostID = host + ":" + port
	}
	return &repo{url: raw, identity: hostID + "/" + joined, path: "/" + joined, hp: hostPort{host, httpsPort}}, nil
}

// RepoHTTPSURL is the Repo's own https url, which a clone through `proxy` asks for: `https://<host>`,
// the port of an https url that names one, then the path of the Repo's identity and `.git`. It is
// the url of the Harness's attach (httpsUrlOf, packages/harness/src/repo/repo-network.ts), so a clone of
// a Command pod lands on the path that `proxy` sends to the cache, as a Sandbox's does (ADR-0053,
// ADR-0068). A url that the cache refuses has none.
func RepoHTTPSURL(raw string) (string, error) {
	rp, err := parseRepo(raw)
	if err != nil {
		return "", err
	}
	host := rp.hp.host
	if rp.hp.port != 443 {
		host = net.JoinHostPort(host, strconv.Itoa(rp.hp.port))
	}
	return "https://" + host + rp.path + ".git", nil
}

// addRepo makes a Repo's host an Intercepted host and keeps the Repo. The first Repo of an identity
// wins: a bound Repo comes before a per-run one, and carries the base.
func (r *Rules) addRepo(where string, rp *repo) error {
	if err := checkPort(where, rp.hp.port); err != nil {
		return err
	}
	if rp.hp.port == 80 {
		return fmt.Errorf("%s: port 80 carries plain HTTP, so it cannot be intercepted", where)
	}
	for _, have := range r.repoList {
		if have.identity == rp.identity {
			return nil
		}
	}
	if pr := r.entries[rp.hp.port]; pr != nil && pr.raw == rp.hp.host {
		return fmt.Errorf("%s: %s is the raw host of port %d, so it speaks no TLS", where, rp.hp.host, rp.hp.port)
	}
	rp.results = &fetchLog{}
	r.repoList = append(r.repoList, rp)
	r.repos[rp.hp] = append(r.repos[rp.hp], rp)
	r.intercept[rp.hp] = true
	r.interceptN[rp.hp.host] = true
	r.port(rp.hp.port)
	if rp.hp.port != 443 {
		if _, ok := r.portAddr[rp.hp.port]; !ok {
			r.portAddr[rp.hp.port] = ":" + strconv.Itoa(rp.hp.port)
		}
	}
	return nil
}

func (r *Rules) addBoundRepos(list []RepoConfig) error {
	if len(list) > MaxRepos {
		return fmt.Errorf("repos: more than %d Repos", MaxRepos)
	}
	if len(list) > 0 && !r.sandbox {
		return errors.New("repos: the Instance Custodian has no Sandbox, so no Repo")
	}
	for i, rc := range list {
		where := fmt.Sprintf("repos[%d]", i)
		if !slotName.MatchString(rc.Slot) {
			return fmt.Errorf("%s: slot %q is not a Repo Slot's name", where, rc.Slot)
		}
		if rc.Base != "" && (!baseName.MatchString(rc.Base) || strings.Contains(rc.Base, "..") ||
			strings.HasPrefix(rc.Base, "-") || strings.HasPrefix(rc.Base, "/")) {
			return fmt.Errorf("%s (%s): base %q is not a branch name", where, rc.Slot, rc.Base)
		}
		rp, err := parseRepo(rc.URL)
		if err != nil {
			return fmt.Errorf("%s (%s): url: %v", where, rc.Slot, err)
		}
		rp.slot, rp.base = rc.Slot, rc.Base
		if err := r.addRepo(where, rp); err != nil {
			return err
		}
	}
	return nil
}

// AddRunRepos reads the per-run Repos (the content of repos.json) and adds them. It refuses a file
// that is not a JSON list of at most MaxRepos entries of the operator's shape. An entry whose url
// the cache would not fetch (a local path, git://), or whose identity is not the one that `proxy`
// derives, is skipped, and the log says so: its host is no Intercepted host, and a fetch of it
// reaches no cache.
func (r *Rules) AddRunRepos(data []byte, logLine func(kv ...string)) error {
	if len(data) > MaxReposBytes {
		return fmt.Errorf("%s is larger than %d bytes", ReposFile, MaxReposBytes)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var list []RunRepo
	if err := dec.Decode(&list); err != nil {
		return fmt.Errorf("%s is not a list of Repos: %v", ReposFile, err)
	}
	if dec.More() {
		return fmt.Errorf("%s holds more than one JSON value", ReposFile)
	}
	if len(list) > MaxRepos {
		return fmt.Errorf("%s holds more than %d Repos", ReposFile, MaxRepos)
	}
	if len(list) > 0 && !r.sandbox {
		return fmt.Errorf("%s: the Instance Custodian has no Sandbox, so no Repo", ReposFile)
	}
	for i, e := range list {
		where := fmt.Sprintf("%s[%d]", ReposFile, i)
		if !slotName.MatchString(e.Slot) {
			return fmt.Errorf("%s: slot is not a Repo Slot's name", where)
		}
		rp, err := parseRepo(e.URL)
		if err == nil && rp.identity != e.Identity {
			err = errors.New("its identity is not the one that proxy derives from its url")
		}
		if err == nil && rp.hp.port != 443 && r.entries[rp.hp.port] == nil {
			// The Fence opens to the Sandbox only the ports of the converged facts, so a Repo on
			// another port cannot be reached, and `proxy` opens no port for Machine data.
			err = fmt.Errorf("its port %d is not 443 and not a port of the Egress list or of a bound Repo", rp.hp.port)
		}
		if err == nil {
			err = r.overlaps(rp)
		}
		if err == nil {
			rp.slot = e.Slot
			err = r.addRepo(where, rp)
		}
		if err != nil {
			if logLine != nil {
				logLine("action", "refuse", "repo", e.Slot, "reason", "repo-url", "error", err.Error())
			}
			continue
		}
	}
	return nil
}

// overlaps refuses a per-run Repo whose path, on the same host and port, is under another Repo's
// path or holds it, in any case. Such a Repo would take requests that are the other Repo's: the
// Workspace object is Machine data, so it may not move the routes of a bound Repo (ADR-0053).
// matchRepo picks the longest path too, so the order of the Repos never decides a match. A Repo of
// the same identity is not an overlap: addRepo keeps the first.
func (r *Rules) overlaps(rp *repo) error {
	under := func(a, b string) bool {
		return a == b || strings.HasPrefix(b, a+"/") || strings.HasPrefix(b, a+".git/") || b == a+".git"
	}
	mine := strings.ToLower(rp.path)
	for _, have := range r.repos[rp.hp] {
		if have.identity == rp.identity {
			continue
		}
		theirs := strings.ToLower(have.path)
		if under(mine, theirs) || under(theirs, mine) {
			return fmt.Errorf("its path overlaps the path of Repo %s (%s)", have.slot, have.identity)
		}
	}
	return nil
}

// readRunRepos reads the file of the per-run Repos beside the config file. A file that is not
// there is no per-run Repo.
func readRunRepos(config string) ([]byte, error) {
	p := filepath.Join(filepath.Dir(config), ReposFile)
	f, err := os.Open(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("%s cannot be read: %v", p, err)
	}
	defer func() { _ = f.Close() }()
	buf := make([]byte, MaxReposBytes+1)
	n, _ := readFull(f, buf)
	if n > MaxReposBytes {
		return nil, fmt.Errorf("%s is larger than %d bytes", p, MaxReposBytes)
	}
	return buf[:n], nil
}

// The routes of a Repo's path that `proxy` knows (ADR-0053).
type repoRoute int

const (
	routeNone        repoRoute = iota
	routeInfoRefs              // GET …/info/refs?service=git-upload-pack
	routeUploadPack            // POST …/git-upload-pack
	routeReceivePack           // …/info/refs?service=git-receive-pack, …/git-receive-pack
	routeLFSBatch              // POST …/info/lfs/objects/batch
	routeLFSObject             // GET …/info/lfs/objects/<oid>
	routeLFSOther              // each other …/info/lfs/ route: an upload, the locks
)

var lfsOID = regexp.MustCompile(`^[0-9a-f]{64}$`)

// canonPath is the form of a request path that the routes of a Repo are matched on (ADR-0053): an
// empty segment is removed (nginx merges `//`, so a forge reads `//` as `/`), a `;param` is
// removed from each segment, and the case is lowered (the forges ignore it). So no spelling that a
// forge reads as a push, or as a Git LFS route, comes past the refusal. p is cleanPath's result.
func canonPath(p string) string { return strings.ToLower(canonExact(p)) }

// pushOrLFS reads a canonical path and its raw query on a host of a Repo. It gives
// routeReceivePack for any segment of git's push service or any query that names it, and
// routeLFSOther for any path with a segment pair `info/lfs`, whatever the Repo of the path: such a
// request never reaches the remote with a Repo's secret (ADR-0053, ADR-0067). Else routeNone.
func pushOrLFS(canon, query string) repoRoute {
	q := strings.ToLower(query)
	if u, err := url.QueryUnescape(query); err == nil {
		q += "&" + strings.ToLower(u)
	}
	if strings.Contains(canon, "receive-pack") || strings.Contains(q, "receive-pack") {
		return routeReceivePack
	}
	if strings.Contains(canon+"/", "/info/lfs/") {
		return routeLFSOther
	}
	return routeNone
}

// matchRepo finds the Repo whose path a request's path is under, on the host and port of the
// connection, and the route. The match is on canonPath, so it ignores case, as the forges do. The
// Repo of the longest path wins, and among paths of one length a match in the exact case, so the
// order of the config never decides it. rest is the part after the Repo's path, in canonical form.
// On a host of a Repo, a push or a Git LFS route that is not a download of a Repo is refused even
// when no Repo matches (pushOrLFS).
func (r *Rules) matchRepo(hp hostPort, path, query string) (*repo, repoRoute, string) {
	list := r.repos[hp]
	if len(list) == 0 {
		return nil, routeNone, ""
	}
	canon := canonPath(path)
	exactPath := canonExact(path)
	var found *repo
	var rest string
	bestLen, bestExact := -1, false
	for _, rp := range list {
		low := strings.ToLower(rp.path)
		for _, base := range []string{low + ".git", low} {
			if !strings.HasPrefix(canon, base) {
				continue
			}
			tail := canon[len(base):]
			if tail != "" && tail[0] != '/' {
				continue
			}
			exact := strings.HasPrefix(exactPath, rp.path)
			if len(base) > bestLen || (len(base) == bestLen && exact && !bestExact) {
				found, rest, bestLen, bestExact = rp, tail, len(base), exact
			}
			break
		}
	}
	guard := pushOrLFS(canon, query)
	if found == nil {
		if guard != routeNone {
			// No Repo of the path: the first Repo of the host names the refusal.
			return list[0], guard, ""
		}
		return nil, routeNone, ""
	}
	q, qerr := url.ParseQuery(query)
	switch {
	case guard == routeReceivePack:
		return found, routeReceivePack, rest
	case rest == "/info/refs":
		if qerr == nil && len(q) == 1 && len(q["service"]) == 1 && q.Get("service") == "git-upload-pack" {
			return found, routeInfoRefs, "/info/refs"
		}
		return found, routeNone, rest
	case rest == "/git-upload-pack":
		return found, routeUploadPack, "/git-upload-pack"
	case rest == "/info/lfs/objects/batch":
		return found, routeLFSBatch, "/info/lfs/objects/batch"
	case strings.HasPrefix(rest, lfsObjects) && lfsOID.MatchString(strings.TrimPrefix(rest, lfsObjects)):
		return found, routeLFSObject, rest
	case guard == routeLFSOther:
		return found, routeLFSOther, rest
	}
	return found, routeNone, rest
}

// canonExact is canonPath without the change of case, for the exact-case tie-break of matchRepo.
func canonExact(p string) string {
	var segs []string
	for s := range strings.SplitSeq(p, "/") {
		s, _, _ = strings.Cut(s, ";")
		if s != "" {
			segs = append(segs, s)
		}
	}
	return "/" + strings.Join(segs, "/")
}
