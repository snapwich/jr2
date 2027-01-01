// Package guest is the guest agent (ADR-0058, ADR-0084): jr2's one program in a Sandbox. The
// Sandbox admits no connection, so the guest agent dials the Harness in its Custodian, and the
// Harness sends its calls on that connection: the guest protocol
// (proto/jr2/guest/v1/guest.proto, ADR-0088), which package spawner serves. The guest agent
// decides nothing and holds no secret. It serves each call that the Harness sends.
//
// The connection is TLS 1.3. The guest agent presents no certificate. It accepts the peer only when
// the leaf certificate's public key is Ed25519 and equal to the key that it was given: it reads no
// name, no date and no issuer, so it needs no CA and no clock (ADR-0058, "A certificate only
// carries a key"). TLS proves that the peer holds the private key of that public key. A peer with
// any other key gets no byte of the guest agent's own: the handshake fails before the hello.
//
// After the handshake the guest agent writes one Hello with the value that this listener accepts,
// which says which pod the connection is from (ADR-0084).
// Each listener has its own value, which the operator derives from the Workspace object's value:
// the Harness's container holds only its own, and the Effector's container only its own, so
// neither can give the hello that the other's listener accepts. Then it serves the
// peer's calls until the connection ends, for any reason, and dials again: after 100 ms, doubled to
// 5 s, and from 100 ms again after a connection that lived 10 s. It never exits because the
// Harness is away. The processes that it started run on.
//
// It also guards the memory of its container (package memguard, ADR-0061) from its start, and
// sends each kill to the Harness as a MemoryKill on the connection (Kills): while no connection is
// live, the kills wait in a bounded list and go after the next hello.
//
// The guest agent of a Sandbox has a SECOND connection, independent of the first: to the Effector of
// its Custodian (ADR-0068), which reads the Sandbox only as data on it (a ref, the objects of a push,
// the bytes of a file body). It is the same wire, with its own dial loop, its own pinned key and its
// own value, and the Effector's own bounds; no event goes on it. The guest agent of a Command pod has
// only this connection, with the value of its Command object, and it alone reads the pod's secret
// files (SecretsDir) for a Spawn's `secret_env`: the Effector sends the names of a command's
// secrets, never a value (ADR-0068). When that connection ends, each command that the Effector started there ends too
// (its spawns are AT_END_KILL): nothing runs in a Command pod that the Effector cannot read.
//
// Config is by env:
//
//	JR2_GUEST_HARNESS         host:port of the Harness's listener for the guest agent
//	JR2_GUEST_HARNESS_KEY     base64 of the Harness's raw 32-byte Ed25519 public key
//	JR2_GUEST_HARNESS_VALUE   the value that the Harness's listener accepts
//	JR2_GUEST_EFFECTOR        host:port of the Effector's listener for guest agents (port 7444)
//	JR2_GUEST_EFFECTOR_KEY    base64 of the Effector's raw 32-byte Ed25519 public key
//	JR2_GUEST_EFFECTOR_VALUE  the value that the Effector's listener accepts
//
// Each group is set whole or not at all, at least one group is set, and the two values differ.
package guest

import (
	"context"
	"crypto/ed25519"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"regexp"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/guestprobe"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
)

// The env names of the guest agent's config.
const (
	EnvHarness     = "JR2_GUEST_HARNESS"
	EnvKey         = "JR2_GUEST_HARNESS_KEY"
	EnvEffector    = "JR2_GUEST_EFFECTOR"
	EnvEffectorKey = "JR2_GUEST_EFFECTOR_KEY"
	// The value that each listener accepts (ADR-0084).
	EnvHarnessValue  = "JR2_GUEST_HARNESS_VALUE"
	EnvEffectorValue = "JR2_GUEST_EFFECTOR_VALUE"
)

// SecretsDir is where the operator mounts the secrets of a Command pod's command, one file each
// (ADR-0068).
const SecretsDir = "/run/jr2/secrets"

// The backoff of the dial: from MinBackoff, doubled to MaxBackoff, and from MinBackoff again after
// a connection that lived Healthy. Variables, so a test can make them short.
var (
	MinBackoff = 100 * time.Millisecond
	MaxBackoff = 5 * time.Second
	Healthy    = 10 * time.Second
	// DialTimeout bounds the TCP connect and the TLS handshake together.
	DialTimeout = 10 * time.Second
)

// valuePattern is what a value may hold (the Hello of guest.proto): each peer reads a hello of at most 256
// bytes.
var valuePattern = regexp.MustCompile(`^[A-Za-z0-9._~+/=-]{1,200}$`)

