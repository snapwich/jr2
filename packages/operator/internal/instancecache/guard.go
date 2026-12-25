/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

// The cache's dial guard: the Custodian's guard of ADR-0059, for the cache's
// own dials. The cache is a pod of the cluster, and a url that it fetches is
// the Agent's text when it is a per-run url (ADR-0051), as is the LFS server
// that `.lfsconfig` names. So each address that the cache connects to is
// judged in the dial itself (net.Dialer.Control): the address that is judged
// is the address that is connected to, and a name that changes its answer
// gains nothing.
//
// git and git-lfs do not dial for themselves. They connect through a
// connector that the cache serves on the pod's loopback for one remote
// operation (`http.proxy`), as the Effector's git does (ADR-0068). ssh
// connects to an address that the cache resolved and judged (HostName), with
// the host's name kept for its known_hosts (HostKeyAlias). git-lfs never
// sends a loopback url through a proxy, so the cache judges the LFS server's
// host itself before git-lfs runs (lfsEndpoint).

// dialPolicy is what one remote operation may dial.
type dialPolicy struct {
	// namedHost is the host that the config names exactly, lower case, or
	// "": a private address is permitted for this host alone (ADR-0059).
	namedHost string
	// loopback permits a loopback address on a port, for a test whose
	// remotes are on 127.0.0.1. nil permits none.
	loopback func(port string) bool
	// cluster holds the cluster's pod and Service CIDRs (`clusterCidrs`).
	cluster []netip.Prefix
	// own gives the addresses of the pod's own interfaces, which the guard always refuses. nil is
	// the addresses that net.InterfaceAddrs gives, read once in the process. A test sets it.
	own func() ([]netip.Addr, error)
}

// parseCIDRs reads the cluster's CIDRs of the config.
func parseCIDRs(cidrs []string) ([]netip.Prefix, error) {
	out := make([]netip.Prefix, 0, len(cidrs))
	for i, c := range cidrs {
		p, err := netip.ParsePrefix(c)
		if err != nil {
			return nil, fmt.Errorf("clusterCidrs[%d] %q is not a CIDR", i, c)
		}
		out = append(out, p.Masked())
	}
	return out, nil
}

// The ranges of the guard, as packages/custodian/internal/dialguard holds them for
// `proxy` and the Effector. The operator's module cannot import that
// package, so the cache keeps this copy, and one table of cases
// (packages/custodian/testdata/dial-guard.cases.json) tests both (ADR-0059).
var (
	// always are refused also for the host that the config names exactly.
	always = []struct {
		p      netip.Prefix
		reason string
	}{
		{netip.MustParsePrefix("0.0.0.0/8"), reasonNoRemote},
		{netip.MustParsePrefix("127.0.0.0/8"), reasonLoopback},
		{netip.MustParsePrefix("169.254.0.0/16"), reasonLinkLocal},
		{netip.MustParsePrefix("224.0.0.0/4"), reasonNoRemote},
		{netip.MustParsePrefix("240.0.0.0/4"), reasonNoRemote},
		{netip.MustParsePrefix("::/128"), reasonNoRemote},
		{netip.MustParsePrefix("::1/128"), reasonLoopback},
		{netip.MustParsePrefix("fe80::/10"), reasonLinkLocal},
		{netip.MustParsePrefix("ff00::/8"), reasonNoRemote},
		{netip.MustParsePrefix("fd00:ec2::254/128"), reasonLinkLocal},
		// The IPv4-compatible form (RFC 4291, deprecated) and the
		// IPv4-translated form of SIIT (RFC 6145): no real host has such an
		// address.
		{netip.MustParsePrefix("::/96"), reasonNoRemote},
		{netip.MustParsePrefix("::ffff:0:0:0/96"), reasonNoRemote},
		// The local-use NAT64 prefix (RFC 8215): the network chooses where in
		// it the IPv4 address is (RFC 6052), so the guard cannot read which
		// IPv4 address a translator connects to.
		{netip.MustParsePrefix("64:ff9b:1::/48"), "a local-use NAT64 address, whose IPv4 address the guard cannot read"},
	}
	// private are refused unless the config names the host exactly.
	private = []netip.Prefix{
		netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.168.0.0/16"),
		netip.MustParsePrefix("100.64.0.0/10"),
		netip.MustParsePrefix("fc00::/7"),
		netip.MustParsePrefix("fec0::/10"),
	}
	broadcast = netip.MustParseAddr("255.255.255.255")
	nat64     = netip.MustParsePrefix("64:ff9b::/96")
	sixToFour = netip.MustParsePrefix("2002::/16")
)

