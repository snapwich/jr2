/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/util/validation"
)

// ProxyFacts is what `jr2 up` writes of `proxy`'s config for one Workspace (ADR-0053, ADR-0059,
// ADR-0084). The person who wrote `jr2.config.ts` chose each value of it, so it is trusted. The
// operator reads it, and writes `proxy`'s config file from it (ProxyFile): the format of each part
// is `proxy`'s own (packages/custodian/internal/proxy, config.go), and `proxy` checks the whole file again at
// its start.
type ProxyFacts struct {
	// Egress is the Workspace's Egress list (ADR-0084): each host that the Sandbox may reach. An
	// entry with `intercept: true` is an Intercepted host with no Held secret.
	// +optional
	Egress []EgressEntry `json:"egress,omitempty"`
	// Held is each Held secret of this Workspace's placement (ADR-0059): those that its
	// `workspace()` grants (`sandbox: true`: the ports of the Sandbox swap its Stand-in) and those
	// that its Agents' model providers and remote MCP servers use. Names and where the value is,
	// never a value. `proxy` alone mounts each Secret.
	// +optional
	Held []HeldSecret `json:"held,omitempty"`
	// Targets are the Harness's targets on `proxy`'s loopback listener (ADR-0059): `model-<provider
	// id>` for a model provider and `mcp-<server name>` for a remote MCP server
	// (packages/harness/src/provider/proxy-reach.ts).
	// +optional
	Targets []ProxyTarget `json:"targets,omitempty"`
	// Repos are the Repos that the Workspace binds at `jr2 up` (ADR-0053): a static Binding or a
	// `customize()`. The per-run Repos are the Workspace object's (`repos.json`).
	// +optional
	Repos []BoundRepo `json:"repos,omitempty"`
	// GuestModel is true when an Agent of the Instance has a guest harness (ADR-0086): `proxy` then
	// serves the name `model.jr2.internal` to the Sandbox, as an Intercepted host, with the route of
	// a guest harness's model calls (ADR-0059). False: the name is unknown, as any name that is not
	// configured.
	// +optional
	GuestModel bool `json:"guestModel,omitempty"`
}

// EgressEntry is one entry of the Egress list, in `proxy`'s format (ADR-0084).
type EgressEntry struct {
	// Host is an exact lowercase name, `*.` and a name, or `*`.
	Host string `json:"host"`
	// Port is the entry's port; absent: 443 and 80.
	// +optional
	Port int `json:"port,omitempty"`
	// Intercept makes the host an Intercepted host: `proxy` reads its requests (ADR-0084).
	// +optional
	Intercept bool `json:"intercept,omitempty"`
	// Raw is the one host of its port that speaks neither TLS nor HTTP.
	// +optional
	Raw bool `json:"raw,omitempty"`
}

// HeldSecret is one Held secret (ADR-0059): its name, the key of the Secret that holds its value,
// and where `proxy` may put it.
type HeldSecret struct {
	// Name is the secret's name in `jr2.config.ts`: letters, digits and `_`. Its Stand-in is
	// `jr2-held-<name>`.
	Name string `json:"name"`
	// Secret is the Secret that holds the value; `proxy` mounts it, and no other container does.
	Secret string `json:"secret"`
	// Key is the key of that Secret. The operator writes the file `<SecretsDir>/<secret>/<key>`
	// into `proxy`'s config.
	Key string `json:"key"`
	// Hosts are the bound hosts, `host` or `host:port`.
	// +optional
	Hosts []string `json:"hosts,omitempty"`
	// Headers are the headers that may carry it; absent: `proxy`'s default.
	// +optional
	Headers []string `json:"headers,omitempty"`
	// Paths are the path prefixes where it may go.
	// +optional
	Paths []string `json:"paths,omitempty"`
	// Basic is true when it rides a Basic pair (git).
	// +optional
	Basic bool `json:"basic,omitempty"`
	// Scheme is the one auth scheme that `proxy` swaps for it, in place of its default token
	// schemes and the bare Stand-in (ADR-0059). It is a pointer, as in `proxy`'s config, so that
	// the converge refuses a stated empty scheme: an absent scheme and an empty one are not the
	// same config.
	// +optional
	Scheme *string `json:"scheme,omitempty"`
	// Sandbox is true when the `workspace()` grants it: the ports of the Sandbox swap its
	// Stand-in.
	// +optional
	Sandbox bool `json:"sandbox,omitempty"`
}

// ProxyTarget is one target of the Harness's loopback listener (ADR-0059).
type ProxyTarget struct {
	// ID is the path's first part: `model-<provider id>` or `mcp-<server name>`.
	ID string `json:"id"`
	// URL is the target: the provider's `baseUrl`, the catalog's gateway, or the server's `url`.
	URL string `json:"url"`
	// Secrets are the Held secrets that a call to it may carry.
	// +optional
	Secrets []string `json:"secrets,omitempty"`
}

