/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"path"
	"slices"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/utils/ptr"

	"github.com/snapwich/jr2/packages/operator/internal/instancecache"
)

// ProxyConfigKey is the key of `proxy`'s config file in the pair's ConfigMap.
const ProxyConfigKey = "proxy.json"

// EffectorConfigKey is the key of the Effector's config file in the pair's ConfigMap (ADR-0068).
const EffectorConfigKey = "effector.json"

// ReposKey is the key of the run's Repos in the pair's ConfigMap: `repos.json` beside `proxy`'s
// config file, which `proxy` reads (packages/custodian/internal/proxy, repos.go). The host of each Repo of
// the Workspace is an Intercepted host (ADR-0084), and a per-run Repo is not in the converged
// ConfigMap.
const ReposKey = "repos.json"

// The listeners of `proxy` that the operator writes into its config: the ports that every track
// shares (ADR-0084), and the loopback ones of the Custodian's own containers.
const (
	ProxyListenDNS     = ":53"
	ProxyListenHTTP    = ":80"
	ProxyListenTLS     = ":443"
	ProxyListenKeys    = ":8081"
	ProxyListenHealth  = "127.0.0.1:9081"
	ProxyListenHarness = "127.0.0.1:9080"
	// ProxyLoopback is the Harness's `JR2_PROXY_LOOPBACK`: `proxy`'s listener for the Harness.
	ProxyLoopback = "http://" + ProxyListenHarness
)

// CacheService and CachePort are the Service of the Instance's Repo cache and its port, which every
// track shares (ADR-0051; packages/operator/internal/instancecache).
const (
	CacheService = "jr2-repo-cache"
	CachePort    = 8080
)

// RepoEntry is one per-run Repo of the Workspace, as `proxy` reads it in `repos.json`.
type RepoEntry struct {
	Slot     string `json:"slot"`
	URL      string `json:"url"`
	Identity string `json:"identity"`
}

// PairFacts is what only the operator knows when it composes a pair: the Custodian Service's
// address, the address of the Instance's Repo cache, and the per-run Repos of the Workspace object.
type PairFacts struct {
	// Address is the Custodian Service's cluster IP: the address that `proxy`'s resolver gives the
	// Sandbox for each name that it may reach (ADR-0084).
	Address string
	// Cache is host:port of the Service `jr2-repo-cache`, or "" when the Workspace has no Repo.
	Cache string
	// Repos are the per-run Repos of the Workspace object.
	Repos []RepoEntry
	// Capability is the pair's capability at the cache (CacheCapability), or "" when the
	// Workspace has no Repo.
	Capability string
}

// CapabilityKeySecret is the Secret of the operator's namespace that holds the operator's
// Ed25519 signing key of the cache's capabilities. `jr2 up` makes it when it is absent, and the
// operator's Deployment mounts it read-only (ADR-0051).
const CapabilityKeySecret = "jr2-capability-key"

// CacheCapability is the capability that the pair's Custodian gives the Instance's Repo cache
// (ADR-0051; packages/operator/internal/instancecache, capability.go): signed with key, for the Instance's
// namespace and the pair's name, and the identities of the Workspace's bound and per-run Repos, as
// the cache derives them. It is "" when the pair has no cache (no Repo). It has no expiry: the
// pair's ConfigMap is written once, and the operator has no right to change a ConfigMap. A bound
// Repo whose url the cache does not fetch gets no identity: the cache refuses it anyway.
func CacheCapability(in Input, pf PairFacts, key ed25519.PrivateKey) (string, error) {
	if pf.Cache == "" {
		return "", nil
	}
	var ids []string
	for _, r := range in.F.Proxy.Repos {
		if repo, err := instancecache.ParseRepo(r.URL); err == nil {
			ids = append(ids, repo.Identity)
		}
	}
	for _, r := range pf.Repos {
		ids = append(ids, r.Identity)
	}
	if len(ids) == 0 {
		return "", nil
	}
	if key == nil {
		return "", errors.New("the operator holds no signing key of the cache's capabilities: the Secret " +
			CapabilityKeySecret + " of the operator's namespace, which `jr2 up` makes (ADR-0051)")
	}
	return instancecache.SignCapability(key, in.WS.Namespace, in.Pair, ids)
}

// NeedsCache is true when the Workspace has a Repo: a bound one or a per-run one (ADR-0053).
func NeedsCache(f *WorkspaceFacts, repos []RepoEntry) bool {
	return len(f.Proxy.Repos) > 0 || len(repos) > 0
}

// ProxyFile is `proxy`'s config file, as `proxy` reads it at `JR2_PROXY_CONFIG`
// (packages/custodian/internal/proxy, config.go). The operator writes each field: from the Workspace's facts
// (the Egress list, the Held secrets, the targets, the bound Repos), from the converged ConfigMap
// (the cluster's ranges, the trust files) and from what only it knows (PairFacts). Unknown fields
// are refused by `proxy`, so this type and `proxy`'s Config change together; a test of the
// custodian module parses packages/custodian/testdata/pair-config.composed.json with `proxy`'s own reader.
type ProxyFile struct {
	Role         string        `json:"role"`
	Address      string        `json:"address"`
	Listen       ProxyListen   `json:"listen"`
	Egress       []EgressEntry `json:"egress"`
	Secrets      []ProxySecret `json:"secrets"`
	Targets      []ProxyTarget `json:"targets"`
	Roots        string        `json:"roots,omitempty"`
	ClusterCIDRs []string      `json:"clusterCidrs"`
	Cache        string        `json:"cache,omitempty"`
	// CacheCapability is the pair's capability, which `proxy` sends to the cache (ADR-0051).
	CacheCapability string      `json:"cacheCapability,omitempty"`
	Repos           []BoundRepo `json:"repos"`
	// GuestModel makes `proxy` serve `model.jr2.internal` to the Sandbox (ADR-0086): ProxyFacts'
	// GuestModel.
	GuestModel bool `json:"guestModel,omitempty"`
}

