/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"fmt"
	"sync"
	"time"
)

// The ask (ADR-0053): when a Custodian asks for a Repo's refs, the cache
// fetches the Repo from its remote first, then answers from its bare
// repository. However many asks arrive while a fetch runs, they share the
// NEXT fetch, which starts after the running one ends: so the remote is
// fetched once for them, and a fetch that started before an ask never
// answers it.

// round is one fetch of a Repo from its remote, and the asks that wait on it.
type round struct {
	done chan struct{}
	err  error
}

// asker holds, for each Repo, the round that runs and the round that waits.
type asker struct {
	mu      sync.Mutex
	running map[string]*round
	next    map[string]*round
}

// ask makes the Repo's next fetch happen and waits for it at most budget.
// The freshness is fresh when the fetch landed in time. When it failed or
// did not end in time and the cache holds the Repo, the freshness is stale,
// with the cause and the line that ADR-0053 puts on the fetch's progress
// channel, and err is nil: freshness degrades. When the cache does not hold
// the Repo, err says why: absence does not degrade.
func (s *Server) ask(r Repo, budget time.Duration) (freshness, error) {
	s.asks.mu.Lock()
	rd := s.asks.next[r.Key]
	if rd == nil {
		rd = &round{done: make(chan struct{})}
		if s.asks.running[r.Key] == nil {
			s.startRound(r, rd)
		} else {
			s.asks.next[r.Key] = rd
		}
	}
	s.asks.mu.Unlock()

	timer := time.NewTimer(budget)
	defer timer.Stop()
	var cause string
	select {
	case <-rd.done:
		if rd.err == nil {
			return freshness{asked: true, last: s.lastFetched(r.Key)}, nil
		}
		cause = rd.err.Error()
	case <-timer.C:
		cause = fmt.Sprintf("the fetch did not end within the cache's budget of %s", budget)
	case <-s.ctx.Done():
		cause = "the cache is stopping"
	}
	f := freshness{asked: true, stale: true, reason: cause, last: s.lastFetched(r.Key)}
	if !s.present(r.Key) {
		return f, fmt.Errorf("%w %s: %s", errNotHeld, r.Identity, cause)
	}
	asOf := "an unknown time"
	if f.last != nil {
		asOf = f.last.UTC().Format(time.RFC3339)
	}
	f.line = fmt.Sprintf("warning: jr2: remote fetch failed (%s); serving the cache as of %s", cause, asOf)
	return f, nil
}

// lastFetched is the time of the Repo's last remote fetch that landed, or
// nil.
func (s *Server) lastFetched(key string) *time.Time {
	if st, ok := s.readState(key); ok {
		return st.LastFetched
	}
	return nil
}

// startRound runs rd now. The caller holds s.asks.mu. The round does not end
// with the request that started it: other asks wait on it, and a cancelled
// fetch would leave them nothing.
func (s *Server) startRound(r Repo, rd *round) {
	s.asks.running[r.Key] = rd
	delete(s.asks.next, r.Key)
	s.wg.Go(func() {
		rd.err = s.safely(func() error { return s.fetchRound(r) })
		close(rd.done)
		s.asks.mu.Lock()
		delete(s.asks.running, r.Key)
		if nx := s.asks.next[r.Key]; nx != nil {
			s.startRound(r, nx)
		}
		s.asks.mu.Unlock()
	})
}

// safely runs f and turns a panic into an error, so that a round or an LFS
// ask that fails in an unforeseen way ends its waiters and leaves the cache
// serving.
func (s *Server) safely(f func() error) (err error) {
	defer func() {
		if v := recover(); v != nil {
			s.log(keyAction, "panic", "where", "fetch", "error", fmt.Sprint(v))
			err = fmt.Errorf("the cache failed: %v", v)
		}
	}()
	return f()
}
