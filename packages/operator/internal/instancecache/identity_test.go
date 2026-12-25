/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"strings"
	"testing"
)

// TestTheKeyIsTheOrchestratorsKey holds vectors that the Orchestrator's
// repoIdentity gave (packages/orchestrator/src/config/repo-identity.ts, 2026-12-05):
// both sides derive one key from one url (ADR-0051).
func TestTheKeyIsTheOrchestratorsKey(t *testing.T) {
	for _, v := range [][3]string{
		{"https://github.com/acme/app.git", "github.com/acme/app", "app-98d9fc12e0202ede77dcf03d8e2bdbef"},
		{"git@github.com:acme/app.git", "github.com/acme/app", "app-98d9fc12e0202ede77dcf03d8e2bdbef"},
		{"ssh://git@GitHub.com:22/acme/app", "github.com/acme/app", "app-98d9fc12e0202ede77dcf03d8e2bdbef"},
		{"https://gitlab.example.com:8443/group/sub/Some_Repo.Name.git/",
			"gitlab.example.com:8443/group/sub/Some_Repo.Name", "some-repo-name-634eb02c179322ea9996113494e67e85"},
		{"http://127.0.0.1:8080/org/app.git", "127.0.0.1:8080/org/app", "app-f316f2503baa4ba31171a8a73fa3f187"},
		{"https://h.example/a/.git", "h.example/a", "a-195eaa118fb7d7d6d698395c04c61cda"},
	} {
		r, err := ParseRepo(v[0])
		if err != nil {
			t.Fatalf("%s: %v", v[0], err)
		}
		if r.Identity != v[1] || r.Key != v[2] {
			t.Errorf("%s: got %s %s, want %s %s", v[0], r.Identity, r.Key, v[1], v[2])
		}
		if !keyPattern.MatchString(r.Key) {
			t.Errorf("%s: the key %s does not have the key's shape", v[0], r.Key)
		}
	}
}

// TestAURLThatGitCouldReadAsAnOptionOrALocalPathIsRefused: the cache runs
// git on the url, so nothing that git could read as an option, a local
// repository or a helper passes.
func TestAURLThatGitCouldReadAsAnOptionOrALocalPathIsRefused(t *testing.T) {
	for _, raw := range []string{
		"", "-uhttps://x/y", "--upload-pack=touch /tmp/x", "/srv/git/app.git", "file:///srv/git/app.git",
		"git://github.com/acme/app", "ext::sh -c touch% /tmp/x", "fd::3", "./app", "../app",
		"https://github.com/acme/../other/app", "https://github.com/acme/app?x=1", "https://github.com/acme/app#x",
		"https://user:secret@github.com/acme/app", "https://github.com/", "https://github.com/a%2fb/c",
		"https://github.com/acme/app name", "https://exa mple.com/x", "https://-x.com/a", "https://github.com/acme/ä",
		"x:y:z/../..", "https://github.com:99999999/a", strings.Repeat("a", 600),
	} {
		if r, err := ParseRepo(raw); err == nil {
			t.Errorf("%q passed as %+v", raw, r)
		}
	}
}

func TestTheRepoPathIsTheIdentitysPath(t *testing.T) {
	r, err := ParseRepo("https://github.com/acme/app.git")
	if err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]route{
		"/acme/app.git/info/refs":                   routeInfoRefs,
		"/acme/app/info/refs":                       routeInfoRefs,
		"/acme/app.git/git-upload-pack":             routeUploadPack,
		"/acme/app.git/git-receive-pack":            routeReceivePack,
		"/acme/app.git/info/lfs/objects/batch":      routeLFSBatch,
		"/acme/app.git/info/lfs/locks/verify":       routeLFSOther,
		"/acme/app.git/info/lfs/objects/" + zeroOID: routeLFSObject,
		"/acme/app.git/info/lfs/objects/../../x":    routeLFSOther,
	} {
		got, _, ok := routeOf(path, "", r)
		if !ok || got != want {
			t.Errorf("%s: got %v %v, want %v", path, got, ok, want)
		}
	}
	for _, path := range []string{
		"/acme/other.git/info/refs", "/acme/app.git/../other.git/info/refs", "/acme/apps/info/refs",
		"/acme/app.git/objects/info/packs", "/acme/app.git/HEAD", "/acme/app.git/info/refs/x",
	} {
		if got, _, ok := routeOf(path, "", r); ok {
			t.Errorf("%s: got %v, want none", path, got)
		}
	}
	if _, _, ok := routeOf("/acme/app.git/info/refs", "/acme/app%2egit/info/refs", r); ok {
		t.Error("an escaped path passed")
	}
}

const zeroOID = "0000000000000000000000000000000000000000000000000000000000000000"
