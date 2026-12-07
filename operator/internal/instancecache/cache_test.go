/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestAFilteredCloneAndALazyBlobFetchAfterAForcePush: a "Sandbox" clones with
// ADR-0051's filter and holds no large blob; the remote's branch is then
// force-pushed to a history without the blob; the clone's later read of the
// blob fetches it from the cache, which kept it (ADR-0004).
func TestAFilteredCloneAndALazyBlobFetchAfterAForcePush(t *testing.T) {
	w := newWorld(t)
	work := w.remote.repo("org/app")
	write(t, filepath.Join(work, "small.txt"), []byte("small\n"))
	write(t, filepath.Join(work, "big.bin"), randomBytes(t, 2<<20))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "one")
	run(t, work, "push", "-q", "origin", "main")
	big := run(t, work, "rev-parse", "HEAD:big.bin")
	first := run(t, work, "rev-parse", "HEAD")

	url := w.route("org/app")
	clone := filepath.Join(t.TempDir(), "clone")
	run(t, "", "clone", "-q", "--no-checkout", "--filter=blob:limit=1m", url, clone)
	if got := run(t, clone, "rev-parse", "HEAD"); got != first {
		t.Fatalf("the clone's HEAD is %s, want %s", got, first)
	}
	missing := run(t, clone, "rev-list", "--objects", "--missing=print", "HEAD")
	if !strings.Contains(missing, "?"+big) {
		t.Fatalf("the filtered clone holds the 2 MiB blob:\n%s", missing)
	}

	// The force push: a new root commit, with no big.bin.
	run(t, work, "checkout", "-q", "--orphan", "other")
	run(t, work, "rm", "-q", "--cached", "big.bin")
	run(t, work, "commit", "-q", "-m", "rewritten")
	run(t, work, "push", "-q", "--force", "origin", "other:main")
	run(t, clone, "fetch", "-q", "origin")
	if got, want := run(t, clone, "rev-parse", "origin/main"), run(t, work, "rev-parse", "HEAD"); got != want {
		t.Fatalf("after the fetch origin/main is %s, want the remote's %s: the fetch did not ask the remote", got, want)
	}
	// The blob of a commit that no ref holds: git fetches it from the cache.
	run(t, clone, "cat-file", "-e", big)
	if out := run(t, clone, "cat-file", "-s", big); out != fmt.Sprint(2<<20) {
		t.Fatalf("the lazy blob has %s bytes", out)
	}
}

// TestTheFetchIsTheAskAndTheAskCoalesces: each ls-refs fetches the remote
// first (ADR-0053), and asks that come while a fetch runs share one later
// fetch.
func TestTheFetchIsTheAskAndTheAskCoalesces(t *testing.T) {
	w := newWorld(t)
	work := w.remote.repo("org/app")
	write(t, filepath.Join(work, "a"), []byte("a\n"))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "a")
	run(t, work, "push", "-q", "origin", "main")
	url := w.route("org/app")
	run(t, "", "ls-remote", url)

	write(t, filepath.Join(work, "b"), []byte("b\n"))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "b")
	run(t, work, "push", "-q", "origin", "main")
	want := run(t, work, "rev-parse", "HEAD")
	if out := run(t, "", "ls-remote", url, "refs/heads/main"); !strings.HasPrefix(out, want) {
		t.Fatalf("ls-remote gave %q, want the remote's new %s", out, want)
	}

	before := w.remote.count("GET /org/app.git/info/refs")
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			if out, err := tryGit("", "ls-remote", url); err != nil {
				t.Errorf("ls-remote: %v\n%s", err, out)
			}
		})
	}
	wg.Wait()
	if n := w.remote.count("GET /org/app.git/info/refs") - before; n < 1 || n > 4 {
		t.Fatalf("8 asks at once made %d fetches of the remote, want 1 to 4", n)
	}
}

