// A forger of the mutual TLS of ADR-0058, for the tests alone: a TLS 1.3 peer on its stdin and
// stdout that shows a certificate with a private key that is NOT the certificate's. Node refuses to
// make such a peer (OpenSSL checks that the key and the certificate agree), and Go builds one when
// it is told to. So a test can show that the handshake proves the private key: a genuine
// certificate of the pinned key, copied by a peer that does not hold that key, is refused.
//
// Usage: forge-tls client|server CERT_PEM_FILE KEY_PEM_FILE [SERVER_NAME]
// It says on stderr "handshake ok" or "handshake failed: ...". As a client, after a handshake it
// sends one HTTP request and copies what it reads to stderr.
package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"os"
	"time"
)

type stdio struct{}

func (stdio) Read(p []byte) (int, error)       { return os.Stdin.Read(p) }
func (stdio) Write(p []byte) (int, error)      { return os.Stdout.Write(p) }
func (stdio) Close() error                     { os.Stdout.Close(); return nil }
func (stdio) LocalAddr() net.Addr              { return &net.UnixAddr{Name: "stdio"} }
func (stdio) RemoteAddr() net.Addr             { return &net.UnixAddr{Name: "stdio"} }
func (stdio) SetDeadline(time.Time) error      { return nil }
func (stdio) SetReadDeadline(time.Time) error  { return nil }
func (stdio) SetWriteDeadline(time.Time) error { return nil }

func block(path string) []byte {
	raw, err := os.ReadFile(path)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	b, _ := pem.Decode(raw)
	if b == nil {
		fmt.Fprintln(os.Stderr, "no PEM in", path)
		os.Exit(2)
	}
	return b.Bytes
}

func main() {
	if len(os.Args) < 4 {
		fmt.Fprintln(os.Stderr, "usage: forge-tls client|server CERT KEY [NAME]")
		os.Exit(2)
	}
	key, err := x509.ParsePKCS8PrivateKey(block(os.Args[3]))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	// The certificate and a key that is not its own: no check of the pair is made.
	cert := tls.Certificate{Certificate: [][]byte{block(os.Args[2])}, PrivateKey: key}
	cfg := &tls.Config{
		Certificates:       []tls.Certificate{cert},
		MinVersion:         tls.VersionTLS13,
		InsecureSkipVerify: true, //nolint:gosec // a forger reads no peer
		ClientAuth:         tls.RequireAnyClientCert,
	}
	if len(os.Args) > 4 {
		cfg.ServerName = os.Args[4]
	}
	var conn *tls.Conn
	if os.Args[1] == "client" {
		conn = tls.Client(stdio{}, cfg)
	} else {
		conn = tls.Server(stdio{}, cfg)
	}
	if err := conn.Handshake(); err != nil {
		fmt.Fprintln(os.Stderr, "handshake failed:", err)
		os.Exit(1)
	}
	fmt.Fprintln(os.Stderr, "handshake ok")
	if os.Args[1] == "client" {
		_, _ = conn.Write([]byte("GET /agents/x/surface HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n"))
		got, err := io.ReadAll(conn)
		fmt.Fprintf(os.Stderr, "read %d bytes: %q (%v)\n", len(got), got, err)
		return
	}
	got, err := io.ReadAll(io.LimitReader(conn, 4096))
	fmt.Fprintf(os.Stderr, "read %d bytes (%v)\n", len(got), err)
}
