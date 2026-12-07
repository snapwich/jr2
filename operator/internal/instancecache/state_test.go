/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"strings"
	"sync"
	"testing"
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
