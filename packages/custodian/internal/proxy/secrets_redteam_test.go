package proxy

// Verification of the Basic swap against the report "red-team v0.12.0", L-5 (Track A, 2026-12-20):
// `password == val` in secrets.go compares a password that the Sandbox wrote with the value of a
// Held secret. Run:
//
//	cd packages/custodian && go test ./internal/proxy -run "RedteamL5|RedteamA6" -v

import (
	"encoding/base64"
	"strings"
	"testing"
	"time"
)

// The time of the compare, in process: a guess of another length, a guess whose first byte is
// wrong, and a guess whose last byte is wrong. This is the size of the timing signal that the
// report names. It LOGS and asserts nothing: a difference of nanoseconds is far below what a client
// sees through TLS and HTTP.
func TestRedteamL5TimeOfTheCompareOfAHandedBackPair(t *testing.T) {
	val := strings.Repeat("s", 39) + "X"
	s := testSecret(t, "G", val, func(s *secret) { s.basic = true })
	pair := func(p string) string { return "Basic " + base64.StdEncoding.EncodeToString([]byte("u:"+p)) }
	for name, guess := range map[string]string{
		"another length":   strings.Repeat("s", 20),
		"first byte wrong": "Z" + val[1:],
		"last byte wrong":  val[:39] + "Z",
		"right":            val,
	} {
		v := pair(guess)
		r := testing.Benchmark(func(b *testing.B) {
			for b.Loop() {
				_, _, _ = s.swap(v)
			}
		})
		t.Logf("%-17s %6.1f ns/op", name, float64(r.T.Nanoseconds())/float64(r.N))
	}
}

// The handed-back pair is also a test of a guess that needs no timing: `proxy` forwards a Basic pair
// whose password is the value, and answers each other pair itself. So Workspace code can test
// guesses of the value of a `basic` Held secret against `proxy` alone: the bound host sees no wrong
// guess, so its lockout and its rate limit do not apply. The invariant: the guesses are bounded.
// Beyond guessBurst wrong pairs, a pair gets 429 before any compare, and one compare comes back each
// second; a right pair gives its compare back, so it is not slowed by itself.
func TestRedteamA6ABasicPairIsAGuessOracleWithNoBound(t *testing.T) {
	r := newRig(t, nil)
	c := r.client(false)
	pair := func(u, p string) string { return "Basic " + base64.StdEncoding.EncodeToString([]byte(u+":"+p)) }
	// A client that sends only right pairs is never slowed.
	for i := range 3 * guessBurst {
		if code, _, _ := r.do(c, "GET", "https://git.test/lfs", map[string]string{"Authorization": pair("u", "ghp-real")}); code != 200 {
			t.Fatalf("right pair %d: %d", i, code)
		}
	}
	before := len(r.up.got())
	n, compared, bounded := 0, 0, 0
	start := time.Now()
	for time.Since(start) < 2*time.Second {
		code, _, _ := r.do(c, "GET", "https://git.test/lfs", map[string]string{"Authorization": pair("u", "guess-"+itoa(n))})
		n++
		switch code {
		case 429:
			bounded++
		case 200:
		default:
			compared++
		}
	}
	elapsed := time.Since(start).Seconds()
	wrongUpstream := len(r.up.got()) - before
	t.Logf("%d wrong guesses on one connection in %.1f s: %d compared and refused, %d refused by the bound, "+
		"%d reached the bound host", n, elapsed, compared, bounded, wrongUpstream)
	if most := guessBurst + int(elapsed*guessRate) + 1; compared > most {
		t.Errorf("proxy compared %d wrong guesses with the value in %.1f s; want at most %d", compared, elapsed, most)
	}
	if wrongUpstream != 0 {
		t.Errorf("%d wrong guesses reached the bound host", wrongUpstream)
	}
}