// TestAStaleCacheServesAndSaysSo: with the remote down, a clone from a warm
// cache works, and git prints ADR-0053's line.
func TestAStaleCacheServesAndSaysSo(t *testing.T) {
	w := newWorld(t, func(o *Options) { o.Limits.AskBudget = 5 * time.Second })
	work := w.remote.repo("org/app")
	write(t, filepath.Join(work, "a"), []byte("a\n"))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "a")
	run(t, work, "push", "-q", "origin", "main")
	url := w.route("org/app")
	run(t, "", "ls-remote", url)

	w.remote.setDown(true)
	out := run(t, "", "clone", url, filepath.Join(t.TempDir(), "c"))
	if !strings.Contains(out, "remote: warning: jr2: remote fetch failed (") ||
		!strings.Contains(out, "serving the cache as of 20") {
		t.Fatalf("the clone did not print the stale line:\n%s", out)
	}
	// A Repo that the cache does not hold fails with the reason.
	w.route("org/none")
	out, err := tryGit("", "clone", w.proxy.URL+"/org/none.git", filepath.Join(t.TempDir(), "n"))
	if err == nil {
		t.Fatalf("a clone of a Repo that the cache cannot get worked:\n%s", out)
	}
}

// TestAPushIsRefused: git push, through both of its requests, and an LFS
// upload get 403 with the reason.
func TestAPushIsRefused(t *testing.T) {
	w := newWorld(t)
	work := w.remote.repo("org/app")
	write(t, filepath.Join(work, "a"), []byte("a\n"))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "a")
	run(t, work, "push", "-q", "origin", "main")
	url := w.route("org/app")
	clone := filepath.Join(t.TempDir(), "c")
	run(t, "", "clone", "-q", url, clone)
	write(t, filepath.Join(clone, "b"), []byte("b\n"))
	run(t, clone, "add", ".")
	run(t, clone, "commit", "-q", "-m", "b")
	before := w.remote.total()
	out, err := tryGit(clone, "push", "origin", "HEAD:main")
	if err == nil || !strings.Contains(out, "push() publishes a branch") {
		t.Fatalf("the push was not refused with the reason: %v\n%s", err, out)
	}
	code, body := w.post("/org/app.git/git-receive-pack", "application/x-git-receive-pack-request", []byte("0000"), nil)
	if code != 403 || !strings.Contains(body, "push") {
		t.Fatalf("POST git-receive-pack gave %d %s", code, body)
	}
	code, body = w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType,
		[]byte(`{"operation":"upload","objects":[{"oid":"`+zeroOID+`","size":1}]}`), nil)
	if code != 403 || !strings.Contains(body, "push Effect uploads") {
		t.Fatalf("an LFS upload gave %d %s", code, body)
	}
	req := []string{"PUT", "POST"}
	for _, m := range req {
		code, _ := w.direct(m, "/org/app.git/info/lfs/objects/"+zeroOID,
			map[string]string{HeaderRepo: w.remote.url("org/app")}, []byte("x"))
		if code != 403 {
			t.Fatalf("%s of an LFS object gave %d", m, code)
		}
	}
	if n := w.remote.total() - before; n != 0 {
		t.Fatalf("the refused push made %d requests to the remote", n)
	}
}

// TestTheCacheChecksItsCallerAndItsRepo: a caller on the pod's own address,
// a url that names a local path or an option, and a url that no entry
// matches.
func TestTheCacheChecksItsCallerAndItsRepo(t *testing.T) {
	isolate(t)
	rm := newRemote(t)
	// The entry's match is the remote's own origin: a match ends where a segment ends.
	w := newWorldOn(t, rm, func(o *Options) {
		o.Config = Config{Credentials: []CredentialEntry{{Match: strings.TrimPrefix(rm.srv.URL, "http://")}}}
	})
	path := "/org/app.git/info/refs?service=git-upload-pack"
	u := w.remote.url("org/app")
	// From 127.0.0.1, as the cache's own git-lfs connects: refused, with
	// every header right.
	req, _ := http.NewRequest("GET", w.srv.URL+path, nil)
	req.Header.Set(HeaderRepo, u)
	req.Header.Set("Git-Protocol", "version=2")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != 403 || !strings.Contains(string(b), "own pod") {
		t.Fatalf("a caller on loopback gave %d %s", res.StatusCode, b)
	}
	for _, bad := range []string{"file:///etc", "/etc", "--upload-pack=touch /tmp/pwned", "ext::sh -c id",
		"https://evil.example/org/app.git", "http://localhost:1/org/app.git"} {
		code, body := w.direct("GET", path, map[string]string{HeaderRepo: bad,
			"Git-Protocol": "version=2"}, nil)
		if code != 400 && code != 403 && code != 404 {
			t.Fatalf("the url %q gave %d %s", bad, code, body)
		}
	}
	w2 := newWorld(t, func(o *Options) { o.AllowLoopback = nil })
	code, body := w2.direct("GET", path, map[string]string{HeaderRepo: w2.remote.url("org/app"),
		"Git-Protocol": "version=2"}, nil)
	if code != 403 || !strings.Contains(body, "loopback") {
		t.Fatalf("a loopback remote gave %d %s", code, body)
	}
	if w.remote.total()+w2.remote.total() != 0 {
		t.Fatal("a refused request reached a remote")
	}
	work := w.remote.repo("org/app")
	commitFile(t, work, "a.txt", []byte("a\n"))
	if code, _ := w.direct("GET", path, map[string]string{HeaderRepo: u, "Git-Protocol": "version=2"}, nil); code != 200 {
		t.Fatalf("the request that loopback made, from a Custodian's address, gave %d", code)
	}
}

