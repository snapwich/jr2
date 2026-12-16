// Package proxy is `proxy`, the container of a Custodian that reads a Sandbox's traffic (ADR-0084)
// and holds each Held secret of its placement (ADR-0059). It is jr2's own program on Go's standard
// library alone. It holds no key of the Custodian's wires and no Effect secret.
//
// What it serves:
//
//   - The resolver, on UDP and TCP (`listen.dns`). A name that the Sandbox may reach gets the
//     configured `address` (the Custodian Service's address), in one family; another record type of
//     such a name gets an empty answer at once; each other name gets "no such name" at once. It
//     asks no other server.
//   - TLS on 443 and on each other TLS port of the Egress list. The name is read from the
//     ClientHello. A Tunneled host gets its bytes carried, after the dial guard; an Intercepted
//     host gets a leaf of the Sandbox's CA, and each request is checked, its Stand-in swapped, and
//     its other credential headers removed. Bytes that are not TLS are closed, unless the port has
//     a host that speaks neither TLS nor HTTP (`raw`), which then gets them.
//   - HTTP on 80 (and on each other port of the list) by the `Host` header of each request.
//   - The Harness's listener on loopback (`listen.harness`): plain HTTP, the path `/<id>/<rest>`
//     names a target of `targets` by its id, and `proxy` makes the call to that target's URL. `/<id>`
//     alone is the target's URL as written (an MCP server's endpoint). The Harness names a model
//     provider's target `model-<provider id>` and a remote MCP server's `mcp-<server name>`
//     (packages/harness, proxy-reach.ts), so `jr2 up` writes the targets with these ids.
//   - On the Harness's listener, `GET /_jr2/fetches`: the freshness of each Repo's fetches (below).
//     A target's id never starts with `_`, so no target has this path.
//   - With `guestModel`, the model of a guest harness (ADR-0086, guest_turn.go): the resolver
//     answers `model.jr2.internal`, an Intercepted host on 443, where a guest harness calls its
//     model with the token of one Turn; and on the Harness's listener, `/_jr2/guest-turns`, where
//     the Harness registers and withdraws that token. Without it, the name is not answered.
//   - `GET /keys` on `listen.keys` (`{"ca":"<PEM>"}`), and `GET /healthz` on `listen.health`.
//
// # A Repo's fetch (ADR-0053, ADR-0075)
//
// The Repos of the Workspace are the config's `repos` (the bound Repos) and the file `repos.json`
// in the folder of the config file (the per-run Repos, which the operator writes from the
// Workspace object: `[{"slot":"lib","url":"…","identity":"host/path"}]`; absent is none). Each
// Repo's host is an Intercepted host, on the port of its url when the url is https, else on 443.
// On a Repo's path (`/<path>` or `/<path>.git`, the path of the identity that the cache derives;
// case is ignored), on that host:
//
//   - `GET …/info/refs?service=git-upload-pack`, `POST …/git-upload-pack`,
//     `POST …/info/lfs/objects/batch` and `GET …/info/lfs/objects/<oid>` go to the cache
//     (`cache`), on the path `/<path>.git/…`. The cache gets git's and git-lfs's own headers
//     (Git-Protocol, Content-Type, Content-Encoding, Accept, Accept-Encoding, User-Agent) and
//     `Jr2-Repo-Url` (the Repo's url), `Jr2-Repo-Base` (its `base`, when set) and
//     `Jr2-Capability` (the config's `cacheCapability`, when set: the pair's capability, which
//     the operator signed for the Workspace's Repos, ADR-0051), and no other header of the
//     Sandbox: no credential and no `Jr2-` header.
//   - git's push service (`…/git-receive-pack`, `…/info/refs?service=git-receive-pack`) gets 403
//     with the reason, and so does each other `…/info/lfs/` route.
//   - Each other request follows the Egress list: it reaches the host only when an entry or a
//     granted secret names it, else 403.
//
// `proxy` removes each `Jr2-` header of the cache's answer. When the answer carries
// `Jr2-Freshness`, it keeps the result for the Repo: a count of the asks and the last 16 results.
// `GET /_jr2/fetches` gives them, in the order of `repos`, then of repos.json:
//
//	{"repos":[{"slot":"app","url":"https://github.com/acme/app.git","identity":"github.com/acme/app",
//	  "count":7,"results":[{"seq":7,"at":"2026-12-05T09:31:02Z","freshness":"stale",
//	  "lastFetched":"2026-12-05T09:30:00Z","reason":"<git's error, decoded, at most 1024 bytes>",
//	  "status":200}]}]}
//
// `seq` numbers the asks of one Repo from 1, so a reader that took `count` before its fetch reads
// the results of its fetch as those with a greater `seq`. An answer with no valid `Jr2-Freshness`
// (the cache did not ask the remote, or no answer came) is no result.
//
// The fetch turn: `proxy` carries the answers of one `git-upload-pack` connection of a Repo at a
// time. A connection takes the turn when the cache's first answer to it came, and keeps it while
// its next answers come; it gives it back when it closes, or 2 s after its last answer ended. An
// answer of another connection waits at most 30 s for the turn, then goes on.
//
// # The config
//
// One JSON file, named by the env JR2_PROXY_CONFIG. Unknown fields are refused. A config that is
// wrong stops the start with one line that names the field.
//
//	{
//	  "role": "sandbox",            // "sandbox": a Sandbox's Custodian; "instance": the Instance
//	                                // Custodian, which has no Sandbox, so no resolver, no port of
//	                                // the Sandbox and no CA (ADR-0084). Default "sandbox".
//	  "address": "10.96.4.17",      // the address that the resolver answers: the Custodian
//	                                // Service's one address. Its family is the family of each answer.
//	  "listen": {                   // each listen address; empty takes the default
//	    "dns":     ":53",           // UDP and TCP
//	    "http":    ":80",
//	    "tls":     ":443",
//	    "ports":   {"22": ":22"},   // each other port of the Egress list; default ":<port>"
//	    "keys":    ":8081",
//	    "health":  "127.0.0.1:9081",
//	    "harness": "127.0.0.1:9080"
//	  },
//	  "egress": [                   // the Egress list of the Sandbox (ADR-0084)
//	    {"host": "registry.npmjs.org"},                 // ports 443 and 80
//	    {"host": "*.githubusercontent.com"},            // each name below the domain; TLS and HTTP only
//	    {"host": "git.corp.example", "port": 22, "raw": true}, // the one host of port 22 that speaks
//	                                                    // neither TLS nor HTTP
//	    {"host": "api.example.com", "intercept": true}  // an Intercepted host with no secret
//	  ],
//	  "secrets": [                  // the Held secrets of this placement: names, never a value
//	    {
//	      "name": "GH_TOKEN",
//	      "file": "/var/run/jr2/held/GH_TOKEN",         // the file of a Secret that `proxy` alone mounts
//	      "hosts": ["api.github.com", "github.com"],    // "host" or "host:port"; port default 443
//	      "headers": ["authorization"],                 // default authorization, x-api-key,
//	                                                    // x-goog-api-key, api-key
//	      "paths": ["/repos/acme/"],                    // optional
//	      "basic": true,                                // the secret rides a Basic pair (git)
//	                                                    // or, in place of basic, "scheme": "Splunk":
//	                                                    // the one scheme that is swapped, in place of
//	                                                    // TokenSchemes and the bare Stand-in
//	      "sandbox": true                               // the workspace() grants it: the ports of the
//	                                                    // Sandbox swap its Stand-in
//	    }
//	  ],
//	  "targets": [                  // the Harness's targets, by id (ADR-0059)
//	    {"id": "anthropic", "url": "https://api.anthropic.com", "secrets": ["ANTHROPIC_API_KEY"]},
//	    {"id": "local", "url": "http://10.0.0.5:8000/v1"}   // plain HTTP only with no secret
//	  ],
//	  "guestModel": true,           // an Agent of the Instance has a guest harness: serve
//	                                // model.jr2.internal (ADR-0086). Default false. Role sandbox only.
//	  "roots": "/etc/jr2/ca/roots.crt",    // optional: the roots; default the system's roots
//	  "caBundle": "/etc/jr2/ca/extra.crt", // optional: the user's caBundle, added to the roots
//	  "clusterCidrs": ["10.244.0.0/16", "10.96.0.0/12"], // refused by the dial guard as private
//	  "cache": "jr2-repo-cache.jr2.svc.cluster.local:8080", // the Instance's cache: the full name
//	                                // of its Service (no search list applies) or an address; port
//	                                // default 8080. Absent: a Repo's fetch gets 502.
//	  "repos": [                    // the bound Repos of the Workspace (ADR-0053)
//	    {"slot": "app", "url": "https://github.com/acme/app.git", "base": "main"} // base optional
//	  ]
//	}
//
// The Stand-in of a secret is `jr2-held-<name>`. The Intercepted hosts of the ports of the Sandbox
// are each host of a secret with `sandbox: true` and each entry with `intercept: true`. A secret
// with `sandbox: false` is spent only on the Harness's listener, by a target that lists it.
//
// The env JR2_KEY_DIR names a folder of this container alone (a memory volume), where `proxy`
// keeps the Sandbox's CA certificate and its leaves (ADR-0059).
//
// # The log
//
// One line per decision on stdout, in the log form of the family `jr2.custodian` (ADR-0059, ADR-0087).
// At most 20 refusal lines in a second, then one line with the count of the others.
package proxy

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// EnvConfig names the config file; EnvKeyDir names the folder of the CA and its leaves.
const (
	EnvConfig = "JR2_PROXY_CONFIG"
	EnvKeyDir = "JR2_KEY_DIR"
)

