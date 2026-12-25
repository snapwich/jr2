/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strings"
)

// Repo is one Repo as the cache knows it: the url that it fetches from, the
// identity that names it, and the key that names its folder (ADR-0051).
type Repo struct {
	// URL is the url that the cache's git fetches from, as the Custodian or
	// `jr2 up` stated it.
	URL string `json:"url"`
	// Identity is host plus path: scheme, user, a default port and one `.git`
	// suffix dropped, so two spellings of one repository are one Repo.
	Identity string `json:"identity"`
	// Key is the name of the Repo's folder in the cache: a slug of at most 16
	// characters, a dash, and 128 bits of the identity's sha256.
	Key string `json:"key"`
	// Scheme is "https", "http" or "ssh". It picks the field of the
	// credential entry that applies.
	Scheme string `json:"scheme"`
}

const (
	schemeHTTPS = "https"
	schemeHTTP  = "http"
	schemeSSH   = "ssh"
)

// maxURLLength bounds a url that a caller states. A url is a header of a
// request that a Custodian sends for its Sandbox, and the Sandbox's run input
// can hold a per-run url.
const maxURLLength = 512

var (
	// hostPattern is a DNS name, lower case after the parse. An IP literal
	// passes it as a name of digits and dots, and remoteAllowed judges it.
	hostPattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$`)
	// pathSegment is the strict set of characters that a path segment may
	// hold. Forges name repositories within it. A wider set would let the Go
	// parse and the Orchestrator's parse (WHATWG) disagree on the identity,
	// and so on the key.
	pathSegment = regexp.MustCompile(`^[A-Za-z0-9._~-]+$`)
	// scpStyle is `[user@]host:path`, the scp spelling of an ssh url.
	scpStyle = regexp.MustCompile(`^(?:([A-Za-z0-9._-]+)@)?([^:/@]+):(.+)$`)
)

var defaultPorts = map[string]string{schemeSSH: "22", schemeHTTPS: "443", schemeHTTP: "80"}

// ParseRepo resolves a url to its Repo, as the Orchestrator's repoIdentity
// does (packages/orchestrator/src/config/repo-identity.ts), so both sides derive one
// key from one url. It is stricter than that function: it refuses a local
// path, `file://`, `git://` and every other scheme, a url that starts with
// `-`, a user with a password, a query or a fragment, and a path segment with
// a character outside [A-Za-z0-9._~-]. The cache runs git on this url, so
// what git could read as an option or as a local repository never passes.
func ParseRepo(raw string) (Repo, error) {
	if raw == "" {
		return Repo{}, errors.New("the url is empty")
	}
	if len(raw) > maxURLLength {
		return Repo{}, fmt.Errorf("the url is longer than %d bytes", maxURLLength)
	}
	if strings.HasPrefix(raw, "-") {
		return Repo{}, errors.New("the url starts with '-', which git reads as an option")
	}
	for _, c := range raw {
		if c <= ' ' || c == 0x7f || c > 0x7e {
			return Repo{}, errors.New("the url holds a space, a control character or a character that is not ASCII")
		}
	}
	var scheme, host, port, path string
	if before, _, found := strings.Cut(raw, "://"); found {
		u, err := url.Parse(raw)
		if err != nil {
			return Repo{}, fmt.Errorf("the url does not parse: %v", err)
		}
		switch strings.ToLower(before) {
		case schemeHTTPS:
			scheme = schemeHTTPS
		case schemeHTTP:
			scheme = schemeHTTP
		case schemeSSH, "git+ssh":
			scheme = schemeSSH
		default:
			return Repo{}, fmt.Errorf("the scheme %q is not one that the cache fetches from (https, http, ssh)", before)
		}
		if u.Opaque != "" || u.RawQuery != "" || u.Fragment != "" || u.ForceQuery {
			return Repo{}, errors.New("the url has a query, a fragment or an opaque part")
		}
		if _, hasPassword := u.User.Password(); hasPassword {
			return Repo{}, errors.New("the url holds a password; the cache's credential comes from git.credentials")
		}
		host, port = strings.ToLower(u.Hostname()), u.Port()
		if u.RawPath != "" {
			return Repo{}, errors.New("the url's path holds an escaped character")
		}
		path = u.Path
	} else {
		m := scpStyle.FindStringSubmatch(raw)
		if m == nil || strings.HasPrefix(m[3], "//") {
			return Repo{}, errors.New("the url is neither <scheme>://… nor the scp form [user@]host:path; " +
				"the cache refuses a local path")
		}
		scheme, host, path = schemeSSH, strings.ToLower(m[2]), m[3]
	}
	if host == "" || !hostPattern.MatchString(host) {
		return Repo{}, fmt.Errorf("the url's host %q is not a DNS name", host)
	}
	if port != "" {
		if !regexp.MustCompile(`^[0-9]{1,5}$`).MatchString(port) {
			return Repo{}, fmt.Errorf("the url's port %q is not a number", port)
		}
		if port == defaultPorts[scheme] {
			port = ""
		}
	}
	normalized, err := normalizePath(path)
	if err != nil {
		return Repo{}, err
	}
	hostPort := host
	if port != "" {
		hostPort = net.JoinHostPort(host, port)
	}
	identity := hostPort + "/" + normalized
	return Repo{URL: raw, Identity: identity, Key: KeyOf(identity), Scheme: scheme}, nil
}

// normalizePath is the Orchestrator's normalizePath with no `..`: the leading
// `/` off, empty and `.` segments dropped, one `.git` off the last segment.
// A `..` is refused rather than resolved, because a url with one is not a
// spelling that a person writes.
func normalizePath(path string) (string, error) {
	var segments []string
	for s := range strings.SplitSeq(path, "/") {
		switch {
		case s == "" || s == ".":
			continue
		case s == "..":
			return "", errors.New("the url's path holds '..'")
		case !pathSegment.MatchString(s):
			return "", fmt.Errorf("the url's path segment %q holds a character outside [A-Za-z0-9._~-]", s)
		}
		segments = append(segments, s)
	}
	if n := len(segments); n > 0 {
		last := segments[n-1]
		segments = segments[:n-1]
		if last != ".git" {
			segments = append(segments, strings.TrimSuffix(last, ".git"))
		}
	}
	joined := strings.Join(segments, "/")
	if joined == "" {
		return "", errors.New("the url has no path, so it names no repository")
	}
	return joined, nil
}

// KeyOf is the cache key of an identity (ADR-0051): a slug of its last
// segment, at most 16 characters, a dash, and the first 32 hex digits of its
// sha256. The cache derives the key itself and takes none from a caller.
func KeyOf(identity string) string {
	segments := strings.Split(identity, "/")
	last := strings.ToLower(segments[len(segments)-1])
	var b strings.Builder
	dash := false
	for _, c := range last {
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
			b.WriteRune(c)
			dash = false
		} else if !dash {
			b.WriteByte('-')
			dash = true
		}
	}
	slug := strings.Trim(b.String(), "-")
	if len(slug) > 16 {
		slug = slug[:16]
	}
	slug = strings.TrimRight(slug, "-")
	if slug == "" {
		slug = "repo"
	}
	sum := sha256.Sum256([]byte(identity))
	return slug + "-" + hex.EncodeToString(sum[:])[:32]
}

