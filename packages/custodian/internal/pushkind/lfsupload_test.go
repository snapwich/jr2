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

	"github.com/snapwich/jr2/packages/custodian/internal/dialguard"
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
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
				// The cache's own port is closed, so that each connection that the listener counts is
				// a dial of the href. The guard refuses the href by the cache's name.
				f.runner.RepoCache = "jr2-repo-cache.test:1"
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

// The headers of an action are the server's word, and each value goes to the scrubber as a
// credential: so their count, the size of each name and value, and the size of what one push
// registers are bounded. Above a bound the push is `rejected` at the upload, no PUT is sent, and
// the branch does not move. A value is never cut: a cut value is a credential that is not scrubbed.
// The bound of one push counts what the scrubber holds for each form, not only the bytes of the
// form: short values give many forms, and each form costs at least a 32-byte struct in the sorted
// slice and an entry of the map that With fills. So at the bound, the bytes of the forms and 64
// bytes for each form are within lfsBuiltFormsMax, whatever the length of the values.
func TestTheBoundOfOnePushCountsTheCostOfEachForm(t *testing.T) {
	old := lfsBuiltFormsMax
	lfsBuiltFormsMax = 1 << 20
	t.Cleanup(func() { lfsBuiltFormsMax = old })
	c := &call{built: map[string]string{}}
	var err error
	for i := 0; err == nil; i++ {
		header := map[string]string{}
		for j := range lfsActionHeadersMax {
			header[fmt.Sprintf("X-H%d", j)] = fmt.Sprintf("%08x", i*lfsActionHeadersMax+j)
		}
		err = c.addActionHeaders(header)
	}
	held := 0
	for v := range c.built {
		for _, f := range scrub.Forms(v) {
			held += len(f) + 64
		}
	}
	if held > lfsBuiltFormsMax {
		t.Fatalf("the scrubber holds %d bytes for %d values, more than the bound %d", held, len(c.built),
			lfsBuiltFormsMax)
	}
}

func TestTheHeadersOfAnActionAreBounded(t *testing.T) {
	many := map[string]string{}
	for i := range lfsActionHeadersMax + 1 {
		many[fmt.Sprintf("X-Header-%d", i)] = "a-header-value"
	}
	for _, tc := range []struct {
		name, reason string
		header       func(oid string) map[string]string
		formsMax     int
	}{
		{name: "too many headers", reason: fmt.Sprintf("more than the %d", lfsActionHeadersMax),
			header: func(string) map[string]string { return many }},
		{name: "a long name", reason: fmt.Sprintf("a header name of more than %d bytes", lfsHeaderNameMax),
			header: func(string) map[string]string {
				return map[string]string{"X-" + strings.Repeat("n", lfsHeaderNameMax): "a-header-value"}
			}},
		{name: "a long value", reason: fmt.Sprintf("a header value of more than %d bytes", lfsHeaderValueMax),
			header: func(string) map[string]string {
				return map[string]string{"Authorization": "Bearer " + strings.Repeat("v", lfsHeaderValueMax)}
			}},
		{name: "the total of one push", reason: "more header values than the scrubber holds for one push",
			header: func(oid string) map[string]string {
				return map[string]string{"Authorization": "RemoteAuth tok-" + oid}
			},
			// One object's value fits; the value of the second object does not.
			formsMax: scrubCost("tok-"+sum256("one\n")) + scrubCost("RemoteAuth tok-"+sum256("one\n")) + 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.formsMax != 0 {
				old := lfsBuiltFormsMax
				lfsBuiltFormsMax = tc.formsMax
				t.Cleanup(func() { lfsBuiltFormsMax = old })
			}
			f := lfsFixture(t, "")
			lfs := newLFSServer(t, f)
			lfs.actionHeader = tc.header
			srv := httptest.NewServer(lfs)
			t.Cleanup(srv.Close)
			lfsConfigAtBase(t, f, srv.URL+"/lfs")
			before := remoteRef(f)
			putObject(t, f.pod.GitDir, sum256("one\n"), []byte("one\n"))
			putObject(t, f.pod.GitDir, sum256("two\n"), []byte("two\n"))
			f.pod.Commit("two large files",
				map[string]string{"one.bin": pointerOf("one\n"), "two.bin": pointerOf("two\n")})
			out := f.runner.Run(t.Context(), f.lfsRequest(false))
			if out.Outcome != wire.OutcomeRejected || out.Push.Stage != stageUpload ||
				!strings.Contains(out.Reason, tc.reason) {
				t.Fatalf("got %+v %+v", out, out.Push)
			}
			want := 0
			if tc.formsMax != 0 {
				want = 1 // the first object's PUT
			}
			if n := len(puts(lfs.requests())); n != want || remoteRef(f) != before {
				t.Fatalf("%d PUTs, want %d; the branch moved: %v", n, want, remoteRef(f) != before)
			}
		})
	}
}
