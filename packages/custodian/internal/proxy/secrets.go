package proxy

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

// MaxValueBytes bounds the file of one value.
const MaxValueBytes = 64 << 10

// secret is one Held secret and the last value read from its file.
type secret struct {
	name    string
	standIn string
	file    string
	hosts   []hostPort
	headers []string
	paths   []string
	basic   bool
	scheme  string
	sandbox bool

	mu    sync.Mutex
	stamp fileStamp
	value string
	err   error

	// guesses bounds the compares of a Basic pair with the value (guessBucket).
	guessOnce sync.Once
	guesses   *bucket
}

// The bound of the compares of a Basic pair with the value of a `basic` secret. `proxy` forwards a
// pair whose password is the value (the bound host handed it back) and answers each other pair
// itself, so without a bound Workspace code could test guesses of the value at the speed of
// `proxy`, and the bound host's own lockout would see none. A pair that is the value gives its
// compare back, so a client that sends only right pairs is never slowed: the bound takes only
// wrong pairs, guessBurst at once and then guessRate each second, for the one Sandbox of this
// `proxy`.
const (
	guessBurst = 16
	guessRate  = 1
)

// errGuessBound: the compare of a Basic pair waits, because too many wrong pairs came.
var errGuessBound = errors.New("too many Basic credentials that are not the value came")

func (s *secret) guessBucket() *bucket {
	s.guessOnce.Do(func() { s.guesses = newBucket(guessRate, guessBurst) })
	return s.guesses
}

// sameValue says whether a is b, in a time that does not depend on where they differ, nor on
// their lengths.
func sameValue(a, b string) bool {
	x, y := sha256.Sum256([]byte(a)), sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(x[:], y[:]) == 1
}

type fileStamp struct {
	mod  time.Time
	size int64
	ok   bool
}

// Value reads the value again when its file changed (the kubelet swaps the file of a Secret's
// volume, ADR-0059). While a value is bad, the error names the secret and the cause, never the
// value: the old value is never spent.
func (s *secret) Value() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fi, err := os.Stat(s.file)
	var st fileStamp
	if err == nil {
		st = fileStamp{mod: fi.ModTime(), size: fi.Size(), ok: true}
	}
	if s.stamp.ok && st == s.stamp {
		return s.value, s.err
	}
	s.stamp = st
	s.value, s.err = readValue(s.name, s.file)
	return s.value, s.err
}

// readValue reads one value: one trailing \n or \r\n is taken off, and a value that is missing,
// empty, or has a byte outside 0x20–0x7E is refused (ADR-0059).
func readValue(name, file string) (string, error) {
	f, err := os.Open(file)
	if err != nil {
		return "", fmt.Errorf("the value of %s is missing", name)
	}
	defer func() { _ = f.Close() }()
	b, err := io.ReadAll(io.LimitReader(f, MaxValueBytes+1))
	if err != nil {
		return "", fmt.Errorf("the value of %s cannot be read", name)
	}
	if len(b) > MaxValueBytes {
		return "", fmt.Errorf("the value of %s is larger than %d bytes", name, MaxValueBytes)
	}
	v := strings.TrimSuffix(string(b), "\n")
	v = strings.TrimSuffix(v, "\r")
	if v == "" {
		return "", fmt.Errorf("the value of %s is empty", name)
	}
	for _, c := range []byte(v) {
		if c < 0x20 || c > 0x7e {
			return "", fmt.Errorf("the value of %s has a byte outside 0x20-0x7E", name)
		}
	}
	return v, nil
}

// errNoSwap: the header holds no form of this secret's Stand-in.
var errNoSwap = errors.New("no swap")

// TokenSchemes are the schemes that the swap changes for a secret that states no scheme of its own
// (ADR-0059): the common schemes whose credential is the raw token, with no signature and no
// encoding, so that the Stand-in can stand where the token stands. `Bearer` is OAuth 2.0's
// (RFC 6750); `Token` is what `gh` and GitHub's API take; `ApiKey` and `Bot` are what common APIs
// (Elastic, Discord) take; `SSWS` is Okta's. packages/custodian/testdata/token-schemes.json holds the same
// list, with the cases that a test of the swap reads.
var TokenSchemes = []string{"Bearer", "Token", "ApiKey", "Bot", "SSWS"}

