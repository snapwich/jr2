/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Config is the file that `jr2 up` gives the cache, in a ConfigMap that the
// pod mounts. It holds names only: no value of a credential (ADR-0051).
type Config struct {
	// Credentials is the list of `git.credentials`: each entry's match, and
	// the names of the Secrets that hold its clone credentials. The pod
	// mounts each named Secret at `<SecretsDir>/<name>/`.
	Credentials []CredentialEntry `json:"credentials"`
}

// CredentialEntry is one entry of `git.credentials`, as the cache reads it.
type CredentialEntry struct {
	// Match is a prefix on the identity, or "*".
	Match string `json:"match"`
	// TokenSecret names the entry's clone Secret (`jr2-git-<hash of
	// match>`), with Flux's keys `username` and `password`. Empty when the
	// entry has no token, or when its variable was unset at `jr2 up`.
	TokenSecret string `json:"tokenSecret,omitempty"`
	// SSHSecret names the Secret of the entry's deploy key, with Flux's keys
	// `identity` and, optionally, `known_hosts`.
	SSHSecret string `json:"sshSecret,omitempty"`
}

// secretName is the shape of a Kubernetes object name, so that a name in the
// config cannot be a path that leaves SecretsDir.
var secretName = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$`)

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
	for i, e := range c.Credentials {
		if e.Match == "" {
			return Config{}, fmt.Errorf("%s: credentials[%d] has no match", path, i)
		}
		for _, name := range []string{e.TokenSecret, e.SSHSecret} {
			if name != "" && !secretName.MatchString(name) {
				return Config{}, fmt.Errorf("%s: credentials[%d] names the Secret %q, which is not an object name", path, i, name)
			}
		}
	}
	return c, nil
}

// entryFor is the entry whose match is the longest prefix of the identity,
// "*" at length 0, the first in the list on a tie: the Orchestrator's
// matchCredential. ok is false when no entry matches.
func (c Config) entryFor(identity string) (CredentialEntry, bool) {
	best, length := CredentialEntry{}, -1
	for _, e := range c.Credentials {
		n := -1
		if e.Match == "*" {
			n = 0
		} else if strings.HasPrefix(identity, e.Match) {
			n = len(e.Match)
		}
		if n > length {
			best, length = e, n
		}
	}
	return best, length >= 0
}

// The keys of a clone Secret: Flux's names, so a Flux or Argo user reuses the
// Secret they have (ADR-0051).
const (
	secretKeyUsername   = "username"
	secretKeyPassword   = "password"
	secretKeyIdentity   = "identity"
	secretKeyKnownHosts = "known_hosts"
	// envUsername and envPassword carry an https credential to the helper,
	// so the token is never in argv or on disk outside its mount.
	envUsername      = "JR2_GIT_USERNAME"
	envPassword      = "JR2_GIT_PASSWORD"
	credentialHelper = `!f() { echo "username=$` + envUsername + `"; echo "password=$` + envPassword + `"; }; f`
)

// errNoSecret is a credential that the entry names and the pod does not hold.
var errNoSecret = errors.New("the entry's Secret is not mounted")

// credentialEnv is the environment of each git and git-lfs that the cache
// runs against the Repo's remote. The url's scheme picks the entry's field;
// an entry with no Secret for that scheme, or no entry, gives an anonymous
// fetch. For a token, the helper answers for the Repo's own origin alone, and
// git follows no redirect, so the token never reaches another origin
// (ADR-0051). The cache reads only that entry's Secret.
func (s *Server) credentialEnv(r Repo) ([]string, error) {
	env := []string{"GIT_TERMINAL_PROMPT=0", "GIT_SSH_COMMAND=ssh -o BatchMode=yes -o StrictHostKeyChecking=yes " +
		"-o UserKnownHostsFile=/dev/null -o IdentitiesOnly=yes -F /dev/null"}
	entry, ok := s.cfg.entryFor(r.Identity)
	if !ok {
		return append(env, "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=http.followRedirects", "GIT_CONFIG_VALUE_0=false"), nil
	}
	switch r.Scheme {
	case schemeHTTPS:
		// A token goes over https alone: over http it would be the token
		// in the clear. An http url is fetched with no credential.
		if entry.TokenSecret == "" {
			break
		}
		dir := filepath.Join(s.opts.SecretsDir, entry.TokenSecret)
		password, err := os.ReadFile(filepath.Join(dir, secretKeyPassword))
		if err != nil {
			return nil, fmt.Errorf("%w: %s (%v)", errNoSecret, entry.TokenSecret, err)
		}
		username, _ := os.ReadFile(filepath.Join(dir, secretKeyUsername))
		return append(env,
			envUsername+"="+strings.TrimSpace(string(username)),
			envPassword+"="+strings.TrimSpace(string(password)),
			"GIT_CONFIG_COUNT=2",
			"GIT_CONFIG_KEY_0=credential."+r.origin()+".helper",
			"GIT_CONFIG_VALUE_0="+credentialHelper,
			"GIT_CONFIG_KEY_1=http.followRedirects",
			"GIT_CONFIG_VALUE_1=false",
		), nil
	case schemeSSH:
		if entry.SSHSecret == "" {
			break
		}
		dir := filepath.Join(s.opts.SecretsDir, entry.SSHSecret)
		key, err := os.ReadFile(filepath.Join(dir, secretKeyIdentity))
		if err != nil {
			return nil, fmt.Errorf("%w: %s (%v)", errNoSecret, entry.SSHSecret, err)
		}
		// ssh refuses a key file that its group can read, and a Secret's
		// mount with an fsGroup is one. So the key is copied into a file of
		// the pod's scratch folder that only the cache's user reads.
		identity := filepath.Join(s.opts.ScratchDir, "ssh", entry.SSHSecret)
		if len(key) > 0 && key[len(key)-1] != '\n' {
			key = append(key, '\n')
		}
		if err := writePrivate(identity, key); err != nil {
			return nil, err
		}
		// A Secret with known_hosts pins the host. With none, ssh accepts the
		// host's key at first contact into a file of the cache's own volume,
		// which is the old cache agent's stance; the volume keeps it across a
		// restart.
		knownHosts, strict := filepath.Join(s.opts.StateDir(), "known_hosts"), "accept-new"
		if _, err := os.Stat(filepath.Join(dir, secretKeyKnownHosts)); err == nil {
			knownHosts, strict = filepath.Join(dir, secretKeyKnownHosts), "yes"
		}
		env[1] = fmt.Sprintf("GIT_SSH_COMMAND=ssh -i %s -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile=%s "+
			"-o StrictHostKeyChecking=%s -F /dev/null", identity, knownHosts, strict)
	}
	return append(env, "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=http.followRedirects", "GIT_CONFIG_VALUE_0=false"), nil
}

// writePrivate writes a file that only the cache's user can read, whether or
// not it existed.
func writePrivate(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return err
	}
	return os.Chmod(path, 0o600)
}
