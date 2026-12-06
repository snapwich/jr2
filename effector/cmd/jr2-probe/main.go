// jr2-probe is the one exec probe of jr2's containers (ADR-0063): a small static program on Go's
// standard library alone, so that a probe of a Kit image is not a `node` process, and so that the
// probe of the `sandbox` container runs on any C library (ADR-0037). The kubelet's HTTP and TCP
// probes reach no pod behind the Fence (ADR-0084), so each probe runs in its own container.
//
//	jr2-probe http <url>             one GET to <url>, with a 1 s bound: 0 on a 2xx status. It
//	                                 follows no redirect and uses no proxy of the env.
//	jr2-probe unix <socket> <path>   one GET of <path> over the unix socket <socket>: 0 on a 2xx
//	                                 status. The probe of the Docker daemon: `unix
//	                                 /var/run/docker.sock /_ping` (ADR-0085).
//	jr2-probe tcp <host:port>        one TCP connect, with a 1 s bound: 0 when it connects.
//	jr2-probe guest                  the probe of the `sandbox` container (ADR-0063): 0 when the
//	                                 pod holds an established TCP connection to the Harness
//	                                 (JR2_GUEST_HARNESS) and, when it is set, one to the Effector
//	                                 (JR2_GUEST_EFFECTOR). It reads the kernel's socket tables of the
//	                                 pod's network (/proc/net/tcp and tcp6), and asks the guest
//	                                 agent nothing: the guest agent listens on no port (ADR-0005).
//
// Exit codes: 0 ready, 1 not ready (one line on stderr says why), 2 a wrong call.
//
// What the guest probe proves is limited, and that is accepted: a connection in the table is a
// TCP connection, not a TLS session that the Harness accepted, and Workspace code in the pod can
// open such a connection itself. A probe tells the kubelet whether the pod is ready; it is not a
// boundary. Workspace code can stop the guest agent in any case, which ends its own Sandbox's work
// and gains nothing outside it (ADR-0085).
package main

import (
	"bufio"
	"context"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// timeout bounds each probe. The kubelet's exec probe has a timeout of its own (1 s by default),
// and a probe that outlives it counts as a failure there anyway.
const timeout = time.Second

// The env names of the guest agent's two connections (package guest, ADR-0084).
const (
	envHarness  = "JR2_GUEST_HARNESS"
	envEffector = "JR2_GUEST_EFFECTOR"
)

// procNet is where the kernel's socket tables are. A variable, so a test can give its own.
var procNet = "/proc/net"

// maxTable bounds what the guest probe reads of one socket table. Workspace code can open many
// sockets; a table above the bound is read to the bound, and a connection past it is not seen.
const maxTable = 8 << 20

// maxLine bounds one line of a socket table. A line of the kernel is about 150 bytes.
const maxLine = 512

const usage = "usage: jr2-probe http <url> | unix <socket> <path> | tcp <host:port> | guest"

func main() {
	os.Exit(run(os.Args[1:], os.Getenv, os.Stderr))
}

func run(args []string, getenv func(string) string, stderr io.Writer) int {
	if len(args) == 0 {
		_, _ = fmt.Fprintln(stderr, usage)
		return 2
	}
	var err error
	switch {
	case args[0] == "http" && len(args) == 2:
		err = probeHTTP(args[1])
	case args[0] == "unix" && len(args) == 3:
		err = probeUnix(args[1], args[2])
	case args[0] == "tcp" && len(args) == 2:
		err = probeTCP(args[1])
	case args[0] == "guest" && len(args) == 1:
		err = probeGuest(getenv)
	default:
		_, _ = fmt.Fprintln(stderr, usage)
		return 2
	}
	if err == nil {
		return 0
	}
	_, _ = fmt.Fprintf(stderr, "jr2-probe %s: %v\n", args[0], err)
	if _, ok := err.(usageError); ok {
		return 2
	}
	return 1
}

// usageError is a wrong call: an argument or an env value that no probe can use.
type usageError struct{ msg string }

func (e usageError) Error() string { return e.msg }

// get sends one GET with the client and judges its status.
func get(client *http.Client, target string) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return usageError{err.Error()}
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	_ = res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("the answer is %s", res.Status)
	}
	return nil
}

func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

func probeHTTP(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return usageError{fmt.Sprintf("%q is not an http or https url", raw)}
	}
	client := &http.Client{
		Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
		CheckRedirect: noRedirect,
	}
	return get(client, u.String())
}

