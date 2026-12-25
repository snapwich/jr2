package main

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/guestprobe"
)

func call(args []string, _ map[string]string) (int, string) {
	var stderr bytes.Buffer
	code := run(args, &stderr)
	return code, stderr.String()
}

func TestAWrongCallIsExitTwo(t *testing.T) {
	for _, args := range [][]string{nil, {"http"}, {"http", "a", "b"}, {"nope"}, {"http", "ftp://x/"}, {"unix", "rel", "/_ping"},
		{"tcp", "nohost"}} {
		if code, _ := call(args, nil); code != 2 {
			t.Errorf("%v: exit %d, want 2", args, code)
		}
	}
	if code, _ := call([]string{"guest", "10.96.4.17:7443"}, nil); code != 2 {
		t.Errorf("guest with an argument: exit %d, want 2", code)
	}
}

// ADR-0063: the guest probe believes only the guest agent, pid 1 of its container. A socket of
// this test's process (which is not pid 1), with the right answer, fails the probe. (The probe
// that passes is in package guestprobe, in a pid namespace of its own.)
func TestGuestBelievesOnlyTheGuestAgent(t *testing.T) {
	ln, err := guestprobe.Listen(guestprobe.Name)
	if errors.Is(err, syscall.EADDRINUSE) {
		t.Skip("the guest agent's name is taken in this network namespace")
	}
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { guestprobe.Serve(ctx, ln, func() string { return guestprobe.Ready }); close(done) }()
	if code, msg := call([]string{"guest"}, nil); code != 1 || !strings.Contains(msg, "not the guest agent's") {
		t.Errorf("a socket that is not pid 1's: exit %d %q", code, msg)
	}
	cancel()
	<-done
	if code, msg := call([]string{"guest"}, nil); code != 1 || !strings.Contains(msg, "does not answer") {
		t.Errorf("no guest agent: exit %d %q", code, msg)
	}
}

func TestHTTPPassesOnA2xxAndFailsOnEachOther(t *testing.T) {
	status := http.StatusNoContent
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(status)
	}))
	defer srv.Close()
	if code, msg := call([]string{"http", srv.URL + "/healthz"}, nil); code != 0 {
		t.Fatalf("204: exit %d %s", code, msg)
	}
	for _, s := range []int{http.StatusServiceUnavailable, http.StatusFound} {
		status = s
		if code, _ := call([]string{"http", srv.URL + "/healthz"}, nil); code != 1 {
			t.Errorf("%d: exit %d, want 1", s, code)
		}
	}
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	_ = ln.Close()
	if code, _ := call([]string{"http", "http://" + addr + "/healthz"}, nil); code != 1 {
		t.Errorf("a closed port: exit %d, want 1", code)
	}
}

func TestUnixAsksOverTheSocket(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "d.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Skipf("no unix socket here: %v", err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/_ping" {
			_, _ = w.Write([]byte("OK"))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	})}
	go func() { _ = srv.Serve(ln) }()
	defer func() { _ = srv.Close() }()
	if code, msg := call([]string{"unix", sock, "/_ping"}, nil); code != 0 {
		t.Fatalf("exit %d %s", code, msg)
	}
	if code, _ := call([]string{"unix", sock, "/other"}, nil); code != 1 {
		t.Errorf("a 404: exit %d, want 1", code)
	}
	if code, _ := call([]string{"unix", sock + ".gone", "/_ping"}, nil); code != 1 {
		t.Errorf("no socket: exit %d, want 1", code)
	}
}

func TestTCPConnects(t *testing.T) {
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	defer func() { _ = ln.Close() }()
	if code, msg := call([]string{"tcp", ln.Addr().String()}, nil); code != 0 {
		t.Fatalf("exit %d %s", code, msg)
	}
}
