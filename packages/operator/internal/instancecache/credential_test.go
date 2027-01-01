/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bufio"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// The claims of ADR-0051 on a clone credential, with a token entry and an
// https remote: the helper answers for the Repo's own origin alone, git
// follows no redirect, a token goes over https alone, and an LFS server on
// another origin gets no token.

const (
	testUser     = "x-access-token"
	testPassword = "s3cret-token-of-the-entry"
)

var testAuth = "Basic " + base64.StdEncoding.EncodeToString([]byte(testUser+":"+testPassword))

// tokenWorld is a world whose one entry, "*", names a folder with the
// test's token, as the pod mounts it.
func tokenWorld(t *testing.T, rm *remote) *world {
	t.Helper()
	secrets := t.TempDir()
	write(t, filepath.Join(secrets, "jr2-git-tok", filePassword), []byte(testPassword+"\n"))
	return newWorldOn(t, rm, func(o *Options) {
		o.SecretsDir = secrets
		o.Config = Config{Credentials: []CredentialEntry{{Match: "*", TokenFolder: "jr2-git-tok"}}}
	})
}

func commitFile(t *testing.T, work, name string, content []byte) {
	t.Helper()
	write(t, filepath.Join(work, name), content)
	run(t, work, "add", ".")
	run(t, work, "commit", "-q", "-m", name)
	run(t, work, "push", "-q", "origin", "main")
}

