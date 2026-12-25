/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bytes"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
)

// A Custodian gives the cache a capability: a text that the operator signs when it composes the
// pair's config, and that names the Repos of that pair's Workspace (ADR-0051). The cache serves a
// request only for a Repo that the request's capability names, so a Custodian cannot ask the cache
// for the Repo of another Workspace, also when its `proxy` or its Effector is not what jr2 wrote.

// HeaderCapability carries the capability of the Custodian on each request to the cache. `proxy`
// sets it after it removed each header of this name that its Sandbox sent, and the Effector sets it
// on its fetch from the cache alone.
const HeaderCapability = "Jr2-Capability"

// CapabilityVersion is the version of the capability's payload.
const CapabilityVersion = 1

// capabilityContext is the text before the payload's bytes in what the key signs, so that a
// signature of this key on another kind of message is never a capability.
const capabilityContext = "jr2-cache-capability-v1\n"

// maxCapability bounds the text of a capability that the cache reads. The cache's header bound
// (16 KiB) holds it.
const maxCapability = 12 << 10

// maxCapabilityRepos bounds the identities of one capability.
const maxCapabilityRepos = 256

// ErrCapabilityTooLarge is the error of SignCapability for a capability that the cache and the
// Custodian refuse to read: more than maxCapabilityRepos identities, or a text longer than
// maxCapability bytes.
var ErrCapabilityTooLarge = errors.New("the capability is larger than the cache reads")

// Capability is the payload of a capability, in the order of its JSON fields.
type Capability struct {
	V         int      `json:"v"`
	Namespace string   `json:"namespace"`
	Pair      string   `json:"pair"`
	Repos     []string `json:"repos"`
}

// SignCapability is the text of a capability of the pair: base64url(payload) + "." +
// base64url(signature), with no padding. The identities are sorted, each one time. A capability
// that the cache and the Custodian refuse to read is ErrCapabilityTooLarge, so the operator refuses
// the Workspace at compose and never writes a pair whose Custodian fails when it starts.
func SignCapability(key ed25519.PrivateKey, namespace, pair string, identities []string) (string, error) {
	if len(key) != ed25519.PrivateKeySize {
		return "", errors.New("the capability key is not an Ed25519 private key")
	}
	if namespace == "" || pair == "" || len(identities) == 0 {
		return "", errors.New("a capability names a namespace, a pair and at least one Repo")
	}
	repos := slices.Clone(identities)
	slices.Sort(repos)
	repos = slices.Compact(repos)
	if len(repos) > maxCapabilityRepos {
		return "", fmt.Errorf("%w: it names %d Repos, and the bound is %d", ErrCapabilityTooLarge, len(repos), maxCapabilityRepos)
	}
	payload, err := json.Marshal(Capability{V: CapabilityVersion, Namespace: namespace, Pair: pair, Repos: repos})
	if err != nil {
		return "", err
	}
	sig := ed25519.Sign(key, append([]byte(capabilityContext), payload...))
	enc := base64.RawURLEncoding
	text := enc.EncodeToString(payload) + "." + enc.EncodeToString(sig)
	if len(text) > maxCapability {
		return "", fmt.Errorf("%w: its text is %d bytes, and the bound is %d", ErrCapabilityTooLarge, len(text), maxCapability)
	}
	return text, nil
}

// ParseCapabilityKey reads the config's `capabilityKey`: the standard base64 of the 32 bytes of an
// Ed25519 public key.
func ParseCapabilityKey(s string) (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(s)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, errors.New("capabilityKey is not the base64 of the 32 bytes of an Ed25519 public key")
	}
	return ed25519.PublicKey(raw), nil
}

// ReadCapabilityKey reads the operator's signing key: a PEM file of a PKCS #8 Ed25519 private key,
// as `jr2 up` writes it into the Secret `jr2-capability-key`.
func ReadCapabilityKey(path string) (ed25519.PrivateKey, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	block, _ := pem.Decode(raw)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, fmt.Errorf("%s holds no PEM block of a PKCS #8 private key", path)
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("%s: %v", path, err)
	}
	key, ok := k.(ed25519.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("%s holds a private key that is not Ed25519", path)
	}
	return key, nil
}

// readCapability is the payload of a capability text, or the reason of a refusal. It checks in this
// order: the cache has a key, the text exists and reads, the signature verifies with the config's
// key, the version is 1, and the namespace is the cache's own. The caller then checks that the
// request's Repo is one that the payload names. A reason names the step that failed, and never
// holds the text.
func (s *Server) readCapability(text string) (Capability, string) {
	if s.capKey == nil {
		return Capability{}, "capability: the cache's config has no capabilityKey, so the cache serves no request (ADR-0051)"
	}
	if text == "" {
		return Capability{}, "capability: the request carries no " + HeaderCapability + " header"
	}
	enc := base64.RawURLEncoding
	p64, s64, ok := strings.Cut(text, ".")
	var payload, sig []byte
	var err error
	if ok && len(text) <= maxCapability {
		payload, err = enc.DecodeString(p64)
		if err == nil {
			sig, err = enc.DecodeString(s64)
		}
	}
	if !ok || len(text) > maxCapability || err != nil || len(sig) != ed25519.SignatureSize {
		return Capability{}, "capability: the " + HeaderCapability + " header does not read as a capability"
	}
	if !ed25519.Verify(s.capKey, append([]byte(capabilityContext), payload...), sig) {
		return Capability{}, "capability: the signature does not verify with the cache's capabilityKey"
	}
	var c Capability
	dec := json.NewDecoder(bytes.NewReader(payload))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&c); err != nil || dec.More() {
		return Capability{}, "capability: the signed payload does not read"
	}
	if c.V != CapabilityVersion {
		return Capability{}, fmt.Sprintf("capability: version %d is not %d", c.V, CapabilityVersion)
	}
	if c.Namespace != s.cfg.Namespace {
		return Capability{}, "capability: it is for another namespace than the cache's own"
	}
	if len(c.Repos) > maxCapabilityRepos {
		return Capability{}, "capability: it names more Repos than the cache reads"
	}
	return c, ""
}
