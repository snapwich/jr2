package dialguard

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestCheckRefusesEachRange(t *testing.T) {
	g := &Guard{Cluster: []netip.Prefix{netip.MustParsePrefix("203.0.113.0/24")}}
	always := []string{
		"127.0.0.1", "127.9.9.9", "::1", "169.254.169.254", "fe80::1", "fd00:ec2::254", "0.0.0.0",
		"::", "224.0.0.1", "ff02::1", "255.255.255.255", "240.0.0.1",
		// An IPv4-mapped address is read as the IPv4 address.
		"::ffff:127.0.0.1", "::ffff:169.254.169.254",
		// NAT64 and 6to4 carry an IPv4 address.
		"64:ff9b::a9fe:a9fe", "64:ff9b::7f00:1", "2002:a9fe:a9fe::1", "64:ff9b:1:a9fe:a9:fe00::",
		// The local-use NAT64 prefix 64:ff9b:1::/48 (RFC 8215): the network chooses where in it the IPv4 address
		// is (RFC 6052 §2.2), so the guard cannot read it. 169.254.169.254 by a /56, a /64 and a /96 prefix of it,
		// and 8.8.8.8 by its /96.
		"64:ff9b:1:aba9:fe:a9fe::", "64:ff9b:1:abcd:a9:fea9:fe00::", "64:ff9b:1:abcd::a9fe:a9fe",
		"64:ff9b:1::808:808",
		// The IPv4-compatible (::/96) and the IPv4-translated (::ffff:0:0:0/96, RFC 6145) forms: no real host has
		// such an address.
		"::7f00:1", "::a9fe:a9fe", "::808:808", "::ffff:0:7f00:1", "::ffff:0:a9fe:a9fe", "::ffff:0:808:808",
	}
	for _, s := range always {
		for _, exact := range []bool{false, true} {
			if err := g.Check(netip.MustParseAddr(s), exact); err == nil {
				t.Errorf("%s (exact %v) passed; the guard always refuses it", s, exact)
			}
		}
	}
	private := []string{"10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.1", "100.64.0.1", "fc00::1", "fd12::1", "::ffff:10.0.0.1", "203.0.113.9", "64:ff9b::a00:1"}
	for _, s := range private {
		if err := g.Check(netip.MustParseAddr(s), false); err == nil {
			t.Errorf("%s passed for a name that the config does not name exactly", s)
		}
		if err := g.Check(netip.MustParseAddr(s), true); err != nil {
			t.Errorf("%s was refused for a name that the config names exactly: %v", s, err)
		}
	}
	for _, s := range []string{"8.8.8.8", "2606:4700::1111", "172.32.0.1", "100.128.0.1", "64:ff9b::808:808"} {
		if err := g.Check(netip.MustParseAddr(s), false); err != nil {
			t.Errorf("%s was refused: %v", s, err)
		}
	}
}

func listen(t *testing.T, addr string) (net.Listener, chan struct{}) {
	t.Helper()
	l, err := net.Listen("tcp", addr)
	if err != nil {
		t.Skipf("cannot listen on %s: %v", addr, err)
	}
	got := make(chan struct{}, 8)
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			got <- struct{}{}
			_ = c.Close()
		}
	}()
	t.Cleanup(func() { _ = l.Close() })
	return l, got
}

func portOf(l net.Listener) int { return l.Addr().(*net.TCPAddr).Port }

