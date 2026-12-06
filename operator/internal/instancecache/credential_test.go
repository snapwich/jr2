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
	"path/filepath"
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

// tokenWorld is a world whose one entry, "*", names a clone Secret with the
// test's token, mounted as the pod mounts it.
func tokenWorld(t *testing.T, rm *remote, change ...func(*Options)) *world {
	t.Helper()
	secrets := t.TempDir()
	write(t, filepath.Join(secrets, "jr2-git-tok", secretKeyUsername), []byte(testUser+"\n"))
	write(t, filepath.Join(secrets, "jr2-git-tok", secretKeyPassword), []byte(testPassword+"\n"))
	return newWorldOn(t, rm, append([]func(*Options){func(o *Options) {
		o.SecretsDir = secrets
		o.Config = Config{Credentials: []CredentialEntry{{Match: "*", TokenSecret: "jr2-git-tok"}}}
	}}, change...)...)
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

	_, work := rm.repo("org/app")
	commitFile(t, work, "a.txt", []byte("a\n"))
	if out, err := tryGit("", nil, "ls-remote", w.route("org/app")); err != nil || !strings.Contains(out, "refs/heads/main") {
		t.Fatalf("the fetch with the token failed: %v\n%s", err, out)
	}
	if !contains(rm.authorizations(), testAuth) {
		t.Fatalf("the remote never got the entry's token: %q", rm.authorizations())
	}

	// A remote that redirects to another origin: not followed.
	rm.mu.Lock()
	rm.redirect = other.srv.URL
	rm.mu.Unlock()
	_, work2 := rm.repo("org/moved")
	commitFile(t, work2, "a.txt", []byte("a\n"))
	if out, err := tryGit("", nil, "ls-remote", w.route("org/moved")); err == nil {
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
	_, work3 := rm.repo("org/lfs")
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

// TestATokenNeverGoesOverHTTP: an http url that the token entry matches is
// fetched with no credential, so a remote that wants one refuses it.
func TestATokenNeverGoesOverHTTP(t *testing.T) {
	isolate(t)
	rm := newRemote(t)
	rm.want = testAuth
	w := tokenWorld(t, rm)
	_, work := rm.repo("org/app")
	commitFile(t, work, "a.txt", []byte("a\n"))
	if out, err := tryGit("", nil, "ls-remote", w.route("org/app")); err == nil {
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
	_, work := w.remote.repo("org/app")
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
	_, work := w.remote.repo("org/app")
	commitFile(t, work, "big.dat", randomBytes(t, 16<<20))
	run(t, "", "ls-remote", w.route("org/app"))
	head := run(t, work, "rev-parse", "HEAD")

	conn, err := net.Dial("tcp", strings.TrimPrefix(w.srv.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	body := v2("fetch", []string{"agent=t"}, "want "+head, "done")
	_, _ = fmt.Fprintf(conn, "POST /org/app.git/git-upload-pack HTTP/1.1\r\nHost: x\r\n%s: %s\r\n%s: %s\r\n"+
		"Git-Protocol: version=2\r\nContent-Type: application/x-git-upload-pack-request\r\nContent-Length: %d\r\n\r\n%s",
		HeaderToken, testToken, HeaderRepo, w.remote.url("org/app"), len(body), body)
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
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}