const (
	reasonLoopback  = "a loopback address"
	reasonLinkLocal = "a link-local address"
	reasonNoRemote  = "an address that names no remote"
)

// refuse is "" when the policy permits a dial of the address for the host,
// else the reason. It refuses an address with a zone first, also for the
// host that the config names exactly: a prefix never contains such an
// address, so no range check below can judge it. It reads an IPv4-mapped
// address as the IPv4 address, and the IPv4 address that a NAT64 or 6to4
// address carries as that address. A private address, and an address of
// the cluster's pod or Service CIDRs, pass only for the host that the config
// names exactly: the cache's NetworkPolicy admits ingress alone, so this
// guard is the only control of the cache's egress (ADR-0059, ADR-0051).
func (p dialPolicy) refuse(ip netip.Addr, port, host string) string {
	if ip.Zone() != "" {
		return "an address with a zone"
	}
	ip = ip.Unmap()
	if ip.IsLoopback() && p.loopback != nil && p.loopback(port) {
		return ""
	}
	if v4, ok := embedded(ip); ok {
		if r := p.refuse(v4, port, host); r != "" {
			return r + " (inside " + ip.String() + ")"
		}
	}
	for _, r := range always {
		if r.p.Contains(ip) {
			return r.reason
		}
	}
	if ip == broadcast {
		return reasonNoRemote
	}
	// A dial to an address of the pod's own interfaces reaches each listener of
	// the pod, not only the one that a url names: never a remote, also for the
	// host that the config names exactly.
	if r := p.ownAddress(ip); r != "" {
		return r
	}
	if p.namedHost != "" && strings.EqualFold(host, p.namedHost) {
		return ""
	}
	for _, r := range private {
		if r.Contains(ip) {
			return "a private address, and the config does not name this host exactly"
		}
	}
	for _, r := range p.cluster {
		if r.Contains(ip) {
			return "an address of the cluster's pods or Services, and the config does not name this host exactly"
		}
	}
	return ""
}

// systemOwn is the addresses of the pod's own interfaces, read once: a pod
// keeps its addresses.
var systemOwn = sync.OnceValues(func() ([]netip.Addr, error) {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil, err
	}
	var out []netip.Addr
	for _, a := range addrs {
		if pfx, err := netip.ParsePrefix(a.String()); err == nil {
			out = append(out, pfx.Addr().Unmap().WithZone(""))
		}
	}
	return out, nil
})

// ownAddress is the reason to refuse ip when it is an address of the pod's
// own interfaces, else "". When the guard cannot read them, it refuses each
// address: a dial that it cannot judge is not made.
func (p dialPolicy) ownAddress(ip netip.Addr) string {
	read := p.own
	if read == nil {
		read = systemOwn
	}
	addrs, err := read()
	if err != nil {
		return "an address that the guard cannot judge: the pod's own addresses cannot be read"
	}
	if slices.Contains(addrs, ip) {
		return "an address of the pod's own interfaces"
	}
	return ""
}

