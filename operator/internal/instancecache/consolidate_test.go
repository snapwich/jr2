/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestTheConsolidationWritesOnePackWithABitmapAndDeletesNoObject: past its
// count of loose objects, a fetch round folds the Repo's packs into one pack
// with a reachability bitmap, and a commit that a force push left, which no
// ref holds, is still readable after it (ADR-0004).
func TestTheConsolidationWritesOnePackWithABitmapAndDeletesNoObject(t *testing.T) {
	w := newWorld(t)
	work := w.remote.repo("org/app")
	commitFile(t, work, "a.txt", []byte("a\n"))
	first := run(t, work, "rev-parse", "HEAD")
	url := w.route("org/app")
	run(t, "", "ls-remote", url)
	dir := w.cache.repoDir(w.repoOf("org/app").Key)

	// A commit of more objects than git's unpack limit, so the cache keeps
	// it as a pack; then a force push leaves it.
	for i := range 150 {
		write(t, filepath.Join(work, "many", fmt.Sprint(i)), fmt.Appendf(nil, "file %d\n", i))
	}
	commitFile(t, work, "b.txt", []byte("b\n"))
	left := run(t, work, "rev-parse", "HEAD")
	run(t, "", "ls-remote", url)
	run(t, work, "push", "-q", "-f", "origin", first+":refs/heads/main")

	// Loose objects that no ref holds, past the count.
	cmd := exec.Command("git", "hash-object", "-w", "--stdin-paths")
	cmd.Dir = dir
	paths := make([]string, 0, consolidateLoose)
	files := t.TempDir()
	for i := range consolidateLoose {
		p := filepath.Join(files, fmt.Sprint(i))
		write(t, p, fmt.Appendf(nil, "an object that no ref holds %d\n", i))
		paths = append(paths, p)
	}
	cmd.Stdin = strings.NewReader(strings.Join(paths, "\n") + "\n")
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	loose := strings.Fields(string(out))
	if n, packs := objectCounts(dir); n < consolidateLoose || packs < 1 {
		t.Fatalf("%d loose objects and %d packs before the round, want the count and a pack", n, packs)
	}

	// The round fetches the force push, then consolidates.
	run(t, "", "ls-remote", url)
	if got := run(t, dir, "rev-parse", "refs/heads/main"); got != first {
		t.Fatalf("the cache's main is %s after the force push, want %s", got, first)
	}
	if refs := run(t, dir, "for-each-ref", "--contains", left); refs != "" {
		t.Fatalf("a ref holds the commit that the force push left, so the test shows nothing: %s", refs)
	}

	packDir := filepath.Join(dir, "objects", "pack")
	packs, _ := filepath.Glob(filepath.Join(packDir, "*.pack"))
	bitmaps, _ := filepath.Glob(filepath.Join(packDir, "*.bitmap"))
	if len(packs) != 1 || len(bitmaps) != 1 ||
		strings.TrimSuffix(packs[0], ".pack") != strings.TrimSuffix(bitmaps[0], ".bitmap") {
		t.Fatalf("after the consolidation the packs are %v and the bitmaps %v, want one pack with its bitmap",
			packs, bitmaps)
	}
	if got := run(t, dir, "show", left+":many/149"); got != "file 149" {
		t.Fatalf("a file of the commit that the force push left reads %q", got)
	}
	run(t, dir, "cat-file", "-e", left)
	for _, id := range []string{loose[0], loose[len(loose)-1]} {
		if got := run(t, dir, "cat-file", "-p", id); !strings.HasPrefix(got, "an object that no ref holds") {
			t.Fatalf("the object %s that no ref holds reads %q", id, got)
		}
	}
	// A clone from the consolidated cache, which reads the bitmap, works.
	clone := filepath.Join(t.TempDir(), "c")
	run(t, "", "clone", "-q", url, clone)
	if got := run(t, clone, "rev-parse", "HEAD"); got != first {
		t.Fatalf("the clone's HEAD is %s, want %s", got, first)
	}
}

// TestAFetchKeepsItsObjectsInAPack: each fetch of the cache keeps what it got
// as a pack, also a fetch of fewer objects than git's default unpack limit
// (100), so a commit that a force push left is in a pack, and one
// consolidation leaves no loose object. With git's default, such a fetch
// writes loose objects, and `repack -a -d -k` leaves the ones that no ref
// holds loose until a second round (git 2.43 and 2.47), so a cache past its
// count of loose objects consolidates again at the next fetch (ADR-0004).
func TestAFetchKeepsItsObjectsInAPack(t *testing.T) {
	w := newWorld(t)
	work := w.remote.repo("org/app")
	commitFile(t, work, "a.txt", []byte("a\n"))
	first := run(t, work, "rev-parse", "HEAD")
	url := w.route("org/app")
	run(t, "", "ls-remote", url)
	dir := w.cache.repoDir(w.repoOf("org/app").Key)

	for i := range 3 {
		commitFile(t, work, "b.txt", fmt.Appendf(nil, "b %d\n", i))
	}
	left := run(t, work, "rev-parse", "HEAD")
	run(t, "", "ls-remote", url)
	run(t, work, "push", "-q", "-f", "origin", first+":refs/heads/main")
	commitFile(t, work, "c.txt", []byte("c\n"))
	run(t, work, "push", "-q", "origin", "HEAD:refs/heads/main")
	run(t, "", "ls-remote", url)

	if loose, packs := objectCounts(dir); loose != 0 || packs < 2 {
		t.Fatalf("after three small fetches the cache holds %d loose objects and %d packs, want none loose", loose, packs)
	}
	for _, args := range consolidation {
		run(t, dir, args...)
	}
	if loose, packs := objectCounts(dir); loose != 0 || packs != 1 {
		t.Fatalf("after one consolidation the cache holds %d loose objects and %d packs, want 0 and 1", loose, packs)
	}
	if got := run(t, dir, "show", left+":b.txt"); got != "b 2" {
		t.Fatalf("a file of the commit that the force push left reads %q", got)
	}
}
