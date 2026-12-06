/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"syscall"
	"time"
)

// The bounds of what the cache downloads for one Repo. A remote, as a
// per-run url to a server of the Agent's choice (ADR-0051), can send a pack
// of any size, and a committed pointer's size, which who can push writes,
// sets what git-lfs downloads before the cache checks the object. Every Repo
// shares the cache's one volume, so one Repo past its bound would stop the
// fetches of all.

// sizeCheckEvery is how often a remote operation's watch reads the Repo's
// size and the volume's free space.
const sizeCheckEvery = 500 * time.Millisecond

// errOverBound is a Repo or a volume past the cache's bound.
var errOverBound = errors.New("the cache's bound")

// overBound is nil while the Repo's folder is within MaxRepoBytes and the
// volume keeps MinFreeBytes free; a bound of 0 or less is none.
func (s *Server) overBound(dir string) error {
	l := s.opts.Limits
	if l.MaxRepoBytes > 0 {
		if n := dirBytes(dir); n > l.MaxRepoBytes {
			return fmt.Errorf("%w: the Repo holds %d bytes, past the bound of %d for one Repo; "+
				"the cache fetches it no more until gc removes it", errOverBound, n, l.MaxRepoBytes)
		}
	}
	if l.MinFreeBytes > 0 {
		if free, ok := freeBytes(s.opts.CacheDir); ok && free < l.MinFreeBytes {
			return fmt.Errorf("%w: the cache's volume has %d bytes free, below its reserve of %d",
				errOverBound, free, l.MinFreeBytes)
		}
	}
	return nil
}

// bounded watches the Repo's folder while a remote operation runs, and ends
// ctx when the folder or the volume passes its bound, so git stops. check
// stops the watch and gives the bound's reason, once more read at the end,
// or nil.
func (s *Server) bounded(ctx context.Context, dir string) (context.Context, func() error) {
	ctx, cancel := context.WithCancelCause(ctx)
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(sizeCheckEvery)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-t.C:
				if err := s.overBound(dir); err != nil {
					cancel(err)
					return
				}
			}
		}
	}()
	return ctx, func() error {
		close(done)
		if err := context.Cause(ctx); errors.Is(err, errOverBound) {
			return err
		}
		return s.overBound(dir)
	}
}

// dirBytes is the size of the regular files under dir.
func dirBytes(dir string) int64 {
	var n int64
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.Type().IsRegular() {
			if info, err := d.Info(); err == nil {
				n += info.Size()
			}
		}
		return nil
	})
	return n
}

// freeBytes is the space of the volume of path that the cache's user may
// write.
func freeBytes(path string) (int64, bool) {
	var st syscall.Statfs_t
	if syscall.Statfs(path, &st) != nil {
		return 0, false
	}
	return int64(st.Bavail) * int64(st.Bsize), true
}
