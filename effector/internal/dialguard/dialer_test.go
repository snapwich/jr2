package dialguard

import (
	"context"
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestDialContextJudgesEachDial(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	lookup := func(context.Context, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
	}

	// A nil Guard refuses loopback, also for a host named exactly.
	var none *Guard
	if _, err := none.DialContext(lookup, Exact)(t.Context(), "tcp", ln.Addr().String()); !IsRefused(err) {
		t.Fatalf("a nil guard dialled loopback: %v", err)
	}
	if _, err := none.DialContext(lookup, nil)(t.Context(), "tcp", "metadata.test:80"); !IsRefused(err) {
		t.Fatalf("a name of a loopback address was dialled: %v", err)
	}
	// A private address is refused for a host that is not named exactly, and dialled for one that is.
	private := func(context.Context, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("10.255.255.1")}, nil
	}
	if _, err := none.DialContext(private, nil)(t.Context(), "tcp", "lfs.test:443"); !IsRefused(err) {
		t.Fatalf("a private address of a host not named exactly was dialled: %v", err)
	}
	named := func(host string) bool { return host == "git.test" }
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if _, err := none.DialContext(private, named)(ctx, "tcp", "git.test:443"); err == nil || IsRefused(err) {
		t.Fatalf("a private address of a host named exactly was refused: %v", err)
	}
	// The test seam passes loopback.
	g := &Guard{TestExempt: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}}
	c, err := g.DialContext(nil, nil)(t.Context(), "tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
	if _, err := g.DialContext(nil, nil)(t.Context(), "udp", ln.Addr().String()); err == nil {
		t.Fatal("a udp dial passed")
	}
}