// BoundRepo is one Repo that the Workspace binds at `jr2 up` (ADR-0053).
type BoundRepo struct {
	// Slot is the Repo Slot's name.
	Slot string `json:"slot"`
	// URL is the Repo's url.
	URL string `json:"url"`
	// Base is the Binding's base; optional.
	// +optional
	Base string `json:"base,omitempty"`
}

// HarnessFacts is what the `harness` container of this Workspace's Custodian gets as env (ADR-0059,
// ADR-0062). Names only: the Harness holds a Stand-in, never a value.
type HarnessFacts struct {
	// HeldSecrets are the Held secrets whose Stand-ins the Harness holds: the model keys and the
	// MCP servers' secrets of its Agents. Each one is in `proxy.held`. The operator gives them as
	// `JR2_HELD_SECRETS`, comma-separated (packages/harness/src/provider/proxy-reach.ts).
	// +optional
	HeldSecrets []string `json:"heldSecrets,omitempty"`
	// GrantedSecrets are the Held secrets that the `workspace()` grants: the Harness gives their
	// Stand-ins to each process that it starts in the Sandbox. Each one is in `proxy.held`, with
	// `sandbox: true`. The operator gives them as `JR2_GRANTED_SECRETS`.
	// +optional
	GrantedSecrets []string `json:"grantedSecrets,omitempty"`
	// ProjectContext is the `workspace()`'s `projectContext`: `worktree` or `workspace` (ADR-0062).
	// The operator gives it as `JR2_PROJECT_CONTEXT`. Absent: the Harness's default.
	// +optional
	ProjectContext string `json:"projectContext,omitempty"`
}

// EffectorFacts is what `jr2 up` writes of the Effector's config for one Workspace (ADR-0068):
// the targets of its Effects. The operator writes the Effector's config file from it, with the
// version and the placement (EffectorFile); the format of a target is the Effector's
// (packages/custodian/internal/secrets).
type EffectorFacts struct {
	// Targets are the places where an Effect of the Workspace may call, and the secrets that it
	// may carry there.
	// +optional
	Targets []EffectorTarget `json:"targets,omitempty"`
}

// EffectorTarget is one target of the Effector (ADR-0068).
type EffectorTarget struct {
	// Scheme is `https` or `http`.
	Scheme string `json:"scheme"`
	// Host is the host.
	Host string `json:"host"`
	// Port is the port.
	Port int `json:"port"`
	// Secrets are the names of the Effect secrets that a call there may carry.
	// +optional
	Secrets []string `json:"secrets,omitempty"`
}

// The bounds of a Workspace's facts of `proxy`, the Harness and the Effector.
const (
	maxEgress  = 512
	maxHeld    = 64
	maxTargets = 64
	maxRepos   = 64
)

// heldName is a Held secret's name: a C identifier, as `jr2 up` and the Harness take it.
var heldName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)

// targetID is an id that `proxy` takes: no `/ ? # %`, no leading `_`, at most 64 bytes.
var targetID = regexp.MustCompile(`^[^_/?#%][^/?#%]{0,63}$`)

func (p *ProxyFacts) check() error {
	if len(p.Egress) > maxEgress || len(p.Held) > maxHeld || len(p.Targets) > maxTargets || len(p.Repos) > maxRepos {
		return fmt.Errorf("its lists are above their bounds (egress %d, held %d, targets %d, repos %d)", maxEgress, maxHeld, maxTargets, maxRepos)
	}
	for i, e := range p.Egress {
		if e.Host == "" || len(e.Host) > 253 {
			return fmt.Errorf("egress[%d] has no host, or a host longer than 253 bytes", i)
		}
	}
	held, err := p.checkHeld()
	if err != nil {
		return err
	}
	ids := map[string]bool{}
	for i, t := range p.Targets {
		if !targetID.MatchString(t.ID) || ids[t.ID] {
			return fmt.Errorf("targets[%d].id %q is not an id of proxy, or it is there two times", i, t.ID)
		}
		ids[t.ID] = true
		if u, err := url.Parse(t.URL); err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
			return fmt.Errorf("targets[%d].url %q is not an http or https URL", i, t.URL)
		}
		for _, n := range t.Secrets {
			if !held[n] {
				return fmt.Errorf("targets[%d] (%s) names the secret %q, which is not in held", i, t.ID, n)
			}
		}
	}
	slots := map[string]bool{}
	for i, r := range p.Repos {
		if r.Slot == "" || slots[r.Slot] {
			return fmt.Errorf("repos[%d].slot %q is empty or there two times", i, r.Slot)
		}
		slots[r.Slot] = true
		if _, err := RepoIdentity(r.URL); err != nil {
			return fmt.Errorf("repos[%d].url: %w", i, err)
		}
	}
	return p.checkPorts()
}

