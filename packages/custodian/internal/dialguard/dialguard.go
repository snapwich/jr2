// Package dialguard is the dial guard of a Custodian (ADR-0059): one check of each address that a
// container of the Custodian connects to the outside, in the dialer itself (net.Dialer.Control).
// So the address that it judges is the address that the socket connects to: each address of a name
// is judged, and a name that changes its answer between a lookup and a connect gains nothing.
//
// The check:
//
//   - It refuses each address that has a zone (fe80::1%eth0), before any other check.
//   - It always refuses an address of the pod's own interfaces (net.InterfaceAddrs): such a dial
//     reaches each listener of each container of the pod.
//   - It reads an IPv4-mapped IPv6 address as the IPv4 address, and the IPv4 address inside a
//     NAT64 (64:ff9b::/96) or 6to4 (2002::/16) address as that IPv4 address.
//   - It always refuses a loopback, link-local (the cloud metadata address 169.254.169.254 and
//     AWS's fd00:ec2::254 included), unspecified, multicast or reserved (240.0.0.0/4) address, an
//     IPv4-compatible (::/96) or IPv4-translated (::ffff:0:0:0/96) address, and an address of the
//     local-use NAT64 prefix 64:ff9b:1::/48 (RFC 8215). In that prefix the network chooses the
//     length of its own prefix, and so where the IPv4 address is (RFC 6052 §2.2): the guard cannot
//     read which IPv4 address a translator would connect to.
//   - It refuses a private address (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10,
//     fc00::/7, fec0::/10) and each cluster CIDR of the config, unless the dial is for a target
//     that the person who wrote the config named exactly (exact = true). A `*.` entry and `["*"]`
//     never reach such an address, because the owner of the name chooses its address.
//
// The package imports the standard library alone, and it links no kind of the Effector, so the
// Custodian's `proxy` and the Effector use one guard (ADR-0059, ADR-0068).
package dialguard

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// RefusedError is a dial that the guard refused. It names the address and the reason, never more.
type RefusedError struct {
	Addr   netip.Addr
	Reason string
}

func (e *RefusedError) Error() string {
	return fmt.Sprintf("the dial guard refuses %s (%s)", e.Addr, e.Reason)
}

// IsRefused says whether err is, or wraps, a refusal of the guard.
func IsRefused(err error) bool {
	var r *RefusedError
	return errors.As(err, &r)
}

// The reasons of the ranges that are always refused, as the log and an error name them.
const (
	reasonUnspecified = "unspecified"
	reasonLoopback    = "loopback"
	reasonLinkLocal   = "link-local"
	reasonMulticast   = "multicast"
	reasonReserved    = "reserved"
	reasonLocalNAT64  = "local-use NAT64"
	reasonZone        = "zone"
	reasonOwn         = "own address"
)

var (
	always = []struct {
		p      netip.Prefix
		reason string
	}{
		{netip.MustParsePrefix("0.0.0.0/8"), reasonUnspecified},
		{netip.MustParsePrefix("127.0.0.0/8"), reasonLoopback},
		{netip.MustParsePrefix("169.254.0.0/16"), reasonLinkLocal},
		{netip.MustParsePrefix("224.0.0.0/4"), reasonMulticast},
		{netip.MustParsePrefix("240.0.0.0/4"), reasonReserved},
		{netip.MustParsePrefix("::/128"), reasonUnspecified},
		{netip.MustParsePrefix("::1/128"), reasonLoopback},
		{netip.MustParsePrefix("fe80::/10"), reasonLinkLocal},
		{netip.MustParsePrefix("ff00::/8"), reasonMulticast},
		{netip.MustParsePrefix("fd00:ec2::254/128"), reasonLinkLocal},
		// The IPv4-compatible form (deprecated) and the IPv4-translated form of SIIT (RFC 6145): no
		// real host has such an address.
		{netip.MustParsePrefix("::/96"), reasonReserved},
		{netip.MustParsePrefix("::ffff:0:0:0/96"), reasonReserved},
		// The local-use NAT64 prefix (RFC 8215): where its IPv4 address is cannot be read.
		{netip.MustParsePrefix("64:ff9b:1::/48"), reasonLocalNAT64},
	}
	private = []netip.Prefix{
		netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.168.0.0/16"),
		netip.MustParsePrefix("100.64.0.0/10"),
		netip.MustParsePrefix("fc00::/7"),
		netip.MustParsePrefix("fec0::/10"),
	}
	nat64     = netip.MustParsePrefix("64:ff9b::/96")
	sixToFour = netip.MustParsePrefix("2002::/16")
)

// Guard is one guard. The zero value refuses the fixed ranges alone.
type Guard struct {
	// Cluster holds the cluster's pod and Service CIDRs. They are refused as a private range is,
	// also when they are public addresses (ADR-0059, Consequences).
	Cluster []netip.Prefix
	// TestExempt is a seam for tests alone: an address in it passes. A test's upstreams listen on
	// loopback, which the guard always refuses. No config sets it.
	TestExempt []netip.Prefix
	// Timeout bounds each connect. Zero means 10 s.
	Timeout time.Duration
	// Own gives the addresses of the pod's own interfaces, which the guard always refuses. nil is
	// the addresses that net.InterfaceAddrs gives, read once in the process. A test sets it.
	Own func() ([]netip.Addr, error)
}

// systemOwn is the addresses of the pod's own interfaces, read once: a pod keeps its addresses.
var systemOwn = sync.OnceValues(func() ([]netip.Addr, error) {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil, err
	}
	var out []netip.Addr
	for _, a := range addrs {
		if p, err := netip.ParsePrefix(a.String()); err == nil {
			out = append(out, p.Addr().Unmap().WithZone(""))
		}
	}
	return out, nil
})

