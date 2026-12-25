package pushkind

import (
	"context"
	"net"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/gitclean"
	"github.com/snapwich/jr2/packages/custodian/internal/secrets"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// names makes the runner's lookup answer the test's names: each one is an address of the map, and
// any other name is not found. A name that git dials for itself is not found, so a push to one of
// these names works only through the call's connector (ADR-0068).
func names(f *fixture, m map[string]string) {
	f.runner.Lookup = func(_ context.Context, host string) ([]netip.Addr, error) {
		if a, ok := m[host]; ok {
			return []netip.Addr{netip.MustParseAddr(a)}, nil
		}
		return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
	}
}

// onName is srv's url with its address put in place by name, on the same port.
func onName(t *testing.T, raw, name string) string {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	u.Host = net.JoinHostPort(name, u.Port())
	return u.String()
}

// hrefsOn serves lfs's hrefs on a second TLS server, which the batch answers name by name.
func hrefsOn(t *testing.T, lfs *lfsServer, name string) string {
	t.Helper()
	other := httptest.NewTLSServer(lfs)
	t.Cleanup(other.Close)
	return onName(t, other.URL, name)
}

// The push, its fetch and its LFS upload reach an https server by a name that only the call's
// lookup knows: git dials through the connector, and the upload through the Effector's own
// client, each of which dials through the guard.
func TestAnHTTPSPushAndItsLFSUploadGoThroughTheGuard(t *testing.T) {
	f := lfsFixture(t, "")
	lfs := newLFSServer(t, f)
	srv, _ := httpsLFS(t, f, lfs)
	names(f, map[string]string{"git.example.com": "127.0.0.1", "lfs.example.com": "127.0.0.1"})
	lfs.hrefs = hrefsOn(t, lfs, "lfs.example.com")
	content := "through the connector\n"
	sha, oid := largeFile(t, f, "big.bin", content, true)
	req := f.request(false, nil)
	req.Push.URL = onName(t, srv.URL, "git.example.com") + "/" + filepath.Base(f.pod.Remote)
	out := f.runner.Run(t.Context(), req)
	if out.Outcome != wire.OutcomePushed || out.Push.Published != sha || remoteRef(f) != sha {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if string(lfs.held(oid)) != content {
		t.Fatalf("the server holds %q", lfs.held(oid))
	}
}

// An href of a batch answer, and a redirect of a PUT, are the LFS server's word: a host that they
// name is not named exactly, so it reaches no private address. The guard refuses the href's dial,
// and a redirect of a PUT that carries its action's header goes to no other host. The push is
// `rejected` at the upload with the reason, and the branch does not move.
func TestAnLFSHrefOrARedirectToAPrivateAddressIsRefused(t *testing.T) {
	for _, tc := range []struct{ how, reason string }{
		{"href", "the dial guard refuses 10.255.255.1 (private)"},
		{"redirect", "redirected the upload to another host, inner.example.com"},
	} {
		t.Run(tc.how, func(t *testing.T) {
			f := lfsFixture(t, "")
			lfs := newLFSServer(t, f)
			srv, _ := httpsLFS(t, f, lfs)
			names(f, map[string]string{"git.example.com": "127.0.0.1", "lfs.example.com": "127.0.0.1",
				"inner.example.com": "10.255.255.1"})
			inner := onName(t, srv.URL, "inner.example.com")
			if tc.how == "href" {
				lfs.hrefs = inner
			} else {
				lfs.hrefs = hrefsOn(t, lfs, "lfs.example.com")
				lfs.putRedirect = inner
			}
			before := remoteRef(f)
			largeFile(t, f, "big.bin", "to a private address\n", true)
			req := f.request(false, nil)
			req.Push.URL = onName(t, srv.URL, "git.example.com") + "/" + filepath.Base(f.pod.Remote)
			out := f.runner.Run(t.Context(), req)
			if out.Outcome != wire.OutcomeRejected || out.Push.Stage != stageUpload ||
				!strings.Contains(out.Reason, tc.reason) {
				t.Fatalf("got %+v %+v", out, out.Push)
			}
			if remoteRef(f) != before {
				t.Fatal("the branch moved")
			}
		})
	}
}

// The Instance's Repo cache is asked through the connector too: by its name, which only the
// call's lookup knows here.
func TestTheRepoCacheIsAskedThroughTheConnector(t *testing.T) {
	f := sandboxFixture(t, func(*fixture) Sandbox { return realSandbox(t) })
	cache := newFakeCache(t, f)
	_, port, _ := net.SplitHostPort(f.runner.RepoCache)
	f.runner.RepoCache = net.JoinHostPort("jr2-repo-cache.example.com", port)
	names(f, map[string]string{"jr2-repo-cache.example.com": "127.0.0.1"})
	sha := f.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	out := f.sandboxPush(t)
	if out.Outcome != wire.OutcomePushed || out.Push.Published != sha {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if asked, wrong := cache.counts(); asked == 0 || wrong != 0 {
		t.Fatalf("the cache was asked %d times, %d with no Repo url", asked, wrong)
	}
}

// Each git of a call that can reach the network has the call's connector as its proxy, and no
// proxy of the environment, and no git-lfs runs in a push (ADR-0068): a wrapper of git and of
// git-lfs logs, before it runs the real program, the repository's `http.proxy` and each proxy
// variable of its environment. The Effector's own environment names a proxy, which none of them
// gets.
func TestEachGitOfACallHasTheConnectorAsItsProxyAndNoGitLFSRuns(t *testing.T) {
	f := lfsFixture(t, "")
	lfs := newLFSServer(t, f)
	srv, _ := httpsLFS(t, f, lfs)
	names(f, map[string]string{"git.example.com": "127.0.0.1", "lfs.example.com": "127.0.0.1"})
	lfs.hrefs = hrefsOn(t, lfs, "lfs.example.com")
	for _, v := range []string{"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"} {
		t.Setenv(v, "http://127.0.0.9:9")
	}
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Skip("no git")
	}
	dir := t.TempDir()
	log := filepath.Join(t.TempDir(), "calls.log")
	// The wrapper reads the repository of --git-dir, gitclean's first argument.
	wrap := func(name, real string) {
		script := "#!/bin/sh\n" +
			"{ printf 'CALL %s %s\\n' '" + name + "' \"$*\"; printf 'PROXY %s\\n' \"$('" + realGit + "' \"$1\"" +
			" config --get http.proxy)\"; env | grep -i -E '^(https?|all|no)_proxy=' | sed 's/^/ENV /'; } >> '" + log + "'\n" +
			"exec '" + real + "' \"$@\"\n"
		if err := os.WriteFile(filepath.Join(dir, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	wrap("git", realGit)
	wrap("git-lfs", "/bin/false")
	if p, err := exec.LookPath("sh"); err == nil {
		_ = os.Symlink(p, filepath.Join(dir, "sh"))
	}
	old := gitclean.Path
	gitclean.Path = dir
	t.Cleanup(func() { gitclean.Path = old })

	sha, oid := largeFile(t, f, "big.bin", "each process\n", true)
	req := f.request(false, nil)
	req.Push.URL = onName(t, srv.URL, "git.example.com") + "/" + filepath.Base(f.pod.Remote)
	out := f.runner.Run(t.Context(), req)
	if out.Outcome != wire.OutcomePushed || out.Push.Published != sha || lfs.held(oid) == nil {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	raw, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	var call string
	for line := range strings.SplitSeq(strings.TrimSpace(string(raw)), "\n") {
		switch {
		case strings.HasPrefix(line, "CALL git-lfs "):
			t.Errorf("git-lfs ran: %s", line)
		case strings.HasPrefix(line, "CALL "):
			call = line
		case strings.HasPrefix(line, "ENV "):
			t.Errorf("%s has a proxy of the environment: %s", call, line)
		case strings.HasPrefix(line, "PROXY "):
			fields := strings.Fields(call)
			// `git --git-dir=… fetch|push|ls-remote`.
			network := len(fields) > 3 && (fields[3] == "fetch" || fields[3] == "push" || fields[3] == "ls-remote")
			if !network {
				continue
			}
			if proxy := strings.TrimPrefix(line, "PROXY "); !strings.HasPrefix(proxy, "http://127.0.0.1:") {
				t.Errorf("%s has http.proxy %q", call, proxy)
			}
		}
	}
	sawFetch, sawPush := false, false
	for line := range strings.SplitSeq(string(raw), "\n") {
		sawFetch = sawFetch || strings.Contains(line, " fetch ")
		sawPush = sawPush || strings.Contains(line, " push --porcelain")
	}
	if !sawFetch || !sawPush {
		t.Fatalf("not each call was seen (fetch %v, push %v):\n%s", sawFetch, sawPush, raw)
	}
}

// The Instance's Repo cache is named exactly only for the fetch from the cache: a dial toward the
// remote never reaches it. A push url on the cache's host is refused at the connector, and no
// connection reaches the cache's listener.
func TestADialTowardTheRemoteNeverReachesTheRepoCache(t *testing.T) {
	f := newFixture(t, "")
	if err := os.WriteFile(filepath.Join(f.runner.GitRoot, "push", secrets.TokenFile), []byte(token+"\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	tg := listenTarget(t, "127.0.0.1:0")
	f.runner.RepoCache = "jr2-repo-cache.test:" + tg.port()
	names(f, map[string]string{"jr2-repo-cache.test": "127.0.0.1"})
	f.pod.Commit("work", map[string]string{"a.txt": "a\n"})
	before := remoteRef(f)
	req := f.request(false, nil)
	req.Push.URL = "https://jr2-repo-cache.test:" + tg.port() + "/app.git"
	out := f.runner.Run(t.Context(), req)
	if out.Outcome != wire.OutcomeRejected || !strings.Contains(out.Reason, "Repo cache") {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if n := tg.connections(); n != 0 {
		t.Fatalf("%d connections reached the Repo cache", n)
	}
	if remoteRef(f) != before {
		t.Fatal("the branch moved")
	}
}
