package dialguard

import (
	"context"
	"fmt"
	"net"
	"strconv"
)

// DialContext is the DialContext of an http.Transport whose every connection passes the guard
// (ADR-0059, ADR-0068). exact says, for each host that the transport dials, whether the person
// who wrote the config named that host exactly; nil is never. A nil Guard is the zero Guard: it
// refuses the fixed ranges, and each private address for a host that is not named exactly.
func (g *Guard) DialContext(lookup Lookup, exact func(host string) bool) func(ctx context.Context, network,
	addr string) (net.Conn, error) {
	if g == nil {
		g = &Guard{}
	}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if network != "tcp" && network != "tcp4" && network != "tcp6" {
			return nil, fmt.Errorf("the dial guard dials tcp alone, not %s", network)
		}
		host, p, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		port, err := strconv.Atoi(p)
		if err != nil || port < 1 || port > 65535 {
			return nil, fmt.Errorf("the port of %q is not a port", addr)
		}
		return g.Dial(ctx, lookup, host, port, exact != nil && exact(host))
	}
}

// Exact is an exact func that names every host exactly: a transport that dials only a target of
// the config, as the Effector's http, mcp and dispatch kinds do.
func Exact(string) bool { return true }
