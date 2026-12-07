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
}

var (
	cgnat     = netip.MustParsePrefix("100.64.0.0/10")
	thisNet   = netip.MustParsePrefix("0.0.0.0/8")
	broadcast = netip.MustParseAddr("255.255.255.255")
	siteLocal = netip.MustParsePrefix("fec0::/10")
	nat64     = netip.MustParsePrefix("64:ff9b::/96")
	// v4Compat is the IPv4-compatible form (RFC 4291, deprecated), and
	// localNAT64 the local-use NAT64 prefix (RFC 8215), whose IPv4 address
	// the network's own translator chooses.
	v4Compat   = netip.MustParsePrefix("::/96")
	localNAT64 = netip.MustParsePrefix("64:ff9b:1::/48")
	sixToFour  = netip.MustParsePrefix("2002::/16")
	awsMetaV6  = netip.MustParseAddr("fd00:ec2::254")
	reservedV4 = netip.MustParsePrefix("240.0.0.0/4")
)

// refuse is "" when the policy permits a dial of the address for the host,
// else the reason. It refuses an address with a zone first, also for the
// host that the config names exactly: a prefix never contains such an
// address, so no range check below can judge it. It reads an IPv4-mapped
// address as the IPv4 address, and the IPv4 address that a NAT64,
// IPv4-compatible or 6to4 address carries as that address. A local-use NAT64
// address is a private address.
func (p dialPolicy) refuse(ip netip.Addr, port, host string) string {
	if ip.Zone() != "" {
		return "an address with a zone"
	}
	ip = ip.Unmap()
	if ip.Is6() && !ip.IsLoopback() && !ip.IsUnspecified() &&
		(nat64.Contains(ip) || v4Compat.Contains(ip) || sixToFour.Contains(ip)) {
		b := ip.As16()
		var v4 [4]byte
		if sixToFour.Contains(ip) {
			copy(v4[:], b[2:6])
		} else {
			copy(v4[:], b[12:16])
		}
		if r := p.refuse(netip.AddrFrom4(v4), port, host); r != "" {
			return r + " (inside " + ip.String() + ")"
		}
	}
	switch {
	case ip.IsLoopback():
		if p.loopback != nil && p.loopback(port) {
			return ""
		}
		return "a loopback address"
	case ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip == awsMetaV6:
		return "a link-local address"
	case ip.IsUnspecified() || thisNet.Contains(ip) || ip.IsMulticast() || ip == broadcast ||
		reservedV4.Contains(ip) || siteLocal.Contains(ip):
		return "an address that names no remote"
	case ip.IsPrivate() || cgnat.Contains(ip) || localNAT64.Contains(ip):
		if p.namedHost != "" && strings.EqualFold(host, p.namedHost) {
			return ""
		}
		return "a private address, and the config does not name this host exactly"
	}
	return ""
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
	logf   func(string, ...any)
	wg     sync.WaitGroup
	slots  chan struct{}
	mu     sync.Mutex
	conns  map[net.Conn]struct{}
	closed bool
}

func startConnector(p dialPolicy, logf func(string, ...any)) (*connector, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	c := &connector{ln: ln, policy: p, logf: logf, slots: make(chan struct{}, connectorConns),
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
					c.logf("the connector panicked: %v", v)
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
		c.logf("the connector refused a dial: %v", err)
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