// checkHeld checks each Held secret and gives the set of their names.
func (p *ProxyFacts) checkHeld() (map[string]bool, error) {
	held := map[string]bool{}
	for i, h := range p.Held {
		if !heldName.MatchString(h.Name) {
			return nil, fmt.Errorf("held[%d].name %q is not a Held secret's name", i, h.Name)
		}
		// A Held secret's name is the env name of its Stand-in (ADR-0059): it cannot
		// be a variable that jr2 sets there, or a `JR2_` name that jr2 does not hold itself.
		if isReservedHeld(h.Name) || (strings.HasPrefix(h.Name, "JR2_") && !kitHeld[h.Name]) {
			return nil, fmt.Errorf("held[%d].name %s is jr2's own", i, h.Name)
		}
		if held[h.Name] {
			return nil, fmt.Errorf("held[%d].name %s is held two times", i, h.Name)
		}
		held[h.Name] = true
		if errs := validation.IsDNS1123Subdomain(h.Secret); len(errs) > 0 {
			return nil, fmt.Errorf("held[%d].secret %q is not a Secret name", i, h.Secret)
		}
		if errs := validation.IsConfigMapKey(h.Key); len(errs) > 0 {
			return nil, fmt.Errorf("held[%d].key %q is not a key of a Secret", i, h.Key)
		}
		if h.Sandbox && len(h.Hosts) == 0 {
			return nil, fmt.Errorf("held[%d] (%s) is granted to the Sandbox and has no host", i, h.Name)
		}
		if err := checkScheme(h); err != nil {
			return nil, fmt.Errorf("held[%d] (%s): %w", i, h.Name, err)
		}
	}
	return held, nil
}

// maxScheme bounds a Held secret's `scheme`, as `proxy` does.
const maxScheme = 64

// schemeToken is a token of RFC 7235, the form of an auth scheme.
var schemeToken = regexp.MustCompile("^[A-Za-z0-9!#$%&'*+.^_`|~-]+$")

// checkScheme checks a Held secret's stated scheme by the rule of `proxy`'s config
// (packages/custodian/internal/proxy, config.go), so that the converge refuses what `proxy` would refuse at
// its start (ADR-0059): an RFC 7235 token of at most 64 characters, never Basic in any ASCII case
// (Basic's credential is a pair: `basic` states it), and never with `basic`.
func checkScheme(h HeldSecret) error {
	if h.Scheme == nil {
		return nil
	}
	s := *h.Scheme
	if len(s) > maxScheme || !schemeToken.MatchString(s) {
		return fmt.Errorf("scheme %q is not a token of at most %d characters (RFC 7235)", s, maxScheme)
	}
	if asciiLower(s) == "basic" {
		return fmt.Errorf("scheme %q is Basic, whose credential is a pair: state basic, not scheme", s)
	}
	if h.Basic {
		return errors.New("scheme and basic are two forms of the secret: state one")
	}
	return nil
}

// asciiLower changes only the ASCII capitals: the rule of a scheme is ASCII, and a Unicode fold
// (strings.ToLower, strings.EqualFold) would match other letters too.
func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if 'A' <= c && c <= 'Z' {
			b[i] = c + 'a' - 'A'
		}
	}
	return string(b)
}

