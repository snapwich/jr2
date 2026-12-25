package proxy

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"time"
)

// MaxHelloBytes bounds the bytes that `proxy` reads to find the TLS name. A ClientHello with a
// post-quantum key share is about 1.8 KiB; one TLS record holds at most 16 KiB.
const MaxHelloBytes = 32 << 10

// errSniffed ends the handshake that read the ClientHello: the name is known, and no byte was
// written.
var errSniffed = errors.New("sniffed")

// readOnly is a net.Conn that reads from r and refuses each write, so the handshake that reads the
// ClientHello sends nothing to the client.
type readOnly struct {
	r io.Reader
	net.Conn
}

func (c readOnly) Read(p []byte) (int, error)  { return c.r.Read(p) }
func (c readOnly) Write(p []byte) (int, error) { return 0, io.ErrClosedPipe }

// readHello reads the ClientHello from br with crypto/tls's own parser, and gives the TLS name and
// each byte that it read. The read is bounded by MaxHelloBytes and by the read deadline of conn,
// which the caller sets.
func readHello(conn net.Conn, br *bufio.Reader) (name string, seen []byte, err error) {
	var buf bytes.Buffer
	tee := io.TeeReader(io.LimitReader(br, MaxHelloBytes), &buf)
	var hello *tls.ClientHelloInfo
	srv := tls.Server(readOnly{r: tee, Conn: conn}, &tls.Config{
		GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
			hello = h
			return nil, errSniffed
		},
	})
	err = srv.Handshake()
	if hello == nil {
		if err == nil {
			err = errors.New("no ClientHello")
		}
		return "", buf.Bytes(), err
	}
	return hello.ServerName, buf.Bytes(), nil
}

// replayConn is a net.Conn whose first bytes are the bytes that were read to decide it.
type replayConn struct {
	r io.Reader
	net.Conn
}

func (c *replayConn) Read(p []byte) (int, error) { return c.r.Read(p) }

// replay gives conn with seen, then what br holds, then the rest of conn.
func replay(conn net.Conn, seen []byte, br *bufio.Reader) net.Conn {
	return &replayConn{r: io.MultiReader(bytes.NewReader(seen), br), Conn: conn}
}

// TLS alert descriptions (RFC 8446).
const (
	alertAccessDenied    = 49
	alertInternalError   = 80
	alertUnrecognizedNam = 112
)

// writeAlert writes one fatal TLS alert, the reason of a refusal, and the caller closes.
func writeAlert(conn net.Conn, desc byte) {
	_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
	_, _ = conn.Write([]byte{0x15, 0x03, 0x03, 0x00, 0x02, 0x02, desc})
}