// own says whether a is an address of the pod's own interfaces. When the guard cannot read them,
// it refuses each address: a dial that it cannot judge is not made.
func (g *Guard) own(a netip.Addr) error {
	read := g.Own
	if read == nil {
		read = systemOwn
	}
	addrs, err := read()
	if err != nil {
		return &RefusedError{Addr: a, Reason: "the pod's own addresses cannot be read"}
	}
	if slices.Contains(addrs, a) {
		return &RefusedError{Addr: a, Reason: reasonOwn}
	}
	return nil
}

// Check judges one address. exact says whether the config names the target exactly.
func (g *Guard) Check(a netip.Addr, exact bool) error {
	// netip.Prefix.Contains is false for an address with a zone, so no range below would match
	// ::1%lo or fd00:ec2::254%eth0. A zone names an interface of the pod, and no target of the
	// config needs one: the guard refuses each such address first, also for an exact name.
	if a.Zone() != "" {
		return &RefusedError{Addr: a, Reason: reasonZone}
	}
	a = a.Unmap()
	for _, p := range g.TestExempt {
		if p.Contains(a) {
			return nil
		}
	}
	if a.Is6() {
		if v4, ok := embedded(a); ok {
			if err := g.Check(v4, exact); err != nil {
				return &RefusedError{Addr: a, Reason: err.(*RefusedError).Reason + " inside IPv6"}
			}
		}
	}
	for _, r := range always {
		if r.p.Contains(a) {
			return &RefusedError{Addr: a, Reason: r.reason}
		}
	}
	if a.Is4() && a == netip.AddrFrom4([4]byte{255, 255, 255, 255}) {
		return &RefusedError{Addr: a, Reason: "broadcast"}
	}
	// A dial to an address of the pod's own interfaces reaches each listener of each container of
	// the pod, not only the one that the target names: never a target, also for an exact name.
	if err := g.own(a); err != nil {
		return err
	}
	if exact {
		return nil
	}
	for _, p := range private {
		if p.Contains(a) {
			return &RefusedError{Addr: a, Reason: "private"}
		}
	}
	for _, p := range g.Cluster {
		if p.Contains(a) {
			return &RefusedError{Addr: a, Reason: "cluster"}
		}
	}
	return nil
}

// embedded is the IPv4 address that a NAT64 or 6to4 address carries.
func embedded(a netip.Addr) (netip.Addr, bool) {
	b := a.As16()
	switch {
	case nat64.Contains(a):
		return netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}), true
	case sixToFour.Contains(a):
		return netip.AddrFrom4([4]byte{b[2], b[3], b[4], b[5]}), true
	}
	return netip.Addr{}, false
}

// Control is the net.Dialer.Control of a dial for a target that is (or is not) named exactly. It
// judges the address that the socket is about to connect to.
func (g *Guard) Control(exact bool) func(network, address string, c syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		ap, err := netip.ParseAddrPort(address)
		if err != nil {
			return &RefusedError{Reason: "not an address: " + strconv.Quote(address)}
		}
		return g.Check(ap.Addr(), exact)
	}
}

// Lookup gives the addresses of a host name.
type Lookup func(ctx context.Context, host string) ([]netip.Addr, error)

// SystemLookup looks the name up as it is written: as a fully qualified name, with its trailing
// dot, so no search list of the pod applies (ADR-0084: an entry for a Service of the cluster names
// its full name). In a pod, a name with fewer dots than `ndots` is first asked under each search
// domain, so a Service `github` in a namespace `com` would answer for `github.com`, and a dial for
// a host that the config names exactly would then reach its private address.
func SystemLookup(ctx context.Context, host string) ([]netip.Addr, error) {
	return resolve(ctx, "ip", Absolute(host))
}

// resolve is the system's resolver; a test replaces it to read the name that it is asked.
var resolve = net.DefaultResolver.LookupNetIP

// Absolute is a name with one trailing dot: a fully qualified name, which no search list extends.
func Absolute(host string) string {
	return strings.TrimRight(host, ".") + "."
}

// Dial connects to host:port. host is a name or an address. Each address of a name is tried in
// order, and each one passes Control. When the guard refused each address, the error is the first
// RefusedError; else it is the last error of a connect.
func (g *Guard) Dial(ctx context.Context, lookup Lookup, host string, port int, exact bool) (net.Conn, error) {
	if lookup == nil {
		lookup = SystemLookup
	}
	var addrs []netip.Addr
	if a, err := netip.ParseAddr(host); err == nil {
		addrs = []netip.Addr{a}
	} else {
		addrs, err = lookup(ctx, host)
		if err != nil {
			return nil, &LookupError{Host: host, Err: err}
		}
		if len(addrs) == 0 {
			return nil, &LookupError{Host: host, Err: errors.New("no address")}
		}
	}
	timeout := g.Timeout
	if timeout == 0 {
		timeout = 10 * time.Second
	}
	d := &net.Dialer{Timeout: timeout, KeepAlive: 30 * time.Second, Control: g.Control(exact)}
	var refused, last error
	for _, a := range addrs {
		c, err := d.DialContext(ctx, "tcp", netip.AddrPortFrom(a.Unmap(), uint16(port)).String())
		if err == nil {
			return c, nil
		}
		if IsRefused(err) {
			if refused == nil {
				refused = err
			}
			continue
		}
		last = err
		if ctx.Err() != nil {
			break
		}
	}
	if last == nil {
		return nil, refused
	}
	return nil, last
}

// LookupError is a lookup that failed: no byte left the Custodian toward the target.
type LookupError struct {
	Host string
	Err  error
}

func (e *LookupError) Error() string { return "the lookup of " + e.Host + " failed: " + e.Err.Error() }
func (e *LookupError) Unwrap() error { return e.Err }
