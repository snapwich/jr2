package proxy

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// The Repos of the Workspace (ADR-0051, ADR-0053). `proxy` knows two kinds:
//
//   - The bound Repos: `repos` in the config, which `jr2 up` writes from the Workspace's facts.
//   - The per-run Repos: the file `repos.json` beside the config, which the operator writes from
//     the Workspace object's `repos` (operator/internal/workspace: ReposKey, RepoEntry). The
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

// parseRepo reads a Repo's url as the cache's ParseRepo does (operator/internal/instancecache,
// identity.go), so `proxy` and the cache derive one identity, and so one path, from one url. It
// is as strict: a url that the cache refuses is refused here.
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
		case "ssh", "git+ssh":
			scheme = "ssh"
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
		scheme, host, path = "ssh", strings.ToLower(m[2]), m[3]
	}
	if !repoHost.MatchString(host) || len(host) > MaxName || isAddressLike(host) {
		return nil, fmt.Errorf("the url's host %q is not a DNS name", host)
	}
	defaults := map[string]string{"ssh": "22", schemeHTTPS: "443", schemeHTTP: "80"}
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
		if err == nil {
			rp.slot = e.Slot
			err = r.addRepo(where, rp)
		}
		if err != nil {
			if logLine != nil {
				logLine("action", "refuse", "repo", e.Slot, "reason", "repo-url", "detail", err.Error())
			}
			continue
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

// matchRepo finds the Repo whose path a request's normal path is under, on the host and port of
// the connection, and the route. The match ignores case, because the forges do; a Repo whose
// path matches exactly comes first. rest is the part after the Repo's path.
func (r *Rules) matchRepo(hp hostPort, path, query string) (*repo, repoRoute, string) {
	var found *repo
	var rest string
	for _, rp := range r.repos[hp] {
		for _, base := range []string{rp.path + ".git", rp.path} {
			if len(path) < len(base) || !strings.EqualFold(path[:len(base)], base) {
				continue
			}
			tail := path[len(base):]
			if tail != "" && tail[0] != '/' {
				continue
			}
			exact := path[:len(base)] == base
			if found == nil || exact {
				found, rest = rp, tail
			}
			break
		}
	}
	if found == nil {
		return nil, routeNone, ""
	}
	// git spells each route in lower case; a route in another case is read as git's, so that no
	// spelling carries a push past the refusal.
	low := strings.ToLower(rest)
	q, qerr := url.ParseQuery(query)
	switch {
	case low == "/info/refs":
		switch {
		case strings.Contains(strings.ToLower(query), "receive-pack"):
			return found, routeReceivePack, rest
		case qerr == nil && len(q) == 1 && len(q["service"]) == 1 && q.Get("service") == "git-upload-pack":
			return found, routeInfoRefs, "/info/refs"
		}
		return found, routeNone, rest
	case low == "/git-upload-pack":
		return found, routeUploadPack, "/git-upload-pack"
	case low == "/git-receive-pack":
		return found, routeReceivePack, rest
	case low == "/info/lfs/objects/batch":
		return found, routeLFSBatch, "/info/lfs/objects/batch"
	case strings.HasPrefix(low, "/info/lfs/objects/") && lfsOID.MatchString(strings.TrimPrefix(low, "/info/lfs/objects/")):
		return found, routeLFSObject, low
	case strings.HasPrefix(low, "/info/lfs/"):
		return found, routeLFSOther, rest
	}
	return found, routeNone, rest
}