// keyPattern is the shape of a key. A folder name that does not have it is
// not a Repo's folder.
var keyPattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,15})-[0-9a-f]{32}$`)

// httpsPath is the path of the Repo's own https url, `/<path>.git`, which the
// attach clones (ADR-0053). The request path that a Custodian forwards must
// start with it, with or without the `.git`.
func (r Repo) httpsPath() string {
	_, path, _ := strings.Cut(r.Identity, "/")
	return "/" + path
}

// credentialScopes are the urls that the credential helper is keyed on: the
// Repo's own path, with and without its `.git`. git matches the path of such a
// key as a prefix of the url that it asks a credential for, at a `/`, so the
// helper answers for the Repo (`<path>.git`, `<path>.git/info/lfs/...`) and for
// no other repository of the same origin (`<other>.git/info/lfs`,
// `<path>.gitx`) (ADR-0051).
func (r Repo) credentialScopes() []string {
	u, err := url.Parse(r.URL)
	if err != nil || u.Host == "" {
		return nil
	}
	path := strings.TrimSuffix(strings.TrimRight(u.Path, "/"), ".git")
	if path == "" {
		return nil
	}
	base := r.Scheme + "://" + strings.ToLower(u.Host) + path
	return []string{base, base + ".git"}
}

// underOwnPath reports a url that is under the Repo's own path, as
// credentialScopes states it: the Repo's scheme and host, and its path or a
// path below it. A url that is not is given no token, and nor is a path that a
// server could read as another path (plainPath).
func (r Repo) underOwnPath(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || !strings.EqualFold(u.Scheme, r.Scheme) || u.RawQuery != "" || u.Fragment != "" ||
		!plainPath(u) {
		return false
	}
	target := r.Scheme + "://" + strings.ToLower(u.Host) + strings.TrimRight(u.Path, "/")
	for _, scope := range r.credentialScopes() {
		if target == scope || strings.HasPrefix(target, scope+"/") {
			return true
		}
	}
	return false
}

// plainPath reports a url whose path a server reads as it is written: no `.`
// or `..` segment (also spelled with `%2e`), no escaped form that differs from
// the plain one (an escaped `/`), and no `\`. A server resolves such a path
// before it routes it, so a prefix of the Repo's own path could lead to another
// repository of the origin, and git-lfs sends the path as it is written
// (ADR-0051).
func plainPath(u *url.URL) bool {
	if u.RawPath != "" || strings.Contains(u.Path, "\\") {
		return false
	}
	for seg := range strings.SplitSeq(u.Path, "/") {
		if seg == "." || seg == ".." {
			return false
		}
	}
	return true
}
