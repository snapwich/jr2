/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Config is the file that `jr2 up` gives the cache, in a ConfigMap that the
// pod mounts. It holds names only: no value of a credential (ADR-0051).
type Config struct {
	// Credentials is the list of `git.credentials`: each entry's match, and
	// the folders that hold its clone credentials. The pod mounts each named
	// folder at `<SecretsDir>/<folder>/` (Shape.Credentials).
	Credentials []CredentialEntry `json:"credentials"`
	// ClusterCIDRs are the cluster's pod and Service CIDRs, which `jr2 up`
	// reads from the cluster. The cache's NetworkPolicy admits ingress alone,
	// so its dial guard is its only egress control: the guard refuses each
	// range as a private range, unless the config names the host exactly, as
	// the guard of each Custodian does (ADR-0059).
	ClusterCIDRs []string `json:"clusterCidrs"`
	// CapabilityKey is the standard base64 of the 32 bytes of the Ed25519
	// public key of the cluster's jr2 operator, whose private half is the
	// Secret `jr2-capability-key` of the operator's namespace. The cache
	// serves a request only with a capability that this key signed
	// (capability.go). Absent, the cache serves no request (ADR-0051).
	CapabilityKey string `json:"capabilityKey,omitempty"`
	// Namespace is the Instance's namespace: a capability for another
	// namespace is refused.
	Namespace string `json:"namespace,omitempty"`
}

// CredentialEntry is one entry of `git.credentials`, as the cache reads it.
type CredentialEntry struct {
	// Match is a prefix on the identity, or "*".
	Match string `json:"match"`
	// TokenFolder names the folder of the entry's token (`jr2-git-<hash of
	// match>`), with the one file `password`. Empty when the entry has no
	// token.
	TokenFolder string `json:"tokenFolder,omitempty"`
	// SSHFolder names the folder of the entry's deploy key, with the files
	// `identity` and, optionally, `known_hosts`: Flux's key names.
	SSHFolder string `json:"sshFolder,omitempty"`
}

// maxClusterCIDRs bounds `clusterCidrs`, as the operator's converged facts
// bound them.
const maxClusterCIDRs = 16

