package pushkind

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"

	"github.com/snapwich/jr2/effector/internal/dialguard"
	"github.com/snapwich/jr2/effector/internal/wire"
)

// target is a listener that counts each connection that reaches it and answers nothing.
type target struct {
	ln net.Listener
	mu sync.Mutex
	n  int
}

func listenTarget(t *testing.T, addr string) *target {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Skipf("no listener on %s: %v", addr, err)
	}
	tg := &target{ln: ln}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			tg.mu.Lock()
			tg.n++
			tg.mu.Unlock()
			_ = conn.Close()
		}
	}()
	return tg
}

func (tg *target) connections() int {
	tg.mu.Lock()
	defer tg.mu.Unlock()
	return tg.n
}

func (tg *target) port() string {
	_, p, _ := net.SplitHostPort(tg.ln.Addr().String())
	return p
}

// An href of a batch answer is the LFS server's word (ADR-0059, ADR-0068): the Effector's own
// upload judges its dial, so an href at loopback, at the Instance's Repo cache, or at an address
// with a zone reaches no listener, the push is `rejected` at the upload with the reason, and the
// branch does not move. Only 127.0.0.1, where the batch API listens, is the test's exemption.
func TestAnHrefThatTheGuardRefusesGetsNoConnection(t *testing.T) {
	for _, tc := range []struct {
		name, listen, href, reason string
		cache                      bool
	}{
		{name: "loopback", listen: "127.0.0.2:0", href: "http://127.0.0.2:%s", reason: "loopback"},
		{name: "the Repo cache", listen: "127.0.0.1:0", href: "http://jr2-repo-cache.test:%s",
			reason: "Repo cache", cache: true},
		{name: "a zoned loopback literal", listen: "[::1]:0", href: "http://[::1%%25lo]:%s", reason: "zone"},
		{name: "a zoned private literal", listen: "127.0.0.1:0", href: "http://[fd00:ec2::254%%25eth0]:%s",
			reason: "zone"},
		{name: "a zoned link-local literal", listen: "127.0.0.1:0", href: "http://[fe80::1%%25eth0]:%s",
			reason: "zone"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := lfsFixture(t, "")
			f.runner.Guard = &dialguard.Guard{TestExempt: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}}
			tg := listenTarget(t, tc.listen)
			if tc.cache {
				f.runner.RepoCache = "jr2-repo-cache.test:" + tg.port()
				names(f, map[string]string{"jr2-repo-cache.test": "127.0.0.1"})
			}
			lfs := newLFSServer(t, f)
			lfs.hrefs = fmt.Sprintf(tc.href, tg.port())
			srv := httptest.NewServer(lfs)
			t.Cleanup(srv.Close)
			lfsConfigAtBase(t, f, srv.URL+"/lfs")
			before := remoteRef(f)
			largeFile(t, f, "big.bin", "an href that the guard refuses\n", true)

			out := f.runner.Run(t.Context(), f.lfsRequest(false))
			if out.Outcome != wire.OutcomeRejected || out.Push.Stage != stageUpload ||
				!strings.Contains(out.Reason, tc.reason) {
				t.Fatalf("got %+v %+v", out, out.Push)
			}
			if n := tg.connections(); n != 0 {
				t.Fatalf("%d connections reached the href's listener", n)
			}
			if remoteRef(f) != before {
				t.Fatal("the branch moved")
			}
		})
	}
}

// A batch answer above the bound is refused, not cut and read: the bytes after the bound would
// change what the answer says.
func TestABatchAnswerAboveTheBoundIsRefused(t *testing.T) {
	f := lfsFixture(t, "")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", lfsMediaType)
		_, _ = w.Write([]byte(`{"objects":[]}`))
		_, _ = w.Write([]byte(strings.Repeat(" ", lfsAnswerMax)))
	}))
	t.Cleanup(srv.Close)
	lfsConfigAtBase(t, f, srv.URL+"/lfs")
	before := remoteRef(f)
	largeFile(t, f, "big.bin", "an answer that does not end\n", true)
	out := f.runner.Run(t.Context(), f.lfsRequest(false))
	if out.Outcome != wire.OutcomeRejected || out.Push.Stage != stageUpload ||
		!strings.Contains(out.Reason, fmt.Sprintf("more than %d bytes", lfsAnswerMax)) {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if remoteRef(f) != before {
		t.Fatal("the branch moved")
	}
}

