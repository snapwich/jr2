/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"encoding/json"
	"path"
	"slices"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/utils/ptr"
)

// ProxyConfigKey is the key of `proxy`'s config file in the pair's ConfigMap.
const ProxyConfigKey = "proxy.json"

// EffectorConfigKey is the key of the Effector's config file in the pair's ConfigMap (ADR-0068).
const EffectorConfigKey = "effector.json"

// ReposKey is the key of the run's Repos in the pair's ConfigMap: `repos.json` beside `proxy`'s
// config file, which `proxy` reads (effector/internal/proxy, repos.go). The host of each Repo of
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
// track shares (ADR-0051; operator/internal/instancecache).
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
}

// NeedsCache is true when the Workspace has a Repo: a bound one or a per-run one (ADR-0053).
func NeedsCache(f *WorkspaceFacts, repos []RepoEntry) bool {
	return len(f.Proxy.Repos) > 0 || len(repos) > 0
}

// ProxyFile is `proxy`'s config file, as `proxy` reads it at `JR2_PROXY_CONFIG`
// (effector/internal/proxy, config.go). The operator writes each field: from the Workspace's facts
// (the Egress list, the Held secrets, the targets, the bound Repos), from the converged ConfigMap
// (the cluster's ranges, the trust files) and from what only it knows (PairFacts). Unknown fields
// are refused by `proxy`, so this type and `proxy`'s Config change together; a test of the
// effector module parses testdata/pair-config.composed.json with `proxy`'s own reader.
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
	Repos        []BoundRepo   `json:"repos"`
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
		Egress:       append([]EgressEntry{}, f.Egress...),
		Secrets:      make([]ProxySecret, 0, len(f.Held)),
		Targets:      append([]ProxyTarget{}, f.Targets...),
		ClusterCIDRs: append([]string{}, in.C.ClusterCIDRs...),
		Cache:        pf.Cache,
		Repos:        append([]BoundRepo{}, f.Repos...),
	}
	if in.C.Trust != "" {
		// `roots.crt` of `jr2-ca` is the roots and the user's `caBundle` (ADR-0020, ADR-0059).
		out.Roots = TrustDir + "/roots.crt"
	}
	for _, h := range f.Held {
		out.Secrets = append(out.Secrets, ProxySecret{Name: h.Name, File: HeldSecretFile(h), Hosts: h.Hosts,
			Headers: h.Headers, Paths: h.Paths, Basic: h.Basic, Sandbox: h.Sandbox})
	}
	return out
}

// EffectorFile is the Effector's config file, as the Effector reads it at `JR2_EFFECTOR_CONFIG`
// (effector/internal/secrets): version 1, the placement (the Workspace object's name, which only
// the operator knows), the targets of the Workspace's Effects, and the cluster's ranges, which the
// Effector's dial guard refuses as `proxy`'s does (ADR-0059, ADR-0068). The Effector refuses
// unknown fields.
type EffectorFile struct {
	Version      int              `json:"version"`
	Placement    string           `json:"placement"`
	Targets      []EffectorTarget `json:"targets"`
	ClusterCIDRs []string         `json:"clusterCidrs"`
}

// ComposeEffectorFile is the Effector's config file of the pair.
func ComposeEffectorFile(in Input) EffectorFile {
	return EffectorFile{Version: 1, Placement: in.WS.Name, Targets: append([]EffectorTarget{}, in.F.Effector.Targets...),
		ClusterCIDRs: append([]string{}, in.C.ClusterCIDRs...)}
}

// ProxyConfig is the pair's ConfigMap: `proxy`'s config file, the Effector's, and the per-run
// Repos. Each container mounts only its own keys of it.
func ProxyConfig(in Input, pf PairFacts) (*corev1.ConfigMap, error) {
	repos := pf.Repos
	if repos == nil {
		repos = []RepoEntry{}
	}
	p, err := json.Marshal(ComposeProxyFile(in, pf))
	if err != nil {
		return nil, err
	}
	e, err := json.Marshal(ComposeEffectorFile(in))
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
