package proxy

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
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
	sandbox bool

	mu    sync.Mutex
	stamp fileStamp
	value string
	err   error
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

// swap is the swap of one header value (ADR-0059): the Stand-in alone, one auth scheme and the
// Stand-in, or a Basic pair whose password is the Stand-in becomes the value. For a secret that
// rides Basic, a pair whose password is already the value is carried unchanged: the bound host
// handed it back (an LFS action). Nothing else is rewritten. need says whether the Stand-in was
// there, so a bad value can be refused only for a request that needs it.
func (s *secret) swap(v string) (out string, need bool, err error) {
	if v == s.standIn {
		val, err := s.Value()
		return val, true, err
	}
	scheme, rest, ok := strings.Cut(v, " ")
	if !ok || !isScheme(scheme) {
		return "", false, errNoSwap
	}
	if rest == s.standIn {
		val, err := s.Value()
		return scheme + " " + val, true, err
	}
	if !strings.EqualFold(scheme, "basic") || len(rest) > 4096 {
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
	if s.basic {
		if val, err := s.Value(); err == nil && password == val {
			return v, true, nil
		}
	}
	return "", false, errNoSwap
}

func isScheme(s string) bool {
	if s == "" || len(s) > 32 {
		return false
	}
	c := s[0]
	if (c < 'A' || c > 'Z') && (c < 'a' || c > 'z') {
		return false
	}
	for _, c := range []byte(s) {
		if (c < 'A' || c > 'Z') && (c < 'a' || c > 'z') && (c < '0' || c > '9') && !strings.ContainsRune("._~+/-", rune(c)) {
			return false
		}
	}
	return true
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
