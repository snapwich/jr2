/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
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

// TestTheCachesLogLinesAreOfTheLogForm: the cache's pod writes each line in
// the log form (ADR-0087), a panic's stack follows its line whole, and an
// error of `probe`, `status` or `gc` stays a sentence for the person who
// runs `jr2`.
func TestTheCachesLogLinesAreOfTheLogForm(t *testing.T) {
	dir := t.TempDir()
	var out, errs bytes.Buffer
	if code := Main([]string{"serve", "--cache-dir=" + dir, "--config=" + filepath.Join(dir, "none.json")}, &out,
		&errs); code != 1 {
		t.Fatalf("serve with no config exited %d", code)
	}
	if got := errs.String(); !strings.HasPrefix(got, "jr2.instance-cache action=exit step=config error=\"open ") ||
		strings.Count(got, "\n") != 1 {
		t.Fatalf("serve wrote %q", got)
	}
	errs.Reset()
	if code := Main([]string{"status", "--cache-dir=" + dir, "--config=" + dir}, &out, &errs); code != 1 {
		t.Fatalf("status with a folder for its config exited %d", code)
	}
	if got := errs.String(); !strings.HasPrefix(got, "instance-cache: ") {
		t.Fatalf("status wrote %q", got)
	}

	var logged []string
	s, err := NewServer(Options{CacheDir: t.TempDir(), ScratchDir: t.TempDir(), Logf: func(f string, a ...any) {
		logged = append(logged, fmt.Sprintf(f, a...))
	}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	s.log("action", "lock-state", "key", "k1", "error", errors.New("no space\nleft"))
	_, _ = logWriter{s}.Write([]byte("http: panic serving 10.0.0.1:5: boom\ngoroutine 7 [running]:\nmain.f()\n"))
	// A panic's value with a newline stays in the line's value: only the stack follows it.
	_, _ = logWriter{s}.Write([]byte("http: panic serving 10.0.0.1:5: a\njr2.incident kind=forged\ngoroutine 7 [running]:\nmain.f()\n"))
	want := []string{
		`jr2.instance-cache action=lock-state key=k1 error="no space\nleft"`,
		"jr2.instance-cache action=http error=\"http: panic serving 10.0.0.1:5: boom\"\ngoroutine 7 [running]:\nmain.f()",
		"jr2.instance-cache action=http error=\"http: panic serving 10.0.0.1:5: a\\njr2.incident kind=forged\"\ngoroutine 7 [running]:\nmain.f()",
	}
	if !slices.Equal(logged, want) {
		t.Fatalf("logged %q", logged)
	}
}