// TestARefNameAFilterOrACommandThatReachesOutsideIsRefused: each request
// line that could make git read outside the Repo, or turn on a feature that
// the cache does not offer, is refused before git reads it.
func TestARefNameAFilterOrACommandThatReachesOutsideIsRefused(t *testing.T) {
	w := newWorld(t)
	work := w.remote.repo("org/app")
	write(t, filepath.Join(work, "a"), []byte("a\n"))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "a")
	run(t, work, "push", "-q", "origin", "main")
	head := run(t, work, "rev-parse", "HEAD")
	w.route("org/app")
	caps := []string{"agent=git/2.43.0", "object-format=sha1"}
	for name, body := range map[string][]byte{
		"sparse filter by oid":    v2("fetch", caps, "want "+head, "filter sparse:oid=main:.gitattributes", "done"),
		"sparse filter by path":   v2("fetch", caps, "want "+head, "filter sparse:path=/etc/passwd", "done"),
		"combined filter":         v2("fetch", caps, "want "+head, "filter combine:blob:none+tree:0", "done"),
		"deepen-not outside":      v2("fetch", caps, "want "+head, "deepen-not ../../../etc/passwd", "done"),
		"deepen-not as an option": v2("fetch", caps, "want "+head, "deepen-not --all", "done"),
		"want-ref":                v2("fetch", caps, "want-ref refs/heads/../../x", "done"),
		"packfile-uris":           v2("fetch", caps, "want "+head, "packfile-uris https", "done"),
		"want that is a name":     v2("fetch", caps, "want main", "done"),
		"object-info":             v2("object-info", caps, "size", "oid "+head),
		"bundle-uri":              v2("bundle-uri", caps),
		"server-option":           v2("ls-refs", append(caps, "server-option=x")),
		"a ref-prefix with a NUL": []byte("0014command=ls-refs\n0001" + "0013ref-prefix a\x00b\n0000"),
		"bytes after the flush":   append(v2("ls-refs", caps), []byte("0000")...),
		"no flush":                []byte("0014command=ls-refs\n0001"),
		"v0 request":              []byte("0032want " + head + "\n00000009done\n"),
	} {
		code, out := w.post("/org/app.git/git-upload-pack", "application/x-git-upload-pack-request", body, gitV2)
		if code != 400 {
			t.Errorf("%s: got %d %q, want 400", name, code, out)
		}
	}
	// A request in protocol v0 or v1 is refused at its first request.
	code, _ := w.post("/org/app.git/git-upload-pack", "application/x-git-upload-pack-request",
		v2("ls-refs", caps), nil)
	if code != 400 {
		t.Errorf("a request with no Git-Protocol header gave %d", code)
	}
}