// folderName is the shape of a Kubernetes object name, so that a name in the
// config cannot be a path that leaves SecretsDir.
var folderName = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$`)

// LoadConfig reads and checks the config file.
func LoadConfig(path string) (Config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	var c Config
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&c); err != nil {
		return Config{}, fmt.Errorf("%s: %v", path, err)
	}
	if n := len(c.ClusterCIDRs); n < 1 || n > maxClusterCIDRs {
		return Config{}, fmt.Errorf("%s: clusterCidrs must hold 1 to %d ranges: the cache's dial guard refuses them (ADR-0059)", path, maxClusterCIDRs)
	}
	if _, err := parseCIDRs(c.ClusterCIDRs); err != nil {
		return Config{}, fmt.Errorf("%s: %v", path, err)
	}
	if c.CapabilityKey != "" {
		if _, err := ParseCapabilityKey(c.CapabilityKey); err != nil {
			return Config{}, fmt.Errorf("%s: %v", path, err)
		}
		if c.Namespace == "" {
			return Config{}, fmt.Errorf("%s: capabilityKey needs the Instance's namespace (namespace)", path)
		}
	}
	for i, e := range c.Credentials {
		if e.Match == "" {
			return Config{}, fmt.Errorf("%s: credentials[%d] has no match", path, i)
		}
		for _, name := range []string{e.TokenFolder, e.SSHFolder} {
			if name != "" && !folderName.MatchString(name) {
				return Config{}, fmt.Errorf("%s: credentials[%d] names the folder %q, which is not an object name", path, i, name)
			}
		}
	}
	return c, nil
}

// covers says whether a match that is not `*` covers an identity (ADR-0051): a prefix that ends
// where a path segment of the identity ends, as the Effector's gitclean.Matches reads it. So
// `github.com/org` covers `github.com/org/repo` and not `github.com/org-evil/repo`, and
// `git.example.com` covers neither `git.example.com.attacker.tld/x` nor `git.example.com:2222/x`.
func covers(identity, match string) bool {
	if match == "" || !strings.HasPrefix(identity, match) {
		return false
	}
	return len(identity) == len(match) || strings.HasSuffix(match, "/") || identity[len(match)] == '/'
}

// entryFor is the entry whose match is the longest that covers the identity,
// "*" at length 0, the first in the list on a tie: the Orchestrator's
// matchCredential. ok is false when no entry matches.
func (c Config) entryFor(identity string) (CredentialEntry, bool) {
	best, length := CredentialEntry{}, -1
	for _, e := range c.Credentials {
		n := -1
		if e.Match == "*" {
			n = 0
		} else if covers(identity, e.Match) {
			n = len(e.Match)
		}
		if n > length {
			best, length = e, n
		}
	}
	return best, length >= 0
}

// The files of a folder of clone credentials, and the user name that goes with
// a token (ADR-0051). A forge reads the token as the password of a Basic pair
// and takes any user name; this is the one that GitHub names, and the one of a
// push (packages/custodian/internal/pushkind HelperUser).
const (
	filePassword   = "password"
	fileIdentity   = "identity"
	fileKnownHosts = "known_hosts"
	tokenUser      = "x-access-token"
	// envUsername and envPassword carry an https credential to the helper,
	// so the token is never in argv or on disk outside its mount.
	envUsername      = "JR2_GIT_USERNAME"
	envPassword      = "JR2_GIT_PASSWORD"
	credentialHelper = `!f() { echo "username=$` + envUsername + `"; echo "password=$` + envPassword + `"; }; f`
)

// errNoSecret is a credential that the entry names and the pod does not hold.
var errNoSecret = errors.New("the Secret of the git.credentials entry, or its key, does not exist")

// credentialEnv is the environment and the git config of each git and
// git-lfs that the cache runs against the Repo's remote. The url's scheme
// picks the entry's field; an entry with no Secret for that scheme, or no
// entry, gives an anonymous fetch. For a token, the helper answers for the
// urls under the Repo's own path alone (credentialScopes), and git follows no
// redirect, so the token reaches no other origin, and no other repository of
// the same origin, such as an LFS server that an `.lfsconfig` names (ADR-0051). The cache reads only that entry's
// Secret. sshArgs are the options of ssh's command line past the key and the
// host keys; remoteEnv adds the address that the guard judged.
func (s *Server) credentialEnv(r Repo, token bool) (env []string, cfg [][2]string, sshArgs string, err error) {
	env = []string{"GIT_TERMINAL_PROMPT=0"}
	cfg = [][2]string{{"http.followRedirects", gitFalse}}
	sshArgs = "-o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/dev/null -o IdentitiesOnly=yes -F /dev/null"
	entry, ok := s.cfg.entryFor(r.Identity)
	if !ok {
		return env, cfg, sshArgs, nil
	}
	switch r.Scheme {
	case schemeHTTPS:
		// A token goes over https alone: over http it would be the token
		// in the clear. An http url is fetched with no credential.
		if entry.TokenFolder == "" || !token {
			break
		}
		// Read at each operation, so a value that the kubelet wrote into the
		// running pod is the one that the next clone or fetch spends.
		password, err := os.ReadFile(filepath.Join(s.opts.SecretsDir, entry.TokenFolder, filePassword))
		if err != nil {
			return nil, nil, "", fmt.Errorf("%w: match %q (%v)", errNoSecret, entry.Match, err)
		}
		env = append(env,
			envUsername+"="+tokenUser,
			envPassword+"="+strings.TrimSpace(string(password)))
		// git matches the helper's key against the url with its path. git-lfs
		// sends the path to `git credential fill` only when useHttpPath holds
		// for the url, so the same key sets it: with no path, a key with a path
		// matches nothing, and the Repo's own LFS server gets no token.
		for _, scope := range r.credentialScopes() {
			cfg = append(cfg,
				[2]string{"credential." + scope + ".helper", credentialHelper},
				[2]string{"credential." + scope + ".useHttpPath", "true"})
		}
	case schemeSSH:
		if entry.SSHFolder == "" {
			break
		}
		dir := filepath.Join(s.opts.SecretsDir, entry.SSHFolder)
		key, err := os.ReadFile(filepath.Join(dir, fileIdentity))
		if err != nil {
			return nil, nil, "", fmt.Errorf("%w: match %q (%v)", errNoSecret, entry.Match, err)
		}
		// ssh refuses a key file that its group can read, and a Secret's
		// mount with an fsGroup is one. So the key is copied into a file of
		// the pod's scratch folder that only the cache's user reads.
		identity := filepath.Join(s.opts.ScratchDir, "ssh", entry.SSHFolder)
		if len(key) > 0 && key[len(key)-1] != '\n' {
			key = append(key, '\n')
		}
		if err := writePrivate(identity, key); err != nil {
			return nil, nil, "", err
		}
		// A Secret with known_hosts pins the host. With none, ssh accepts the
		// host's key at first contact into a file of the cache's own volume,
		// which is the old cache agent's stance; the volume keeps it across a
		// restart.
		knownHosts, strict := filepath.Join(s.opts.StateDir(), "known_hosts"), "accept-new"
		if _, err := os.Stat(filepath.Join(dir, fileKnownHosts)); err == nil {
			knownHosts, strict = filepath.Join(dir, fileKnownHosts), "yes"
		}
		sshArgs = fmt.Sprintf("-i %s -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile=%s "+
			"-o StrictHostKeyChecking=%s -F /dev/null", identity, knownHosts, strict)
	}
	return env, cfg, sshArgs, nil
}

// remoteEnv is the environment of one remote operation on the Repo: its
// credential, and the dial guard on each connection (guard.go). git and
// git-lfs go through a connector of their own, which done stops; ssh goes to
// the address of the Repo's host that the guard judged.
func (s *Server) remoteEnv(ctx context.Context, r Repo) (env []string, done func(), err error) {
	return s.remoteEnvWith(ctx, r, true)
}

// remoteEnvWith is remoteEnv; with token false, an https Repo's token is not
// in it. An LFS fetch from a server outside the Repo's own path runs so:
// git-lfs asks for the credential of the Repo's git url for each LFS server
// of the same origin, whatever its path, so the helper's key cannot keep the
// token from it (ADR-0051).
func (s *Server) remoteEnvWith(ctx context.Context, r Repo, token bool) (env []string, done func(), err error) {
	env, cfg, sshArgs, err := s.credentialEnv(r, token)
	if err != nil {
		return nil, nil, err
	}
	policy := s.policyFor(r)
	host, port := hostPort(r)
	addrs, err := resolveGuarded(ctx, host, port, policy)
	if err != nil {
		return nil, nil, err
	}
	if r.Scheme == schemeSSH {
		alias := host
		if port != defaultPorts[schemeSSH] {
			alias = "[" + host + "]:" + port
		}
		sshArgs += fmt.Sprintf(" -o HostName=%s -o HostKeyAlias=%s", addrs[0].Unmap(), alias)
	}
	conn, err := startConnector(policy, s.log)
	if err != nil {
		return nil, nil, err
	}
	cfg = append(cfg, [2]string{"http.proxy", conn.url()})
	env = append(env, "GIT_SSH_COMMAND=ssh "+sshArgs, fmt.Sprintf("GIT_CONFIG_COUNT=%d", len(cfg)))
	for i, kv := range cfg {
		env = append(env, fmt.Sprintf("GIT_CONFIG_KEY_%d=%s", i, kv[0]), fmt.Sprintf("GIT_CONFIG_VALUE_%d=%s", i, kv[1]))
	}
	return env, conn.close, nil
}

// policyFor is the dial policy of the Repo's remote operations: a private
// address is permitted for the Repo's own host when the config names that
// host exactly (ADR-0059): a Repo that `jr2 up` stated as bound, or an entry
// whose match holds the whole host (`git.corp.example/`). A `*` entry, or a
// match that is part of a host, never reaches a private address, because the
// owner of the name, not the person who wrote the list, chooses its address.
func (s *Server) policyFor(r Repo) dialPolicy {
	p := dialPolicy{loopback: s.opts.AllowLoopback, cluster: s.cluster}
	if s.named(r) {
		p.namedHost, _ = hostPort(r)
	}
	return p
}

func (s *Server) named(r Repo) bool {
	if st, ok := s.readState(r.Key); ok && st.Bound {
		return true
	}
	e, ok := s.cfg.entryFor(r.Identity)
	return ok && e.Match != "*" && strings.Contains(e.Match, "/")
}

// hostPort is the host of the Repo, lower case, and its port, the scheme's
// default when the url names none.
func hostPort(r Repo) (string, string) {
	hp, _, _ := strings.Cut(r.Identity, "/")
	if h, p, err := net.SplitHostPort(hp); err == nil {
		return h, p
	}
	return hp, defaultPorts[r.Scheme]
}

// writePrivate writes a file that only the cache's user can read, whether or
// not it existed. It writes a temporary file of mode 0600 in the same folder
// and renames it over the path, so a reader sees the old key or the new one,
// never a part of one, and the file is never of a wider mode.
func writePrivate(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer func() { _ = os.Remove(name) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}
