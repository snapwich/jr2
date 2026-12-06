package httpkind

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"

	"github.com/snapwich/jr2/effector/internal/guestwire"
	"github.com/snapwich/jr2/effector/internal/spawner"
	"github.com/snapwich/jr2/effector/internal/wire"
)

// ADR-0067, ADR-0068, ADR-0076: the Effector of a Sandbox's Custodian reads a file body from the
// Sandbox's guest agent by the safe stream read, and mounts nothing. A symlink, a FIFO, a file with
// two links, `..`, an absolute path, a folder, a missing file and a file past the bound are each
// `refused`, with nothing sent.
func TestAFileBodyIsReadFromTheSandboxsGuestAgent(t *testing.T) {
	var got atomic.Value
	var sends atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sends.Add(1)
		b, _ := io.ReadAll(r.Body)
		got.Store(r.Method + " " + r.Header.Get("Content-Type") + " " + string(b))
		w.WriteHeader(201)
	}))
	defer srv.Close()

	work := t.TempDir()
	tree := filepath.Join(work, "app", "jr2-work")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(tree, "dist"), 0o755))
	must(os.WriteFile(filepath.Join(tree, "dist", "report.pdf"), []byte("the report"), 0o644))
	must(os.WriteFile(filepath.Join(tree, "big"), make([]byte, 5000), 0o644))
	outside := filepath.Join(t.TempDir(), "secret")
	must(os.WriteFile(outside, []byte("TOPSECRET"), 0o600))
	must(os.Symlink(outside, filepath.Join(tree, "link")))
	must(os.Symlink(filepath.Join(tree, "dist"), filepath.Join(tree, "dirlink")))
	must(syscall.Mkfifo(filepath.Join(tree, "fifo"), 0o644))
	must(os.Link(outside, filepath.Join(tree, "hard")))

	a, b := net.Pipe()
	go spawner.ServeWith(b, b, io.Discard, spawner.Options{})
	conn := guestwire.NewConn(a)
	t.Cleanup(conn.Close)

	r := runner(t, srv, "jira")
	r.Sandbox = func(context.Context) (*guestwire.Conn, error) { return conn, nil }
	r.SandboxRoot = work
	r.MaxFileBody = 4096
	send := func(path string) wire.Output {
		req := request(srv.URL + "/upload")
		req.Method = "PUT"
		req.Body = &wire.Body{File: &wire.FileRef{Worktree: "app/jr2-work", Path: path, ContentType: "application/pdf"}}
		return r.Run(context.Background(), req)
	}
	out := send("dist/report.pdf")
	if out.Outcome != wire.OutcomeResponse || out.Response.Status != 201 {
		t.Fatalf("got %+v", out)
	}
	if got.Load() != "PUT application/pdf the report" {
		t.Fatalf("the server got %q", got.Load())
	}
	before := sends.Load()
	for _, bad := range []string{"link", "dirlink/report.pdf", "fifo", "hard", "../../../etc/passwd", "/etc/passwd",
		"dist", "missing", "big"} {
		out := send(bad)
		if out.Outcome != wire.OutcomeRefused || !strings.Contains(out.Reason, "nothing was sent") {
			t.Errorf("%q: got %+v", bad, out)
		}
		if strings.Contains(out.Reason, "TOPSECRET") {
			t.Errorf("%q: the reason holds the file's content", bad)
		}
	}
	if sends.Load() != before {
		t.Fatal("a refused file body was sent")
	}
}

// A guest agent that lies about a file's size: a body that ends early is never sent as a short body,
// and one that grows is cut at the size it said; the request fails, `unknown`, since the host may
// have read a part, or all of the size.
func TestAFileBodyWhoseStreamLiesIsNotSentWhole(t *testing.T) {
	var whole, over atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, err := io.ReadAll(r.Body)
		if len(b) > 10 {
			over.Add(1)
		}
		if err == nil && len(b) != 10 {
			whole.Add(1)
		}
		w.WriteHeader(201)
	}))
	defer srv.Close()
	for _, lie := range []string{"short", "long"} {
		a, b := net.Pipe()
		conn := guestwire.NewConn(a)
		go func() {
			rd := bufio.NewReader(b)
			line, err := rd.ReadBytes('\n')
			if err != nil {
				return
			}
			go func() { _, _ = io.Copy(io.Discard, rd) }()
			var f map[string]any
			_ = json.Unmarshal(line, &f)
			id := f["id"].(string)
			enc := json.NewEncoder(b)
			_ = enc.Encode(map[string]any{"id": id, "op": "opened", "size": 10, "links": 1})
			data := "QUFBQQ==" // 4 bytes
			if lie == "long" {
				data = "QUFBQUFBQUFBQUFBQUFBQQ==" // 16 bytes
			}
			_ = enc.Encode(map[string]any{"id": id, "op": "data", "data": data})
			if lie == "short" {
				_ = enc.Encode(map[string]any{"id": id, "op": "end", "bytes": 4})
			}
		}()
		r := runner(t, srv)
		r.Sandbox = func(context.Context) (*guestwire.Conn, error) { return conn, nil }
		req := request(srv.URL + "/upload")
		req.Method = "PUT"
		req.TimeoutMs = 3000
		req.Body = &wire.Body{File: &wire.FileRef{Worktree: "app", Path: "f"}}
		out := r.Run(context.Background(), req)
		if lie == "short" && out.Outcome == wire.OutcomeResponse {
			t.Fatalf("%s: a lying stream was sent as a body: %+v", lie, out)
		}
		// A file that grows is cut at the size it said: the transport sends that many bytes, and
		// may end before it reads past them, so the request may also be answered.
		if out.Outcome != wire.OutcomeUnknown && (lie == "short" || out.Outcome != wire.OutcomeResponse) {
			t.Fatalf("%s: got %+v", lie, out)
		}
		conn.Close()
	}
	if whole.Load() != 0 || over.Load() != 0 {
		t.Fatal("the server read a body that is not of the size the guest agent said")
	}
}
