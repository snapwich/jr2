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
// `.lfsconfig` that names the LFS path of ANOTHER repository on the same origin got the Repo's token there. The helper
// is keyed on the Repo's own path now (7.10: "A Repo's credential is valid only for URLs under the Repo's own path"):
// the other path gets no token, and the Repo's own LFS path, derived or named in `.lfsconfig`, still gets it.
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
	rm.mu.Unlock()

	// The control: the Repo's own LFS path, as git-lfs derives it and as an `.lfsconfig` names it with `.git`, gets
	// the token, and the object comes. Without it the first half would pass for a helper that answers for nothing.
	for i, lfsconfig := range []string{"", "[lfs]\n\turl = " + rm.srv.URL + "/org/own%d.git/info/lfs\n"} {
		name := fmt.Sprintf("org/own%d", i)
		own := rm.repo(name)
		content := fmt.Appendf(nil, "an object of the repository itself, %d\n", i)
		pointer, oid := rm.putLFS(content)
		if lfsconfig != "" {
			write(t, filepath.Join(own, ".lfsconfig"), fmt.Appendf(nil, lfsconfig, i))
		}
		commitFile(t, own, "data.bin", []byte(pointer))
		run(t, "", "ls-remote", w.route(name))
		code, body := w.post("/"+name+".git/info/lfs/objects/batch", lfsMediaType,
			fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":%d}]}`, oid, len(content)), nil)
		if code != 200 || !strings.Contains(body, `"download"`) {
			t.Fatalf("%s (.lfsconfig %q): the ask of its own object gave %d %s", name, lfsconfig, code, body)
		}
		rm.mu.Lock()
		got := false
		for j, p := range rm.paths {
			if strings.Contains(p, " /"+name+".git/info/lfs/") && rm.auths[j] == testAuth {
				got = true
			}
		}
		rm.mu.Unlock()
		if !got {
			t.Fatalf("%s: its own LFS server never got the token", name)
		}
	}
	rm.mu.Lock()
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

// Review of M-3, a variation: an `.lfsconfig` whose url starts with the Repo's own path and then leaves it with dot
// segments (`..`, also spelled `%2e%2e`). A forge normalizes such a path before it routes it, so the request goes to
// the other repository. The Repo's token must not go with it (ADR-0051).
func TestRedteamADotSegmentDoesNotTakeTheTokenOutOfTheReposPath(t *testing.T) {
	requireLFS(t)
	isolate(t)
	for i, escape := range []string{
		"/org/app%d.git/../../secret/vault.git/info/lfs",
		"/org/app%d.git/%%2e%%2e/../secret/vault.git/info/lfs",
	} {
		rm := newTLSRemote(t)
		rm.want = testAuth
		w := tokenWorld(t, rm)
		name := fmt.Sprintf("org/app%d", i)
		work := rm.repo(name)
		pointer, oid := rm.putLFS(fmt.Appendf(nil, "an object of another repository, %d\n", i))
		lfsURL := rm.srv.URL + fmt.Sprintf(escape, i)
		write(t, filepath.Join(work, ".lfsconfig"), []byte("[lfs]\n\turl = "+lfsURL+"\n"))
		commitFile(t, work, "data.bin", []byte(pointer))
		run(t, "", "ls-remote", w.route(name))
		code, body := w.post("/"+name+".git/info/lfs/objects/batch", lfsMediaType,
			fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":35}]}`, oid), nil)
		t.Logf("%s: the ask of the object gave %d %s", lfsURL, code, body)
		rm.mu.Lock()
		var leaked []string
		for j, p := range rm.paths {
			if strings.Contains(p, "/secret/vault.git/") && rm.auths[j] == testAuth {
				leaked = append(leaked, p)
			}
		}
		rm.mu.Unlock()
		if len(leaked) > 0 {
			t.Errorf("%s: the token of %s left the Repo's path with a dot segment, %d requests: %q", lfsURL, name,
				len(leaked), leaked)
		}
	}
}
