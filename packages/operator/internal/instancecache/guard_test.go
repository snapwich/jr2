/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// TestTheDialGuardJudgesEachAddress: the ranges of ADR-0059, as the cache's
// guard reads them.
func TestTheDialGuardJudgesEachAddress(t *testing.T) {
	open := dialPolicy{}
	named := dialPolicy{namedHost: "git.corp.example"}
	for _, c := range []struct {
		ip, host string
		p        dialPolicy
		refused  bool
	}{
		{"140.82.112.3", "github.com", open, false},
		{"127.0.0.1", "x", named, true},
		{"::1", "x", named, true},
		{"::ffff:127.0.0.1", "x", named, true},
		{"169.254.169.254", "x", named, true},
		{"fd00:ec2::254", "git.corp.example", named, true},
		{"fe80::1", "x", named, true},
		{"0.0.0.0", "x", named, true},
		{"0.1.2.3", "x", named, true},
		{"10.0.0.5", "evil.example", open, true},
		{"192.168.1.10", "evil.example", open, true},
		{"172.16.0.1", "evil.example", open, true},
		{"100.64.0.1", "evil.example", open, true},
		{"fd12::1", "evil.example", open, true},
		{"::ffff:10.0.0.5", "evil.example", open, true},
		{"64:ff9b::a00:5", "evil.example", open, true},
		{"2002:a00:5::1", "evil.example", open, true},
		{"64:ff9b::7f00:1", "git.corp.example", named, true},
		// The IPv4-compatible form and the local-use NAT64 prefix.
		{"::a00:5", "evil.example", open, true},
		{"::7f00:1", "git.corp.example", named, true},
		{"::a9fe:a9fe", "git.corp.example", named, true},
		{"64:ff9b:1::a00:5", "evil.example", open, true},
		{"64:ff9b:1:a00:5::", "evil.example", open, true},
		// The IPv4-compatible form names no real host, also with a public
		// IPv4 address in it.
		{"::8c52:7003", "github.com", open, true},
		// A private address of the host that the config names exactly.
		{"10.0.0.5", "git.corp.example", named, false},
		{"10.0.0.5", "other.corp.example", named, true},
	} {
		got := c.p.refuse(netip.MustParseAddr(c.ip), "443", c.host) != ""
		if got != c.refused {
			t.Errorf("%s for %s with %+v: refused=%v, want %v", c.ip, c.host, c.p.namedHost, got, c.refused)
		}
	}
	for _, h := range []string{"2130706433", "127.1", "0x7f.0.0.1", "0x7f000001", "017700000001", "10.1", "a.0x10"} {
		if !numericHost(h) {
			t.Errorf("numericHost(%q) = false", h)
		}
	}
	for _, h := range []string{"github.com", "127.0.0.1", "10.0.0.5", "a1.example", "1a"} {
		if numericHost(h) {
			t.Errorf("numericHost(%q) = true", h)
		}
	}
}