func TestDialJudgesEachAddressAtConnect(t *testing.T) {
	g := &Guard{TestExempt: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}, Timeout: 2 * time.Second}
	ok, okGot := listen(t, "127.0.0.1:0")
	guarded, guardedGot := listen(t, "127.0.0.3:0")
	ctx := context.Background()

	// An address literal that the guard refuses is never dialed.
	if _, err := g.Dial(ctx, nil, "127.0.0.3", portOf(guarded), true); !IsRefused(err) {
		t.Fatalf("dial of a loopback literal: %v, want a refusal", err)
	}
	// A name whose first address is guarded reaches its second one.
	lookup := func(context.Context, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("169.254.169.254"), netip.MustParseAddr("127.0.0.1")}, nil
	}
	c, err := g.Dial(ctx, lookup, "two.test", portOf(ok), false)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	_ = c.Close()
	<-okGot
	// A name whose second address is guarded never reaches it, when the first one fails.
	// 127.0.0.1 at the guarded listener's port: nothing listens there, so the dial goes on to the
	// second address, which the guard refuses.
	port := portOf(guarded)
	g2 := &Guard{TestExempt: g.TestExempt}
	lookup2 := func(context.Context, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("127.0.0.3")}, nil
	}
	if _, err := g2.Dial(ctx, lookup2, "second.test", port, false); err == nil {
		t.Fatal("the dial reached the guarded second address")
	}
	select {
	case <-guardedGot:
		t.Fatal("the guarded listener got a connection")
	case <-time.After(100 * time.Millisecond):
	}
	// Each address refused: the error is a refusal.
	lookup3 := func(context.Context, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("10.0.0.1"), netip.MustParseAddr("::ffff:169.254.169.254")}, nil
	}
	if _, err := g.Dial(ctx, lookup3, "inner.test", 443, false); !IsRefused(err) {
		t.Fatalf("dial: %v, want a refusal", err)
	}
}

func TestControlRefusesWhatItCannotRead(t *testing.T) {
	g := &Guard{}
	if err := g.Control(true)("tcp", "not-an-address", nil); !IsRefused(err) {
		t.Fatalf("Control: %v", err)
	}
}

// Each name is looked up as it is written, fully qualified: no search domain of the pod applies,
// so no Service of the cluster answers for a host of the config. A name that already ends in a dot
// keeps one dot.
func TestSystemLookupAsksForTheNameAsItIsWritten(t *testing.T) {
	var asked []string
	old := resolve
	resolve = func(_ context.Context, _, host string) ([]netip.Addr, error) {
		asked = append(asked, host)
		return []netip.Addr{netip.MustParseAddr("203.0.113.1")}, nil
	}
	t.Cleanup(func() { resolve = old })
	for _, name := range []string{"github.com", "github.com.", "github", "jr2-repo-cache.jr2.svc.cluster.local"} {
		if _, err := SystemLookup(t.Context(), name); err != nil {
			t.Fatal(err)
		}
	}
	want := []string{"github.com.", "github.com.", "github.", "jr2-repo-cache.jr2.svc.cluster.local."}
	if strings.Join(asked, " ") != strings.Join(want, " ") {
		t.Fatalf("asked %q, want %q", asked, want)
	}
	// The guard's own dial asks the same way.
	asked = nil
	g := &Guard{Timeout: 100 * time.Millisecond}
	_, _ = g.Dial(t.Context(), nil, "github.com", 443, true)
	if len(asked) != 1 || asked[0] != "github.com." {
		t.Fatalf("the dial asked %q", asked)
	}
}

// zoned holds addresses with a zone. netip.Prefix.Contains is false for an address with a zone, so
// the guard refuses each one before any range check, also for a name that the config names exactly.
var zoned = []string{"::1%lo", "fd00:ec2::254%eth0", "fe80::1%eth0", "64:ff9b::a9fe:a9fe%eth0", "fc00::1%eth0",
	"2606:4700::1111%eth0"}

func TestCheckRefusesEachAddressWithAZone(t *testing.T) {
	g := &Guard{TestExempt: []netip.Prefix{netip.MustParsePrefix("::/0")}}
	for _, s := range zoned {
		for _, exact := range []bool{false, true} {
			err := g.Check(netip.MustParseAddr(s), exact)
			if !IsRefused(err) {
				t.Errorf("%s (exact %v) passed; the guard refuses each address with a zone", s, exact)
			} else if !strings.Contains(err.Error(), "zone") {
				t.Errorf("%s: %v, want the reason zone", s, err)
			}
		}
	}
}

