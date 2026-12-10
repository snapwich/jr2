/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestTwoProcessesUpdateOneStateWithNoLoss: `serve` and a `probe` or `gc`
// that `kubectl exec` starts are two processes on one volume, and each
// updates a Repo's state (LastServed, Bound). Two Servers on one CacheDir
// stand for them: each update of each one must stay, and the state file
// must always read.
func TestTwoProcessesUpdateOneStateWithNoLoss(t *testing.T) {
	dir, scratch := t.TempDir(), t.TempDir()
	var logged []string
	var mu sync.Mutex
	open := func() *Server {
		s, err := NewServer(Options{CacheDir: dir, ScratchDir: scratch, Logf: func(f string, a ...any) {
			mu.Lock()
			logged = append(logged, f)
			mu.Unlock()
		}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(s.Close)
		return s
	}
	a, b := open(), open()
	r, err := ParseRepo("https://git.example.com/org/app.git")
	if err != nil {
		t.Fatal(err)
	}
	const n = 200
	var wg sync.WaitGroup
	for _, c := range []struct {
		s    *Server
		mark string
	}{{a, "a"}, {b, "b"}} {
		wg.Go(func() {
			for range n {
				c.s.updateState(r, func(st *State) { st.LastError += c.mark })
			}
		})
	}
	wg.Wait()
	st, ok := a.readState(r.Key)
	if !ok {
		t.Fatal("the state file does not read")
	}
	if got := strings.Count(st.LastError, "a") + strings.Count(st.LastError, "b"); got != 2*n || len(logged) != 0 {
		t.Fatalf("%d of %d updates stayed; %d writes failed", got, 2*n, len(logged))
	}
}

// TestGCAndAServeOfTheRefsDoNotRace: `gc` judges each Repo by its state,
// then removes it. A Custodian's ls-refs that `serve` answers writes
// LastServed. Both hold the state's lock, so the two are in an order: a
// LastServed that `serve` wrote before the removal keeps the Repo (gc judges
// it again under the lock), and one that comes after the removal writes no
// state again for a Repo that is gone. The seam beforeEvict runs between
// gc's first judgment and its locks.
func TestGCAndAServeOfTheRefsDoNotRace(t *testing.T) {
	now := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	s, err := NewServer(Options{CacheDir: t.TempDir(), ScratchDir: t.TempDir(), Now: func() time.Time { return now },
		Logf: t.Logf})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	r, err := ParseRepo("https://git.example.com/org/app.git")
	if err != nil {
		t.Fatal(err)
	}
	old := now.Add(-30 * 24 * time.Hour)
	s.updateState(r, func(st *State) { st.LastAttempt, st.LastServed = &old, &old })
	t.Cleanup(func() { beforeEvict = nil })

	// A serve between gc's judgment and its locks: the Repo stays.
	beforeEvict = func(key string) {
		if key == r.Key {
			s.served(r)
		}
	}
	removed, err := s.GC(nil, 24*time.Hour)
	if err != nil || len(removed) != 0 {
		t.Fatalf("gc removed %v (%v) after a serve of its refs", removed, err)
	}
	if st, ok := s.readState(r.Key); !ok || st.LastServed == nil || !st.LastServed.Equal(now) {
		t.Fatalf("the state after the serve: %+v %v", st, ok)
	}

	// A serve after the removal: no state is written again.
	s.updateState(r, func(st *State) { st.LastServed = &old })
	beforeEvict = nil
	removed, err = s.GC(nil, 24*time.Hour)
	if err != nil || len(removed) != 1 {
		t.Fatalf("gc removed %v (%v)", removed, err)
	}
	s.served(r)
	if _, err := os.Stat(s.stateFile(r.Key)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a serve after the removal wrote the state again: %v", err)
	}
	if lines := s.Status(); len(lines) != 0 {
		t.Fatalf("status after the removal: %+v", lines)
	}
}