// TestTheBoundsOfAHostileCaller: too many wants, too many haves, a body past
// its size, a gzip bomb, a batch past its size.
func TestTheBoundsOfAHostileCaller(t *testing.T) {
	w := newWorld(t, func(o *Options) {
		o.Limits.MaxWants, o.Limits.MaxHaves, o.Limits.MaxBody = 10, 10, 64<<10
	})
	w.route("org/app")
	caps := []string{"object-format=sha1"}
	wants := make([]string, 11)
	for i := range wants {
		wants[i] = "want " + strings.Repeat("a", 40)
	}
	haves := make([]string, 0, 12)
	haves = append(haves, "want "+strings.Repeat("a", 40))
	for range 11 {
		haves = append(haves, "have "+strings.Repeat("b", 40))
	}
	for name, body := range map[string][]byte{
		"11 wants": v2("fetch", caps, wants...),
		"11 haves": v2("fetch", caps, haves...),
		"64 KiB":   v2("ls-refs", caps, strings.Split(strings.Repeat("ref-prefix "+strings.Repeat("r", 900)+"\n", 80), "\n")[:80]...),
	} {
		code, out := w.post("/org/app.git/git-upload-pack", "application/x-git-upload-pack-request", body, gitV2)
		if code != 400 && code != 413 {
			t.Errorf("%s: got %d %q", name, code, out)
		}
	}
	// A gzip body that grows past the bound.
	var bomb strings.Builder
	zw := newGzip(&bomb)
	_, _ = zw.Write(make([]byte, 1<<20))
	_ = zw.Close()
	code, _ := w.post("/org/app.git/git-upload-pack", "application/x-git-upload-pack-request", []byte(bomb.String()),
		map[string]string{"Git-Protocol": "version=2", "Content-Encoding": "gzip"})
	if code != 413 {
		t.Errorf("a gzip bomb gave %d", code)
	}
	objs := make([]string, 101)
	for i := range objs {
		objs[i] = fmt.Sprintf(`{"oid":"%064x","size":1}`, i)
	}
	code, _ = w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType,
		[]byte(`{"operation":"download","objects":[`+strings.Join(objs, ",")+`]}`), nil)
	if code != 413 {
		t.Errorf("a batch of 101 gave %d", code)
	}
	if w.remote.total() != 0 {
		t.Fatal("a refused request reached the remote")
	}
}

