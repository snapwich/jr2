package main

import (
	"bytes"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func call(args []string, env map[string]string) (int, string) {
	var stderr bytes.Buffer
	code := run(args, func(k string) string { return env[k] }, &stderr)
	return code, stderr.String()
}

func TestAWrongCallIsExitTwo(t *testing.T) {
	for _, args := range [][]string{nil, {"http"}, {"http", "a", "b"}, {"nope"}, {"http", "ftp://x/"}, {"unix", "rel", "/_ping"},
		{"tcp", "nohost"}} {
		if code, _ := call(args, nil); code != 2 {
			t.Errorf("%v: exit %d, want 2", args, code)
		}
	}
	if code, msg := call([]string{"guest"}, nil); code != 2 || !strings.Contains(msg, "neither") {
		t.Errorf("guest with no env: exit %d %q", code, msg)
	}
	if code, _ := call([]string{"guest"}, map[string]string{envHarness: "custodian:7443"}); code != 2 {
		t.Errorf("guest with a name in place of an address: exit %d, want 2", code)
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

// A table as the kernel writes it: 10.96.4.17:7443 is 1104600A:1D13 (each 32-bit word in little-endian
// order), and state 01 is ESTABLISHED, 0A is LISTEN.
const tcpHead = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"

func writeTables(t *testing.T, tcp, tcp6 string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "tcp"), []byte(tcpHead+tcp), 0o600); err != nil {
		t.Fatal(err)
	}
	if tcp6 != "" {
		if err := os.WriteFile(filepath.Join(dir, "tcp6"), []byte(tcpHead+tcp6), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	old := procNet
	procNet = dir
	t.Cleanup(func() { procNet = old })
}

func TestGuestNeedsEachConnectionEstablished(t *testing.T) {
	env := map[string]string{envHarness: "10.96.4.17:7443", envEffector: "10.96.4.17:7444"}
	harness := "   0: 0501F40A:A1B2 1104600A:1D13 01 00000000:00000000 00:00000000 00000000  1000        0 101 1\n"
	effector := "   1: 0501F40A:A1B3 1104600A:1D14 01 00000000:00000000 00:00000000 00000000  1000        0 102 1\n"
	closing := "   2: 0501F40A:A1B4 1104600A:1D14 06 00000000:00000000 00:00000000 00000000  1000        0 103 1\n"

	writeTables(t, harness+effector, "")
	if code, msg := call([]string{"guest"}, env); code != 0 {
		t.Fatalf("both connections: exit %d %s", code, msg)
	}
	writeTables(t, harness+closing, "")
	if code, msg := call([]string{"guest"}, env); code != 1 || !strings.Contains(msg, envEffector) {
		t.Fatalf("no Effector connection: exit %d %q", code, msg)
	}
	// A Command pod's guest agent has the Effector's connection alone (ADR-0068).
	writeTables(t, effector, "")
	if code, msg := call([]string{"guest"}, map[string]string{envEffector: "10.96.4.17:7444"}); code != 0 {
		t.Fatalf("a Command pod: exit %d %s", code, msg)
	}
	// A line that does not parse is skipped, not a failure.
	writeTables(t, "garbage\n   9: zz:zz yy:yy 01\n"+harness, "")
	if code, msg := call([]string{"guest"}, map[string]string{envHarness: "10.96.4.17:7443"}); code != 0 {
		t.Fatalf("garbage before the line: exit %d %s", code, msg)
	}
}

func TestGuestReadsTheIPv6Table(t *testing.T) {
	// fd00::11 port 7443, and 10.96.4.17 as an IPv4-mapped address (::ffff:10.96.4.17).
	v6 := "   0: 00000000000000000000000001000000:A1B2 000000FD000000000000000011000000:1D13 01 0 0 0 0 0 1\n"
	mapped := "   1: 0000000000000000FFFF00000501F40A:A1B2 0000000000000000FFFF00001104600A:1D14 01 0 0 0 0 0 1\n"
	writeTables(t, "", v6+mapped)
	env := map[string]string{envHarness: "[fd00::11]:7443", envEffector: "10.96.4.17:7444"}
	if code, msg := call([]string{"guest"}, env); code != 0 {
		t.Fatalf("exit %d %s", code, msg)
	}
}

func TestParseAddr(t *testing.T) {
	ip, port, ok := parseAddr("0100007F:1F90")
	if !ok || !ip.Equal(net.IPv4(127, 0, 0, 1)) || port != 8080 {
		t.Fatalf("got %v %d %v", ip, port, ok)
	}
	for _, bad := range []string{"", "0100007F", "0100007F:1F9", "0100007G:1F90", "01000:1F90", "0100007F:ZZZZ"} {
		if _, _, ok := parseAddr(bad); ok {
			t.Errorf("%q parsed", bad)
		}
	}
}

func TestGuestSeesALiveConnectionInTheKernelsTable(t *testing.T) {
	if _, err := os.Stat("/proc/net/tcp"); err != nil {
		t.Skip("no /proc/net/tcp here")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	c, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if code, msg := call([]string{"guest"}, map[string]string{envHarness: ln.Addr().String()}); code != 0 {
		t.Fatalf("exit %d %s", code, msg)
	}
}
