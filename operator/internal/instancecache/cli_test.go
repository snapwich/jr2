/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestAProbedBindingIsAdmittedWithNoEntryAndGCRemovesWhatNoOneHolds: `jr2
// up` states a binding with `probe`, which the cache then admits though no
// entry of git.credentials matches it (ADR-0051); a per-run url with no
// entry is refused; `status` prints the Repo; `gc` removes it when no
// Assembly holds it and its TTL passed, and keeps it while one does.
func TestAProbedBindingIsAdmittedWithNoEntryAndGCRemovesWhatNoOneHolds(t *testing.T) {
	w := newWorld(t, func(o *Options) { o.Config = Config{Credentials: []CredentialEntry{{Match: "github.com/acme/"}}} })
	for _, name := range []string{"org/app", "org/run"} {
		work := w.remote.repo(name)
		write(t, filepath.Join(work, "a"), []byte("a\n"))
		run(t, work, "add", ".")
		run(t, work, "commit", "-q", "-m", "a")
		run(t, work, "push", "-q", "origin", "main")
	}
	app, perRun := w.route("org/app"), w.route("org/run")
	if out, err := tryGit("", "ls-remote", app); err == nil || !strings.Contains(out, "no git.credentials entry") {
		t.Fatalf("a url that is neither bound nor matched was served: %v\n%s", err, out)
	}
	if res := w.cache.Probe(w.remote.url("org/app")); !res.OK || res.Key != w.repoOf("org/app").Key {
		t.Fatalf("the probe gave %+v", res)
	}
	if res := w.cache.Probe("file:///etc"); res.OK || res.Error == "" {
		t.Fatalf("the probe of a local path gave %+v", res)
	}
	run(t, "", "ls-remote", app)
	if out, err := tryGit("", "ls-remote", perRun); err == nil {
		t.Fatalf("a per-run url that no entry matches was served:\n%s", out)
	}

	st := w.cache.Status()
	if len(st) != 1 || st[0].Identity != w.repoOf("org/app").Identity || !st[0].Bound || !st[0].Present ||
		st[0].LastFetched == nil || st[0].LastError != "" {
		t.Fatalf("status gave %+v", st)
	}
	removed, err := w.cache.GC([]string{st[0].Identity}, 0)
	if err != nil || len(removed) != 0 {
		t.Fatalf("gc removed a held Repo: %+v %v", removed, err)
	}
	removed, err = w.cache.GC(nil, time.Hour)
	if err != nil || len(removed) != 0 {
		t.Fatalf("gc removed a Repo within its TTL: %+v %v", removed, err)
	}
	removed, err = w.cache.GC(nil, 0)
	if err != nil || len(removed) != 1 || w.cache.present(st[0].Key) || len(w.cache.Status()) != 0 {
		t.Fatalf("gc did not remove a Repo that no one holds: %+v %v", removed, err)
	}
}

func TestTheProgramPrintsOneJSONLineForEachRepo(t *testing.T) {
	isolate(t)
	dir := t.TempDir()
	var out, errs bytes.Buffer
	args := make([]string, 0, 6)
	args = append(args, "--cache-dir="+dir, "--scratch-dir="+t.TempDir(), "--config="+filepath.Join(dir, "none.json"))
	if code := Main(append([]string{"probe"}, append(args, "--", "-x", "ssh://host/a.git")...), &out, &errs); code != 0 {
		t.Fatalf("probe exited %d: %s", code, errs.String())
	}
	var res ProbeResult
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 2 || json.Unmarshal([]byte(lines[0]), &res) != nil || res.OK || res.Error == "" {
		t.Fatalf("probe printed %q", out.String())
	}
	out.Reset()
	if code := Main(append([]string{"status"}, args...), &out, &errs); code != 0 {
		t.Fatalf("status exited %d: %s", code, errs.String())
	}
	if code := Main(append([]string{"serve"}, args...), &out, &errs); code != 1 {
		t.Fatalf("serve with no config exited %d", code)
	}
	if code := Main([]string{"push"}, &out, &errs); code != 2 {
		t.Fatalf("an unknown command exited %d", code)
	}
}