// embedded is the IPv4 address that a NAT64 or 6to4 address carries.
func embedded(ip netip.Addr) (netip.Addr, bool) {
	b := ip.As16()
	switch {
	case !ip.Is6():
		return netip.Addr{}, false
	case nat64.Contains(ip):
		return netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}), true
	case sixToFour.Contains(ip):
		return netip.AddrFrom4([4]byte{b[2], b[3], b[4], b[5]}), true
	}
	return netip.Addr{}, false
}

// numericHost is a host that is not a DNS name but a number that the
// resolver reads as an IPv4 address (inet_aton: `2130706433`, `127.1`,
// `0x7f.0.0.1`). A DNS name never ends in a label of digits. Only the four
// decimal parts of a dotted address are read as written.
var numericLabel = regexp.MustCompile(`^(0x[0-9a-f]*|[0-9]+)$`)

func numericHost(host string) bool {
	last := host[strings.LastIndexByte(host, '.')+1:]
	if !numericLabel.MatchString(strings.ToLower(last)) {
		return false
	}
	ip, err := netip.ParseAddr(host)
	return err != nil || !ip.Is4()
}

// errGuard is a dial that the guard refused.
var errGuard = errors.New("the cache's dial guard refused")

// resolveGuarded resolves host and judges each of its addresses; it gives
// them when the policy permits each one. A refused address refuses the host,
// so a name cannot hide a private address behind a public one.
func resolveGuarded(ctx context.Context, host, port string, p dialPolicy) ([]netip.Addr, error) {
	if numericHost(host) {
		return nil, fmt.Errorf("%w %s: a number that names an address, not a DNS name", errGuard, host)
	}
	var addrs []netip.Addr
	if ip, err := netip.ParseAddr(host); err == nil {
		addrs = []netip.Addr{ip}
	} else {
		lctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		addrs, err = lookupNetIP(lctx, "ip", fqdn(host))
		if err != nil {
			return nil, fmt.Errorf("resolve %s: %v", host, err)
		}
	}
	if len(addrs) == 0 {
		return nil, fmt.Errorf("resolve %s: no address", host)
	}
	for _, ip := range addrs {
		if reason := p.refuse(ip, port, host); reason != "" {
			return nil, fmt.Errorf("%w %s: it resolves to %s, %s", errGuard, host, ip.Unmap(), reason)
		}
	}
	return addrs, nil
}

// lookupNetIP is the resolver of the guard; a test replaces it.
var lookupNetIP = net.DefaultResolver.LookupNetIP

// fqdn is a DNS name with its trailing dot, so the resolver looks it up as
// it is written and never under a domain of the pod's search list: in a
// cluster, `github.com` is first asked as `github.com.<namespace>.svc.<domain>`,
// a name that a Service of the cluster can hold. An address is kept as it is.
func fqdn(host string) string {
	if host == "" || strings.HasSuffix(host, ".") {
		return host
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return host
	}
	return host + "."
}

// dialer is a net.Dialer whose Control judges each address that it is about
// to connect to.
func (p dialPolicy) dialer(host string) *net.Dialer {
	return &net.Dialer{
		Timeout: 30 * time.Second,
		Control: func(_, address string, _ syscall.RawConn) error {
			ap, err := netip.ParseAddrPort(address)
			if err != nil {
				return fmt.Errorf("%w %s: %v", errGuard, address, err)
			}
			if reason := p.refuse(ap.Addr(), fmt.Sprint(ap.Port()), host); reason != "" {
				return fmt.Errorf("%w %s (%s): %s", errGuard, host, ap.Addr(), reason)
			}
			return nil
		},
	}
}

// connectorConns bounds the connections of one connector at once: one remote
// operation opens a few.
const connectorConns = 16

// connector is an http proxy on the pod's loopback that serves one remote
// operation: CONNECT for https, and a request in absolute form for http.
// Each of its dials passes the guard. It reads no proxy from the environment
// and forwards to no other proxy.
type connector struct {
	ln     net.Listener
	policy dialPolicy
	log    func(kv ...any)
	wg     sync.WaitGroup
	slots  chan struct{}
	mu     sync.Mutex
	conns  map[net.Conn]struct{}
	closed bool
}