// Config is where the guest agent dials, the key that it accepts there, and the value it gives
// there. Harness, Key and HarnessValue are empty when the pod has no Harness (a Command pod);
// Effector, EffectorKey and EffectorValue are empty when it has no Effector to dial.
type Config struct {
	Harness       string
	Key           ed25519.PublicKey
	HarnessValue  string
	Effector      string
	EffectorKey   ed25519.PublicKey
	EffectorValue string
}

// ConfigFromEnv reads the config by getenv. An error says in one line which value is wrong.
func ConfigFromEnv(getenv func(string) string) (Config, error) {
	var c Config
	var err error
	if c.Harness, c.Key, err = pair(getenv, EnvHarness, EnvKey, "the Harness"); err != nil {
		return c, err
	}
	if c.Effector, c.EffectorKey, err = pair(getenv, EnvEffector, EnvEffectorKey, "the Effector"); err != nil {
		return c, err
	}
	if c.Harness == "" && c.Effector == "" {
		return c, fmt.Errorf("%s is not set: the guest agent dials the Harness at host:port (ADR-0084), "+
			"or the Effector alone with %s (ADR-0068)", EnvHarness, EnvEffector)
	}
	if c.Harness != "" {
		if c.HarnessValue, err = valueOf(getenv, EnvHarnessValue); err != nil {
			return c, err
		}
	}
	if c.Effector != "" {
		if c.EffectorValue, err = valueOf(getenv, EnvEffectorValue); err != nil {
			return c, err
		}
	}
	if c.HarnessValue != "" && c.HarnessValue == c.EffectorValue {
		return c, fmt.Errorf("%s and %s are the same: each listener has its own value (ADR-0084)",
			EnvHarnessValue, EnvEffectorValue)
	}
	return c, nil
}

// valueOf reads the value of one listener.
func valueOf(getenv func(string) string, name string) (string, error) {
	v := getenv(name)
	if !valuePattern.MatchString(v) {
		return "", fmt.Errorf("%s is not set, or is not 1 to 200 characters of [A-Za-z0-9._~+/=-]", name)
	}
	return v, nil
}

// pair reads one address and its key: both, or neither.
func pair(getenv func(string) string, addrName, keyName, who string) (string, ed25519.PublicKey, error) {
	addr, raw := getenv(addrName), getenv(keyName)
	if addr == "" && raw == "" {
		return "", nil, nil
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil || host == "" || port == "" {
		return "", nil, fmt.Errorf("%s %q is not host:port", addrName, addr)
	}
	if raw == "" {
		return "", nil, fmt.Errorf("%s is not set: the guest agent accepts only %s's key (ADR-0058)", keyName, who)
	}
	key, err := base64.StdEncoding.DecodeString(raw)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return "", nil, fmt.Errorf("%s is not base64 of a 32-byte Ed25519 public key", keyName)
	}
	return addr, ed25519.PublicKey(key), nil
}

// errNotPinned is the refusal of a peer whose key is not the pinned one: the Harness's, or the
// Effector's on the second connection.
func errNotPinned(who string) error {
	return fmt.Errorf("the peer's certificate does not carry %s Ed25519 key (ADR-0058)", who)
}

// tlsConfig accepts only a peer whose leaf certificate carries key, by TLS 1.3, with no
// certificate of its own. It has no ClientSessionCache, so the guest agent keeps no session: a
// resumed one would skip VerifyPeerCertificate (ADR-0058).
func tlsConfig(key ed25519.PublicKey, who string) *tls.Config {
	errNotHarness := errNotPinned(who)
	return &tls.Config{
		MinVersion: tls.VersionTLS13,
		MaxVersion: tls.VersionTLS13,
		// No CA, no name, no date: VerifyPeerCertificate compares the key alone (ADR-0058).
		InsecureSkipVerify: true, //nolint:gosec // the key is pinned below
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			if len(rawCerts) == 0 {
				return errNotHarness
			}
			leaf, err := x509.ParseCertificate(rawCerts[0])
			if err != nil {
				return errNotHarness
			}
			got, ok := leaf.PublicKey.(ed25519.PublicKey)
			if !ok || len(got) != len(key) || subtle.ConstantTimeCompare(got, key) != 1 {
				return errNotHarness
			}
			return nil
		},
	}
}

// Hello is the first frame on each connection. value is one that ConfigFromEnv takes.
func Hello(value string) []byte {
	frame, err := guestframe.AtHarness.Encode(&guestpb.FromGuest{
		Call: new(uint32(0)), Frame: &guestpb.FromGuest_Hello{Hello: &guestpb.Hello{Value: &value}},
	})
	if err != nil {
		panic(err) // A value of at most 200 bytes always fits.
	}
	return frame
}

