/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"time"
)

// GuestValues are the two values that the guest agent of a Sandbox gives, one to each listener of
// its Custodian (ADR-0084): HMAC-SHA256 with the Workspace object's value as the key, over
// `jr2-guest/harness` and over `jr2-guest/effector`, base64url with no padding (43 characters of
// the guest agent's alphabet). The `harness` container holds only the first and the `effector`
// container only the second, so neither container can give the hello that the other's listener
// accepts. No container of the Custodian holds the Workspace object's value itself.
func GuestValues(value string) (harness, effector string) {
	derive := func(message string) string {
		m := hmac.New(sha256.New, []byte(value))
		m.Write([]byte(message))
		return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
	}
	return derive("jr2-guest/harness"), derive("jr2-guest/effector")
}

// CustodianPublished is what a Custodian's containers publish to the operator (ADR-0058, ADR-0059).
type CustodianPublished struct {
	// Harness is the Harness's Ed25519 public key, base64 of the raw 32 bytes.
	Harness string
	// Effector is the Effector's Ed25519 public key, base64 of the raw 32 bytes (ADR-0068).
	Effector string
	// CA is the PEM certificate of the Sandbox's CA.
	CA string
}

// KeyReader reads what a Custodian pod publishes, at the pod's address. It is a seam: the tests
// give their own.
type KeyReader interface {
	Read(ctx context.Context, podIP string) (CustodianPublished, error)
}

// The bounds of one read: a Custodian is jr2's code, but its address is on the cluster's network,
// and ADR-0058 records that whoever answers there is not authenticated.
const (
	maxKeysBody = 16 << 10
	maxCAPEM    = 8 << 10
	keyTimeout  = 5 * time.Second
)

// HTTPKeyReader reads `GET :8080/keys` of `harness`, `GET :8081/keys` of `proxy` and
// `GET :8082/keys` of `effector`, in plain HTTP, with no proxy and no redirect, each answer
// bounded and checked.
type HTTPKeyReader struct {
	Client *http.Client
}

// NewHTTPKeyReader is an HTTPKeyReader with a client of its own.
func NewHTTPKeyReader() *HTTPKeyReader {
	return &HTTPKeyReader{Client: &http.Client{
		Timeout:   keyTimeout,
		Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true, MaxResponseHeaderBytes: 8 << 10, ResponseHeaderTimeout: keyTimeout},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("a redirect is refused")
		},
	}}
}

// Read reads the three answers.
func (r *HTTPKeyReader) Read(ctx context.Context, podIP string) (CustodianPublished, error) {
	var out CustodianPublished
	if net.ParseIP(podIP) == nil {
		return out, fmt.Errorf("the Custodian pod's address %q is not an IP address", podIP)
	}
	var h struct {
		Harness string `json:"harness"`
	}
	if err := r.get(ctx, podIP, PortHarnessKeys, &h); err != nil {
		return out, fmt.Errorf("harness: %w", err)
	}
	var p struct {
		CA string `json:"ca"`
	}
	if err := r.get(ctx, podIP, PortProxyKeys, &p); err != nil {
		return out, fmt.Errorf("proxy: %w", err)
	}
	var e struct {
		Effector string `json:"effector"`
	}
	if err := r.get(ctx, podIP, PortEffectorKeys, &e); err != nil {
		return out, fmt.Errorf("effector: %w", err)
	}
	out = CustodianPublished{Harness: h.Harness, Effector: e.Effector, CA: p.CA}
	return out, CheckPublished(out)
}

func (r *HTTPKeyReader) get(ctx context.Context, ip string, port int, into any) error {
	u := "http://" + net.JoinHostPort(ip, strconv.Itoa(port)) + "/keys"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	resp, err := r.Client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s answered %d", u, resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxKeysBody+1))
	if err != nil {
		return err
	}
	if len(body) > maxKeysBody {
		return fmt.Errorf("GET %s answered more than %d bytes", u, maxKeysBody)
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(into); err != nil {
		return fmt.Errorf("GET %s answered no valid JSON: %w", u, err)
	}
	return nil
}

// CheckPublished checks the shape of what a Custodian published: two Ed25519 keys of 32 bytes
// that differ, and one PEM certificate of a CA.
func CheckPublished(p CustodianPublished) error {
	if err := CheckEd25519(p.Harness); err != nil {
		return fmt.Errorf("the Harness's key: %w", err)
	}
	if err := CheckEd25519(p.Effector); err != nil {
		return fmt.Errorf("the Effector's key: %w", err)
	}
	if p.Harness == p.Effector {
		// One key pair per container that the Orchestrator calls (ADR-0058).
		return errors.New("the Harness and the Effector publish one key")
	}
	if len(p.CA) == 0 || len(p.CA) > maxCAPEM {
		return fmt.Errorf("the Sandbox's CA is empty or above %d bytes", maxCAPEM)
	}
	block, rest := pem.Decode([]byte(p.CA))
	if block == nil || block.Type != "CERTIFICATE" || len(bytes.TrimSpace(rest)) != 0 {
		return errors.New("the Sandbox's CA is not one PEM certificate")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return fmt.Errorf("the Sandbox's CA does not parse: %w", err)
	}
	if !cert.IsCA || !cert.BasicConstraintsValid {
		return errors.New("the Sandbox's CA certificate is not a CA")
	}
	return nil
}

// CheckEd25519 checks a base64 Ed25519 public key.
func CheckEd25519(b64 string) error {
	raw, err := base64.StdEncoding.Strict().DecodeString(b64)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return errors.New("not base64 of a 32-byte Ed25519 public key")
	}
	return nil
}
