package proxy

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestGuestRouteLive calls the real Anthropic API through the route of a guest harness: one
// streaming and one JSON answer of claude-haiku-5-5, max_tokens 30, and compares the usage that
// `proxy` counted with the usage in each answer. It runs only with JR2_GUEST_LIVE=1 and the key
// in JR2_ANTHROPIC_KEY. The key goes to a file in the test's temp folder, which the test removes,
// as a Held secret; the test never writes it anywhere else.
func TestGuestRouteLive(t *testing.T) {
	if os.Getenv("JR2_GUEST_LIVE") != "1" || os.Getenv("JR2_ANTHROPIC_KEY") == "" {
		t.Skip("set JR2_GUEST_LIVE=1 and JR2_ANTHROPIC_KEY to call the real API")
	}
	const model = "claude-haiku-5-5"
	dir := t.TempDir()
	keyFile := filepath.Join(dir, "ANTHROPIC_API_KEY")
	if err := os.WriteFile(keyFile, []byte(os.Getenv("JR2_ANTHROPIC_KEY")), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, _ := json.Marshal(map[string]any{
		"address":    "10.96.4.17",
		"guestModel": true,
		"listen": map[string]any{"dns": "127.0.0.1:0", "http": "127.0.0.1:0", "tls": "127.0.0.1:0",
			"keys": "127.0.0.1:0", "health": "127.0.0.1:0", "harness": "127.0.0.1:0"},
		"secrets": []map[string]any{{"name": "ANTHROPIC_API_KEY", "file": keyFile, "hosts": []string{"api.anthropic.com"}}},
		"targets": []map[string]any{{"id": "model-anthropic", "url": "https://api.anthropic.com",
			"secrets": []string{"ANTHROPIC_API_KEY"}}},
	})
	rules, err := Parse(cfg)
	if err != nil {
		t.Fatal(err)
	}
	logBuf := &lockedBuf{}
	srv, err := New(rules, Options{Stdout: logBuf, KeyDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(srv.CA().CertPEM)
	client := &http.Client{Timeout: 60 * time.Second, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", srv.Addr("tls"))
		},
		TLSClientConfig: &tls.Config{RootCAs: pool}, ForceAttemptHTTP2: true,
	}}
	g := &guestRig{rig: &rig{t: t, srv: srv, log: logBuf}, c: client}
	tok := newToken(t)
	if code := g.register("live", tok, "model-anthropic", "jr2-held-ANTHROPIC_API_KEY", model); code != 201 {
		t.Fatalf("register: %d", code)
	}
	hdr := map[string]string{"x-api-key": tok, "anthropic-version": "2023-06-01", "content-type": "application/json"}
	body := func(stream bool) string {
		b, _ := json.Marshal(map[string]any{"model": model, "max_tokens": 30, "stream": stream,
			"messages": []map[string]string{{"role": "user", "content": "Say hello in five words."}}})
		return string(b)
	}

	code, text := g.do("POST", guestMessages, hdr, body(false))
	if code != 200 {
		t.Fatalf("JSON: %d %s", code, text)
	}
	var ans struct {
		Usage struct {
			Input      int64 `json:"input_tokens"`
			Output     int64 `json:"output_tokens"`
			CacheRead  int64 `json:"cache_read_input_tokens"`
			CacheWrite int64 `json:"cache_creation_input_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal([]byte(text), &ans); err != nil {
		t.Fatal(err)
	}
	want := ModelUsage{Input: ans.Usage.Input, Output: ans.Usage.Output, CacheRead: ans.Usage.CacheRead,
		CacheWrite: ans.Usage.CacheWrite, Requests: 1}

	code, text = g.do("POST", guestMessages, hdr, body(true))
	if code != 200 {
		t.Fatalf("stream: %d %s", code, text)
	}
	// The stream's usage, read here with no code of the count: message_start, then the last
	// message_delta.
	var sIn, sOut, sRead, sWrite int64
	for ev := range strings.SplitSeq(strings.ReplaceAll(text, "\r\n", "\n"), "\n\n") {
		for line := range strings.SplitSeq(ev, "\n") {
			data, ok := strings.CutPrefix(line, "data: ")
			if !ok {
				continue
			}
			var e map[string]any
			if json.Unmarshal([]byte(data), &e) != nil {
				continue
			}
			var u map[string]any
			switch e["type"] {
			case "message_start":
				u, _ = e["message"].(map[string]any)["usage"].(map[string]any)
			case "message_delta":
				u, _ = e["usage"].(map[string]any)
			}
			num := func(k string, dst *int64) {
				if v, ok := u[k].(float64); ok {
					*dst = int64(v)
				}
			}
			num("input_tokens", &sIn)
			num("output_tokens", &sOut)
			num("cache_read_input_tokens", &sRead)
			num("cache_creation_input_tokens", &sWrite)
		}
	}
	want.Input += sIn
	want.Output += sOut
	want.CacheRead += sRead
	want.CacheWrite += sWrite
	want.Requests++

	code, by := g.withdraw("live")
	if code != 200 || by[model] != want || len(by) != 1 {
		t.Fatalf("the count %+v, the answers' usage %+v", by, want)
	}
	t.Logf("requests 2; JSON in %d out %d; stream in %d out %d; counted %+v", ans.Usage.Input, ans.Usage.Output,
		sIn, sOut, by[model])
	if strings.Contains(logBuf.String(), os.Getenv("JR2_ANTHROPIC_KEY")) || strings.Contains(logBuf.String(), tok) {
		t.Fatal("the log holds the key or the token")
	}
}
