// Package identity is the Effector's part of a Custodian (ADR-0058, ADR-0068, ADR-0084): the
// `effector` container's key pair, the certificate that only carries its key, the TLS of its two
// listeners, and `GET /keys`, where the operator reads its public key.
//
//   - The key pair (Kept): made at the first start of the container and kept in `JR2_KEY_DIR`, a
//     memory volume that only this container mounts, so a restart of the container keeps the key and
//     a new pod has a new one. The Instance Effector makes no key: `jr2 up` gives it one, in the
//     file of the same name.
//   - `GET :8082/keys` (ServeKeys), by plain HTTP: `{"effector":"<base64 raw Ed25519 public key>"}`.
//     A public key is no secret. Every other request there is 404, and no body is read.
//   - The Orchestrator's listener on 8444 (OrchestratorTLS): TLS 1.3, where the client MUST prove
//     `JR2_ORCHESTRATOR_KEY`. A handshake that does not prove it ends before any request is read:
//     no 401, no 404, no body (ADR-0068, "The wire is mutual TLS, and no bearer").
//   - The guest agents' listener on 7444 (GuestTLS): TLS 1.3 with the Effector's key as the
//     server's. The guest agent proves no key; it gives a random value (package guestwire).
//
// A certificate only carries a key (ADR-0058): the peer compares the key with the one it was given,
// and reads no name, no date and no issuer. The certificate is the one that `key-cert.ts` makes in
// TypeScript (subject `CN=jr2`, issuer `CN=jr2 key`, signed by its own key, dates from 1970 to 9999),
// so the Orchestrator's OpenSSL check, whose anchor for a pinned key has the subject `CN=jr2 key`,
// accepts it when the pinned key signed it.
package identity

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// pemPrivateKey is the PEM type of a PKCS#8 private key.
const pemPrivateKey = "PRIVATE KEY"

// The ports of the `effector` container of a Custodian: the names that every part of jr2 shares
// (ADR-0058, ADR-0084).
const (
	// KeysPort is where the operator reads the public key, by plain HTTP.
	KeysPort = 8082
	// OrchestratorPort is where the Orchestrator dials the Effector, with mutual TLS.
	OrchestratorPort = 8444
	// GuestPort is where a guest agent dials the Effector: a Sandbox's, and a Command pod's.
	GuestPort = 7444
	// HealthPort is the loopback port of `/healthz`, for the exec probe
	// (`jr2-probe http http://127.0.0.1:8083/healthz`).
	HealthPort = 8083
)

// InstancePlacement is the placement of the Instance Custodian (ADR-0058).
const InstancePlacement = "instance"

// KeyFile is the file of the key pair in JR2_KEY_DIR: an Ed25519 private key, PKCS#8 PEM.
const KeyFile = "effector.key"

// maxKeyFile bounds the read of the key file: a PKCS#8 PEM of an Ed25519 key is about 120 bytes.
const maxKeyFile = 4096

// Env is the env of the `effector` container of a Custodian, checked.
type Env struct {
	// Placement is the Workspace object's name, or `instance`.
	Placement string
	// OrchestratorKey is the Orchestrator's public key for this placement.
	OrchestratorKey ed25519.PublicKey
	// KeyDir is the memory volume where the key pair is kept.
	KeyDir string
	// GuestValue is the value that the Sandbox's guest agent gives to this Effector: the operator
	// derives it from the Workspace object's value, and it is not the value that the Harness's
	// listener accepts (ADR-0084). Empty for `instance`.
	GuestValue string
	// Ports are the four ports, as Ports gives them.
	Ports Ports
}

// Ports are the ports where the Effector of a Custodian listens.
type Ports struct{ Keys, Health, Orchestrator, Guest int }