// MaxConfigBytes bounds the config file.
const MaxConfigBytes = 4 << 20

// DefaultHeaders are the headers of a secret that states none (ADR-0059).
var DefaultHeaders = []string{"authorization", "x-api-key", "x-goog-api-key", "api-key"}

// CredentialHeaders are removed from each request to an Intercepted host unless a swap made them.
var CredentialHeaders = append(slices.Clone(DefaultHeaders), "proxy-authorization")

// ReservedPorts are the ports of the Custodian's other containers and of `proxy`'s own listeners
// (ADR-0058, ADR-0084): the guest agent's 7443 and 7444, the Orchestrator's 8443 and 8444, the
// keys of `harness`, `proxy` and `effector` on 8080, 8081 and 8082, the Harness's health on 8079,
// the Effector's health on 8083, and `proxy`'s 9080 and 9081. The containers of a pod share its
// network, so an entry of the Egress list, or a Repo, on one of them could not have a listener of
// `proxy`, and would race the other container's listener.
var ReservedPorts = []int{7443, 7444, 8079, 8080, 8081, 8082, 8083, 8443, 8444, 9080, 9081}

// Config is the file of JR2_PROXY_CONFIG.
type Config struct {
	Role         string   `json:"role"`
	Address      string   `json:"address"`
	Listen       Listen   `json:"listen"`
	Egress       []Entry  `json:"egress"`
	Secrets      []Secret `json:"secrets"`
	Targets      []Target `json:"targets"`
	Roots        string   `json:"roots"`
	CABundle     string   `json:"caBundle"`
	ClusterCIDRs []string `json:"clusterCidrs"`
	// Repos are the bound Repos of the Workspace (ADR-0053).
	Repos []RepoConfig `json:"repos"`
	// Cache is the Instance's cache: host or host:port of the Service `jr2-repo-cache`.
	Cache string `json:"cache"`
	// CacheCapability is the pair's capability, which the operator signed for the Repos of the
	// Workspace: `proxy` sends it to the cache in Jr2-Capability on each request (ADR-0051).
	CacheCapability string `json:"cacheCapability"`
	// GuestModel serves GuestModelName to the Sandbox: an Agent of the Instance has a guest
	// harness (ADR-0086).
	GuestModel bool `json:"guestModel"`
}