// TestTheDialGuardRefusesThePodsOwnAddresses: a dial to an address of one of
// the pod's own interfaces reaches each listener of the pod, so the guard
// refuses it, also for the host that the config names exactly, and in the
// dial itself; when it cannot read the pod's addresses, it refuses each one,
// as packages/custodian/internal/dialguard does (ADR-0059, ADR-0051).
func TestTheDialGuardRefusesThePodsOwnAddresses(t *testing.T) {
	ownIP := netip.MustParseAddr("10.244.1.17")
	own := func() ([]netip.Addr, error) { return []netip.Addr{ownIP, netip.MustParseAddr("fd00:10:244::17")}, nil }
	const host = "git.corp.example"
	for _, ip := range []string{"10.244.1.17", "::ffff:10.244.1.17", "fd00:10:244::17", "64:ff9b::af4:111"} {
		p := dialPolicy{namedHost: host, own: own}
		if p.refuse(netip.MustParseAddr(ip), "443", host) == "" {
			t.Errorf("the pod's own address %s is permitted for the host that the config names", ip)
		}
	}
	p := dialPolicy{namedHost: host, own: own}
	if r := p.refuse(netip.MustParseAddr("10.244.1.18"), "443", host); r != "" {
		t.Errorf("another private address of the named host is refused: %s", r)
	}
	if err := p.dialer(host).Control("tcp", "10.244.1.17:443", nil); err == nil {
		t.Error("the dial's Control permits the pod's own address")
	}
	broken := dialPolicy{own: func() ([]netip.Addr, error) { return nil, errors.New("no interfaces") }}
	if broken.refuse(netip.MustParseAddr("140.82.112.3"), "443", "github.com") == "" {
		t.Error("a guard that cannot read the pod's addresses permits a dial")
	}
	// The zero policy reads the addresses of this process's interfaces.
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range addrs {
		pfx, err := netip.ParsePrefix(a.String())
		if err != nil || pfx.Addr().IsLoopback() || pfx.Addr().IsLinkLocalUnicast() {
			continue
		}
		if (dialPolicy{namedHost: host}).refuse(pfx.Addr(), "443", host) == "" {
			t.Errorf("the interface address %s is permitted", pfx.Addr())
		}
	}
}

// TestTheCachesConnectorDialsOnlyWhatTheGuardPermits: the connector that
// git and git-lfs dial through refuses a CONNECT and an absolute-form request
// to an address that the guard refuses, and makes no connection for it.
func TestTheCachesConnectorDialsOnlyWhatTheGuardPermits(t *testing.T) {
	var hits atomic.Int32
	internal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = fmt.Fprint(w, "INTERNAL")
	}))
	defer internal.Close()
	u, _ := url.Parse(internal.URL)
	for _, permit := range []bool{false, true} {
		c, err := startConnector(dialPolicy{loopback: func(string) bool { return permit }}, t.Log)
		if err != nil {
			t.Fatal(err)
		}
		for _, req := range []string{
			"CONNECT " + u.Host + " HTTP/1.1\r\nHost: " + u.Host + "\r\n\r\n",
			"GET " + internal.URL + "/x HTTP/1.1\r\nHost: " + u.Host + "\r\n\r\n",
			"GET /x HTTP/1.1\r\nHost: " + u.Host + "\r\n\r\n",
			"CONNECT 2130706433:" + u.Port() + " HTTP/1.1\r\nHost: x\r\n\r\n",
		} {
			conn, err := net.Dial("tcp", c.ln.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			_, _ = fmt.Fprint(conn, req)
			res, err := http.ReadResponse(bufio.NewReader(conn), nil)
			_ = conn.Close()
			if err != nil {
				t.Fatalf("%q: %v", req, err)
			}
			first := strings.SplitN(req, " ", 2)[1]
			wantOK := permit && !strings.HasPrefix(first, "/") && !strings.HasPrefix(first, "2130706433")
			if (res.StatusCode == 200) != wantOK {
				t.Fatalf("permit=%v %q gave %d", permit, req, res.StatusCode)
			}
		}
		c.close()
		if !permit && hits.Load() != 0 {
			t.Fatalf("a refused dial reached the internal server %d times", hits.Load())
		}
	}
}