// A batch answer that names more objects than the request asked about is refused: the count of
// what the Effector reads is bounded by what it asked.
func TestABatchAnswerWithMoreObjectsThanAskedIsRefused(t *testing.T) {
	f := lfsFixture(t, "")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Objects []struct {
				Oid  string `json:"oid"`
				Size int64  `json:"size"`
			} `json:"objects"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		type object struct {
			Oid     string         `json:"oid"`
			Size    int64          `json:"size"`
			Actions map[string]any `json:"actions"`
		}
		objects := make([]object, 0, 3*len(req.Objects))
		for _, o := range req.Objects {
			for i := range 3 {
				oid := o.Oid
				if i > 0 {
					oid = fmt.Sprintf("%064x", i)
				}
				objects = append(objects, object{Oid: oid, Size: o.Size,
					Actions: map[string]any{"download": map[string]string{"href": "http://127.0.0.1:9/x"}}})
			}
		}
		w.Header().Set("Content-Type", lfsMediaType)
		_ = json.NewEncoder(w).Encode(map[string]any{"objects": objects})
	}))
	t.Cleanup(srv.Close)
	lfsConfigAtBase(t, f, srv.URL+"/lfs")
	before := remoteRef(f)
	largeFile(t, f, "big.bin", "held, says the server\n", true)
	out := f.runner.Run(t.Context(), f.lfsRequest(false))
	if out.Outcome != wire.OutcomeRejected || out.Push.Stage != stageUpload ||
		!strings.Contains(out.Reason, "names 3 objects, more than the 1 that the request named") {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if remoteRef(f) != before {
		t.Fatal("the branch moved")
	}
}

// One push uploads at most lfsObjectsMax objects: so the batches of one push are bounded too.
func TestAPushOfMoreLFSObjectsThanTheBoundIsRejected(t *testing.T) {
	old := lfsObjectsMax
	lfsObjectsMax = 1
	t.Cleanup(func() { lfsObjectsMax = old })
	f := lfsFixture(t, "")
	lfs := newLFSServer(t, f)
	srv := httptest.NewServer(lfs)
	t.Cleanup(srv.Close)
	lfsConfigAtBase(t, f, srv.URL+"/lfs")
	before := remoteRef(f)
	putObject(t, f.pod.GitDir, sum256("one\n"), []byte("one\n"))
	putObject(t, f.pod.GitDir, sum256("two\n"), []byte("two\n"))
	f.pod.Commit("two large files", map[string]string{"one.bin": pointerOf("one\n"), "two.bin": pointerOf("two\n")})
	out := f.runner.Run(t.Context(), f.lfsRequest(false))
	if out.Outcome != wire.OutcomeRejected || out.Push.Stage != stageUpload ||
		!strings.Contains(out.Reason, "2 LFS objects") || !strings.Contains(out.Reason, "more than the 1") {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if len(lfs.requests()) != 0 || remoteRef(f) != before {
		t.Fatalf("the server saw %+v", lfs.requests())
	}
}

// The value that git-lfs-authenticate gives is a credential: the scrubber has it, so an LFS
// server that echoes it in an error does not put it in the reason that the Agent reads.
func TestTheHeaderOfGitLFSAuthenticateIsScrubbedFromTheReason(t *testing.T) {
	f := lfsFixture(t, "")
	lfs := newLFSServer(t, f)
	lfs.echoAuth = "echoed by the server"
	srv := httptestServer(t, lfs)
	secret := "RemoteAuth tok-of-authenticate-4711"
	sshServerTools(t, sshServer{href: srv + "/lfs", authorization: secret})
	largeFile(t, f, "big.bin", "an echoed header\n", true)
	req := sshPush(t, f)

	out := f.runner.Run(t.Context(), req)
	if out.Outcome != wire.OutcomeRejected || out.Push.Stage != stageUpload ||
		!strings.Contains(out.Reason, "echoed by the server") {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if strings.Contains(out.Reason+out.Push.Detail, "tok-of-authenticate-4711") {
		t.Fatalf("the reason holds the header of git-lfs-authenticate: %q", out.Reason)
	}
}