// addCache reads the config's `cache` and `cacheCapability`: the Instance's cache, which only a
// Sandbox's Custodian asks, and the pair's capability there (ADR-0051).
func (r *Rules) addCache(c *Config) error {
	cache, err := cacheAddr(c.Cache)
	if err != nil {
		return fmt.Errorf("cache: %q: %v", c.Cache, err)
	}
	if cache.host != "" && !r.sandbox {
		return errors.New("cache: the Instance Custodian has no Sandbox, so no fetch")
	}
	r.cache = cache
	if c.CacheCapability == "" {
		return nil
	}
	if cache.host == "" {
		return errors.New("cacheCapability: the config names no cache")
	}
	if !capabilityText.MatchString(c.CacheCapability) || len(c.CacheCapability) > maxCapability {
		return errors.New("cacheCapability: it is not two base64url parts with no padding")
	}
	r.capability = c.CacheCapability
	return nil
}

// Listen holds each listen address.
type Listen struct {
	DNS     string            `json:"dns"`
	HTTP    string            `json:"http"`
	TLS     string            `json:"tls"`
	Ports   map[string]string `json:"ports"`
	Keys    string            `json:"keys"`
	Health  string            `json:"health"`
	Harness string            `json:"harness"`
}

// Entry is one entry of the Egress list.
type Entry struct {
	Host      string `json:"host"`
	Port      int    `json:"port"`
	Intercept bool   `json:"intercept"`
	Raw       bool   `json:"raw"`
}