// Run dials the Harness, serves and dials again until ctx ends. It returns only then. live, when
// not nil, is true while a connection is held: from the hello to its end (Held, ADR-0063).
func Run(ctx context.Context, cfg Config, opts spawner.Options, stderr io.Writer, live ...*atomic.Bool) {
	opts.Peer = guestframe.AtHarness
	loop(ctx, cfg, "the Harness's", opts, stderr, first(live))
}

// RunEffector dials the Effector, serves and dials again until ctx ends, as Run does for the
// Harness: its own loop, its own backoff, its own key (ADR-0068). opts should carry no Attach: the
// memory kills go to the Harness alone.
func RunEffector(ctx context.Context, cfg Config, opts spawner.Options, stderr io.Writer, live ...*atomic.Bool) {
	opts.Peer = guestframe.AtEffector
	loop(ctx, Config{Harness: cfg.Effector, Key: cfg.EffectorKey, HarnessValue: cfg.EffectorValue}, "the Effector's",
		opts, stderr, first(live))
}

func first(live []*atomic.Bool) *atomic.Bool {
	if len(live) == 0 {
		return nil
	}
	return live[0]
}

// Held is what the guest agent answers its probe (package guestprobe, ADR-0063): whether it holds
// each connection that its config names.
type Held struct {
	wantHarness, wantEffector bool
	Harness, Effector         atomic.Bool
}

// NewHeld is the Held of cfg: a pair that cfg does not set is not waited for.
func NewHeld(cfg Config) *Held {
	return &Held{wantHarness: cfg.Harness != "", wantEffector: cfg.Effector != ""}
}

// State is the probe's answer: guestprobe.Ready, or `waiting:` and the connections that are not
// held.
func (h *Held) State() string {
	var waiting []string
	if h.wantHarness && !h.Harness.Load() {
		waiting = append(waiting, "the Harness's connection")
	}
	if h.wantEffector && !h.Effector.Load() {
		waiting = append(waiting, "the Effector's connection")
	}
	if len(waiting) == 0 {
		return guestprobe.Ready
	}
	return "waiting: " + strings.Join(waiting, " and ")
}

// loop dials the peer that cfg's Harness, Key and HarnessValue name: RunEffector puts the
// Effector's group there.
func loop(ctx context.Context, cfg Config, who string, opts spawner.Options, stderr io.Writer, live *atomic.Bool) {
	backoff := MinBackoff
	for ctx.Err() == nil {
		lived, err := once(ctx, cfg, who, opts, stderr, live)
		if lived >= Healthy {
			backoff = MinBackoff
		}
		if ctx.Err() != nil {
			return
		}
		// A connection that ended with no error has reason=ended; one that failed has its error=.
		var reason any
		if err == nil {
			reason = "ended"
		}
		logline.Write(stderr, "guest", "action", "redial", "addr", cfg.Harness, "wait", backoff,
			"reason", reason, "error", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, MaxBackoff)
	}
}

// Once makes one connection and serves it until it ends. It gives how long the connection lived
// after the handshake (zero when there was none), and why there was none.
func Once(ctx context.Context, cfg Config, opts spawner.Options, stderr io.Writer) (time.Duration, error) {
	return once(ctx, cfg, "the Harness's", opts, stderr, nil)
}

func once(ctx context.Context, cfg Config, who string, opts spawner.Options, stderr io.Writer,
	live *atomic.Bool) (time.Duration, error) {
	d := &tls.Dialer{
		NetDialer: &net.Dialer{Timeout: DialTimeout, KeepAlive: 15 * time.Second},
		Config:    tlsConfig(cfg.Key, who),
	}
	conn, err := d.DialContext(ctx, "tcp", cfg.Harness)
	if err != nil {
		return 0, fmt.Errorf("dial %s: %w", cfg.Harness, err)
	}
	born := time.Now()
	// Close ends a Serve that waits on a read, and each write that waits.
	stopped := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stopped()
	defer func() { _ = conn.Close() }()
	if _, err := conn.Write(Hello(cfg.HarnessValue)); err != nil {
		return time.Since(born), fmt.Errorf("the hello: %w", err)
	}
	if live != nil {
		live.Store(true)
		defer live.Store(false)
	}
	spawner.ServeWith(conn, conn, stderr, opts)
	return time.Since(born), nil
}

const prSetDumpable = 4

// NotDumpable makes this process not dumpable (PR_SET_DUMPABLE 0): no process of the Sandbox can
// ptrace it or open its /proc/<pid>/fd and write on the connection.
func NotDumpable() error {
	if _, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, prSetDumpable, 0, 0); errno != 0 {
		return fmt.Errorf("prctl(PR_SET_DUMPABLE, 0): %w", errno)
	}
	return nil
}
