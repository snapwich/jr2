/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package pushkind

import (
	"path/filepath"
	"strings"
	"testing"
)

// Review of M-3 on the push, a variation: an `.lfsconfig` of the Agent's commit whose batch url starts with the push
// url's path and leaves it with dot segments. A forge normalizes the path before it routes it, so the batch goes to
// another repository of the origin, which must get no token (ADR-0051).
func TestADotSegmentDoesNotTakeThePushTokenOutOfThePushPath(t *testing.T) {
	for _, leave := range []string{"/../secret/vault.git/info/lfs", "/%2e%2e/secret/vault.git/info/lfs"} {
		t.Run(leave, func(t *testing.T) {
			f := lfsFixture(t, "")
			lfs := newLFSServer(t, f)
			srv, want := httpsLFS(t, f, lfs)
			lfs.want = want
			own := "/" + filepath.Base(f.pod.Remote)
			lfsConfigAtBase(t, f, srv.URL+own+leave)
			largeFile(t, f, "big.bin", "private\n", true)

			req := f.lfsRequest(false)
			req.Push.URL = srv.URL + own
			out := f.runner.Run(t.Context(), req)
			for _, r := range lfs.requests() {
				if r.Auth != "" {
					t.Fatalf("a batch url that leaves the push path with a dot segment got an Authorization: %+v (%+v)", r, out)
				}
			}
		})
	}
}

// Review of M-3 on the push, a variation: an LFS server outside the push url's path that answers an upload batch
// with no credential, and names hrefs on the push url's origin. Its hrefs are not of the Repo's own LFS server, so a
// 401 of one must not fetch the push token for it: the token would go to a path that the Agent's `.lfsconfig` chose
// (ADR-0051).
func TestTheHrefsOfAnLFSServerOutsideThePushPathGetNoToken(t *testing.T) {
	f := lfsFixture(t, "")
	lfs := newLFSServer(t, f)
	srv, want := httpsLFS(t, f, lfs)
	lfs.hrefWant = want
	lfs.hrefs = srv.URL + "/secret/vault.git/info/lfs"
	lfsConfigAtBase(t, f, srv.URL+"/open/lfs.git/info/lfs")
	largeFile(t, f, "big.bin", "private\n", true)

	req := f.lfsRequest(false)
	req.Push.URL = srv.URL + "/" + filepath.Base(f.pod.Remote)
	out := f.runner.Run(t.Context(), req)
	put := false
	for _, r := range lfs.requests() {
		put = put || strings.Contains(r.Path, "/up/")
		if r.Auth != "" {
			t.Fatalf("an href of an LFS server outside the push path got an Authorization: %+v (%+v)", r, out)
		}
	}
	if !put {
		t.Fatalf("no PUT came to the href, so the test shows nothing: %+v %+v", lfs.requests(), out)
	}
}