// maxScheme bounds a secret's `scheme`.
const maxScheme = 64

// schemeToken is a token of RFC 7235, the form of an auth scheme.
var schemeToken = regexp.MustCompile("^[A-Za-z0-9!#$%&'*+.^_`|~-]+$")

// Secret is one Held secret: where its value is, and where `proxy` may put it. Scheme, when it is
// set, is the one scheme that the swap changes for it, in place of TokenSchemes and the bare
// Stand-in (ADR-0059). It is a pointer, so that the load can refuse a stated empty scheme: an
// absent scheme and an empty one are not the same config.
type Secret struct {
	Name    string   `json:"name"`
	File    string   `json:"file"`
	Hosts   []string `json:"hosts"`
	Headers []string `json:"headers"`
	Paths   []string `json:"paths"`
	Basic   bool     `json:"basic"`
	Scheme  *string  `json:"scheme"`
	Sandbox bool     `json:"sandbox"`
}

// Target is one target of the Harness's listener.
type Target struct {
	ID      string   `json:"id"`
	URL     string   `json:"url"`
	Secrets []string `json:"secrets"`
}

// Load reads and checks the config file.
func Load(path string) (*Rules, error) {
	if path == "" {
		return nil, fmt.Errorf("%s is not set: it names the config file of proxy", EnvConfig)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("the config %s cannot be read: %v", path, err)
	}
	defer func() { _ = f.Close() }()
	buf := make([]byte, MaxConfigBytes+1)
	n, _ := readFull(f, buf)
	if n > MaxConfigBytes {
		return nil, fmt.Errorf("the config %s is larger than %d bytes", path, MaxConfigBytes)
	}
	r, err := Parse(buf[:n])
	if err != nil {
		return nil, err
	}
	runRepos, err := readRunRepos(path)
	if err != nil {
		return nil, err
	}
	if runRepos != nil {
		if err := r.AddRunRepos(runRepos, r.skipped); err != nil {
			return nil, err
		}
	}
	return r, nil
}

func readFull(f *os.File, buf []byte) (int, error) {
	n := 0
	for n < len(buf) {
		m, err := f.Read(buf[n:])
		n += m
		if err != nil {
			return n, err
		}
	}
	return n, nil
}

