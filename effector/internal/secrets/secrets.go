// Package secrets reads what one Effector holds (ADR-0068): every Effect secret as a file in its
// own mount, `/run/jr2/secrets/<name>`, and the placement's config `jr2 up` wrote — which
// hosts its Effects may call, and with which secrets. Read once, at start: a change rolls
// the pod (the digest on its template), as a Custodian's values do (ADR-0059).
package secrets

import (
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/snapwich/jr2/effector/internal/scrub"
	"github.com/snapwich/jr2/effector/internal/wire"
)

// Read loads every secret under dir, by file name. A name that starts with "." is the kubelet's
// own (`..data`) and is skipped. One trailing "\n" or "\r\n" is taken off, as the Custodian does.
// An empty value, or one shorter than scrub.MinLength, stops the start with a line that names it
// (ADR-0068): `jr2 up` refuses a short one before the converge, a literal and a value in the
// user's own Secret alike, and this refusal is for a Secret edited after it. Read once, at start:
// when a value changed, the next `jr2 up` rolls the pod.
func Read(dir string) (map[string]string, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return map[string]string{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			return nil, fmt.Errorf("secret %s: %w", name, err)
		}
		// A directory is no secret: the push credentials sit in one (`@git`, a name no secret can
		// take), and the kubelet's own are skipped above.
		if info.IsDir() {
			continue
		}
		if !wire.ValidSecretName(name) {
			return nil, fmt.Errorf("secret file %q is not a secret name", name)
		}
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			return nil, fmt.Errorf("secret %s: %w", name, err)
		}
		value := strings.TrimSuffix(strings.TrimSuffix(string(raw), "\n"), "\r")
		if value == "" {
			return nil, fmt.Errorf("secret %s is empty", name)
		}
		if len(value) < scrub.MinLength {
			return nil, fmt.Errorf(
				"secret %s is shorter than %d characters: the scrubber would replace every match of it in "+
					"ordinary text, so the Effector refuses it (ADR-0068)", name, scrub.MinLength)
		}
		out[name] = value
	}
	return out, nil
}

// Target is one place an Effect placed here may call, and the secrets it may carry there.
type Target struct {
	Scheme  string   `json:"scheme"`
	Host    string   `json:"host"`
	Port    int      `json:"port"`
	Secrets []string `json:"secrets"`
}

// McpServer is one remote MCP server an `mcp` Effect placed here calls (ADR-0079): its url, the name
// of its secret, and its timeout. The start names the server; the url and the secret are only here.
type McpServer struct {
	URL       string `json:"url"`
	Secret    string `json:"secret,omitempty"`
	TimeoutMs int64  `json:"timeoutMs"`
}

// Config is `effector.json`, which `jr2 up` writes from the Effects' plain-data parts.
type Config struct {
	Version   int      `json:"version"`
	Placement string   `json:"placement"`
	Targets   []Target `json:"targets"`
	// Mcp is each server the `mcp` Effects placed here name, by its name in the `mcp` block of
	// jr2.config.ts (ADR-0079). The url's origin is a target too, with the server's secret.
	Mcp map[string]McpServer `json:"mcp,omitempty"`
	// Git is the `git.credentials` entries the pushes placed here spend (a Sandbox Effector's):
	// read off the git mount (ReadGitEntries), never off this file.
	Git []GitEntry `json:"-"`
	// Commands says the Workspace holds a credentialed command (ADR-0068). The Effector reads it and
	// decides nothing by it: every Sandbox Effector needs Landlock, whatever its Workspace holds
	// (ADR-0077). It stays in the format because `jr2 up` writes it and Decode refuses an unknown
	// field.
	Commands bool `json:"commands,omitempty"`
	// ClusterCIDRs are the cluster's pod and Service ranges, as `proxy`'s config names them
	// (`clusterCidrs`): the dial guard refuses each one as it refuses a private range, also when it
	// is a public range (ADR-0059). Absent is none.
	ClusterCIDRs []string `json:"clusterCidrs,omitempty"`
	// Cluster is ClusterCIDRs, read.
	Cluster []netip.Prefix `json:"-"`
	// CacheCapability is the pair's capability at the Instance's Repo cache, which the operator
	// signed for the Repos of the Workspace: a push's fetch from the cache sends it, and nothing
	// else does (ADR-0051). Absent is none.
	CacheCapability string `json:"cacheCapability,omitempty"`
}

// capabilityText is the shape of the pair's capability: base64url of its payload, a dot, base64url
// of its signature, with no padding (ADR-0051).
var capabilityText = regexp.MustCompile(`^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`)

// maxCapability bounds the capability's text: the cache reads at most this many bytes of it.
const maxCapability = 12 << 10

// ReadConfig loads and checks the config file.
func ReadConfig(path string) (*Config, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	var c Config
	if err := wire.Decode(f, &c); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if c.Version != 1 {
		return nil, fmt.Errorf("%s: version %d is not 1", path, c.Version)
	}
	if c.Placement == "" {
		return nil, fmt.Errorf("%s: no placement", path)
	}
	for i, t := range c.Targets {
		if (t.Scheme != "https" && t.Scheme != "http") || t.Host == "" || t.Port < 1 || t.Port > 65535 {
			return nil, fmt.Errorf("%s: targets[%d] is not { scheme: http|https, host, port }", path, i)
		}
	}
	for i, cidr := range c.ClusterCIDRs {
		p, err := netip.ParsePrefix(cidr)
		if err != nil {
			return nil, fmt.Errorf("%s: clusterCidrs[%d]: %q is not a CIDR", path, i, cidr)
		}
		c.Cluster = append(c.Cluster, p.Masked())
	}
	if c.CacheCapability != "" && (len(c.CacheCapability) > maxCapability || !capabilityText.MatchString(c.CacheCapability)) {
		return nil, fmt.Errorf("%s: cacheCapability is not two base64url parts with no padding", path)
	}
	for name, server := range c.Mcp {
		u, err := url.Parse(server.URL)
		if !wire.McpServerName.MatchString(name) || err != nil || (u.Scheme != "https" && u.Scheme != "http") ||
			u.Host == "" || u.User != nil || server.TimeoutMs <= 0 ||
			(server.Secret != "" && !wire.ValidSecretName(server.Secret)) {
			return nil, fmt.Errorf("%s: mcp.%s is not { url: http(s)://host/path, secret?, timeoutMs }", path, name)
		}
	}
	return &c, nil
}

// Allows says whether an Effect may call scheme://host:port carrying names.
func (c *Config) Allows(scheme, host string, port int, names []string) bool {
	for _, t := range c.Targets {
		if t.Scheme != scheme || !strings.EqualFold(t.Host, host) || t.Port != port {
			continue
		}
		if every(names, t.Secrets) {
			return true
		}
	}
	return false
}

func every(names, in []string) bool {
	for _, n := range names {
		if !slices.Contains(in, n) {
			return false
		}
	}
	return true
}
