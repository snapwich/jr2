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

	"github.com/snapwich/jr2/effector/internal/gitclean"
	"github.com/snapwich/jr2/effector/internal/wire"
)

// names makes the runner's lookup answer the test's names: each one is an address of the map, and
// any other name is not found. A name that git or git-lfs dials for itself is not found, so a
// push to one of these names works only through the call's connector (ADR-0068).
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
// lookup knows: git and git-lfs dial through the connector, which dials through the guard.
func TestAnHTTPSPushAndItsLFSUploadGoThroughTheConnector(t *testing.T) {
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
// name is not named exactly, so it reaches no private address. git-lfs dials it through the
// connector, the guard refuses it, the push is `rejected` at the upload with the guard's reason,
// and the branch does not move.
func TestAnLFSHrefOrARedirectToAPrivateAddressIsRefusedByTheGuard(t *testing.T) {
	for _, how := range []string{"href", "redirect"} {
		t.Run(how, func(t *testing.T) {
			f := lfsFixture(t, "")
			lfs := newLFSServer(t, f)
			srv, _ := httpsLFS(t, f, lfs)
			names(f, map[string]string{"git.example.com": "127.0.0.1", "lfs.example.com": "127.0.0.1",
				"inner.example.com": "10.255.255.1"})
			inner := onName(t, srv.URL, "inner.example.com")
			if how == "href" {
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
				!strings.Contains(out.Reason, "the dial guard refuses 10.255.255.1 (private)") {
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

// Each git and git-lfs of a call that can reach the network has the call's connector as its
// proxy, and no proxy of the environment: a wrapper of each logs, before it runs the real program,
// the repository's `http.proxy` and each proxy variable of its environment. The Effector's own
// environment names a proxy, which none of them gets.
func TestEachGitAndGitLFSOfACallHasTheConnectorAsItsProxy(t *testing.T) {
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
	// git: the wrapper reads the repository of --git-dir, gitclean's first argument.
	wrap := func(name, real, gitDir string) {
		script := "#!/bin/sh\n" +
			"{ printf 'CALL %s %s\\n' '" + name + "' \"$*\"; printf 'PROXY %s\\n' \"$('" + realGit + "' " + gitDir +
			" config --get http.proxy)\"; env | grep -i -E '^(https?|all|no)_proxy=' | sed 's/^/ENV /'; } >> '" + log + "'\n" +
			"exec '" + real + "' \"$@\"\n"
		if err := os.WriteFile(filepath.Join(dir, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	wrap("git", realGit, `"$1"`)
	wrap("git-lfs", f.runner.GitLFS, `--git-dir="$GIT_DIR"`)
	if p, err := exec.LookPath("sh"); err == nil {
		_ = os.Symlink(p, filepath.Join(dir, "sh"))
	}
	old := gitclean.Path
	gitclean.Path = dir
	t.Cleanup(func() { gitclean.Path = old })
	f.runner.GitLFS = filepath.Join(dir, "git-lfs")

	sha, _ := largeFile(t, f, "big.bin", "each process\n", true)
	req := f.request(false, nil)
	req.Push.URL = onName(t, srv.URL, "git.example.com") + "/" + filepath.Base(f.pod.Remote)
	out := f.runner.Run(t.Context(), req)
	if out.Outcome != wire.OutcomePushed || out.Push.Published != sha {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	raw, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	var call string
	for line := range strings.SplitSeq(strings.TrimSpace(string(raw)), "\n") {
		switch {
		case strings.HasPrefix(line, "CALL "):
			call = line
		case strings.HasPrefix(line, "ENV "):
			t.Errorf("%s has a proxy of the environment: %s", call, line)
		case strings.HasPrefix(line, "PROXY "):
			fields := strings.Fields(call)
			// `git --git-dir=… fetch|push|ls-remote`, and git-lfs.
			network := len(fields) > 1 && fields[1] == "git-lfs" ||
				len(fields) > 3 && (fields[3] == "fetch" || fields[3] == "push" || fields[3] == "ls-remote")
			if !network {
				continue
			}
			if proxy := strings.TrimPrefix(line, "PROXY "); !strings.HasPrefix(proxy, "http://127.0.0.1:") {
				t.Errorf("%s has http.proxy %q", call, proxy)
			}
		}
	}
	sawFetch, sawPush, sawLFS := false, false, false
	for line := range strings.SplitSeq(string(raw), "\n") {
		sawFetch = sawFetch || strings.Contains(line, " fetch ")
		sawPush = sawPush || strings.Contains(line, " push --porcelain")
		sawLFS = sawLFS || strings.HasPrefix(line, "CALL git-lfs ")
	}
	if !sawFetch || !sawPush || !sawLFS {
		t.Fatalf("not each call was seen (fetch %v, push %v, git-lfs %v):\n%s", sawFetch, sawPush, sawLFS, raw)
	}
}