// TestARequestThatNeverEnds: a body that never comes is cut at BodyRead, and
// a caller that holds its places makes its next request wait, then get 429,
// while another caller is served.
func TestARequestThatNeverEnds(t *testing.T) {
	w := newWorld(t, func(o *Options) {
		o.Limits.BodyRead, o.Limits.PerCaller, o.Limits.QueueWait = time.Second, 1, 500*time.Millisecond
	})
	w.route("org/app")
	conn, err := callerDialer.Dial("tcp", strings.TrimPrefix(w.srv.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	_, _ = fmt.Fprintf(conn, "POST /org/app.git/git-upload-pack HTTP/1.1\r\nHost: x\r\n%s: %s\r\n%s: %s\r\n"+
		"Git-Protocol: version=2\r\nContent-Type: application/x-git-upload-pack-request\r\nContent-Length: 100000\r\n\r\n0014",
		HeaderRepo, w.remote.url("org/app"), HeaderCapability, testCapability(w.repoOf("org/app").Identity))

	// While it holds the caller's one place, the caller's next request waits and gets 429.
	time.Sleep(100 * time.Millisecond)
	code, _ := w.direct("POST", "/org/app.git/git-upload-pack", map[string]string{
		HeaderRepo: w.remote.url("org/app"), "Git-Protocol": "version=2",
		"Content-Type": "application/x-git-upload-pack-request"}, v2("ls-refs", nil))
	if code != 429 {
		t.Fatalf("a second request of a caller with no place gave %d, want 429", code)
	}
	started := time.Now()
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	status, err := bufio.NewReader(conn).ReadString('\n')
	if err == nil && !strings.Contains(status, "413") {
		t.Fatalf("the body that never came got %q", status)
	}
	if d := time.Since(started); d > 5*time.Second {
		t.Fatalf("the cache held a body that never came for %s", d)
	}
}

// TestAnLFSDownloadOfACommittedPointer: git-lfs in a "Sandbox" gets an
// object that a committed pointer names; the cache gets it from the remote's
// LFS server once, then serves it from its own store.
func TestAnLFSDownloadOfACommittedPointer(t *testing.T) {
	requireLFS(t)
	w := newWorld(t)
	work := w.remote.repo("org/app")
	content := randomBytes(t, 3000)
	pointer, oid := w.remote.putLFS(content)
	write(t, filepath.Join(work, ".gitattributes"), []byte("*.bin filter=lfs diff=lfs merge=lfs -text\n"))
	write(t, filepath.Join(work, "data.bin"), []byte(pointer))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "lfs")
	run(t, work, "push", "-q", "origin", "main")
	url := w.route("org/app")
	clone := filepath.Join(t.TempDir(), "c")
	run(t, "", "clone", "-q", "--no-checkout", url, clone)
	if out, err := tryGit(clone, "lfs", "fetch", "origin", "main"); err != nil {
		t.Fatalf("git lfs fetch: %v\n%s", err, out)
	}
	got, err := os.ReadFile(filepath.Join(clone, ".git", "lfs", "objects", oid[:2], oid[2:4], oid))
	if err != nil || string(got) != string(content) {
		t.Fatalf("the clone's LFS object is not the content: %v", err)
	}
	if n := w.remote.count("/info/lfs/objects/batch"); n != 1 {
		t.Fatalf("the remote's LFS server got %d batches, want 1", n)
	}
	// A second clone gets it from the cache's store alone.
	clone2 := filepath.Join(t.TempDir(), "c2")
	run(t, "", "clone", "-q", "--no-checkout", url, clone2)
	run(t, clone2, "lfs", "fetch", "origin", "main")
	if n := w.remote.count("/info/lfs/objects/batch"); n != 1 {
		t.Fatalf("the remote's LFS server got %d batches after a second clone, want 1", n)
	}
	// A pointer of the clone that states another size is not committed.
	code, body := w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType,
		fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":%d}]}`, oid, len(content)+1), nil)
	if code != 200 || !strings.Contains(body, notCommitted) {
		t.Fatalf("an object of a wrong size gave %d %s", code, body)
	}
}

// TestAMadeUpOidOrAnOidOfAnotherRepoMakesNoRequest closes the finding of the
// old cache: an oid that a Sandbox sent was asked for with no check, so a
// Sandbox could send data out in made-up oids, and could get an object of
// another Repo. Now the cache answers "not found" itself, and NO request
// leaves for any remote.
func TestAMadeUpOidOrAnOidOfAnotherRepoMakesNoRequest(t *testing.T) {
	requireLFS(t)
	w := newWorld(t)
	for _, name := range []string{"org/app", "org/secret"} {
		work := w.remote.repo(name)
		pointer, _ := w.remote.putLFS([]byte("the object of " + name + "\n"))
		write(t, filepath.Join(work, ".gitattributes"), []byte("*.bin filter=lfs -text\n"))
		write(t, filepath.Join(work, "data.bin"), []byte(pointer))
		run(t, work, "add", ".")
		run(t, work, "commit", "-q", "-m", "lfs")
		run(t, work, "push", "-q", "origin", "main")
	}
	app, secret := w.route("org/app"), w.route("org/secret")
	run(t, "", "clone", "-q", "--no-checkout", app, filepath.Join(t.TempDir(), "a"))
	sclone := filepath.Join(t.TempDir(), "s")
	run(t, "", "clone", "-q", "--no-checkout", secret, sclone)
	run(t, sclone, "lfs", "fetch", "origin", "main")
	_, secretOID := w.remote.putLFS([]byte("the object of org/secret\n"))

	clone := filepath.Join(t.TempDir(), "made-up")
	run(t, "", "clone", "-q", "--no-checkout", app, clone)

	// From here, nothing that the "Sandbox" does may reach the remote.
	before := w.remote.total()
	madeUp := fmt.Sprintf("%x", []byte("exfiltrated data in an oid!!!!!!"))
	for name, oid := range map[string]string{"made up": madeUp, "of another Repo": secretOID} {
		code, body := w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType,
			fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":25}]}`, oid), nil)
		var ans lfsBatchAnswer
		if code != 200 || json.Unmarshal([]byte(body), &ans) != nil || len(ans.Objects) != 1 ||
			ans.Objects[0].Error == nil || ans.Objects[0].Error.Code != 404 || ans.Objects[0].Actions != nil {
			t.Fatalf("an oid %s gave %d %s", name, code, body)
		}
		// The object's own path: not found, though the cache holds it for the other Repo.
		code, _ = w.direct("GET", "/org/app.git/info/lfs/objects/"+oid,
			map[string]string{HeaderRepo: w.remote.url("org/app")}, nil)
		if code != 404 {
			t.Fatalf("a GET of an oid %s gave %d", name, code)
		}
	}
	// The real git-lfs, with a pointer made up in the clone's own commit.
	write(t, filepath.Join(clone, "x.bin"),
		fmt.Appendf(nil, "%s\noid sha256:%s\nsize 25\n", lfsPointerVersion, madeUp))
	run(t, clone, "add", "x.bin")
	run(t, clone, "commit", "-q", "-m", "made up")
	if out, err := tryGit(clone, "lfs", "fetch", "-I", "x.bin", "origin", "HEAD"); err == nil {
		t.Fatalf("git lfs fetch of a made-up oid worked:\n%s", out)
	}
	if n := w.remote.total() - before; n != 0 {
		t.Fatalf("the asks made %d requests to the remote, want 0", n)
	}
}

// TestTheLFSIndexKeepsAPointerThatAForcePushLeft: an object that only an
// old commit names is still served.
func TestTheLFSIndexKeepsAPointerThatAForcePushLeft(t *testing.T) {
	requireLFS(t)
	w := newWorld(t)
	work := w.remote.repo("org/app")
	content := []byte("the first version\n")
	pointer, oid := w.remote.putLFS(content)
	write(t, filepath.Join(work, "data.bin"), []byte(pointer))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "one")
	run(t, work, "push", "-q", "origin", "main")
	url := w.route("org/app")
	run(t, "", "ls-remote", url)
	run(t, work, "checkout", "-q", "--orphan", "other")
	run(t, work, "rm", "-q", "--cached", "data.bin")
	write(t, filepath.Join(work, "a"), []byte("a\n"))
	run(t, work, "add", "a")
	run(t, work, "commit", "-q", "-m", "rewritten")
	run(t, work, "push", "-q", "--force", "origin", "other:main")
	run(t, "", "ls-remote", url)
	code, body := w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType,
		fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":%d}]}`, oid, len(content)), nil)
	if code != 200 || !strings.Contains(body, `"download"`) {
		t.Fatalf("the object of a commit that a force push left gave %d %s", code, body)
	}
}