func probeUnix(socket, path string) error {
	if !strings.HasPrefix(socket, "/") || !strings.HasPrefix(path, "/") {
		return usageError{"the socket and the path must each start with /"}
	}
	dialer := &net.Dialer{Timeout: timeout}
	client := &http.Client{
		Transport: &http.Transport{
			Proxy:             nil,
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, "unix", socket)
			},
		},
		CheckRedirect: noRedirect,
	}
	return get(client, "http://unix"+path)
}

func probeTCP(addr string) error {
	if _, _, err := net.SplitHostPort(addr); err != nil {
		return usageError{fmt.Sprintf("%q is not host:port", addr)}
	}
	c, err := net.DialTimeout("tcp", addr, timeout)
	if err != nil {
		return err
	}
	return c.Close()
}

// endpoint is one address that a connection of the guest agent goes to.
type endpoint struct {
	name string
	ip   net.IP
	port uint16
}

// endpointOf reads host:port from the env. The host must be an address, as the operator writes it
// (the Custodian Service's cluster IP): a name cannot be found in the kernel's table.
func endpointOf(name, v string) (endpoint, error) {
	host, port, err := net.SplitHostPort(v)
	ip := net.ParseIP(host)
	p, perr := strconv.ParseUint(port, 10, 16)
	if err != nil || ip == nil || perr != nil || p == 0 {
		return endpoint{}, usageError{fmt.Sprintf("%s %q is not ip:port", name, v)}
	}
	return endpoint{name: name, ip: ip, port: uint16(p)}, nil
}

func probeGuest(getenv func(string) string) error {
	var want []endpoint
	for _, name := range []string{envHarness, envEffector} {
		v := getenv(name)
		if v == "" {
			if name == envHarness && getenv(envEffector) == "" {
				return usageError{fmt.Sprintf("neither %s nor %s is set", envHarness, envEffector)}
			}
			continue
		}
		e, err := endpointOf(name, v)
		if err != nil {
			return err
		}
		want = append(want, e)
	}
	found := make([]bool, len(want))
	for _, table := range []string{"tcp", "tcp6"} {
		f, err := os.Open(procNet + "/" + table)
		if err != nil {
			// A kernel with no IPv6 has no tcp6.
			if table == "tcp6" && os.IsNotExist(err) {
				continue
			}
			return err
		}
		err = scanTable(io.LimitReader(f, maxTable), want, found)
		_ = f.Close()
		if err != nil {
			return fmt.Errorf("%s/%s: %w", procNet, table, err)
		}
	}
	var missing []string
	for i, e := range want {
		if !found[i] {
			missing = append(missing, fmt.Sprintf("%s (%s)", e.name, net.JoinHostPort(e.ip.String(), strconv.Itoa(int(e.port)))))
		}
	}
	if len(missing) > 0 {
		return fmt.Errorf("no established connection to %s", strings.Join(missing, " and "))
	}
	return nil
}

// established is the state ESTABLISHED in the kernel's socket table.
const established = "01"

// scanTable marks each endpoint of want to which a line of the table is an established connection.
// A line that does not parse is skipped: the table is the kernel's, and a probe must not fail on a
// format that it does not know.
func scanTable(r io.Reader, want []endpoint, found []bool) error {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, maxLine), maxLine)
	first := true
	for sc.Scan() {
		if first {
			first = false
			continue
		}
		fields := strings.Fields(sc.Text())
		if len(fields) < 4 || fields[3] != established {
			continue
		}
		ip, port, ok := parseAddr(fields[2])
		if !ok {
			continue
		}
		for i, e := range want {
			if e.port == port && e.ip.Equal(ip) {
				found[i] = true
			}
		}
	}
	if err := sc.Err(); err != nil && err != bufio.ErrTooLong {
		return err
	}
	return nil
}

// parseAddr reads `HEXIP:HEXPORT` of the kernel's table. The address is in 32-bit words, each in
// the host's byte order: little-endian on each architecture that jr2 builds for (amd64, arm64).
func parseAddr(s string) (net.IP, uint16, bool) {
	hexIP, hexPort, ok := strings.Cut(s, ":")
	if !ok || (len(hexIP) != 8 && len(hexIP) != 32) || len(hexPort) != 4 {
		return nil, 0, false
	}
	raw, err := hex.DecodeString(hexIP)
	if err != nil {
		return nil, 0, false
	}
	for w := 0; w+4 <= len(raw); w += 4 {
		raw[w], raw[w+1], raw[w+2], raw[w+3] = raw[w+3], raw[w+2], raw[w+1], raw[w]
	}
	p, err := strconv.ParseUint(hexPort, 16, 16)
	if err != nil {
		return nil, 0, false
	}
	return net.IP(raw), uint16(p), true
}
