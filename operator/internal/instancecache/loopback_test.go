/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// TestAnLFSServerCannotSendTheCachesGitLFSToTheCachesOwnPort: git-lfs in the
// cache's pod downloads from the href that the LFS server's batch answer
// names, with the headers that the answer names, and git-lfs sends no
// loopback url through the connector (guard.go). A hostile LFS server of one
// Repo names the cache's own listener on loopback, with the Jr2-Repo-Url of
// another Repo: the cache must not serve its own pod, so no object of the
// other Repo goes into this Repo's store.
func TestAnLFSServerCannotSendTheCachesGitLFSToTheCachesOwnPort(t *testing.T) {
	requireLFS(t)
	w := newWorld(t)

	// The other Repo, whose object the cache holds.
	_, secretWork := w.remote.repo("org/secret")
	content := []byte("an object of the other Repo\n")
	pointer, oid := w.remote.putLFS(content)
	commitFile(t, secretWork, "data.bin", []byte(pointer))
	run(t, "", "ls-remote", w.route("org/secret"))
	body := fmt.Appendf(nil, `{"operation":"download","objects":[{"oid":"%s","size":%d}]}`, oid, len(content))
	if code, ans := w.post("/org/secret.git/info/lfs/objects/batch", lfsMediaType, body, nil); code != 200 ||
		!strings.Contains(ans, `"download"`) {
		t.Fatalf("the other Repo's object: %d %s", code, ans)
	}

	// The hostile LFS server of the Repo of the attack.
	var asked atomic.Int32
	hostile := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		ans := lfsBatchAnswer{Transfer: "basic", Objects: []lfsAnswerObject{{OID: oid, Size: int64(len(content)),
			Actions: map[string]lfsAction{"download": {
				Href:   w.srv.URL + "/org/secret.git/info/lfs/objects/" + oid,
				Header: map[string]string{HeaderRepo: w.remote.url("org/secret")},
			}}}}}
		rw.Header().Set("Content-Type", lfsMediaType)
		_ = json.NewEncoder(rw).Encode(ans)
	}))
	t.Cleanup(hostile.Close)
	w.allow(hostile.URL)
	_, work := w.remote.repo("org/app")
	write(t, filepath.Join(work, ".lfsconfig"), []byte("[lfs]\n\turl = "+hostile.URL+"/info/lfs\n"))
	commitFile(t, work, "data.bin", []byte(pointer))
	run(t, "", "ls-remote", w.route("org/app"))

	code, ans := w.post("/org/app.git/info/lfs/objects/batch", lfsMediaType, body, nil)
	if asked.Load() == 0 {
		t.Fatal("the hostile LFS server got no request, so the test shows nothing")
	}
	if code != 200 || strings.Contains(ans, `"download"`) || !strings.Contains(ans, `"code":502`) {
		t.Fatalf("the Repo of the attack got the other Repo's object through the cache's own port: %d %s", code, ans)
	}
	if w.cache.holdsLFS(w.repoOf("org/app").Key, lfsObject{OID: oid, Size: int64(len(content))}) {
		t.Fatal("the other Repo's object is in the store of the Repo of the attack")
	}
}