// TestAnObjectTheServerCannotGiveIsAskedForOnceAMinute: a committed pointer
// whose object the remote's LFS server does not hold gets 502 with git-lfs's
// reason, and the asks that follow within lfsRetry get the same answer with
// no request to the server.
func TestAnObjectTheServerCannotGiveIsAskedForOnceAMinute(t *testing.T) {
	requireLFS(t)
	w := newWorld(t)
	work := w.remote.repo("org/app")
	oid := strings.Repeat("ab", 32)
	write(t, filepath.Join(work, "gone.bin"), fmt.Appendf(nil, "%s\noid sha256:%s\nsize 10\n", lfsPointerVersion, oid))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "a pointer whose object is gone")
	run(t, work, "push", "-q", "origin", "main")
	run(t, "", "ls-remote", w.route("org/app"))
	body := fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":10}]}`, oid)
	for i := range 3 {
		code, out := w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType, body, nil)
		if code != 200 || !strings.Contains(out, `"code":502`) {
			t.Fatalf("ask %d gave %d %s", i, code, out)
		}
	}
	if n := w.remote.count("/info/lfs/objects/batch"); n != 1 {
		t.Fatalf("three asks made %d batches to the server, want 1", n)
	}
}

// TestTheURLThatTheCacheFetchesARepoByIsFixed: the finding of the red team.
// Two spellings of one identity share one cache, and the url of the last
// caller was the url of every later fetch: a per-run url with an ssh scheme
// and another user changed the cache's remote for every Workspace of the
// Repo. Now the first admitted url, or the bound one, is fixed; a spelling
// with another scheme or user is refused; one with the same scheme and user
// is fetched by the fixed url.
func TestTheURLThatTheCacheFetchesARepoByIsFixed(t *testing.T) {
	w := newWorld(t)
	work := w.remote.repo("org/app")
	write(t, filepath.Join(work, "a.txt"), []byte("a\n"))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "a")
	run(t, work, "push", "-q", "origin", "main")
	run(t, "", "ls-remote", w.route("org/app"))
	first := w.remote.url("org/app")
	dir := w.cache.repoDir(w.repoOf("org/app").Key)
	originURL := func() string { return run(t, dir, "config", "remote.origin.url") }
	if originURL() != first {
		t.Fatalf("the cache's remote is %s, want %s", originURL(), first)
	}
	host := strings.TrimPrefix(w.remote.srv.URL, "http://")
	lsRefs := v2("ls-refs", []string{"agent=t"}, "ref-prefix refs/heads/")
	for _, other := range []string{"ssh://evil@" + host + "/org/app.git", "ssh://" + host + "/org/app.git",
		"http://evil@" + host + "/org/app.git"} {
		code, body := w.direct("POST", "/org/app.git/git-upload-pack", map[string]string{
			HeaderRepo: other, "Git-Protocol": "version=2", "Content-Type": "application/x-git-upload-pack-request"}, lsRefs)
		if code != 403 || !strings.Contains(body, "scheme or a user") {
			t.Fatalf("the spelling %s gave %d %s", other, code, body)
		}
		if originURL() != first {
			t.Fatalf("the spelling %s changed the cache's remote to %s", other, originURL())
		}
	}
	// The same scheme and user, without `.git`: served, by the fixed url.
	code, body := w.direct("POST", "/org/app.git/git-upload-pack", map[string]string{
		HeaderRepo: "http://" + host + "/org/app", "Git-Protocol": "version=2",
		"Content-Type": "application/x-git-upload-pack-request"}, lsRefs)
	if code != 200 || !strings.Contains(body, "refs/heads/main") || originURL() != first {
		t.Fatalf("a spelling without .git gave %d %s, and the remote %s", code, body, originURL())
	}
	if st, _ := w.cache.readState(w.repoOf("org/app").Key); st.URL != first {
		t.Fatalf("the state's url is %s, want %s", st.URL, first)
	}
	// A url that `jr2 up` binds is the one that the cache fetches by.
	bound := "http://" + host + "/org/app"
	if res := w.cache.Probe(bound); !res.OK {
		t.Fatalf("the probe: %+v", res)
	}
	run(t, "", "ls-remote", w.route("org/app"))
	if originURL() != bound {
		t.Fatalf("after the probe the cache's remote is %s, want %s", originURL(), bound)
	}
}