var placementPattern = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$`)

// ValuePattern is what a guest agent's value may hold (package guest).
var ValuePattern = regexp.MustCompile(`^[A-Za-z0-9._~+/=-]{1,200}$`)

// EnvOf reads the Custodian env, or nil when JR2_PLACEMENT is not set: the Effector then does not
// serve. It authenticates the Orchestrator by mutual TLS alone. An error names in one line
// the value that is missing or wrong: an Effector that cannot check the Orchestrator's key must not
// serve (ADR-0058).
func EnvOf(getenv func(string) string) (*Env, error) {
	placement := getenv("JR2_PLACEMENT")
	if placement == "" {
		return nil, nil
	}
	if len(placement) > 253 || !placementPattern.MatchString(placement) {
		return nil, fmt.Errorf("JR2_PLACEMENT %q is not a Workspace object's name or `instance`", placement)
	}
	key, err := ParseRawKey(getenv("JR2_ORCHESTRATOR_KEY"))
	if err != nil {
		return nil, errors.New("JR2_ORCHESTRATOR_KEY is not set, or it is not 32 raw bytes in base64: the Effector " +
			"cannot check the Orchestrator's key, and a wire it cannot check lets any pod that reaches it start an " +
			"Effect (ADR-0058, ADR-0068)")
	}
	dir := getenv("JR2_KEY_DIR")
	if !filepath.IsAbs(dir) {
		return nil, errors.New("JR2_KEY_DIR is not set to an absolute path: the Effector has no place to keep its " +
			"key (ADR-0058)")
	}
	value := getenv("JR2_GUEST_VALUE")
	if placement != InstancePlacement && !ValuePattern.MatchString(value) {
		return nil, errors.New("JR2_GUEST_VALUE is not set, or is not 1 to 200 characters of [A-Za-z0-9._~+/=-]: " +
			"the Effector of a Sandbox's Custodian cannot know its guest agent (ADR-0084)")
	}
	if placement == InstancePlacement {
		value = ""
	}
	ports, err := PortsOf(getenv("JR2_TEST_PORTS"))
	if err != nil {
		return nil, err
	}
	return &Env{Placement: placement, OrchestratorKey: key, KeyDir: dir, GuestValue: value, Ports: ports}, nil
}

// PortsOf is the shared ports, unless given names four others as `keys,health,orchestrator,guest`
// (0 is a port that the kernel gives). Only a test sets JR2_TEST_PORTS, as for the Harness.
func PortsOf(given string) (Ports, error) {
	if given == "" {
		return Ports{Keys: KeysPort, Health: HealthPort, Orchestrator: OrchestratorPort, Guest: GuestPort}, nil
	}
	parts := strings.Split(given, ",")
	if len(given) > 64 || len(parts) != 4 {
		return Ports{}, errors.New("JR2_TEST_PORTS is not four ports as keys,health,orchestrator,guest")
	}
	n := make([]int, 4)
	for i, p := range parts {
		v, err := strconv.Atoi(p)
		if err != nil || v < 0 || v > 65535 {
			return Ports{}, errors.New("JR2_TEST_PORTS is not four ports as keys,health,orchestrator,guest")
		}
		n[i] = v
	}
	return Ports{Keys: n[0], Health: n[1], Orchestrator: n[2], Guest: n[3]}, nil
}

var rawKeyPattern = regexp.MustCompile(`^[A-Za-z0-9+/]{43}=$`)

// ParseRawKey reads a public key as an env gives it: the raw 32 bytes, base64.
func ParseRawKey(value string) (ed25519.PublicKey, error) {
	value = strings.TrimSpace(value)
	if !rawKeyPattern.MatchString(value) {
		return nil, errors.New("not 32 raw bytes in base64")
	}
	raw, err := base64.StdEncoding.DecodeString(value)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, errors.New("not 32 raw bytes in base64")
	}
	return ed25519.PublicKey(raw), nil
}

// RawKey is a public key as a peer pins it: the raw 32 bytes, base64.
func RawKey(pub ed25519.PublicKey) string { return base64.StdEncoding.EncodeToString(pub) }

// Kept is the key pair in dir. With make (the Effector of a Sandbox's Custodian), a first start
// makes it and writes it with mode 0600, by a new file and a rename, so a start that dies in the
// write leaves no half key; a later start reads the same key. Then the file is opened with no
// symlink: the volume is the container's own. Without make (the Instance Effector, whose key
// `jr2 up` gives in a Secret), a missing key is an error, and the file may be a link, as each key
// of a Secret volume is. A file that is not one Ed25519 private key is an error: a key that changed
// under a live Custodian would be refused by the Orchestrator, so the start fails loudly.
func Kept(dir string, make bool) (ed25519.PrivateKey, error) {
	path := filepath.Join(dir, KeyFile)
	flags := os.O_RDONLY
	if make {
		flags |= syscall.O_NOFOLLOW
	}
	f, err := os.OpenFile(path, flags, 0)
	if err == nil {
		defer func() { _ = f.Close() }()
		raw, err := io.ReadAll(io.LimitReader(f, maxKeyFile+1))
		if err != nil {
			return nil, err
		}
		if len(raw) > maxKeyFile {
			return nil, fmt.Errorf("%s is larger than a key", path)
		}
		return parsePrivate(path, raw)
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if !make {
		return nil, fmt.Errorf("no key at %s: the Instance Effector is given its key, and makes none (ADR-0058)", path)
	}
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp(dir, "."+KeyFile+".")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return nil, err
	}
	if err := pem.Encode(tmp, &pem.Block{Type: pemPrivateKey, Bytes: der}); err != nil {
		_ = tmp.Close()
		return nil, err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return nil, err
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return nil, err
	}
	return priv, nil
}

func parsePrivate(path string, raw []byte) (ed25519.PrivateKey, error) {
	block, _ := pem.Decode(raw)
	if block == nil || block.Type != pemPrivateKey {
		return nil, fmt.Errorf("%s is not a PKCS#8 PEM private key (ADR-0058)", path)
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("%s is not a PKCS#8 private key (ADR-0058)", path)
	}
	priv, ok := key.(ed25519.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("%s is not an Ed25519 private key (ADR-0058)", path)
	}
	return priv, nil
}

// The names of a certificate that only carries a key (key-cert.ts): a leaf's subject, and the
// issuer that it names, which is the subject of each anchor that a peer makes for a pinned key.
const (
	LeafName   = "jr2"
	AnchorName = "jr2 key"
)

// Certificate is the TLS certificate of priv: a leaf whose only content of worth is the key.
func Certificate(priv ed25519.PrivateKey) (tls.Certificate, error) {
	serial := make([]byte, 16)
	if _, err := rand.Read(serial); err != nil {
		return tls.Certificate{}, err
	}
	serial[0] = (serial[0] & 0x7f) | 0x40
	template := &x509.Certificate{
		SerialNumber: new(big.Int).SetBytes(serial),
		Subject:      pkix.Name{CommonName: LeafName},
		// The peer reads no date: from 1970 to the last second of 9999 (RFC 5280's "no expiry").
		NotBefore: time.Unix(0, 0).UTC(),
		NotAfter:  time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC),
	}
	// The issuer is the anchor's name; the signer is the key itself, so the anchor that a peer
	// makes from the public key verifies it.
	parent := &x509.Certificate{Subject: pkix.Name{CommonName: AnchorName}}
	der, err := x509.CreateCertificate(rand.Reader, template, parent, priv.Public(), priv)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}, nil
}

// errNotOrchestrator is the refusal of a client that does not prove the Orchestrator's key.
var errNotOrchestrator = errors.New("the client did not prove the Orchestrator's key (ADR-0058)")

// OrchestratorTLS is the TLS of the Orchestrator's listener: TLS 1.3, this Effector's certificate,
// and a client certificate that MUST carry orchestrator. Go checks, in the handshake, that the
// client holds the private key of its certificate (CertificateVerify); VerifyConnection compares
// the key, so a client with no certificate or another key ends the handshake before any request is
// read. It gives no session ticket, and it refuses a resumed session: each connection proves the key
// again.
func OrchestratorTLS(own tls.Certificate, orchestrator ed25519.PublicKey) *tls.Config {
	return &tls.Config{
		MinVersion:             tls.VersionTLS13,
		MaxVersion:             tls.VersionTLS13,
		Certificates:           []tls.Certificate{own},
		ClientAuth:             tls.RequireAnyClientCert,
		SessionTicketsDisabled: true,
		VerifyConnection: func(cs tls.ConnectionState) error {
			if cs.DidResume || cs.Version != tls.VersionTLS13 || len(cs.PeerCertificates) == 0 {
				return errNotOrchestrator
			}
			if !SameKey(cs.PeerCertificates[0], orchestrator) {
				return errNotOrchestrator
			}
			return nil
		},
	}
}

// SameKey says whether cert carries the Ed25519 key want, compared in constant time.
func SameKey(cert *x509.Certificate, want ed25519.PublicKey) bool {
	if cert == nil {
		return false
	}
	got, ok := cert.PublicKey.(ed25519.PublicKey)
	return ok && len(got) == len(want) && subtle.ConstantTimeCompare(got, want) == 1
}

// GuestTLS is the TLS of the guest agents' listener: TLS 1.3, this Effector's certificate, and no
// client certificate. The guest agent pins the Effector's key; it proves none of its own.
func GuestTLS(own tls.Certificate) *tls.Config {
	return &tls.Config{
		MinVersion:             tls.VersionTLS13,
		MaxVersion:             tls.VersionTLS13,
		Certificates:           []tls.Certificate{own},
		ClientAuth:             tls.NoClientCert,
		SessionTicketsDisabled: true,
	}
}

// KeysHandler answers `GET /keys` with `{"effector":"<key>"}`, and every other request 404.
func KeysHandler(pub ed25519.PublicKey) http.Handler {
	body, err := json.Marshal(map[string]string{"effector": RawKey(pub)})
	if err != nil {
		panic(err) // A map of strings.
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/keys" || r.URL.RawQuery != "" || r.Method != http.MethodGet {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	})
}

// ServeKeys serves KeysHandler on ln until it closes.
func ServeKeys(ln net.Listener, pub ed25519.PublicKey) error {
	srv := &http.Server{Handler: KeysHandler(pub), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second,
		WriteTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8 << 10}
	return srv.Serve(ln)
}

// PrivateForms are the forms in which the scrubber matches the Effector's own private key
// (ADR-0068, `[secret:effector-key]`): its PEM file, its seed and its 64 bytes, each base64.
func PrivateForms(priv ed25519.PrivateKey) []string {
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return nil
	}
	pemText := string(pem.EncodeToMemory(&pem.Block{Type: pemPrivateKey, Bytes: der}))
	return []string{
		strings.TrimSpace(pemText),
		base64.StdEncoding.EncodeToString(der),
		base64.StdEncoding.EncodeToString(priv.Seed()),
		base64.StdEncoding.EncodeToString(priv),
	}
}