// ProxyListen is each listen address of `proxy`.
type ProxyListen struct {
	DNS     string `json:"dns"`
	HTTP    string `json:"http"`
	TLS     string `json:"tls"`
	Keys    string `json:"keys"`
	Health  string `json:"health"`
	Harness string `json:"harness"`
}

// ProxySecret is one Held secret in `proxy`'s format: the file of its value, not its Secret.
type ProxySecret struct {
	Name    string   `json:"name"`
	File    string   `json:"file"`
	Hosts   []string `json:"hosts,omitempty"`
	Headers []string `json:"headers,omitempty"`
	Paths   []string `json:"paths,omitempty"`
	Basic   bool     `json:"basic,omitempty"`
	Scheme  string   `json:"scheme,omitempty"`
	Sandbox bool     `json:"sandbox,omitempty"`
}

// HeldSecretFile is where `proxy` reads the value of a Held secret: the key of its Secret, which
// `proxy` alone mounts at `<SecretsDir>/<secret>` (ADR-0005, ADR-0059).
func HeldSecretFile(h HeldSecret) string { return path.Join(SecretsDir, h.Secret, h.Key) }

// ProxySecrets are the Secrets that `proxy` mounts: the Secret of each Held secret, each one time,
// in the order of `proxy.held`.
func ProxySecrets(f *WorkspaceFacts) []string {
	out := []string{}
	for _, h := range f.Proxy.Held {
		if !slices.Contains(out, h.Secret) {
			out = append(out, h.Secret)
		}
	}
	return out
}

// ComposeProxyFile is `proxy`'s config file of the pair.
func ComposeProxyFile(in Input, pf PairFacts) ProxyFile {
	f := in.F.Proxy
	out := ProxyFile{
		Role:    "sandbox",
		Address: pf.Address,
		Listen: ProxyListen{DNS: ProxyListenDNS, HTTP: ProxyListenHTTP, TLS: ProxyListenTLS, Keys: ProxyListenKeys,
			Health: ProxyListenHealth, Harness: ProxyListenHarness},
		Egress:          append([]EgressEntry{}, f.Egress...),
		Secrets:         make([]ProxySecret, 0, len(f.Held)),
		Targets:         append([]ProxyTarget{}, f.Targets...),
		ClusterCIDRs:    append([]string{}, in.C.ClusterCIDRs...),
		Cache:           pf.Cache,
		CacheCapability: pf.Capability,
		Repos:           append([]BoundRepo{}, f.Repos...),
		GuestModel:      f.GuestModel,
	}
	if in.C.Trust != "" {
		// `roots.crt` of `jr2-ca` is the roots and the user's `caBundle` (ADR-0020, ADR-0059).
		out.Roots = TrustDir + "/roots.crt"
	}
	for _, h := range f.Held {
		out.Secrets = append(out.Secrets, ProxySecret{Name: h.Name, File: HeldSecretFile(h), Hosts: h.Hosts,
			Headers: h.Headers, Paths: h.Paths, Basic: h.Basic, Scheme: ptr.Deref(h.Scheme, ""), Sandbox: h.Sandbox})
	}
	return out
}

// EffectorFile is the Effector's config file, as the Effector reads it at `JR2_EFFECTOR_CONFIG`
// (packages/custodian/internal/secrets): version 1, the placement (the Workspace object's name, which only
// the operator knows), the targets of the Workspace's Effects, and the cluster's ranges, which the
// Effector's dial guard refuses as `proxy`'s does (ADR-0059, ADR-0068), and the pair's capability,
// which a push's fetch from the cache sends (ADR-0051). The Effector refuses unknown fields.
type EffectorFile struct {
	Version         int              `json:"version"`
	Placement       string           `json:"placement"`
	Targets         []EffectorTarget `json:"targets"`
	ClusterCIDRs    []string         `json:"clusterCidrs"`
	CacheCapability string           `json:"cacheCapability,omitempty"`
}

// ComposeEffectorFile is the Effector's config file of the pair.
func ComposeEffectorFile(in Input, pf PairFacts) EffectorFile {
	return EffectorFile{Version: 1, Placement: in.WS.Name, Targets: append([]EffectorTarget{}, in.F.Effector.Targets...),
		ClusterCIDRs: append([]string{}, in.C.ClusterCIDRs...), CacheCapability: pf.Capability}
}

// ProxyConfig is the pair's ConfigMap: `proxy`'s config file, the Effector's, and the per-run
// Repos. Each container mounts only its own keys of it: the `harness` container mounts none, so it
// never holds the pair's capability.
func ProxyConfig(in Input, pf PairFacts) (*corev1.ConfigMap, error) {
	repos := pf.Repos
	if repos == nil {
		repos = []RepoEntry{}
	}
	p, err := json.Marshal(ComposeProxyFile(in, pf))
	if err != nil {
		return nil, err
	}
	e, err := json.Marshal(ComposeEffectorFile(in, pf))
	if err != nil {
		return nil, err
	}
	r, err := json.Marshal(repos)
	if err != nil {
		return nil, err
	}
	return &corev1.ConfigMap{
		ObjectMeta: in.meta(ProxyConfigName(in.Pair), RoleCustodian),
		Immutable:  ptr.To(true),
		Data:       map[string]string{ProxyConfigKey: string(p), EffectorConfigKey: string(e), ReposKey: string(r)},
	}, nil
}