// TestASlowRemoteHoldsNoBoundRepoFetch: the finding of the red team. Each
// remote operation held one of four places for the whole Instance, so four
// per-run urls to a remote that never answers stopped every other Repo's
// fetch, and a warm Repo served stale refs. Now a per-run url takes a place
// of its own pool, and a bound Repo's fetch is fresh.
func TestASlowRemoteHoldsNoBoundRepoFetch(t *testing.T) {
	release := make(chan struct{})
	tarpit := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(tarpit.Close)
	w := newWorld(t, func(o *Options) {
		o.Limits.RemoteFetchesAtOnce = 2
		o.Limits.AskBudget = 5 * time.Second
		o.Limits.CloneTimeout = time.Minute
	})
	// Cleanups run last first: the tarpit lets go before the cache stops.
	t.Cleanup(func() { close(release) })
	w.allow(tarpit.URL)
	work := w.remote.repo("org/app")
	write(t, filepath.Join(work, "a.txt"), []byte("a\n"))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "a")
	run(t, work, "push", "-q", "origin", "main")
	if res := w.cache.Probe(w.remote.url("org/app")); !res.OK {
		t.Fatalf("the probe: %+v", res)
	}
	url := w.route("org/app")
	run(t, "", "ls-remote", url)

	// Three per-run urls on the tarpit, more than the places of a pool.
	for i := range 3 {
		go func() {
			path := fmt.Sprintf("/slow%d", i)
			req, _ := http.NewRequest("GET", w.srv.URL+path+"/info/refs?service=git-upload-pack", nil)
			req.Header.Set(HeaderRepo, tarpit.URL+path+".git")
			req.Header.Set("Git-Protocol", "version=2")
			if res, err := callerClient.Do(req); err == nil {
				_ = res.Body.Close()
			}
		}()
	}
	eventually(t, "the tarpit holds two fetches", func() bool { return len(w.cache.runSlots) == 2 })

	write(t, filepath.Join(work, "b.txt"), []byte("b\n"))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "b")
	run(t, work, "push", "-q", "origin", "main")
	want := run(t, work, "rev-parse", "HEAD")
	out, err := tryGit("", "ls-remote", url, "refs/heads/main")
	if err != nil || !strings.HasPrefix(out, want) || strings.Contains(out, "warning") {
		t.Fatalf("the bound Repo's refs were not fresh while a tarpit held the per-run places: %v\n%s", err, out)
	}
}

