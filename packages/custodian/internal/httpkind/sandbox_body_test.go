package httpkind

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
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
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/guestwire"
	"github.com/snapwich/jr2/packages/custodian/internal/spawner"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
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
	conn := guestwire.NewConn(a, func(string) {})
	t.Cleanup(conn.Close)

	r := runner(t, srv, "jira")
	r.Sandbox = func(context.Context) (*guestwire.Conn, error) { return conn, nil }
	r.SandboxRoot = work
	r.MaxFileBody = 4096
	r.Scratch = filepath.Join(t.TempDir(), "http")
	expecting := func(path string, sum *string) wire.Output {
		req := request(srv.URL + "/upload")
		req.Method = "PUT"
		req.Body = &wire.Body{File: &wire.FileRef{Worktree: "app/jr2-work", Path: path, ContentType: "application/pdf",
			SHA256: sum}}
		return r.Run(context.Background(), req)
	}
	send := func(path string) wire.Output { return expecting(path, nil) }
	out := send("dist/report.pdf")
	if out.Outcome != wire.OutcomeResponse || out.Response.Status != 201 {
		t.Fatalf("got %+v", out)
	}
	if got.Load() != "PUT application/pdf the report" {
		t.Fatalf("the server got %q", got.Load())
	}
	// The output gives the sha256 of the bytes that were sent, with an expected one and without.
	sum := fmt.Sprintf("%x", sha256.Sum256([]byte("the report")))
	if out.Response.SHA256 != sum {
		t.Fatalf("the output gives the sha256 %q, want %s", out.Response.SHA256, sum)
	}
	if out := expecting("dist/report.pdf", &sum); out.Outcome != wire.OutcomeResponse || out.Response.SHA256 != sum {
		t.Fatalf("with the expected sha256: got %+v", out)
	}
	before := sends.Load()
	// Another file than the expected one, and a value that is no sha256: never "no check".
	other := fmt.Sprintf("%x", sha256.Sum256([]byte("the approved report")))
	upper, short, empty, none := strings.ToUpper(sum), sum[:63], "", "none"
	for _, bad := range []*string{&other, &upper, &short, &empty, &none} {
		out := expecting("dist/report.pdf", bad)
		if out.Outcome != wire.OutcomeRefused || !strings.Contains(out.Reason, "sha256") ||
			!strings.Contains(out.Reason, "nothing was sent") {
			t.Errorf("with the expected sha256 %q: got %+v", *bad, out)
		}
	}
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
	// The path can come from the input, so a reason repeats a bounded part of it.
	long := strings.Repeat("p", 100_000)
	for _, bad := range []string{long, "../" + long, "/" + long} {
		out := send(bad)
		if out.Outcome != wire.OutcomeRefused || len(out.Reason) > 1000 || !strings.Contains(out.Reason, "pppp...") {
			t.Errorf("a path of %d characters: got %s and a reason of %d characters", len(bad), out.Outcome, len(out.Reason))
		}
	}
	if sends.Load() != before {
		t.Fatal("a refused file body was sent")
	}
	if left, err := os.ReadDir(r.Scratch); err != nil || len(left) != 0 {
		t.Fatalf("the scratch holds %v (%v)", left, err)
	}
	if r.held.used != 0 {
		t.Fatalf("%d bytes of file bodies are still counted as held", r.held.used)
	}
}

// A guest agent that lies about a file's size, or a Sandbox that ends in the middle: the Effector holds
// the whole file before it sends a byte (ADR-0067), so the Effect is `refused` and the host gets nothing.
func TestAFileBodyWhoseStreamLiesIsRefusedWithNothingSent(t *testing.T) {
	var sends atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { sends.Add(1) }))
	defer srv.Close()
	for _, lie := range []string{"short", "long", "silent"} {
		a, b := net.Pipe()
		conn := guestwire.NewConn(a, func(string) {})
		go func() {
			agent := frametest.NewAgent(b)
			m, err := agent.Next()
			if err != nil {
				return
			}
			call := m.GetCall()
			go func() { _ = agent.Drop() }()
			agent.Answer(call, &guestpb.ReadOpened{Size: new(uint64(10)), Links: new(uint64(1))})
			switch lie {
			case "long":
				agent.Answer(call, &guestpb.Part{Data: bytes.Repeat([]byte("A"), 16)})
				agent.Answer(call, &guestpb.ReadEnd{Total: new(uint64(16))})
			case "short":
				agent.Answer(call, &guestpb.Part{Data: []byte("AAAA")})
				agent.Answer(call, &guestpb.ReadEnd{Total: new(uint64(4))})
			case "silent":
				agent.Answer(call, &guestpb.Part{Data: []byte("AAAA")})
			}
		}()
		r := runner(t, srv)
		r.Scratch = t.TempDir()
		r.Sandbox = func(context.Context) (*guestwire.Conn, error) { return conn, nil }
		req := request(srv.URL + "/upload")
		req.Method = "PUT"
		req.TimeoutMs = 500
		req.Body = &wire.Body{File: &wire.FileRef{Worktree: "app", Path: "f"}}
		out := r.Run(context.Background(), req)
		if out.Outcome != wire.OutcomeRefused || !strings.Contains(out.Reason, "nothing was sent") {
			t.Fatalf("%s: got %+v", lie, out)
		}
		conn.Close()
	}
	if sends.Load() != 0 {
		t.Fatal("a file body that did not come whole was sent")
	}
}

// The file bodies that an Effector holds at one time share one bound, so that together they stay in the
// scratch: one more waits until a held one ends, or until its own timeout.
func TestTheHeldFileBodiesShareOneBound(t *testing.T) {
	var h room
	free, err := h.take(t.Context(), 60, 100)
	if err != nil {
		t.Fatal(err)
	}
	short, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if _, err := h.take(short, 50, 100); err == nil {
		t.Fatal("110 of 100 bytes are held")
	}
	took := make(chan error, 1)
	go func() {
		_, err := h.take(t.Context(), 50, 100)
		took <- err
	}()
	free()
	if err := <-took; err != nil {
		t.Fatal(err)
	}
}