// checkPorts refuses each port that `proxy` could not serve (ADR-0084), with the name of its entry:
// a port that is not 1 to 65535 (an Egress entry with no port has 443 and 80); on a port of the Sandbox (an Egress entry, a bound host of a
// granted Held secret, a bound Repo), a port of the Custodian's own (CustodianPorts), because
// `proxy` could not listen there for the Sandbox; and port 80 where `proxy` must read TLS (an
// Intercepted host, a granted host, an https Repo) or must know the one host of the port (a raw
// host). A raw host is never Intercepted, and a port has at most one raw host, because `proxy`
// knows the host of a raw connection only from its port. A bound host of a Held secret that the `workspace()` does not grant (`sandbox: false`) is
// reached by the Harness alone, through `proxy`'s loopback listener, so it is no port of the
// Sandbox: it may be a port of the Custodian's own (packages/custodian/internal/proxy, config.go, refuses the
// same).
func (p *ProxyFacts) checkPorts() error {
	custodian := func(where string, n int) error {
		if slices.Contains(CustodianPorts, n) {
			return fmt.Errorf("%s: port %d is a port of the Custodian itself, so proxy cannot serve the Sandbox there (ADR-0084)", where, n)
		}
		return nil
	}
	raw := map[int]string{}
	for i, e := range p.Egress {
		where := fmt.Sprintf("egress[%d] (%s)", i, e.Host)
		if e.Port != 0 {
			if _, err := validPort(strconv.Itoa(e.Port)); err != nil {
				return fmt.Errorf("%s: %w", where, err)
			}
		}
		if err := custodian(where, e.Port); err != nil {
			return err
		}
		if e.Intercept && e.Port == PortHTTP {
			return fmt.Errorf("%s: port 80 carries plain HTTP, so proxy cannot intercept it (ADR-0084)", where)
		}
		if !e.Raw {
			continue
		}
		if e.Port == 0 || e.Port == PortHTTP {
			return fmt.Errorf("%s: a raw host states its port, and port 80 carries HTTP alone (ADR-0084)", where)
		}
		if e.Intercept {
			return fmt.Errorf("%s: a raw host speaks no TLS, so proxy cannot intercept it (ADR-0084)", where)
		}
		if other, ok := raw[e.Port]; ok && other != e.Host {
			return fmt.Errorf("%s: port %d has two hosts that speak neither TLS nor HTTP: %s and %s (ADR-0084)", where, e.Port, other, e.Host)
		}
		raw[e.Port] = e.Host
	}
	for i, h := range p.Held {
		for _, host := range h.Hosts {
			where := fmt.Sprintf("held[%d] (%s) host %s", i, h.Name, host)
			n, err := heldPort(host)
			if err != nil {
				return fmt.Errorf("%s: %w", where, err)
			}
			if !h.Sandbox {
				continue
			}
			if err := custodian(where, n); err != nil {
				return err
			}
			if n == PortHTTP {
				return fmt.Errorf("%s: port 80 carries plain HTTP, so proxy cannot swap a Stand-in there (ADR-0059)", where)
			}
		}
	}
	for i, r := range p.Repos {
		where := fmt.Sprintf("repos[%d] (%s)", i, r.Slot)
		if err := checkURLPort(r.URL); err != nil {
			return fmt.Errorf("%s: %w", where, err)
		}
		n := int(repoSandboxPort(r.URL))
		if err := custodian(where, n); err != nil {
			return err
		}
		if n == PortHTTP {
			return fmt.Errorf("%s: port 80 carries plain HTTP, so proxy cannot intercept the Repo's host there (ADR-0053)", where)
		}
	}
	return nil
}

// heldPort is the port of a bound host of a Held secret, `host` or `host:port`: 443 when it names
// none, as `proxy` reads it. A port that it names is 1 to 65535.
func heldPort(hostPort string) (int, error) {
	if !strings.Contains(hostPort, ":") {
		return PortTLS, nil
	}
	_, p, err := net.SplitHostPort(hostPort)
	if err != nil {
		return 0, errors.New("it is not host or host:port")
	}
	return validPort(p)
}

// checkURLPort refuses a url whose port is not 1 to 65535. A url that does not parse is
// RepoIdentity's to refuse.
func checkURLPort(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Port() == "" {
		return nil
	}
	_, err = validPort(u.Port())
	return err
}

func validPort(p string) (int, error) {
	n, err := strconv.Atoi(p)
	if err != nil || n < 1 || n > 65535 {
		return 0, fmt.Errorf("the port %q is not 1 to 65535", p)
	}
	return n, nil
}

func (h *HarnessFacts) check(p *ProxyFacts) error {
	for _, list := range []struct {
		field   string
		names   []string
		sandbox bool
	}{{"heldSecrets", h.HeldSecrets, false}, {"grantedSecrets", h.GrantedSecrets, true}} {
		seen := map[string]bool{}
		for _, n := range list.names {
			i := slices.IndexFunc(p.Held, func(s HeldSecret) bool { return s.Name == n })
			if i < 0 {
				return fmt.Errorf("%s names %q, which is not in proxy.held", list.field, n)
			}
			if list.sandbox && !p.Held[i].Sandbox {
				return fmt.Errorf("%s names %s, which proxy.held does not grant to the Sandbox", list.field, n)
			}
			if seen[n] {
				return fmt.Errorf("%s names %s two times", list.field, n)
			}
			seen[n] = true
		}
	}
	switch h.ProjectContext {
	case "", "worktree", "workspace":
	default:
		return fmt.Errorf("projectContext %q is not worktree or workspace", h.ProjectContext)
	}
	return nil
}

func (e *EffectorFacts) check() error {
	if len(e.Targets) > maxTargets {
		return fmt.Errorf("targets holds %d entries, above %d", len(e.Targets), maxTargets)
	}
	for i, t := range e.Targets {
		if (t.Scheme != "https" && t.Scheme != "http") || t.Host == "" || strings.ContainsAny(t.Host, "/ ") ||
			t.Port < 1 || t.Port > 65535 {
			return fmt.Errorf("targets[%d] is not { scheme: http|https, host, port }", i)
		}
		for _, n := range t.Secrets {
			if !secretFileName.MatchString(n) {
				return fmt.Errorf("targets[%d] names %q, which is not a secret's name", i, n)
			}
		}
	}
	return nil
}
