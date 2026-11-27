package main

import (
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"time"
)

// relayDialTimeout bounds the connect to the port in the pod. A port where nothing listens is
// refused at once; the bound is for a dial that gets no answer.
const relayDialTimeout = 10 * time.Second

// relay is `effector relay <host:port>`: the pod's half of `jr2 workspace forward` (ADR-0009,
// ADR-0085). The CLI runs it by `kubectl exec -i` in the Harness container, once for each
// connection. It makes one TCP connection to <host:port> and joins its stdin and stdout to that
// connection: the bytes on stdin go to the connection, and the bytes from the connection go to
// stdout. The exec enters the pod's network namespace through the kubelet and the container
// runtime, so it reaches a listener in the pod also when the pod runs on a kernel of its own,
// where a kubelet port-forward does not reach.
//
// The end of stdin closes the write half of the connection, and the relay reads on until the
// other end closes: a client that half-closes still gets its answer. The relay exits when the
// connection gives no more bytes, with 0 when it closed cleanly. It exits with 1, and says why on
// stderr, when the dial fails or a copy fails, and with 2 on a bad call. It is a static Go binary
// with the standard library only, so it runs in each image that mounts /opt/jr2. No proxy name in
// the env applies.
func relay(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) != 1 {
		_, _ = fmt.Fprintln(stderr, "usage: effector relay <host:port>")
		return 2
	}
	host, port, err := net.SplitHostPort(args[0])
	if n, perr := strconv.Atoi(port); err != nil || host == "" || perr != nil || n < 1 || n > 65535 {
		_, _ = fmt.Fprintf(stderr, "effector relay: %q is not <host:port>\n", args[0])
		return 2
	}
	conn, err := net.DialTimeout("tcp", args[0], relayDialTimeout)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "effector relay: %v\n", err)
		return 1
	}
	defer func() { _ = conn.Close() }()
	tcp, _ := conn.(*net.TCPConn)

	// stdin to the connection. Its end closes the write half, so the other end reads an EOF and the
	// answer still comes back. A failed write is the connection's end, which the read below sees.
	go func() {
		_, _ = io.Copy(conn, stdin)
		if tcp != nil {
			_ = tcp.CloseWrite()
		}
	}()

	// The connection to stdout, until the other end closes. A failed write to stdout is the end of
	// the exec: the client is gone, so the connection closes.
	if _, err := io.Copy(stdout, conn); err != nil && !errors.Is(err, net.ErrClosed) {
		_, _ = fmt.Fprintf(stderr, "effector relay: %v\n", err)
		return 1
	}
	return 0
}
