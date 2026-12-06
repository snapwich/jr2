/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

var freshnessHeaders = []string{HeaderFreshness, HeaderLastFetched, HeaderStaleReason}

// lastFetchedOf is the Repo's last fetch that landed, as the header states
// it.
func (w *world) lastFetchedOf(name string) string {
	w.t.Helper()
	st, ok := w.cache.readState(w.repoOf(name).Key)
	if !ok || st.LastFetched == nil {
		w.t.Fatalf("the cache has no last fetch of %s", name)
	}
	return st.LastFetched.UTC().Format(time.RFC3339)
}

// only is the one answer whose what is what; it fails the test for none or
// more.
func only(t *testing.T, answers []answer, what string) answer {
	t.Helper()
	var found []answer
	for _, a := range answers {
		if a.what == what {
			found = append(found, a)
		}
	}
	if len(found) != 1 {
		t.Fatalf("%d answers %q, want 1, among %+v", len(found), what, answers)
	}
	return found[0]
}

func noFreshness(t *testing.T, a answer) {
	t.Helper()
	for _, h := range freshnessHeaders {
		if v, ok := a.header[h]; ok {
			t.Fatalf("%s, for which the cache did not ask the remote, carries %s: %q", a.what, h, v)
		}
	}
}

// TestTheFreshnessOfEachAskIsInItsHeaders: a `git fetch` of an up-to-date
// clone sends only `ls-refs`, which has no progress channel, so the
// freshness rides the answer's headers. The clone's first info/refs, which
// waits for the cache's clone, carries them; a `fetch` that did not ask, and
// an info/refs of a Repo that the cache holds, carry none.
func TestTheFreshnessOfEachAskIsInItsHeaders(t *testing.T) {
	w := newWorld(t, func(o *Options) { o.Limits.AskBudget = 5 * time.Second })
	_, work := w.remote.repo("org/app")
	commitFile(t, work, "a.txt", []byte("a\n"))
	url := w.route("org/app")
	clone := filepath.Join(t.TempDir(), "c")
	run(t, "", "clone", "-q", url, clone)
	answers := w.answersSince(0)
	a := only(t, answers, "GET /org/app.git/info/refs")
	// The clone's ls-refs asked again since, so the last fetch may be later.
	cloned, err := time.Parse(time.RFC3339, a.header.Get(HeaderLastFetched))
	if a.header.Get(HeaderFreshness) != "fresh" || err != nil || cloned.Format(time.RFC3339) > w.lastFetchedOf("org/app") ||
		a.header.Get(HeaderStaleReason) != "" {
		t.Fatalf("the info/refs that waited for the clone carries %v", a.header)
	}
	noFreshness(t, only(t, answers, "POST /org/app.git/git-upload-pack fetch"))

	// A live remote: fresh.
	n := w.answerCount()
	run(t, clone, "fetch", "-q", "origin")
	answers = w.answersSince(n)
	noFreshness(t, only(t, answers, "GET /org/app.git/info/refs"))
	a = only(t, answers, "POST /org/app.git/git-upload-pack ls-refs")
	if a.header.Get(HeaderFreshness) != "fresh" || a.header.Get(HeaderLastFetched) != w.lastFetchedOf("org/app") {
		t.Fatalf("an ls-refs against a live remote carries %v", a.header)
	}
	if _, ok := a.header[HeaderStaleReason]; ok {
		t.Fatalf("a fresh answer carries %s", HeaderStaleReason)
	}
	for _, x := range answers {
		if strings.HasSuffix(x.what, " fetch") {
			t.Fatalf("the fetch of an up-to-date clone sent a fetch command: %+v", answers)
		}
	}

	// A new commit: ls-refs asks, and the fetch that follows holds each
	// want, so it does not ask and carries nothing.
	commitFile(t, work, "b.txt", []byte("b\n"))
	n = w.answerCount()
	run(t, clone, "fetch", "-q", "origin")
	answers = w.answersSince(n)
	if only(t, answers, "POST /org/app.git/git-upload-pack ls-refs").header.Get(HeaderFreshness) != "fresh" {
		t.Fatalf("the ls-refs of a new commit: %+v", answers)
	}
	noFreshness(t, only(t, answers, "POST /org/app.git/git-upload-pack fetch"))

	// A dead remote: the up-to-date clone's fetch is one ls-refs, and the
	// caller learns of the failure from its headers alone.
	last := w.lastFetchedOf("org/app")
	w.remote.setDown(true)
	n = w.answerCount()
	if out, err := tryGit(clone, nil, "fetch", "origin"); err != nil {
		t.Fatalf("the fetch from a warm cache failed: %v\n%s", err, out)
	}
	answers = w.answersSince(n)
	a = only(t, answers, "POST /org/app.git/git-upload-pack ls-refs")
	reason, err := urlUnescape(a.header.Get(HeaderStaleReason))
	t.Logf("%s: %s", HeaderStaleReason, a.header.Get(HeaderStaleReason))
	if a.header.Get(HeaderFreshness) != "stale" || a.header.Get(HeaderLastFetched) != last ||
		err != nil || !strings.Contains(reason, "503") {
		t.Fatalf("an ls-refs against a dead remote carries %v (reason %q, %v)", a.header, reason, err)
	}
	if !regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$`).MatchString(last) {
		t.Fatalf("%s is not RFC 3339, UTC, to the second: %q", HeaderLastFetched, last)
	}
	for _, x := range answers {
		if strings.HasSuffix(x.what, " fetch") {
			t.Fatalf("the fetch of an up-to-date clone sent a fetch command: %+v", answers)
		}
	}
}

// TestAFetchThatAsksCarriesTheFreshness: a fetch command whose want the
// cache does not hold asks the remote, so its answer carries the headers,
// before its first body byte.
func TestAFetchThatAsksCarriesTheFreshness(t *testing.T) {
	w := newWorld(t)
	_, work := w.remote.repo("org/app")
	commitFile(t, work, "a.txt", []byte("a\n"))
	url := w.route("org/app")
	run(t, "", "ls-remote", url)
	commitFile(t, work, "b.txt", []byte("b\n"))
	head := run(t, work, "rev-parse", "HEAD")
	req, err := http.NewRequest("POST", w.srv.URL+"/org/app.git/git-upload-pack",
		strings.NewReader(string(v2("fetch", []string{"agent=t"}, "want "+head, "done"))))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set(HeaderRepo, w.remote.url("org/app"))
	req.Header.Set("Git-Protocol", "version=2")
	req.Header.Set("Content-Type", "application/x-git-upload-pack-request")
	res, err := callerClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != 200 || res.Header.Get(HeaderFreshness) != "fresh" ||
		res.Header.Get(HeaderLastFetched) != w.lastFetchedOf("org/app") {
		t.Fatalf("a fetch that asked gave %d %v", res.StatusCode, res.Header)
	}
}

// TestAStaleReasonIsOneLegalHeaderValue: a reason is a remote's text. CR, LF,
// NUL, an escape and bytes past ASCII give one header value of visible
// ASCII and spaces, which decodes to the text with no control character,
// cut to the bound at its end.
func TestAStaleReasonIsOneLegalHeaderValue(t *testing.T) {
	legal := regexp.MustCompile(`^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$`)
	reasons := []string{
		"fatal: x\r\nJr2-Freshness: fresh\r\n\r\nbody",
		"fatal: \x00\x1b[31mred\x1b[0m caf\xc3\xa9 \xe2\x80\xa8 \xff 100%",
		strings.Repeat("é", 400) + "the cause\r\n",
		strings.Repeat("x\n", 2000) + "the end",
	}
	for _, reason := range reasons {
		rec := httptest.NewRecorder()
		freshness{asked: true, stale: true, reason: reason}.setHeaders(rec.Header())
		values := rec.Header().Values(HeaderStaleReason)
		if len(values) != 1 || !legal.MatchString(values[0]) {
			t.Fatalf("the reason %q gave %q", reason, values)
		}
		text, err := urlUnescape(values[0])
		if err != nil || len(text) > maxStaleReason || strings.ContainsAny(text, "\r\n\x00\x1b") {
			t.Fatalf("the reason %q decodes to %q (%d bytes), %v", reason, text, len(text), err)
		}
		if len(reason) > 2*maxStaleReason && !strings.HasPrefix(text, "...") {
			t.Fatalf("a long reason was not cut at its start: %q", text)
		}
		if _, ok := rec.Header()[HeaderLastFetched]; ok {
			t.Fatalf("an ask with no last fetch carries %s", HeaderLastFetched)
		}
	}
	text, _ := urlUnescape(encodeReason(reasons[2]))
	if !strings.HasSuffix(text, "the cause") || !strings.Contains(text, "é") || !strings.HasPrefix(text, "...é") {
		t.Fatalf("the cut of a non-ASCII reason is %q", text)
	}
	text, _ = urlUnescape(encodeReason(reasons[1]))
	if !strings.Contains(text, "café") || !strings.Contains(text, "100%") {
		t.Fatalf("the reason decodes to %q", text)
	}
	rec := httptest.NewRecorder()
	freshness{}.setHeaders(rec.Header())
	if len(rec.Header()) != 0 {
		t.Fatalf("an answer that did not ask carries %v", rec.Header())
	}
}

func urlUnescape(v string) (string, error) { return url.PathUnescape(v) }
