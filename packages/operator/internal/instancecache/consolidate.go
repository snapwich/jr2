/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/snapwich/jr2/packages/operator/internal/logline"
)

// The counts past which a Repo's bare repository is consolidated (ADR-0004).
// A cache that is only fetched gains one pack for each fetch, and each object
// lookup opens each pack. Git's own gc.auto counts are 6700 loose objects and
// 50 packs.
const (
	consolidateLoose = 500
	consolidatePacks = 50
)

// consolidation folds a Repo's packs into one and deletes no object
// (ADR-0004). `-k` is the invariant written as a flag: each unreachable
// object goes into the new pack, so a blob of a commit that a force push left
// stays for a clone that asks for it later. The rule for anyone who edits
// this list: no `--prune`, no `gc`, and the pins stay. A fetch that the cache
// serves during the repack sees no absent object: git keeps an open pack
// readable after its unlink and scans the pack list again on a miss. The
// pack gets a reachability bitmap, so upload-pack counts the objects of a
// clone from the bitmap and does not walk each commit; `-k` and the bitmap go
// together, and the unreachable objects stay.
var consolidation = [][]string{
	{"repack", "-a", "-d", "-k", "--write-bitmap-index", "-q"},
	{"commit-graph", "write", "--reachable"},
}

// consolidate runs the consolidation when its count is due. The caller holds
// the Repo's lock, so no fetch of the Repo runs beside it. A failure changes
// what the cache holds in no way; the next fetch tries again.
func (s *Server) consolidate(ctx context.Context, key string) {
	dir := s.repoDir(key)
	loose, packs := objectCounts(dir)
	if loose < consolidateLoose && packs < consolidatePacks {
		return
	}
	for _, args := range consolidation {
		if _, err := s.git(ctx, dir, nil, args...); err != nil {
			s.log(append([]any{keyAction, "consolidate", keyRepo, key, "step", args[0]}, logline.Parts("error", err.Error())...)...)
			return
		}
	}
}

// objectCounts is the count of loose objects and of packs of a bare
// repository. A folder that cannot be read counts as empty.
func objectCounts(dir string) (loose, packs int) {
	objects := filepath.Join(dir, "objects")
	fanout, _ := os.ReadDir(objects)
	for _, e := range fanout {
		if e.IsDir() && len(e.Name()) == 2 && strings.Trim(e.Name(), "0123456789abcdef") == "" {
			files, _ := os.ReadDir(filepath.Join(objects, e.Name()))
			loose += len(files)
		}
	}
	files, _ := os.ReadDir(filepath.Join(objects, "pack"))
	for _, e := range files {
		if strings.HasSuffix(e.Name(), ".pack") {
			packs++
		}
	}
	return loose, packs
}
