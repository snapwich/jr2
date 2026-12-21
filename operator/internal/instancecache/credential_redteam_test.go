/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

// Red team v0.12.0, M-3. Invariant: the credential of a Repo is used for that Repo alone (ADR-0051).
// Who can push to the Binding's base writes `.lfsconfig`. The helper's scope is the origin (scheme and host), so an
// `.lfsconfig` that names the LFS path of ANOTHER repository on the same origin gets the Repo's token there.
// This test FAILS today: the remote gets the token on `/secret/vault.git/info/lfs/...`.
func TestRedteamTheTokenOfARepoStaysOnTheReposOwnPath(t *testing.T) {
	requireLFS(t)
	isolate(t)
	rm := newTLSRemote(t)
	rm.want = testAuth
	w := tokenWorld(t, rm)

	work := rm.repo("org/app")
	pointer, oid := rm.putLFS([]byte("an object of another repository\n"))
	write(t, filepath.Join(work, ".lfsconfig"), []byte("[lfs]\n\turl = "+rm.srv.URL+"/secret/vault.git/info/lfs\n"))
	commitFile(t, work, "data.bin", []byte(pointer))
	run(t, "", "ls-remote", w.route("org/app"))
	code, body := w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType,
		fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":32}]}`, oid), nil)
	t.Logf("the ask of the object gave %d %s", code, body)

	rm.mu.Lock()
	defer rm.mu.Unlock()
	var leaked []string
	for i, p := range rm.paths {
		if strings.Contains(p, "/secret/vault.git/") && rm.auths[i] == testAuth {
			leaked = append(leaked, p)
		}
	}
	if len(leaked) > 0 {
		t.Fatalf("the token of org/app went to the path of another repository of the origin, %d requests: %q", len(leaked), leaked)
	}
}

// Red team v0.12.0, M-3, second statement: an `.lfsconfig` of an https Repo that names an `http://` LFS server on the
// Repo's own host. The check here: the token never goes in the clear. (The report said that `lfsServerAllowed` lets
// the downgrade through. It does. Whether the token follows is what matters.)
func TestRedteamAnHTTPLFSServerOfAnHTTPSRepoGetsNoToken(t *testing.T) {
	requireLFS(t)
	isolate(t)
	plain := newRemote(t)
	plain.want = testAuth
	rm := newTLSRemote(t)
	rm.want = testAuth
	w := tokenWorld(t, rm)
	w.allow(plain.srv.URL)

	if !lfsServerAllowed(plain.srv.URL+"/org/app.git/info/lfs", w.repoOf("org/app")) {
		t.Fatal("the cache refuses an http LFS server of an https Repo now: change this test")
	}
	work := rm.repo("org/app")
	pointer, oid := plain.putLFS([]byte("an object on a plain http server\n"))
	write(t, filepath.Join(work, ".lfsconfig"), []byte("[lfs]\n\turl = "+plain.srv.URL+"/org/app.git/info/lfs\n"))
	commitFile(t, work, "data.bin", []byte(pointer))
	run(t, "", "ls-remote", w.route("org/app"))
	code, body := w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType,
		fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":33}]}`, oid), nil)
	t.Logf("the ask of the object gave %d %s; the http server got %d requests", code, body, plain.total())
	if plain.total() == 0 {
		t.Fatal("the http LFS server got no request, so the test shows nothing")
	}
	for _, a := range plain.authorizations() {
		if a != "" {
			t.Fatalf("an http LFS server got the credential %q", a)
		}
	}
}