// TestAnLFSServerOrARepoOnAnInternalAddressIsNotDialed: the finding of the
// red team. A Repo's `.lfsconfig` named a server on the cache's own loopback,
// the cache POSTed to it, and the server's words came back to the Sandbox in
// the batch answer. Now the dial guard refuses the server's address before
// git-lfs runs, and no request reaches it. A per-run url on a private
// address, and a host that is a number, are refused the same way.
func TestAnLFSServerOrARepoOnAnInternalAddressIsNotDialed(t *testing.T) {
	requireLFS(t)
	var hits atomic.Int32
	internal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", lfsMediaType)
		w.WriteHeader(404)
		_, _ = fmt.Fprintf(w, `{"message":"INTERNAL-SECRET-42 from %s"}`, r.URL.Path)
	}))
	defer internal.Close()
	iu, _ := url.Parse(internal.URL)
	w := newWorld(t)
	ru, _ := url.Parse(w.remote.srv.URL)
	oid := strings.Repeat("ab", 32)
	for i, lfsURL := range []string{
		internal.URL + "/admin/api",
		"http://localhost:" + ru.Port() + "/org/app.git/info/lfs",
		"http://2130706433:" + iu.Port() + "/admin/api",
	} {
		name := fmt.Sprintf("org/app%d", i)
		work := w.remote.repo(name)
		write(t, filepath.Join(work, ".lfsconfig"), []byte("[lfs]\n\turl = "+lfsURL+"\n"))
		write(t, filepath.Join(work, "gone.bin"), fmt.Appendf(nil, "%s\noid sha256:%s\nsize 10\n", lfsPointerVersion, oid))
		run(t, work, "add", ".")
		run(t, work, "commit", "-q", "-m", "an LFS server inside")
		run(t, work, "push", "-q", "origin", "main")
		run(t, "", "ls-remote", w.route(name))
		code, body := w.post("/"+name+".git/info/lfs/objects/batch", lfsMediaType,
			fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":10}]}`, oid), nil)
		if code != 200 || strings.Contains(body, "INTERNAL") || !strings.Contains(body, `"code":502`) ||
			(!strings.Contains(body, "dial guard") && !strings.Contains(body, "the cache's own pod")) {
			t.Fatalf("an .lfsconfig with %s gave %d %s", lfsURL, code, body)
		}
	}
	if n := hits.Load(); n != 0 {
		t.Fatalf("the internal server got %d requests", n)
	}

	// A per-run url on a private address, with the scaffold's "*" entry:
	// refused before git runs, so the answer is at once.
	code, body := w.direct("GET", "/org/app.git/info/refs?service=git-upload-pack",
		map[string]string{HeaderRepo: "http://10.255.255.1/org/app.git", "Git-Protocol": "version=2"}, nil)
	if code != 502 || !strings.Contains(body, "dial guard") || !strings.Contains(body, "private") {
		t.Fatalf("a per-run url on a private address gave %d %s", code, body)
	}
	// A number that the resolver reads as the remote's loopback address,
	// though the remote's own port is permitted.
	for _, host := range []string{"2130706433", "127.1", "0x7f.0.0.1"} {
		before := w.remote.total()
		code, body := w.direct("GET", "/org/app.git/info/refs?service=git-upload-pack",
			map[string]string{HeaderRepo: "http://" + host + ":" + ru.Port() + "/org/app.git",
				"Git-Protocol": "version=2"}, nil)
		if code != 403 || w.remote.total() != before {
			t.Fatalf("the host %s gave %d %s, and %d requests", host, code, body, w.remote.total()-before)
		}
	}
}

// TestTheGuardLooksUpANameAsItIsWritten: the cache's pod has the cluster's
// search list, so a name with no trailing dot is first asked under the
// pod's own domains, where a Service of the cluster can answer for it. The
// guard looks up each name with its trailing dot.
func TestTheGuardLooksUpANameAsItIsWritten(t *testing.T) {
	var asked []string
	old := lookupNetIP
	lookupNetIP = func(_ context.Context, _, host string) ([]netip.Addr, error) {
		asked = append(asked, host)
		return []netip.Addr{netip.MustParseAddr("140.82.112.3")}, nil
	}
	t.Cleanup(func() { lookupNetIP = old })
	for _, h := range []string{"github.com", "github.com.", "seed"} {
		if _, err := resolveGuarded(context.Background(), h, "443", dialPolicy{}); err != nil {
			t.Fatal(err)
		}
	}
	if strings.Join(asked, " ") != "github.com. github.com. seed." {
		t.Fatalf("the names asked: %v", asked)
	}
	if fqdn("10.0.0.5") != "10.0.0.5" || fqdn("::1") != "::1" {
		t.Fatal("an address is kept as it is")
	}
}

