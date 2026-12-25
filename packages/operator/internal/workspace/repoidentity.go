/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// The check of a per-run url against `git.credentials` (ADR-0051): the Orchestrator refuses a url
// that matches no entry at attach, and the operator refuses it again, because a Workspace object
// is the run's input and the list is what keeps a run from spending the cluster's credentials
// against any host. RepoIdentity is a port of `repoIdentity` in
// packages/orchestrator/src/config/repo-identity.ts; the two must give one identity for one url. Where Go
// and the WHATWG parser could read a url two ways (a backslash, a space, a control character, a
// percent sign in the host), the operator refuses the url, so the check can only be stricter.

// The schemes that git clones from, as spelled to as named; git+ssh is ssh.
const (
	schemeHTTPS = "https"
	schemeHTTP  = "http"
	schemeSSH   = "ssh"
	schemeGit   = "git"
)

var gitSchemes = map[string]string{schemeHTTPS: schemeHTTPS, schemeHTTP: schemeHTTP, schemeSSH: schemeSSH, "git+ssh": schemeSSH, schemeGit: schemeGit}

var defaultPorts = map[string]string{schemeSSH: "22", schemeHTTPS: "443", schemeHTTP: "80", schemeGit: "9418"}

// scpStyle is `git@host:org/repo.git`: an optional user, a host, a colon, a path that is not `//`.
var scpStyle = regexp.MustCompile(`^(?:[^@/:]+@)?([^:/@]+):(.+)$`)

// hostChars is what a host of a url may hold here: a DNS name or an IPv4 address, or an IPv6
// address in brackets.
var hostChars = regexp.MustCompile(`^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)$`)

// RepoIdentity is the identity of a url: `host/path` for a remote, the absolute path for a local
// repository.
func RepoIdentity(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("repo url is empty")
	}
	if strings.HasPrefix(raw, "-") {
		return "", fmt.Errorf("repo url begins with \"-\", which git reads as an option: %q", raw)
	}
	for _, r := range raw {
		if r < 0x21 || r == 0x7f || r == '\\' {
			return "", fmt.Errorf("repo url %q holds a space, a backslash or a control character", raw)
		}
	}
	if !strings.Contains(raw, "://") {
		if m := scpStyle.FindStringSubmatch(raw); m != nil && !strings.HasPrefix(m[2], "//") {
			if !hostChars.MatchString(m[1]) {
				return "", fmt.Errorf("repo url %q has a host that is not a name", raw)
			}
			return remoteIdentity(strings.ToLower(m[1]), m[2])
		}
		return localIdentity(raw)
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("repo url is not parseable: %q", raw)
	}
	spelled := strings.ToLower(u.Scheme)
	if spelled == "file" {
		return localIdentity(u.Path)
	}
	scheme, ok := gitSchemes[spelled]
	if !ok {
		return "", fmt.Errorf("repo url %q has an unsupported scheme %q", raw, spelled)
	}
	host := u.Hostname()
	if host == "" {
		return "", fmt.Errorf("repo url %q has no host", raw)
	}
	// u.Host is the host and the port, with no user: a name, or an address in brackets.
	h := u.Host
	if p := u.Port(); p != "" {
		h = strings.TrimSuffix(h, ":"+p)
	}
	if strings.Contains(u.Host, "%") || !hostChars.MatchString(h) {
		return "", fmt.Errorf("repo url %q has a host that is not a name", raw)
	}
	host = strings.ToLower(host)
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	port := u.Port()
	if port != "" && port != defaultPorts[scheme] {
		host += ":" + port
	}
	return remoteIdentity(host, u.EscapedPath())
}

func remoteIdentity(host, path string) (string, error) {
	p := normalizePath(path)
	if p == "" {
		return "", fmt.Errorf("repo url has no path: %q alone names no repository", host)
	}
	return host + "/" + p, nil
}

func localIdentity(path string) (string, error) {
	if !strings.HasPrefix(path, "/") {
		return "", fmt.Errorf("repo url must be absolute or remote: %q", path)
	}
	return "/" + normalizePath(path), nil
}

// normalizePath drops the leading `/`, collapses `//`, resolves `.` and `..`, drops the trailing
// `/` and one trailing `.git` of the last segment; case is kept.
func normalizePath(path string) string {
	var segs []string
	for s := range strings.SplitSeq(path, "/") {
		switch s {
		case "", ".":
		case "..":
			if len(segs) > 0 {
				segs = segs[:len(segs)-1]
			}
		default:
			segs = append(segs, s)
		}
	}
	if len(segs) == 0 {
		return ""
	}
	last := segs[len(segs)-1]
	segs = segs[:len(segs)-1]
	if last != ".git" {
		segs = append(segs, strings.TrimSuffix(last, ".git"))
	}
	return strings.Join(segs, "/")
}

// Covers says whether a match that is not `*` covers an identity (ADR-0051): a prefix that ends
// where a path segment of the identity ends, as the Effector's gitclean.Matches reads it. So
// `github.com/org` covers `github.com/org/repo` and not `github.com/org-evil/repo`, and
// `git.example.com` covers neither `git.example.com.attacker.tld/x` nor `git.example.com:2222/x`.
func Covers(identity, match string) bool {
	if match == "" || !strings.HasPrefix(identity, match) {
		return false
	}
	return len(identity) == len(match) || strings.HasSuffix(match, "/") || identity[len(match)] == '/'
}

// MatchCredential is true when identity matches an entry: `*`, or a prefix that Covers it (ADR-0051).
func MatchCredential(identity string, list []GitCredential) bool {
	for _, e := range list {
		if e.Match == "*" || Covers(identity, e.Match) {
			return true
		}
	}
	return false
}

// LongestMatch is the entry of list that matches identity with the longest prefix, `*` below each
// other match (ADR-0051: the attach match). nil when none matches.
func LongestMatch(identity string, list []GitCredential) *GitCredential {
	var best *GitCredential
	bestLen := -1
	for i := range list {
		e := &list[i]
		n := len(e.Match)
		if e.Match == "*" {
			n = 0
		} else if !Covers(identity, e.Match) {
			continue
		}
		if n > bestLen {
			best, bestLen = e, n
		}
	}
	return best
}