// Parse checks a config and builds its rules.
func Parse(data []byte) (*Rules, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var c Config
	if err := dec.Decode(&c); err != nil {
		return nil, fmt.Errorf("the config is not valid JSON of proxy: %v", err)
	}
	if dec.More() {
		return nil, errors.New("the config holds more than one JSON value")
	}
	return c.rules()
}

// splitHostPort reads "host" or "host:port"; port 0 when none is written.
func splitHostPort(s string) (string, int, error) {
	if !strings.Contains(s, ":") {
		return s, 0, nil
	}
	h, p, err := net.SplitHostPort(s)
	if err != nil {
		return "", 0, err
	}
	n, err := strconv.Atoi(p)
	if err != nil || n < 1 || n > 65535 {
		return "", 0, fmt.Errorf("bad port %q", p)
	}
	return h, n, nil
}

func checkPort(where string, p int) error {
	if p < 0 || p > 65535 {
		return fmt.Errorf("%s: port %d is out of range", where, p)
	}
	if slices.Contains(ReservedPorts, p) || p == 53 {
		return fmt.Errorf("%s: port %d is a port of the Custodian itself", where, p)
	}
	return nil
}

var headerName = func(h string) bool {
	if h == "" || len(h) > 64 {
		return false
	}
	for _, c := range []byte(h) {
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' {
			return false
		}
	}
	return true
}

// framing headers: a secret that names one of them would let a swap change how a request is framed
// or routed (ADR-0059, R6).
var framing = []string{
	"host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "keep-alive",
	"proxy-connection", "expect",
}