func startConnector(p dialPolicy, log func(kv ...any)) (*connector, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	c := &connector{ln: ln, policy: p, log: log, slots: make(chan struct{}, connectorConns),
		conns: map[net.Conn]struct{}{}}
	c.wg.Go(c.accept)
	return c, nil
}

// url is the value of `http.proxy` for git and git-lfs.
func (c *connector) url() string { return "http://" + c.ln.Addr().String() }

// close stops the connector and each connection that it carries.
func (c *connector) close() {
	_ = c.ln.Close()
	c.mu.Lock()
	c.closed = true
	for conn := range c.conns {
		_ = conn.Close()
	}
	c.mu.Unlock()
	c.wg.Wait()
}

func (c *connector) track(conn net.Conn) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		_ = conn.Close()
		return false
	}
	c.conns[conn] = struct{}{}
	return true
}

func (c *connector) untrack(conn net.Conn) {
	c.mu.Lock()
	delete(c.conns, conn)
	c.mu.Unlock()
	_ = conn.Close()
}

func (c *connector) accept() {
	for {
		conn, err := c.ln.Accept()
		if err != nil {
			return
		}
		select {
		case c.slots <- struct{}{}:
		default:
			_ = conn.Close()
			continue
		}
		c.wg.Go(func() {
			defer func() { <-c.slots }()
			defer func() {
				if v := recover(); v != nil {
					c.log(keyAction, "panic", "where", "connector", "error", fmt.Sprint(v))
				}
			}()
			if c.track(conn) {
				defer c.untrack(conn)
				c.serve(conn)
			}
		})
	}
}

// serve carries one connection of git or git-lfs.
func (c *connector) serve(conn net.Conn) {
	_ = conn.SetReadDeadline(time.Now().Add(30 * time.Second))
	br := bufio.NewReaderSize(conn, 4096)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	var host, port string
	switch {
	case req.Method == http.MethodConnect:
		host, port, err = net.SplitHostPort(req.Host)
	case req.URL.Scheme == schemeHTTP && req.URL.Host != "":
		host, port = req.URL.Hostname(), req.URL.Port()
		if port == "" {
			port = "80"
		}
	default:
		err = errors.New("the connector carries CONNECT and an http request in absolute form alone")
	}
	if err == nil && (host == "" || numericHost(host)) {
		err = fmt.Errorf("%w %q: not a DNS name or an address", errGuard, host)
	}
	var up net.Conn
	if err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		up, err = c.policy.dialer(host).DialContext(ctx, "tcp", net.JoinHostPort(fqdn(host), port))
		cancel()
	}
	if err != nil {
		c.log(keyAction, "refuse", "where", "connector", "error", err)
		_, _ = fmt.Fprintf(conn, "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
		return
	}
	if !c.track(up) {
		return
	}
	defer c.untrack(up)
	_ = conn.SetReadDeadline(time.Time{})
	if req.Method == http.MethodConnect {
		if _, err := io.WriteString(conn, "HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
			return
		}
		pipe(conn, br, up)
		return
	}
	// One request for each connection: a second one could name another
	// host, which this upstream is not.
	for k := range req.Header {
		if strings.HasPrefix(strings.ToLower(k), "proxy-") {
			req.Header.Del(k)
		}
	}
	req.Close = true
	if err := req.Write(up); err != nil {
		return
	}
	_, _ = io.Copy(conn, up)
}

// pipe copies both ways until one side ends, then ends both.
func pipe(client net.Conn, br *bufio.Reader, up net.Conn) {
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(up, br); done <- struct{}{} }()
	go func() { _, _ = io.Copy(client, up); done <- struct{}{} }()
	<-done
	_ = client.Close()
	_ = up.Close()
	<-done
}
