/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The LFS index of a Repo is how the cache knows which LFS objects it may
// serve (ADR-0053): each pair of oid and size that a pointer in a commit of
// the Repo's bare repository names. The cache builds it from its own fetched
// history, never from what a caller says. A fetch adds to it and nothing
// removes from it, as nothing removes an object (ADR-0004), so a pointer of a
// commit that a force push left stays in it.

// maxPointerSize is git-lfs's own cutoff: a larger blob is never a pointer.
const maxPointerSize = 1024

var oidPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// hexID is a git object id (sha1 or sha256).
var hexID = regexp.MustCompile(`^([0-9a-f]{40}|[0-9a-f]{64})$`)

// indexLFS reads the commits that the last index did not, finds each
// pointer-shaped blob in their trees, and adds its oid and size to the
// index. The caller holds the Repo's lock.
func (s *Server) indexLFS(ctx context.Context, key string) error {
	dir := s.repoDir(key)
	out, err := s.git(ctx, dir, nil, "for-each-ref", "--format=%(objectname)", "refs/heads", "refs/tags")
	if err != nil {
		return err
	}
	tips := uniqueIDs(strings.Fields(out))
	old := readIDs(s.indexFile(key, ".tips"))
	if len(tips) == 0 || isSubset(tips, old) {
		return nil
	}
	known := s.loadIndex(key)
	f, err := os.OpenFile(s.indexFile(key, ".lfs"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	w := bufio.NewWriter(f)
	added := 0
	err = s.eachPointer(ctx, dir, tips, old, func(oid string, size int64) {
		if known.holds(oid, size) {
			return
		}
		known.add(oid, size)
		_, _ = fmt.Fprintf(w, "%s %d\n", oid, size)
		added++
	})
	if ferr := w.Flush(); err == nil {
		err = ferr
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	s.dropIndex(key)
	tmp := s.indexFile(key, ".tips.tmp")
	if err := os.WriteFile(tmp, []byte(strings.Join(tips, "\n")+"\n"), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.indexFile(key, ".tips"))
}

// eachPointer streams the objects that the tips reach and the old tips do
// not, through `git cat-file --batch-check`, and reads each blob of at most
// maxPointerSize bytes with `git cat-file --batch`. Each that parses as a
// pointer goes to found. Nothing holds the list of objects in memory.
func (s *Server) eachPointer(ctx context.Context, dir string, tips, old []string, found func(string, int64)) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	// `^<id>` excludes what an old tip reaches; every git reads it on stdin.
	var in strings.Builder
	for _, id := range tips {
		in.WriteString(id + "\n")
	}
	for _, id := range old {
		in.WriteString("^" + id + "\n")
	}
	revList := s.command(ctx, dir, nil, "rev-list", "--objects", "--no-object-names", "--stdin")
	revList.Stdin = strings.NewReader(in.String())
	check := s.command(ctx, dir, nil, "cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)")
	batch := s.command(ctx, dir, nil, "cat-file", "--batch")
	// Each child has its own buffer: exec writes each from a goroutine of
	// its own.
	errs := [3]limitedBuffer{{limit: errorTextLimit}, {limit: errorTextLimit}, {limit: errorTextLimit}}
	revList.Stderr, check.Stderr, batch.Stderr = &errs[0], &errs[1], &errs[2]

	pr, pw, err := os.Pipe()
	if err != nil {
		return err
	}
	revList.Stdout, check.Stdin = pw, pr
	checkOut, err := check.StdoutPipe()
	if err != nil {
		return err
	}
	batchIn, err := batch.StdinPipe()
	if err != nil {
		return err
	}
	batchOut, err := batch.StdoutPipe()
	if err != nil {
		return err
	}
	for _, c := range []*exec.Cmd{revList, check, batch} {
		if err := c.Start(); err != nil {
			_ = pr.Close()
			_ = pw.Close()
			return err
		}
	}
	// The children hold the pipe's ends now; the cache holds none, so an
	// end of one child is seen by the other.
	_ = pr.Close()
	_ = pw.Close()
	// The filter: each small blob's id goes to the batch.
	filtered := make(chan error, 1)
	go func() {
		defer func() { _ = batchIn.Close() }()
		bw := bufio.NewWriter(batchIn)
		sc := bufio.NewScanner(checkOut)
		for sc.Scan() {
			f := strings.Fields(sc.Text())
			if len(f) != 3 || f[1] != "blob" {
				continue
			}
			n, err := strconv.ParseInt(f[2], 10, 64)
			if err != nil || n <= 0 || n > maxPointerSize {
				continue
			}
			if _, err := bw.WriteString(f[0] + "\n"); err != nil {
				filtered <- err
				return
			}
		}
		if err := sc.Err(); err != nil {
			filtered <- err
			return
		}
		filtered <- bw.Flush()
	}()
	// The parse: each blob that the batch gives.
	parseErr := func() error {
		br := bufio.NewReader(batchOut)
		for {
			header, err := br.ReadString('\n')
			if errors.Is(err, io.EOF) {
				return nil
			}
			if err != nil {
				return err
			}
			f := strings.Fields(header)
			if len(f) != 3 {
				return fmt.Errorf("git cat-file gave %q", header)
			}
			n, err := strconv.ParseInt(f[2], 10, 64)
			if err != nil || n < 0 || n > maxPointerSize {
				return fmt.Errorf("git cat-file gave %q", header)
			}
			body := make([]byte, n+1)
			if _, err := io.ReadFull(br, body); err != nil {
				return err
			}
			if oid, size, ok := parsePointer(body[:n]); ok {
				found(oid, size)
			}
		}
	}()
	if parseErr != nil {
		cancel()
	}
	ferr := <-filtered
	werrs := []error{parseErr, ferr, batch.Wait(), check.Wait(), revList.Wait()}
	for _, e := range werrs {
		if e != nil {
			return fmt.Errorf("%v: %s", e, cut(errs[0].String()+" "+errs[1].String()+" "+errs[2].String()))
		}
	}
	return nil
}

// parsePointer reads a Git LFS pointer (spec v1): a `version` line first,
// then the keys, each `key value`, with one `oid sha256:<64 hex>` and one
// `size <n>`. Anything else is not a pointer.
func parsePointer(b []byte) (string, int64, bool) {
	text := string(b)
	if !strings.HasPrefix(text, "version https://git-lfs.github.com/spec/v1\n") &&
		!strings.HasPrefix(text, "version https://hawser.github.com/spec/v1\n") {
		return "", 0, false
	}
	if !strings.HasSuffix(text, "\n") {
		return "", 0, false
	}
	var oid string
	size := int64(-1)
	for _, line := range strings.Split(strings.TrimSuffix(text, "\n"), "\n")[1:] {
		k, v, ok := strings.Cut(line, " ")
		if !ok {
			return "", 0, false
		}
		switch k {
		case "oid":
			h, ok := strings.CutPrefix(v, "sha256:")
			if !ok || !oidPattern.MatchString(h) || oid != "" {
				return "", 0, false
			}
			oid = h
		case "size":
			n, err := strconv.ParseInt(v, 10, 64)
			if err != nil || n < 0 || size >= 0 {
				return "", 0, false
			}
			size = n
		}
	}
	return oid, size, oid != "" && size >= 0
}

// lfsIndex is the index of one Repo in memory: oid to the sizes that its
// pointers name. One oid has one size in a correct history; a pointer that
// states another size is kept too, and the download's check decides.
type lfsIndex struct {
	mu    sync.Mutex
	pairs map[string][]int64
	stamp time.Time
	size  int64
}

func (x *lfsIndex) holds(oid string, size int64) bool {
	x.mu.Lock()
	defer x.mu.Unlock()
	return slices.Contains(x.pairs[oid], size)
}

func (x *lfsIndex) add(oid string, size int64) {
	x.mu.Lock()
	defer x.mu.Unlock()
	x.pairs[oid] = append(x.pairs[oid], size)
}

// loadIndex gives the Repo's index, read again from its file when the file
// changed, since a `probe` in another process does not write it but a
// restart may find a newer one.
func (s *Server) loadIndex(key string) *lfsIndex {
	path := s.indexFile(key, ".lfs")
	info, statErr := os.Stat(path)
	s.indexMu.Lock()
	x := s.indexes[key]
	s.indexMu.Unlock()
	if x != nil && statErr == nil && x.stamp.Equal(info.ModTime()) && x.size == info.Size() {
		return x
	}
	if x != nil && statErr != nil {
		return x
	}
	x = &lfsIndex{pairs: map[string][]int64{}}
	if statErr == nil {
		x.stamp, x.size = info.ModTime(), info.Size()
		if f, err := os.Open(path); err == nil {
			sc := bufio.NewScanner(f)
			for sc.Scan() {
				oid, n, ok := strings.Cut(sc.Text(), " ")
				size, err := strconv.ParseInt(n, 10, 64)
				if ok && err == nil && oidPattern.MatchString(oid) && !slices.Contains(x.pairs[oid], size) {
					x.pairs[oid] = append(x.pairs[oid], size)
				}
			}
			_ = f.Close()
		}
	}
	s.indexMu.Lock()
	s.indexes[key] = x
	s.indexMu.Unlock()
	return x
}

// dropIndex makes the next loadIndex read the file again.
func (s *Server) dropIndex(key string) {
	s.indexMu.Lock()
	delete(s.indexes, key)
	s.indexMu.Unlock()
}

// readIDs reads a file of object ids, one on each line. A line that is not an
// id is skipped.
func readIDs(path string) []string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	return uniqueIDs(strings.Fields(string(raw)))
}

func uniqueIDs(ids []string) []string {
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if hexID.MatchString(id) {
			out = append(out, id)
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// isSubset reports that each of a (sorted) is in b (sorted).
func isSubset(a, b []string) bool {
	for _, id := range a {
		if _, ok := slices.BinarySearch(b, id); !ok {
			return false
		}
	}
	return true
}