// TestAnLFSBatchEndsWithinItsBudget: the finding of the red team. The waits
// of a batch shared one timer, which fires once, and an ask waited for a
// place with no bound, so a batch of two objects could run past LFSBudget
// without end. Now one deadline bounds every wait, and the ask waits for a
// place within its budget.
func TestAnLFSBatchEndsWithinItsBudget(t *testing.T) {
	requireLFS(t)
	w := newWorld(t, func(o *Options) {
		o.Limits.LFSBudget = time.Second
		o.Limits.RemoteFetchesAtOnce = 1
	})
	work := w.remote.repo("org/app")
	objs := make([]string, 0, 2)
	for i := range 2 {
		pointer, oid := w.remote.putLFS(fmt.Appendf(nil, "object %d\n", i))
		write(t, filepath.Join(work, fmt.Sprintf("%d.bin", i)), []byte(pointer))
		objs = append(objs, fmt.Sprintf(`{"oid":"%s","size":9}`, oid))
	}
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "two objects")
	run(t, work, "push", "-q", "origin", "main")
	run(t, "", "ls-remote", w.route("org/app"))
	// Every place of the Repo's pool is taken, as by slow remotes.
	w.cache.runSlots <- struct{}{}
	defer func() { <-w.cache.runSlots }()
	started := time.Now()
	code, body := w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType,
		[]byte(`{"operation":"download","objects":[`+strings.Join(objs, ",")+`]}`), nil)
	if took := time.Since(started); took > 5*time.Second {
		t.Fatalf("the batch took %s, past its budget of 1s", took)
	}
	if code != 200 || strings.Count(body, `"code":502`) != 2 {
		t.Fatalf("the batch gave %d %s", code, body)
	}
}

// TestWhatTheCacheDownloadsForARepoIsBounded: the finding of the red team. A
// remote could send a pack of any size, and a pointer's size set what
// git-lfs downloaded, into the one volume of every Repo. Now a clone past the
// Repo's bound is stopped and leaves nothing, and a pointer past the bound of
// one LFS object is refused before any request.
func TestWhatTheCacheDownloadsForARepoIsBounded(t *testing.T) {
	requireLFS(t)
	w := newWorld(t, func(o *Options) {
		o.Limits.MaxRepoBytes = 512 << 10
		o.Limits.MaxLFSObject = 1000
	})
	work := w.remote.repo("org/big")
	write(t, filepath.Join(work, "big.dat"), randomBytes(t, 4<<20))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "a pack past the bound")
	run(t, work, "push", "-q", "origin", "main")
	out, err := tryGit("", "ls-remote", w.route("org/big"))
	if err == nil || !strings.Contains(out, "bound") {
		t.Fatalf("a clone past the Repo's bound gave %v\n%s", err, out)
	}
	if k := w.repoOf("org/big").Key; w.cache.present(k) || dirBytes(w.cache.repoDir(k)) != 0 {
		t.Fatal("a clone past the bound left a Repo in the cache")
	}

	work = w.remote.repo("org/app")
	pointer, oid := w.remote.putLFS(randomBytes(t, 3000))
	write(t, filepath.Join(work, "data.bin"), []byte(pointer))
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", "an LFS object past the bound")
	run(t, work, "push", "-q", "origin", "main")
	run(t, "", "ls-remote", w.route("org/app"))
	before := w.remote.total()
	code, body := w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType,
		fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":3000}]}`, oid), nil)
	if code != 200 || !strings.Contains(body, `"code":502`) || !strings.Contains(body, "bound") {
		t.Fatalf("a pointer past the bound gave %d %s", code, body)
	}
	if n := w.remote.total() - before; n != 0 {
		t.Fatalf("a pointer past the bound made %d requests", n)
	}
}
