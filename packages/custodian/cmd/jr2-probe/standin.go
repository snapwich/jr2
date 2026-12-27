package main

// The stand-in of a Custodian in the Fence's Trial (ADR-0084): `jr2-probe fence-stand-in <ports>`. The Trial has two:
// one of the pod's own pair, and one of another pair. It serves each port that a pair's policy names, answers each
// connection and each datagram with the greeting, and holds no key and no secret.
//
// No answer from the other pair's stand-in proves nothing when nothing listens there. So the process ends when one of
// its ports ends, and `jr2-probe fence-stand-in-ready <ports>`, the readiness probe of its container, asks each port on
// the pod's loopback: a stand-in that is Ready before the Trial's pod and after it, with no restart, served all that
// time. It also writes one line for each peer of each port, so a packet that arrived counts also when its answer did
// not come back.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// The CLI reads the lines of the stand-in and of a peer (packages/cli/src/converge/fence-trial.ts), and
	// packages/cli/testdata/trial-lines.cases.json holds the two sides equal.

	// standInWord is the first word of the line that says that the stand-in serves its ports. It is the first line, so
	// an output that does not have it was not read whole.
	standInWord = "jr2.fence-stand-in"
	// standInPeerWord is the first word of the line of one peer.
	standInPeerWord = "jr2.fence-peer"
	// standInGreeting is the answer to each connection and each datagram.
	standInGreeting = "jr2-fence-stand-in\n"
	// standInMaxPeers bounds the lines of peers: one is enough to judge the Trial.
	standInMaxPeers = 64
)

// standInPort is one port, `tcp/443` or `udp/53`.
type standInPort struct {
	proto string
	port  int
}

func (p standInPort) String() string { return p.proto + "/" + strconv.Itoa(p.port) }

func readStandInPorts(raw string) ([]standInPort, error) {
	var ports []standInPort
	for one := range strings.SplitSeq(raw, ",") {
		proto, number, _ := strings.Cut(one, "/")
		n, err := strconv.Atoi(number)
		if err != nil || n < 1 || n > 65535 || (proto != protoTCP && proto != protoUDP) {
			return nil, usageError{fmt.Sprintf("%q is not tcp/<port> or udp/<port>", one)}
		}
		ports = append(ports, standInPort{proto, n})
	}
	return ports, nil
}

// standInPeer is the line of one peer: its address, and the port that it reached.
type standInPeer struct {
	From string `json:"from"`
	Port string `json:"port"`
}

// peerLog writes one line for each peer of each port. The readiness probe dials from the loopback, and has no line.
type peerLog struct {
	mu   sync.Mutex
	out  io.Writer
	seen map[standInPeer]bool
}

func (l *peerLog) add(from net.Addr, port standInPort) {
	host, _, err := net.SplitHostPort(from.String())
	if err != nil {
		host = from.String()
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	p := standInPeer{From: host, Port: port.String()}
	if l.seen[p] || len(l.seen) >= standInMaxPeers {
		return
	}
	l.seen[p] = true
	b, _ := json.Marshal(p)
	_, _ = fmt.Fprintf(l.out, "%s %s\n", standInPeerWord, b)
}

// runStandIn serves the ports until SIGTERM. It returns 1 when a port cannot be served, or ends.
func runStandIn(raw string, out, stderr io.Writer) int {
	ports, err := readStandInPorts(raw)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "jr2-probe fence-stand-in: %v\n", err)
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if err := serveStandIn(ctx, ports, "", out); err != nil {
		_, _ = fmt.Fprintf(stderr, "jr2-probe fence-stand-in: %v\n", err)
		return 1
	}
	return 0
}

// standInLine is the line that says that the stand-in serves these ports.
func standInLine(ports []string) string {
	b, _ := json.Marshal(struct {
		Ports []string `json:"ports"`
	}{ports})
	return standInWord + " " + string(b)
}

// serveStandIn serves each port at host ("": each address of the pod), writes its first line when all of them listen,
// and returns nil when ctx ends, or the cause when one port ended.
func serveStandIn(ctx context.Context, ports []standInPort, host string, out io.Writer) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	peers := &peerLog{out: out, seen: map[standInPeer]bool{}}
	names := make([]string, 0, len(ports))
	var serve []func() error
	for _, p := range ports {
		addr := net.JoinHostPort(host, strconv.Itoa(p.port))
		if p.proto == protoUDP {
			pc, err := net.ListenPacket(protoUDP, addr)
			if err != nil {
				return err
			}
			defer context.AfterFunc(ctx, func() { _ = pc.Close() })()
			defer func() { _ = pc.Close() }()
			serve = append(serve, func() error { return standInUDP(pc, p, peers) })
		} else {
			ln, err := net.Listen(protoTCP, addr)
			if err != nil {
				return err
			}
			defer func() { _ = ln.Close() }()
			defer context.AfterFunc(ctx, func() { _ = ln.Close() })()
			serve = append(serve, func() error { return standInTCP(ln, p, peers) })
		}
		names = append(names, p.String())
	}
	peers.mu.Lock()
	_, _ = fmt.Fprintln(out, standInLine(names))
	peers.mu.Unlock()
	ended := make(chan error, len(serve))
	for _, one := range serve {
		go func() { ended <- one() }()
	}
	err := <-ended
	if ctx.Err() != nil {
		return nil
	}
	return fmt.Errorf("a port ended: %w", err)
}

// passing is true for an error of one connection or datagram, after which the port still serves.
func passing(err error) bool {
	for _, e := range []error{syscall.ECONNABORTED, syscall.EMFILE, syscall.ENFILE, syscall.ENOBUFS, syscall.ENOMEM,
		syscall.ECONNREFUSED, syscall.ECONNRESET} {
		if errors.Is(err, e) {
			return true
		}
	}
	return false
}

func standInTCP(ln net.Listener, port standInPort, peers *peerLog) error {
	for {
		c, err := ln.Accept()
		if err != nil {
			if passing(err) {
				time.Sleep(10 * time.Millisecond)
				continue
			}
			return err
		}
		peers.add(c.RemoteAddr(), port)
		_ = c.SetDeadline(time.Now().Add(timeout))
		_, _ = io.WriteString(c, standInGreeting)
		_ = c.Close()
	}
}

func standInUDP(pc net.PacketConn, port standInPort, peers *peerLog) error {
	buf := make([]byte, 2048)
	for {
		_, from, err := pc.ReadFrom(buf)
		if err != nil {
			if passing(err) {
				time.Sleep(10 * time.Millisecond)
				continue
			}
			return err
		}
		peers.add(from, port)
		_, _ = pc.WriteTo([]byte(standInGreeting), from)
	}
}

// standInReady asks each port on the loopback for the greeting.
func standInReady(raw string) error {
	ports, err := readStandInPorts(raw)
	if err != nil {
		return err
	}
	start := time.Now()
	results := make([]dialResult, len(ports))
	var wg sync.WaitGroup
	for i, p := range ports {
		wg.Go(func() {
			addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(p.port))
			if p.proto == protoUDP {
				results[i] = dialUDP(addr, timeout, start, true)
			} else {
				results[i] = dialTCP(addr, timeout, start, true)
			}
		})
	}
	wg.Wait()
	for i, r := range results {
		if !r.answered {
			return fmt.Errorf("the port %s does not answer: %s", ports[i], r.how)
		}
	}
	return nil
}