// TestATokenGoesToTheReposOwnOriginAlone: over https the cache's fetch
// carries the entry's token to the Repo's remote. A remote that redirects
// to another origin is not followed, and that origin gets no request. An
// LFS server that `.lfsconfig` names on another origin gets no token.
func TestATokenGoesToTheReposOwnOriginAlone(t *testing.T) {
	requireLFS(t)
	isolate(t)
	other := newTLSRemote(t)
	rm := newTLSRemote(t)
	rm.want = testAuth
	w := tokenWorld(t, rm)
	w.allow(other.srv.URL)

	work := rm.repo("org/app")
	commitFile(t, work, "a.txt", []byte("a\n"))
	if out, err := tryGit("", "ls-remote", w.route("org/app")); err != nil || !strings.Contains(out, "refs/heads/main") {
		t.Fatalf("the fetch with the token failed: %v\n%s", err, out)
	}
	if !contains(rm.authorizations(), testAuth) {
		t.Fatalf("the remote never got the entry's token: %q", rm.authorizations())
	}

	// A remote that redirects to another origin: not followed.
	rm.mu.Lock()
	rm.redirect = other.srv.URL
	rm.mu.Unlock()
	work2 := rm.repo("org/moved")
	commitFile(t, work2, "a.txt", []byte("a\n"))
	if out, err := tryGit("", "ls-remote", w.route("org/moved")); err == nil {
		t.Fatalf("a fetch that the remote redirects worked:\n%s", out)
	}
	if n := other.total(); n != 0 {
		t.Fatalf("the other origin got %d requests after a redirect: %q", n, other.authorizations())
	}
	rm.mu.Lock()
	rm.redirect = ""
	rm.mu.Unlock()

	// An `.lfsconfig` on another origin, which requires a credential too:
	// it gets the requests, and never the token.
	other.want = testAuth
	work3 := rm.repo("org/lfs")
	pointer, oid := other.putLFS([]byte("an object of the other origin\n"))
	write(t, filepath.Join(work3, ".lfsconfig"), []byte("[lfs]\n\turl = "+other.srv.URL+"/org/lfs.git/info/lfs\n"))
	commitFile(t, work3, "data.bin", []byte(pointer))
	run(t, "", "ls-remote", w.route("org/lfs"))
	code, body := w.post("/org/lfs.git/info/lfs/objects/batch", lfsMediaType,
		fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":30}]}`, oid), nil)
	if code != 200 || !strings.Contains(body, `"code":502`) {
		t.Fatalf("the ask of an LFS server on another origin gave %d %s", code, body)
	}
	if other.total() == 0 {
		t.Fatal("the LFS server on the other origin got no request, so the test shows nothing")
	}
	for _, a := range other.authorizations() {
		if a != "" {
			t.Fatalf("the LFS server on another origin got the credential %q", a)
		}
	}
}

// TestANewTokenGoesWithTheNextFetch: the cache reads the token at each
// operation, so a value that the kubelet writes into the running pod is the
// one that the next fetch spends. With no file, the clone fails with the cause
// (ADR-0051).
func TestANewTokenGoesWithTheNextFetch(t *testing.T) {
	isolate(t)
	rm := newTLSRemote(t)
	w := tokenWorld(t, rm)
	const second = "the-second-token-of-the-entry"
	file := filepath.Join(w.cache.opts.SecretsDir, "jr2-git-tok", filePassword)
	write(t, file, []byte(second+"\n"))
	rm.want = "Basic " + base64.StdEncoding.EncodeToString([]byte(testUser+":"+second))
	commitFile(t, rm.repo("org/app"), "a.txt", []byte("a\n"))
	if out, err := tryGit("", "ls-remote", w.route("org/app")); err != nil || !strings.Contains(out, "refs/heads/main") {
		t.Fatalf("the fetch with the new token failed: %v\n%s", err, out)
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	commitFile(t, rm.repo("org/other"), "a.txt", []byte("a\n"))
	out, err := tryGit("", "ls-remote", w.route("org/other"))
	if err == nil || !strings.Contains(out, errNoSecret.Error()) {
		t.Fatalf("a clone with no token file: %v\n%s", err, out)
	}
}

// TestATokenNeverGoesOverHTTP: an http url that the token entry matches is
// fetched with no credential, so a remote that wants one refuses it.
func TestATokenNeverGoesOverHTTP(t *testing.T) {
	isolate(t)
	rm := newRemote(t)
	rm.want = testAuth
	w := tokenWorld(t, rm)
	work := rm.repo("org/app")
	commitFile(t, work, "a.txt", []byte("a\n"))
	if out, err := tryGit("", "ls-remote", w.route("org/app")); err == nil {
		t.Fatalf("an http fetch that needs a credential worked:\n%s", out)
	}
	if rm.total() == 0 {
		t.Fatal("the remote got no request, so the test shows nothing")
	}
	for _, a := range rm.authorizations() {
		if a != "" {
			t.Fatalf("an http remote got the credential %q", a)
		}
	}
}

// TestAnLFSAskWritesNothingToTheCachesObjectStore: the commit of pointers
// that the cache makes for its own ask is in a temporary object folder, so
// the Repo's bare repository gains no object (ADR-0053).
func TestAnLFSAskWritesNothingToTheCachesObjectStore(t *testing.T) {
	requireLFS(t)
	w := newWorld(t)
	work := w.remote.repo("org/app")
	pointer, oid := w.remote.putLFS([]byte("an object\n"))
	commitFile(t, work, "data.bin", []byte(pointer))
	run(t, "", "ls-remote", w.route("org/app"))
	dir := w.cache.repoDir(w.repoOf("org/app").Key)
	objects := func() string {
		return run(t, dir, "cat-file", "--batch-all-objects", "--batch-check")
	}
	before := objects()
	code, body := w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType,
		fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":10}]}`, oid), nil)
	if code != 200 || !strings.Contains(body, `"download"`) {
		t.Fatalf("the ask gave %d %s", code, body)
	}
	if after := objects(); after != before {
		t.Fatalf("the LFS ask wrote objects to the cache's store:\nbefore:\n%s\nafter:\n%s", before, after)
	}
}

// TestAClientThatStopsReadingIsCutAtTheUploadPackBound: an upload-pack whose
// client reads nothing holds its place at most Limits.UploadPack.
func TestAClientThatStopsReadingIsCutAtTheUploadPackBound(t *testing.T) {
	w := newWorld(t, func(o *Options) { o.Limits.UploadPack = time.Second })
	work := w.remote.repo("org/app")
	commitFile(t, work, "big.dat", randomBytes(t, 16<<20))
	run(t, "", "ls-remote", w.route("org/app"))
	head := run(t, work, "rev-parse", "HEAD")

	conn, err := callerDialer.Dial("tcp", strings.TrimPrefix(w.srv.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	body := v2("fetch", []string{"agent=t"}, "want "+head, "done")
	_, _ = fmt.Fprintf(conn, "POST /org/app.git/git-upload-pack HTTP/1.1\r\nHost: x\r\n%s: %s\r\n%s: %s\r\n"+
		"Git-Protocol: version=2\r\nContent-Type: application/x-git-upload-pack-request\r\nContent-Length: %d\r\n\r\n%s",
		HeaderRepo, w.remote.url("org/app"), HeaderCapability, testCapability(w.repoOf("org/app").Identity), len(body), body)
	time.Sleep(3 * time.Second)
	// The cache cut the answer: the read ends with the connection's end
	// before the whole pack (the kernel's buffers hold less than 16 MiB),
	// and does not wait for more.
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	n, err := io.Copy(io.Discard, bufio.NewReader(conn))
	if ne, ok := err.(net.Error); ok && ne.Timeout() {
		t.Fatalf("the connection was still open after the bound; %d bytes came", n)
	}
	if n >= 16<<20 {
		t.Fatalf("the whole pack came (%d bytes): the bound did not cut it", n)
	}
}

func contains(list []string, s string) bool {
	return slices.Contains(list, s)
}

// TestTheTokensScopeIsTheReposOwnPath: the helper's keys and the check of an
// LFS server hold the Repo's path, with and without `.git`, at a `/`.
func TestTheTokensScopeIsTheReposOwnPath(t *testing.T) {
	for _, raw := range []string{"https://Git.Example/org/app.git", "https://git.example/org/app", "https://git.example/org/app/"} {
		r, err := ParseRepo(raw)
		if err != nil {
			t.Fatal(err)
		}
		if got, want := r.credentialScopes(), []string{"https://git.example/org/app", "https://git.example/org/app.git"}; !slices.Equal(got, want) {
			t.Fatalf("%s: the scopes are %q, want %q", raw, got, want)
		}
		for url, under := range map[string]bool{
			"https://git.example/org/app.git/info/lfs":                        true,
			"https://git.example/org/app/info/lfs":                            true,
			"https://GIT.example/org/app.git/info/lfs/":                       true,
			"https://git.example/org/app.git":                                 true,
			"https://git.example/secret/vault.git/info/lfs":                   false,
			"https://git.example/org/app.gitx/info/lfs":                       false,
			"https://git.example/org/apps.git/info/lfs":                       false,
			"https://git.example/org":                                         false,
			"http://git.example/org/app.git/info/lfs":                         false,
			"https://git.example:8443/org/app.git/info/lfs":                   false,
			"https://other.example/org/app.git/info/lfs":                      false,
			"https://git.example/org/app.git/info/lfs?x=1":                    false,
			"https://git.example/org/app.git/../../secret/vault.git/info/lfs": false,
			"https://git.example/org/app.git/%2e%2e/x.git/info/lfs":           false,
			"https://git.example/org/app.git/./info/lfs":                      false,
			"https://git.example/org/app.git%2F..%2F..%2Fsecret/info/lfs":     false,
			"https://git.example/org/app.git/..\\..\\secret/info/lfs":         false,
		} {
			if got := r.underOwnPath(url); got != under {
				t.Errorf("%s: underOwnPath(%s) = %v, want %v", raw, url, got, under)
			}
		}
	}
}

// TestWritePrivateReplacesTheFileWhole: a key that is there, of a wider
// mode, is replaced by a file of mode 0600 with the new bytes, by a rename,
// and no temporary file stays (L-5).
func TestWritePrivateReplacesTheFileWhole(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "ssh")
	path := filepath.Join(dir, "jr2-git-ssh")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("the old key, longer than the new one\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := writePrivate(path, []byte("new\n")); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != "new\n" {
		t.Fatalf("the file holds %q (%v)", got, err)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the file's mode is %v (%v)", info.Mode().Perm(), err)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("the folder holds %d files, want the key alone", len(entries))
	}
}

// TestProbeReadsEachArgumentAfterTheEndOfFlagsAsAURL: `probe -- <url>...`
// gives a line for each url, also for one that starts with `-`, which the
// url check refuses (L-5).
func TestProbeReadsEachArgumentAfterTheEndOfFlagsAsAURL(t *testing.T) {
	var out, errOut strings.Builder
	code := Main([]string{"probe", "--cache-dir", t.TempDir(), "--config", filepath.Join(t.TempDir(), "none.json"),
		"--", "-cache-dir=/x"}, &out, &errOut)
	if code != 0 || !strings.Contains(out.String(), `"url":"-cache-dir=/x"`) || !strings.Contains(out.String(), `"ok":false`) {
		t.Fatalf("probe gave %d, out %q, err %q", code, out.String(), errOut.String())
	}
}