// TestAnSSHLFSServerIsTheReposOwnHost: `.lfsconfig` can name an ssh LFS
// server on the host of an ssh Repo's url alone (ADR-0051), on any port of
// it; ssh then connects to the address that the guard judged for the Repo
// (HostName), and checks the host key of the Repo's host (HostKeyAlias), so
// the Repo's key goes to no other host.
func TestAnSSHLFSServerIsTheReposOwnHost(t *testing.T) {
	repo, err := ParseRepo("ssh://git@git.example.com/org/app.git")
	if err != nil {
		t.Fatal(err)
	}
	https, err := ParseRepo("https://git.example.com/org/app.git")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		raw  string
		repo Repo
		ok   bool
	}{
		{"ssh://git@git.example.com/org/app.git", repo, true},
		{"ssh://git@git.example.com:2222/org/app.git", repo, true},
		{"git@git.example.com:org/app.git", repo, true},
		{"ssh://git@other.example.com/org/app.git", repo, false},
		{"git@other.example.com:org/app.git", repo, false},
		{"ssh://git@git.example.com/org/app.git", https, false},
		{"https://lfs.example.com/x", repo, true},
		{"file:///cache/x", repo, false},
		{"/cache/x", repo, false},
	} {
		if got := lfsServerAllowed(c.raw, c.repo); got != c.ok {
			t.Errorf("%s for %s: %v, want %v", c.raw, c.repo.URL, got, c.ok)
		}
	}
}

// TestTheDialGuardRefusesEachAddressWithAZone: an address with a zone is in
// no prefix (netip.Prefix.Contains is false for it), and it is not equal to
// the same address with no zone, so each range check misses it. The guard
// refuses it before any range check, also for the host that the config names
// exactly: as an address that it judges, as a literal host, and as the
// answer of a lookup.
func TestTheDialGuardRefusesEachAddressWithAZone(t *testing.T) {
	zoned := []string{"::1%lo", "fd00:ec2::254%eth0", "fe80::1%eth0", "64:ff9b::a9fe:a9fe%eth0", "fc00::1%eth0",
		"2606:4700::1111%eth0"}
	host := "git.corp.example"
	p := dialPolicy{namedHost: host, loopback: func(string) bool { return true }}
	for _, s := range zoned {
		ip := netip.MustParseAddr(s)
		if p.refuse(ip, "443", host) == "" {
			t.Errorf("%s passed the guard for the host that the config names exactly", s)
		}
		if _, err := resolveGuarded(context.Background(), s, "443", p); err == nil {
			t.Errorf("the literal host %s passed", s)
		}
		old := lookupNetIP
		lookupNetIP = func(context.Context, string, string) ([]netip.Addr, error) { return []netip.Addr{ip}, nil }
		_, err := resolveGuarded(context.Background(), host, "443", p)
		lookupNetIP = old
		if err == nil {
			t.Errorf("a name that resolves to %s passed", s)
		}
		ctl := p.dialer(host).Control
		if err := ctl("tcp6", netip.AddrPortFrom(ip, 443).String(), nil); err == nil {
			t.Errorf("the dialer's Control passed %s", s)
		}
	}
}