func TestDialRefusesAZonedAddressWithNoConnection(t *testing.T) {
	// A listener on ::1: a dial of ::1%lo at its port would connect, if the guard let it.
	l, got := listen(t, "[::1]:0")
	port := strconv.Itoa(portOf(l))
	g := &Guard{Timeout: time.Second}
	for _, s := range zoned {
		a := netip.MustParseAddr(s)
		lookup := func(context.Context, string) ([]netip.Addr, error) { return []netip.Addr{a}, nil }
		for _, exact := range []bool{false, true} {
			// A literal of the address.
			if _, err := g.DialContext(nil, func(string) bool { return exact })(t.Context(), "tcp",
				net.JoinHostPort(s, port)); !IsRefused(err) {
				t.Errorf("the literal %s (exact %v): %v, want a refusal", s, exact, err)
			}
			// A name whose lookup gives the address.
			if _, err := g.DialContext(lookup, func(string) bool { return exact })(t.Context(), "tcp",
				"zoned.test:"+port); !IsRefused(err) {
				t.Errorf("a name of %s (exact %v): %v, want a refusal", s, exact, err)
			}
		}
	}
	select {
	case <-got:
		t.Fatal("the loopback listener got a connection")
	case <-time.After(100 * time.Millisecond):
	}
}

// The guard refuses each address of the pod's own interfaces, also for a name that the config
// names exactly: a dial to the pod's own address reaches each listener of each container of the
// pod, the Harness's too (ADR-0059).
func TestCheckRefusesThePodsOwnAddresses(t *testing.T) {
	g := &Guard{Own: func() ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("192.0.2.7"), netip.MustParseAddr("10.1.2.3"),
			netip.MustParseAddr("2001:db8::7")}, nil
	}}
	for _, s := range []string{"192.0.2.7", "10.1.2.3", "::ffff:10.1.2.3", "64:ff9b::c000:207", "2001:db8::7"} {
		for _, exact := range []bool{false, true} {
			err := g.Check(netip.MustParseAddr(s), exact)
			if !IsRefused(err) || !strings.Contains(err.Error(), "own address") {
				t.Errorf("%s (exact %v): %v, want a refusal for the pod's own address", s, exact, err)
			}
		}
	}
	if err := g.Check(netip.MustParseAddr("192.0.2.8"), true); err != nil {
		t.Errorf("an address that is not the pod's own was refused: %v", err)
	}
	if _, err := g.DialContext(nil, Exact)(t.Context(), "tcp", "192.0.2.7:443"); !IsRefused(err) {
		t.Errorf("a dial of the pod's own address: %v, want a refusal", err)
	}
	// When the guard cannot read the pod's addresses, it refuses each dial.
	broken := &Guard{Own: func() ([]netip.Addr, error) { return nil, errors.New("no netlink") }}
	if err := broken.Check(netip.MustParseAddr("8.8.8.8"), true); !IsRefused(err) {
		t.Errorf("a guard with no own addresses passed a dial: %v", err)
	}
}

// The zero Guard reads the addresses of the host's interfaces itself.
func TestTheZeroGuardRefusesTheHostsOwnAddresses(t *testing.T) {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Skip(err)
	}
	n := 0
	for _, a := range addrs {
		p, err := netip.ParsePrefix(a.String())
		if err != nil || p.Addr().IsLoopback() || p.Addr().IsLinkLocalUnicast() {
			continue
		}
		n++
		err = (&Guard{}).Check(p.Addr(), true)
		if !IsRefused(err) || !strings.Contains(err.Error(), "own address") {
			t.Errorf("%s: %v, want a refusal for the pod's own address", p.Addr(), err)
		}
	}
	if n == 0 {
		t.Skip("the host has no address but loopback and link-local")
	}
}