var secretName = func(s string) bool {
	if s == "" || len(s) > 128 {
		return false
	}
	for _, c := range []byte(s) {
		if (c < 'A' || c > 'Z') && (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '_' {
			return false
		}
	}
	return true
}

func (c *Config) rules() (*Rules, error) {
	r := &Rules{
		cfg:        c,
		exact:      map[string]bool{},
		entries:    map[int]*portRules{},
		secrets:    map[string]*secret{},
		bound:      map[hostPort][]*secret{},
		intercept:  map[hostPort]bool{},
		open:       map[hostPort]bool{},
		targets:    map[string]*target{},
		interceptN: map[string]bool{},
		repos:      map[hostPort][]*repo{},
	}
	switch c.Role {
	case "", "sandbox":
		r.sandbox = true
	case "instance":
	default:
		return nil, fmt.Errorf("role: %q is neither \"sandbox\" nor \"instance\"", c.Role)
	}
	if err := r.listen(c); err != nil {
		return nil, err
	}
	if r.sandbox {
		a, err := netip.ParseAddr(c.Address)
		if err != nil {
			return nil, fmt.Errorf("address: %q is not an address (the Custodian Service's address)", c.Address)
		}
		r.address = a.Unmap()
	} else if c.Address != "" || len(c.Egress) > 0 {
		return nil, errors.New("role instance: the Instance Custodian has no Sandbox, so no address and no egress")
	}
	for i, cidr := range c.ClusterCIDRs {
		p, err := netip.ParsePrefix(cidr)
		if err != nil {
			return nil, fmt.Errorf("clusterCidrs[%d]: %q is not a CIDR", i, cidr)
		}
		r.cluster = append(r.cluster, p.Masked())
	}
	for i, s := range c.Secrets {
		if err := r.addSecret(i, s); err != nil {
			return nil, err
		}
	}
	for i, e := range c.Egress {
		if err := r.addEntry(i, e); err != nil {
			return nil, err
		}
	}
	if c.GuestModel {
		if !r.sandbox {
			return nil, errors.New("guestModel: the Instance Custodian has no Sandbox, so no guest harness")
		}
		r.guestModel = true
		r.intercept[hostPort{GuestModelName, 443}] = true
		r.interceptN[GuestModelName] = true
	}
	for i, t := range c.Targets {
		if err := r.addTarget(i, t); err != nil {
			return nil, err
		}
	}
	if err := r.addCache(c); err != nil {
		return nil, err
	}
	if err := r.addBoundRepos(c.Repos); err != nil {
		return nil, err
	}
	// The ports of the Sandbox: 80 and 443, each port of an entry, and each port of a bound host.
	if r.sandbox {
		r.port(443)
		r.port(80)
		for hp := range r.bound {
			if hp.port == 80 {
				return nil, fmt.Errorf("secrets: host %s: port 80 carries plain HTTP, so it cannot carry a swap", hp.host)
			}
			r.port(hp.port)
		}
		for p := range r.entries {
			if p == 80 || p == 443 {
				continue
			}
			if _, ok := r.portAddr[p]; !ok {
				r.portAddr[p] = ":" + strconv.Itoa(p)
			}
		}
		for p := range r.portAddr {
			if _, ok := r.entries[p]; !ok {
				return nil, fmt.Errorf("listen.ports: %d is no port of the Egress list", p)
			}
		}
	}
	return r, nil
}

func (r *Rules) listen(c *Config) error {
	def := func(v *string, d string) {
		if *v == "" {
			*v = d
		}
	}
	l := &c.Listen
	def(&l.Health, "127.0.0.1:9081")
	def(&l.Harness, "127.0.0.1:9080")
	if r.sandbox {
		def(&l.DNS, ":53")
		def(&l.HTTP, ":80")
		def(&l.TLS, ":443")
		def(&l.Keys, ":8081")
	}
	all := map[string]string{"dns": l.DNS, listenHTTP: l.HTTP, "tls": l.TLS, "keys": l.Keys, "health": l.Health,
		listenHarness: l.Harness}
	for name, a := range all {
		if a == "" {
			continue
		}
		if _, _, err := net.SplitHostPort(a); err != nil {
			return fmt.Errorf("listen.%s: %q is not host:port", name, a)
		}
	}
	for _, name := range []string{"health", listenHarness} {
		a := l.Health
		if name == listenHarness {
			a = l.Harness
		}
		h, _, _ := net.SplitHostPort(a)
		if ip, err := netip.ParseAddr(h); err != nil || !ip.IsLoopback() {
			return fmt.Errorf("listen.%s: %q must be a loopback address: only the Custodian's own containers may reach it",
				name, a)
		}
	}
	r.portAddr = map[int]string{}
	for k, a := range l.Ports {
		p, err := strconv.Atoi(k)
		if err != nil || p < 1 || p > 65535 || p == 80 || p == 443 {
			return fmt.Errorf("listen.ports: %q is not a port other than 80 and 443", k)
		}
		if _, _, err := net.SplitHostPort(a); err != nil {
			return fmt.Errorf("listen.ports.%s: %q is not host:port", k, a)
		}
		r.portAddr[p] = a
	}
	return nil
}

func (r *Rules) addSecret(i int, s Secret) error {
	where := fmt.Sprintf("secrets[%d]", i)
	if !secretName(s.Name) {
		return fmt.Errorf("%s: name %q is not a name of letters, digits and _", where, s.Name)
	}
	if _, dup := r.secrets[s.Name]; dup {
		return fmt.Errorf("%s: %s is held twice", where, s.Name)
	}
	if s.File == "" {
		return fmt.Errorf("%s (%s): file is empty", where, s.Name)
	}
	if len(s.Hosts) == 0 && s.Sandbox {
		return fmt.Errorf("%s (%s): hosts is empty, so the Sandbox could spend it nowhere", where, s.Name)
	}
	scheme := ""
	if s.Scheme != nil {
		scheme = *s.Scheme
		if len(scheme) > maxScheme || !schemeToken.MatchString(scheme) {
			return fmt.Errorf("%s (%s): scheme %q is not a token of at most %d characters (RFC 7235)",
				where, s.Name, scheme, maxScheme)
		}
		if asciiEqualFold(scheme, "basic") {
			return fmt.Errorf("%s (%s): scheme %q is Basic, whose credential is a pair: state basic, not scheme",
				where, s.Name, scheme)
		}
		if s.Basic {
			return fmt.Errorf("%s (%s): scheme and basic are two forms of the secret: state one", where, s.Name)
		}
	}
	sec := &secret{name: s.Name, standIn: "jr2-held-" + s.Name, file: s.File, basic: s.Basic, scheme: scheme,
		sandbox: s.Sandbox}
	sec.headers = s.Headers
	if len(sec.headers) == 0 {
		sec.headers = DefaultHeaders
	}
	for _, h := range sec.headers {
		if !headerName(h) || slices.Contains(framing, h) {
			return fmt.Errorf("%s (%s): header %q is not a lowercase token that may carry a credential", where, s.Name, h)
		}
	}
	for _, p := range s.Paths {
		if !strings.HasPrefix(p, "/") || strings.Contains(p, "..") || strings.ContainsAny(p, ";\\%?#") {
			return fmt.Errorf("%s (%s): path %q must start with / and hold no .., ;, \\, %%, ? or #", where, s.Name, p)
		}
	}
	sec.paths = s.Paths
	for _, h := range s.Hosts {
		host, port, err := splitHostPort(h)
		if err != nil {
			return fmt.Errorf("%s (%s): host %q: %v", where, s.Name, h, err)
		}
		if port == 0 {
			port = 443
		}
		n, ok := normalName(host)
		if !ok || isAddressLike(n) || strings.HasPrefix(n, "*") || n != host {
			return fmt.Errorf("%s (%s): host %q is not an exact lowercase name", where, s.Name, h)
		}
		if inJr2Domain(n) {
			return fmt.Errorf("%s (%s): host %q names %s, the domain of jr2's own names", where, s.Name, h, jr2Domain)
		}
		// A host that the Sandbox may not spend the secret at is reached from the Harness's
		// loopback listener alone, so it is no port where proxy listens: it may be a port of the
		// Custodian's own (ADR-0084).
		if s.Sandbox {
			if err := checkPort(where, port); err != nil {
				return err
			}
		}
		sec.hosts = append(sec.hosts, hostPort{n, port})
		r.exact[n] = true
		if s.Sandbox {
			hp := hostPort{n, port}
			r.bound[hp] = append(r.bound[hp], sec)
			r.intercept[hp] = true
			r.interceptN[n] = true
		}
	}
	r.secrets[s.Name] = sec
	return nil
}

func (r *Rules) port(p int) *portRules {
	pr := r.entries[p]
	if pr == nil {
		pr = &portRules{exact: map[string]bool{}}
		r.entries[p] = pr
	}
	return pr
}

func (r *Rules) addEntry(i int, e Entry) error {
	where := fmt.Sprintf("egress[%d]", i)
	if err := checkPort(where, e.Port); err != nil {
		return err
	}
	ports := []int{e.Port}
	if e.Port == 0 {
		ports = []int{443, 80}
	}
	if inJr2Domain(strings.TrimPrefix(strings.TrimSuffix(strings.ToLower(e.Host), "."), "*.")) {
		return fmt.Errorf("%s: %q names %s, the domain of jr2's own names", where, e.Host, jr2Domain)
	}
	if e.Host == "*" {
		if e.Intercept || e.Raw {
			return fmt.Errorf("%s: \"*\" can be neither intercept nor raw", where)
		}
		for _, p := range ports {
			r.port(p).all = true
		}
		r.anyName = true
		return nil
	}
	if strings.HasPrefix(e.Host, "*.") {
		d, ok := normalName(e.Host[2:])
		if !ok || d != e.Host[2:] || isAddressLike(d) {
			return fmt.Errorf("%s: %q is not *. and a lowercase name", where, e.Host)
		}
		if e.Intercept || e.Raw {
			return fmt.Errorf("%s: %q: intercept and raw take an exact name", where, e.Host)
		}
		for _, p := range ports {
			pr := r.port(p)
			pr.suffix = append(pr.suffix, d)
		}
		r.suffix = append(r.suffix, d)
		return nil
	}
	if _, err := netip.ParseAddr(strings.Trim(e.Host, "[]")); err == nil {
		return fmt.Errorf("%s: %q is an address, and an address is never an entry (ADR-0084)", where, e.Host)
	}
	n, ok := normalName(e.Host)
	if !ok || n != e.Host || isAddressLike(n) {
		return fmt.Errorf("%s: %q is not a lowercase host name", where, e.Host)
	}
	r.exact[n] = true
	if e.Raw {
		if e.Port == 0 || e.Port == 80 {
			return fmt.Errorf("%s: %q: a raw entry states its port, and port 80 carries HTTP alone", where, e.Host)
		}
		if e.Intercept {
			return fmt.Errorf("%s: %q: a raw host speaks no TLS, so it cannot be intercepted", where, e.Host)
		}
		pr := r.port(e.Port)
		if pr.raw != "" && pr.raw != n {
			return fmt.Errorf("%s: port %d has two hosts that speak neither TLS nor HTTP: %s and %s (ADR-0084)",
				where, e.Port, pr.raw, n)
		}
		pr.raw = n
		r.rawN = append(r.rawN, n)
		return nil
	}
	if e.Intercept {
		if e.Port == 80 {
			return fmt.Errorf("%s: %q: port 80 carries plain HTTP, so it cannot be intercepted", where, e.Host)
		}
		for _, p := range ports {
			if p == 80 {
				continue
			}
			hp := hostPort{n, p}
			r.intercept[hp] = true
			r.open[hp] = true
			r.port(p)
		}
		r.interceptN[n] = true
		return nil
	}
	for _, p := range ports {
		r.port(p).exact[n] = true
		// A bound host that an entry also names is open: a request with no swap is carried, with
		// every credential header removed (ADR-0084).
		r.open[hostPort{n, p}] = true
	}
	return nil
}

func (r *Rules) addTarget(i int, t Target) error {
	where := fmt.Sprintf("targets[%d]", i)
	if t.ID == "" || len(t.ID) > 64 || strings.ContainsAny(t.ID, "/?#%") || strings.HasPrefix(t.ID, "_") {
		return fmt.Errorf("%s: id %q is empty, starts with _ (jr2's own routes) or holds / ? # %%", where, t.ID)
	}
	if _, dup := r.targets[t.ID]; dup {
		return fmt.Errorf("%s: id %q is there twice", where, t.ID)
	}
	u, err := url.Parse(t.URL)
	if err != nil || (u.Scheme != schemeHTTPS && u.Scheme != schemeHTTP) || u.Host == "" || u.User != nil ||
		u.RawQuery != "" || u.Fragment != "" {
		return fmt.Errorf("%s (%s): url %q is not an http or https URL with no user, query or fragment", where, t.ID, t.URL)
	}
	if u.Scheme == schemeHTTP && len(t.Secrets) > 0 {
		return fmt.Errorf("%s (%s): a plain-HTTP url carries no secret (ADR-0059, R7)", where, t.ID)
	}
	host := strings.ToLower(u.Hostname())
	port := 443
	if u.Scheme == schemeHTTP {
		port = 80
	}
	if u.Port() != "" {
		port, _ = strconv.Atoi(u.Port())
	}
	if port < 1 || port > 65535 {
		return fmt.Errorf("%s (%s): bad port", where, t.ID)
	}
	tg := &target{id: t.ID, scheme: u.Scheme, host: host, port: port, base: strings.TrimSuffix(u.EscapedPath(), "/")}
	for _, name := range t.Secrets {
		s := r.secrets[name]
		if s == nil {
			return fmt.Errorf("%s (%s): secret %q is not in secrets", where, t.ID, name)
		}
		if len(s.hosts) > 0 && !slices.Contains(s.hosts, hostPort{host, port}) {
			return fmt.Errorf("%s (%s): secret %s is not bound to %s:%d (ADR-0059, R9)", where, t.ID, name, host, port)
		}
		tg.secrets = append(tg.secrets, s)
	}
	r.targets[t.ID] = tg
	return nil
}