// TestTheGuardIsTheSharedTable: packages/custodian/testdata/dial-guard.cases.json is
// the one table of the dial guard's ranges, which packages/custodian/internal/dialguard
// (the guard of `proxy` and of the Effector) reads too. The operator's module
// cannot import that package, so the cache keeps its own guard, and the
// table keeps the two the same: the cluster's CIDRs as a private range, and
// the IPv4-translated form and the local-use NAT64 prefix refused also for a
// host that the config names exactly (ADR-0059, ADR-0051).
func TestTheGuardIsTheSharedTable(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "custodian", "testdata", "dial-guard.cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Cluster []string `json:"cluster"`
		Cases   []struct {
			Addr    string `json:"addr"`
			Refused string `json:"refused"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}
	cluster, err := parseCIDRs(table.Cluster)
	if err != nil {
		t.Fatal(err)
	}
	const host = "git.corp.example"
	for _, c := range table.Cases {
		want, ok := map[string][2]bool{"always": {true, true}, "unlessExact": {true, false}, "never": {false, false}}[c.Refused]
		if !ok {
			t.Fatalf("%s: %q is not always, unlessExact or never", c.Addr, c.Refused)
		}
		for i, named := range []string{"", host} {
			p := dialPolicy{namedHost: named, cluster: cluster}
			if got := p.refuse(netip.MustParseAddr(c.Addr), "443", host) != ""; got != want[i] {
				t.Errorf("%s (named %v): refused %v, the table says %s", c.Addr, named != "", got, c.Refused)
			}
		}
	}
	if len(table.Cases) == 0 {
		t.Fatal("the table has no case")
	}
}

// TestTheCacheRefusesTheClustersCIDRs: `jr2 up` writes the cluster's pod and
// Service CIDRs into the cache's config (`clusterCidrs`), and the cache's
// guard refuses each of them as a private range: a per-run url whose name
// resolves into one is refused before git runs, also when the range is of
// public addresses. A config with no range, or with one that is not a CIDR,
// is refused at load (ADR-0059, ADR-0051).
func TestTheCacheRefusesTheClustersCIDRs(t *testing.T) {
	old := lookupNetIP
	lookupNetIP = func(_ context.Context, _, host string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("203.0.113.9")}, nil
	}
	t.Cleanup(func() { lookupNetIP = old })
	w := newWorld(t, func(o *Options) { o.Config.ClusterCIDRs = []string{"203.0.113.0/24"} })
	before := w.remote.total()
	code, body := w.direct("GET", "/org/app.git/info/refs?service=git-upload-pack",
		map[string]string{HeaderRepo: "https://pods.example/org/app.git", "Git-Protocol": "version=2"}, nil)
	if code != 502 || !strings.Contains(body, "dial guard") || !strings.Contains(body, "cluster") ||
		w.remote.total() != before {
		t.Fatalf("a per-run url in a cluster CIDR gave %d %s", code, body)
	}

	dir := t.TempDir()
	for _, c := range []struct {
		json string
		ok   bool
	}{
		{`{"credentials":[],"clusterCidrs":["10.244.0.0/16","10.96.0.0/12"]}`, true},
		{`{"credentials":[]}`, false},
		{`{"credentials":[],"clusterCidrs":[]}`, false},
		{`{"credentials":[],"clusterCidrs":["10.244.0.0"]}`, false},
	} {
		path := filepath.Join(dir, "config.json")
		if err := os.WriteFile(path, []byte(c.json), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := LoadConfig(path); (err == nil) != c.ok {
			t.Errorf("%s: %v", c.json, err)
		}
	}
	// The config that `jr2 up` writes (packages/cli/src/converge/repo-cache.ts, whose
	// test compares its output to the same file).
	golden, err := LoadConfig(filepath.Join("..", "..", "testdata", "repo-cache.config.json"))
	if err != nil || len(golden.ClusterCIDRs) == 0 || len(golden.Credentials) == 0 || golden.CapabilityKey == "" ||
		golden.Namespace == "" {
		t.Fatalf("packages/operator/testdata/repo-cache.config.json: %+v %v", golden, err)
	}
	if _, err := NewServer(Options{CacheDir: t.TempDir(), ScratchDir: t.TempDir(),
		Config: Config{ClusterCIDRs: []string{"x"}}}); err == nil {
		t.Error("a Server with a range that is not a CIDR started")
	}
}
