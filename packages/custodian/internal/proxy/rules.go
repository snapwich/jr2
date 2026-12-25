package proxy

import (
	"net/netip"
	"strings"
)

// hostPort is one target of the ports of the Sandbox.
type hostPort struct {
	host string
	port int
}

// portRules is what one port of the Sandbox carries.
type portRules struct {
	exact  map[string]bool // exact names, TLS and HTTP
	suffix []string        // `*.` entries: each name below the domain
	all    bool            // `*`
	raw    string          // the one host that speaks neither TLS nor HTTP
}

// target is one target of the Harness's listener.
type target struct {
	id      string
	scheme  string
	host    string
	port    int
	base    string
	secrets []*secret
}

// Rules are a checked config.
type Rules struct {
	cfg        *Config
	sandbox    bool
	address    netip.Addr
	cluster    []netip.Prefix
	portAddr   map[int]string // listen address of each port other than 80 and 443
	entries    map[int]*portRules
	exact      map[string]bool // each name that the config names exactly (the dial guard's exception)
	suffix     []string        // each `*.` domain, any port
	anyName    bool            // `*` on some port
	rawN       []string        // each raw host
	secrets    map[string]*secret
	bound      map[hostPort][]*secret // the secrets that the ports of the Sandbox swap, by target
	intercept  map[hostPort]bool      // the Intercepted hosts of the ports of the Sandbox
	interceptN map[string]bool        // their names, any port
	open       map[hostPort]bool      // an Intercepted host that carries a request with no swap
	targets    map[string]*target
	repos      map[hostPort][]*repo // the Repos of the Workspace, by the Intercepted host of each
	repoList   []*repo              // the same, in the order of the config, then of repos.json
	cache      hostPort             // the Instance's cache; no host: none
	capability string               // the pair's capability at the cache; "": none
	guestModel bool                 // GuestModelName is served (ADR-0086)
	skippedN   [][]string           // the log lines of the per-run Repos that Load skipped
}

// skipped keeps a log line of AddRunRepos, which Start writes.
func (r *Rules) skipped(kv ...string) {
	r.skippedN = append(r.skippedN, append([]string(nil), kv...))
}

// Ports are the ports of the Sandbox, 80 and 443 included.
func (r *Rules) Ports() []int {
	out := make([]int, 0, len(r.entries))
	for p := range r.entries {
		out = append(out, p)
	}
	return out
}

// InterceptedNames are the names that get a leaf of the Sandbox's CA.
func (r *Rules) InterceptedNames() []string {
	out := make([]string, 0, len(r.interceptN))
	for n := range r.interceptN {
		out = append(out, n)
	}
	return out
}

// MaxName is the longest name that `proxy` reads (RFC 1035: 253 characters in text).
const MaxName = 253

// normalName lowercases a host name and takes off one trailing dot. ok is false for a name that is
// not letters, digits, `-` and `_` in labels of 1 to 63 bytes, or that is too long.
func normalName(s string) (string, bool) {
	s = strings.TrimSuffix(s, ".")
	if s == "" || len(s) > MaxName {
		return "", false
	}
	b := []byte(s)
	start := 0
	for i := 0; i <= len(b); i++ {
		if i == len(b) || b[i] == '.' {
			if i-start < 1 || i-start > 63 {
				return "", false
			}
			start = i + 1
			continue
		}
		c := b[i]
		switch {
		case c >= 'A' && c <= 'Z':
			b[i] = c + 32
		case c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '-', c == '_':
		default:
			return "", false
		}
	}
	return string(b), true
}

// isAddressLike says whether a name could be read as an address by some resolver: its last label
// is all digits or a hex number (inet_aton reads `127.1`, `2130706433` and `0x7f.1`), or it is
// `localhost` or below it. No public suffix is all digits (ADR-0084: "in any spelling").
func isAddressLike(n string) bool {
	if n == "localhost" || strings.HasSuffix(n, ".localhost") {
		return true
	}
	last := n[strings.LastIndexByte(n, '.')+1:]
	digits := true
	for _, c := range []byte(last) {
		if c < '0' || c > '9' {
			digits = false
			break
		}
	}
	if digits {
		return true
	}
	if len(last) > 2 && last[0] == '0' && last[1] == 'x' {
		hex := true
		for _, c := range []byte(last[2:]) {
			if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
				hex = false
			}
		}
		return hex
	}
	return false
}

// below says whether n is a name below the domain d (not d itself).
func below(n, d string) bool {
	return len(n) > len(d)+1 && strings.HasSuffix(n, d) && n[len(n)-len(d)-1] == '.'
}

// wildcardMay says whether a `*.` entry or `*` may carry n: never an address in any spelling,
// never an Intercepted host of the Sandbox, and never a name of jr2's own (ADR-0084).
func (r *Rules) wildcardMay(n string) bool {
	return !isAddressLike(n) && !r.interceptN[n] && !inJr2Domain(n)
}

// inJr2Domain says whether n is jr2Domain or a name below it.
func inJr2Domain(n string) bool {
	return n == jr2Domain || below(n, jr2Domain)
}

// Resolves says whether the resolver answers n (already normal) with the Custodian's address.
func (r *Rules) Resolves(n string) bool {
	if r.reachable(n) {
		return true
	}
	if !r.wildcardMay(n) {
		return false
	}
	if r.anyName {
		return true
	}
	for _, d := range r.suffix {
		if below(n, d) {
			return true
		}
	}
	return false
}

func (r *Rules) reachable(n string) bool {
	if r.interceptN[n] {
		return true
	}
	for _, pr := range r.entries {
		if pr.exact[n] || pr.raw == n {
			return true
		}
	}
	return false
}

// verdict is what a port of the Sandbox does with a name.
type verdict int

const (
	refuse    verdict = iota
	tunnel            // carry the bytes
	intercept         // end the TLS, check and swap
)

// Decide says what port p does with the name n of TLS or HTTP. exact says whether the config names
// n exactly (the dial guard's exception for a private address).
func (r *Rules) Decide(n string, p int) (v verdict, exact bool) {
	if r.intercept[hostPort{n, p}] {
		return intercept, true
	}
	if r.interceptN[n] {
		// An Intercepted host on another port is carried by no other rule.
		return refuse, false
	}
	pr := r.entries[p]
	if pr == nil {
		return refuse, false
	}
	if pr.exact[n] {
		return tunnel, true
	}
	if !r.wildcardMay(n) {
		return refuse, false
	}
	if pr.all {
		return tunnel, false
	}
	for _, d := range pr.suffix {
		if below(n, d) {
			return tunnel, false
		}
	}
	return refuse, false
}

// HealthAddr is the address of the health listener.
func (r *Rules) HealthAddr() string { return r.cfg.Listen.Health }

// judged says whether jr2 judges the path of a request to the Intercepted host hp (ADR-0059): a
// Held secret bound to it has `paths`, or a Repo of the Workspace is on it (its routes, the cache's
// among them, are read from the path). There an encoded `/` is refused.
func (r *Rules) judged(hp hostPort) bool {
	if len(r.repos[hp]) > 0 {
		return true
	}
	for _, sec := range r.bound[hp] {
		if len(sec.paths) > 0 {
			return true
		}
	}
	return false
}
