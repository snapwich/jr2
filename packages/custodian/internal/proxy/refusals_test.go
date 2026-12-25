package proxy

import (
	"crypto/tls"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strings"
	"testing"
)

// The counts of `proxy`'s refusals on the Harness's listener (ADR-0087).

// refusals reads RouteRefusals on the Harness's listener of the rig.
func (r *rig) refusals(t *testing.T) Refusals {
	t.Helper()
	res, err := http.Get("http://" + r.srv.Addr("harness") + RouteRefusals)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	b, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "application/json" {
		t.Fatalf("%s: %d %q", RouteRefusals, res.StatusCode, b)
	}
	var out Refusals
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&out); err != nil {
		t.Fatalf("%s: %q: %v", RouteRefusals, b, err)
	}
	return out
}

var bootForm = regexp.MustCompile(`^[0-9a-f]{16}$`)

// A new `proxy` counts 0 of each, with a random boot; the body has the four keys that the Harness
// reads; another method gets 405; the Sandbox cannot reach the route.
func TestRefusalsRoute(t *testing.T) {
	r := newRig(t, nil)
	got := r.refusals(t)
	if !bootForm.MatchString(got.Boot) || got.Egress != 0 || got.DNS != 0 || got.DialGuard != 0 {
		t.Fatalf("a new proxy: %+v", got)
	}
	res, err := http.Get("http://" + r.srv.Addr("harness") + RouteRefusals)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	var keys map[string]any
	if err := json.Unmarshal(b, &keys); err != nil || len(keys) != 4 || keys["boot"] == nil || keys["egress"] == nil ||
		keys["dns"] == nil || keys["dialGuard"] == nil {
		t.Fatalf("the body %q", b)
	}
	res, err = http.Post("http://"+r.srv.Addr("harness")+RouteRefusals, "text/plain", nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != 405 || res.Header.Get("Allow") != "GET" {
		t.Fatalf("POST: %d", res.StatusCode)
	}
	// The route is the Harness's: on an Intercepted host of the Sandbox it is a path of that host,
	// which goes to the host.
	if code, _, _ := r.do(r.client(false), "GET", "https://open.test"+RouteRefusals, nil); code != 200 ||
		r.up.last(t).Path != RouteRefusals {
		t.Fatalf("the Sandbox's request: %d", code)
	}
	// A second start has another boot.
	if other := newRig(t, nil).refusals(t); other.Boot == got.Boot {
		t.Fatalf("two starts have the boot %s", got.Boot)
	}
}

// Each site counts in its own figure: the Egress list on TLS and on plain HTTP, the resolver apart,
// and the dial guard on TLS and on plain HTTP. A refusal that is not of those (a method, a path) is
// in none.
func TestRefusalsAreCountedAtEachSite(t *testing.T) {
	r := newRig(t, nil)
	boot := r.refusals(t).Boot
	want := Refusals{Boot: boot}
	check := func(what string) {
		t.Helper()
		if got := r.refusals(t); got != want {
			t.Fatalf("after %s: %+v, want %+v", what, got, want)
		}
	}

	// server.go: a TLS name that is not on the Egress list.
	if _, err := tls.Dial("tcp", r.srv.Addr("tls"), &tls.Config{ServerName: "evil.test", InsecureSkipVerify: true}); err == nil {
		t.Fatal("evil.test passed")
	}
	want.Egress++
	check("TLS not-listed")

	// forward.go: a plain HTTP Host that is not on the Egress list. Its body does not change.
	if code, body, _ := r.do(r.client(false), "GET", "http://evil.test/", nil); code != 403 ||
		body != "jr2 custodian: evil.test is not on the Egress list on port 80\n" {
		t.Fatalf("HTTP not-listed: %d %q", code, body)
	}
	want.Egress++
	check("HTTP not-listed")

	// dns.go: a name that is not on the list, apart from the Egress count. Its answer does not
	// change. A query of another class is not a refusal of the list.
	for range 3 {
		if a := udpAsk(t, r.srv.Addr("dns"), query("evil.test", typeA)); rcode(a) != rcodeNXDom {
			t.Fatalf("rcode %d", rcode(a))
		}
	}
	want.DNS += 3
	check("DNS not-listed")
	q := query("tunnel.test", typeA)
	q[len(q)-1] = 3 // class CH
	if a := udpAsk(t, r.srv.Addr("dns"), q); rcode(a) != rcodeRefused {
		t.Fatalf("class CH: rcode %d", rcode(a))
	}
	check("DNS class")

	// server.go: a tunnel whose address the dial guard refuses.
	if _, err := tls.Dial("tcp", r.srv.Addr("tls"), &tls.Config{ServerName: "meta.wild.test", InsecureSkipVerify: true}); err == nil ||
		!strings.Contains(err.Error(), "access denied") {
		t.Fatalf("TLS guard: %v", err)
	}
	want.DialGuard++
	check("TLS guard")

	// forward.go: a plain HTTP call whose address the dial guard refuses. Its body does not change.
	if code, body, _ := r.do(r.client(false), "GET", "http://lan.wild.test/", nil); code != 403 ||
		body != "jr2 custodian: lan.wild.test has an address that the dial guard refuses\n" {
		t.Fatalf("HTTP guard: %d %q", code, body)
	}
	want.DialGuard++
	check("HTTP guard")

	// Refusals of another kind count in none.
	if code, _, _ := r.do(r.client(false), "TRACE", "https://open.test/", nil); code != 405 {
		t.Fatalf("TRACE: %d", code)
	}
	if code, _, _ := r.do(r.client(false), "GET", "http://open.test/", nil); code != 403 {
		t.Fatalf("an Intercepted host over HTTP: %d", code)
	}
	check("other refusals")
}

// forward.go: a request to a host that is an Intercepted host for its Repos alone, at a path of no
// Repo of the Workspace, is an Egress list refusal.
func TestARefusalOfARepoHostIsCounted(t *testing.T) {
	r := newRepoRig(t, nil)
	before := r.refusals(t)
	code, body, _ := r.do(r.client(false), "GET", "https://git.repo.test/acme/other.git/HEAD", nil)
	if code != 403 || !strings.Contains(body, "not on the Egress list") {
		t.Fatalf("%d %q", code, body)
	}
	if got := r.refusals(t); got.Egress != before.Egress+1 || got.DNS != before.DNS || got.DialGuard != before.DialGuard {
		t.Fatalf("%+v, then %+v", before, got)
	}
}

// Each refusal is counted, also one whose log line the limit of RefusalsPerSecond held back.
func TestRefusalsPastTheLogLimitAreCounted(t *testing.T) {
	r := newRig(t, nil)
	const n = RefusalsPerSecond * 3
	for range n {
		udpAsk(t, r.srv.Addr("dns"), query("evil.test", typeA))
	}
	if got := r.refusals(t); got.DNS != n {
		t.Fatalf("dns %d, want %d", got.DNS, n)
	}
	if lines := strings.Count(r.log.String(), "reason=not-listed"); lines >= n {
		t.Fatalf("%d lines: the limit held none back, so the test shows nothing", lines)
	}
}
