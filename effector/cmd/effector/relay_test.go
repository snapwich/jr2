package main

import (
	"bytes"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

// listen serves one connection on loopback with serve, and answers its address.
func listen(t *testing.T, serve func(net.Conn)) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		c, err := l.Accept()
		if err != nil {
			return
		}
		defer func() { _ = c.Close() }()
		serve(c)
	}()
	return l.Addr().String()
}

// safeBuffer is a bytes.Buffer that the relay writes while the test reads.
type safeBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *safeBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *safeBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// The bytes on stdin reach the port, and the answer comes back on stdout. The end of stdin is a
// half-close: the server reads its EOF and still answers, and the relay exits 0 when the server
// closes (ADR-0009).
func TestRelayCarriesOneConnectionAndAHalfClose(t *testing.T) {
	addr := listen(t, func(c net.Conn) {
		got, _ := io.ReadAll(c) // until the relay's half-close
		_, _ = c.Write([]byte("got " + string(got)))
	})
	var stdout, stderr bytes.Buffer
	if code := relay([]string{addr}, strings.NewReader("ping"), &stdout, &stderr); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	if stdout.String() != "got ping" {
		t.Fatalf("stdout %q", stdout.String())
	}
}

// The server closes first while stdin stays open, as when an sshd ends the session: the relay
// exits, and does not wait for stdin.
func TestRelayEndsWhenTheServerCloses(t *testing.T) {
	addr := listen(t, func(c net.Conn) { _, _ = c.Write([]byte("SSH-2.0-server\r\n")) })
	stdin, keep := io.Pipe()
	defer func() { _ = keep.Close() }()
	var stdout safeBuffer
	var stderr bytes.Buffer
	done := make(chan int, 1)
	go func() { done <- relay([]string{addr}, stdin, &stdout, &stderr) }()
	select {
	case code := <-done:
		if code != 0 || stdout.String() != "SSH-2.0-server\r\n" {
			t.Fatalf("exit %d, stdout %q, stderr %q", code, stdout.String(), stderr.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the relay did not end when the server closed")
	}
}

// Both directions at once, in pieces: what the server sends while the client still sends.
func TestRelayCarriesBothDirectionsAtOnce(t *testing.T) {
	addr := listen(t, func(c net.Conn) { _, _ = io.Copy(c, c) }) // an echo, until EOF
	stdin, feed := io.Pipe()
	var stdout safeBuffer
	var stderr bytes.Buffer
	done := make(chan int, 1)
	go func() { done <- relay([]string{addr}, stdin, &stdout, &stderr) }()
	for _, piece := range []string{"one ", "two ", "three"} {
		_, err := feed.Write([]byte(piece))
		must(t, err)
		want := piece
		deadline := time.Now().Add(5 * time.Second)
		for !strings.HasSuffix(stdout.String(), want) {
			if time.Now().After(deadline) {
				t.Fatalf("the echo of %q did not come back: %q", piece, stdout.String())
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	must(t, feed.Close())
	if code := <-done; code != 0 || stdout.String() != "one two three" {
		t.Fatalf("exit %d, stdout %q, stderr %q", code, stdout.String(), stderr.String())
	}
}

// A port where nothing listens fails at once with the reason; a bad call exits 2.
func TestRelayRefusesWithTheReason(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	addr := l.Addr().String()
	must(t, l.Close())
	var stdout, stderr bytes.Buffer
	if code := relay([]string{addr}, strings.NewReader(""), &stdout, &stderr); code != 1 {
		t.Fatalf("exit %d, want 1", code)
	}
	if !strings.Contains(stderr.String(), "refused") {
		t.Fatalf("the reason: %q", stderr.String())
	}
	for _, args := range [][]string{nil, {"a:1", "b:2"}, {"8080"}, {":8080"}, {"127.0.0.1:0"}, {"127.0.0.1:x"},
		{"127.0.0.1:65536"}} {
		stderr.Reset()
		if code := relay(args, strings.NewReader(""), &stdout, &stderr); code != 2 {
			t.Fatalf("%q: exit %d, want 2", args, code)
		}
		if !strings.Contains(stderr.String(), "relay") {
			t.Fatalf("%q: the reason: %q", args, stderr.String())
		}
	}
}

// failingReader gives its bytes, then a read error that is not an EOF.
type failingReader struct{ given bool }

func (f *failingReader) Read(p []byte) (int, error) {
	if !f.given {
		f.given = true
		return copy(p, "part"), nil
	}
	return 0, errors.New("the exec's stdin broke")
}

// A copy from stdin that fails is a failure of the relay, also when the server then answers and
// closes cleanly: the bytes that the client sent did not all arrive.
func TestRelayFailsWhenTheCopyFromStdinFails(t *testing.T) {
	addr := listen(t, func(c net.Conn) {
		got, _ := io.ReadAll(c)
		_, _ = c.Write([]byte("got " + string(got)))
	})
	var stdout, stderr bytes.Buffer
	if code := relay([]string{addr}, &failingReader{}, &stdout, &stderr); code != 1 {
		t.Fatalf("exit %d, want 1; stdout %q", code, stdout.String())
	}
	if !strings.Contains(stderr.String(), "the exec's stdin broke") {
		t.Fatalf("the reason: %q", stderr.String())
	}
}