// asciiEqualFold says whether a and b are equal when ASCII case is ignored. strings.EqualFold also
// folds a few non-ASCII runes to ASCII letters (the Kelvin sign to `k`), and a scheme is ASCII.
func asciiEqualFold(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range len(a) {
		x, y := a[i], b[i]
		if 'A' <= x && x <= 'Z' {
			x += 'a' - 'A'
		}
		if 'A' <= y && y <= 'Z' {
			y += 'a' - 'A'
		}
		if x != y {
			return false
		}
	}
	return true
}

// tokenScheme says whether the swap changes this scheme and the Stand-in: the secret's own scheme
// when it states one, else a scheme of TokenSchemes; in any case.
func (s *secret) tokenScheme(scheme string) bool {
	if s.scheme != "" {
		return asciiEqualFold(scheme, s.scheme)
	}
	return slices.ContainsFunc(TokenSchemes, func(t string) bool { return asciiEqualFold(scheme, t) })
}

// swap is the swap of one header value (ADR-0059). It changes only these forms:
//
//   - the Stand-in alone becomes the value, for a secret that states no `scheme`;
//   - a scheme of TokenSchemes (in any case), one space, and the Stand-in becomes the scheme, as
//     the caller sent it, one space, and the value; for a secret that states its `scheme`, that
//     scheme alone, in place of the list;
//   - for a secret that states `basic`, a Basic pair whose password is the Stand-in becomes the
//     pair with the value as its password, and a pair whose password is already the value is
//     carried unchanged: the bound host handed it back (an LFS action).
//
// A secret that states its `scheme` names the one form that its host takes, so the bare Stand-in
// and the list's other schemes are no swap for it. Each other form is no swap (errNoSwap): another
// scheme with the Stand-in, two spaces or a tab after the scheme, a Stand-in in a longer word, a
// Basic pair of a secret that does not state `basic`, and `Basic` and a bare Stand-in. The caller
// then removes the header or refuses the request, so the upstream gets neither the Stand-in nor
// the value in a form that the config does not state. need says whether the Stand-in was there in
// a form that is swapped, so a bad value can be refused only for a request that needs it.
func (s *secret) swap(v string) (out string, need bool, err error) {
	if v == s.standIn && s.scheme == "" {
		val, err := s.Value()
		return val, true, err
	}
	scheme, rest, ok := strings.Cut(v, " ")
	if !ok {
		return "", false, errNoSwap
	}
	if rest == s.standIn && s.tokenScheme(scheme) {
		val, err := s.Value()
		return scheme + " " + val, true, err
	}
	if !s.basic || !asciiEqualFold(scheme, "basic") || len(rest) > 4096 {
		return "", false, errNoSwap
	}
	pair, err := base64.StdEncoding.Strict().DecodeString(rest)
	if err != nil {
		return "", false, errNoSwap
	}
	user, password, ok := strings.Cut(string(pair), ":")
	if !ok {
		return "", false, errNoSwap
	}
	if password == s.standIn {
		val, err := s.Value()
		if err != nil {
			return "", true, err
		}
		return scheme + " " + base64.StdEncoding.EncodeToString([]byte(user+":"+val)), true, nil
	}
	// The compare takes a place of the bound before it is made, so that no number of pairs at one
	// time can test more guesses than the bound: a pair that is the value gives it back.
	guesses := s.guessBucket()
	if !guesses.take() {
		return "", true, errGuessBound
	}
	if val, err := s.Value(); err == nil && sameValue(password, val) {
		guesses.give()
		return v, true, nil
	}
	return "", false, errNoSwap
}

// pathAllowed says whether the secret may be sent to the path p (already normal).
func (s *secret) pathAllowed(p string) bool {
	if len(s.paths) == 0 {
		return true
	}
	for _, a := range s.paths {
		if p == a || (strings.HasPrefix(p, a) && (strings.HasSuffix(a, "/") || p[len(a)] == '/')) {
			return true
		}
	}
	return false
}
