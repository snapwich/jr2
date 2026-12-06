/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package repocache

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

// gitLFSPin is what a Dockerfile pins of git-lfs: the version and the sha256
// of each arch's release archive.
type gitLFSPin struct {
	version string
	sha     map[string]string
}

var (
	lfsVersionRE = regexp.MustCompile(`(?m)^ARG GIT_LFS_VERSION=(\S+)$`)
	lfsShaRE     = regexp.MustCompile(`(?m)^\s*(\w+)\) lfs_sha='([0-9a-f]{64})' ;;`)
)

func readGitLFSPin(t *testing.T, path string) gitLFSPin {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	versions := lfsVersionRE.FindAllSubmatch(raw, -1)
	if len(versions) != 1 {
		t.Fatalf("%s: want one ARG GIT_LFS_VERSION, got %d", path, len(versions))
	}
	pin := gitLFSPin{version: string(versions[0][1]), sha: map[string]string{}}
	for _, m := range lfsShaRE.FindAllSubmatch(raw, -1) {
		pin.sha[string(m[1])] = string(m[2])
	}
	if len(pin.sha) == 0 {
		t.Fatalf("%s: no lfs_sha lines", path)
	}
	return pin
}

// TestEachKitImagePinsOneGitLFS: the Repo cache fetches the objects that the
// git-lfs of each Sandbox reads, and the Effector pushes them (ADR-0053), so
// each Kit image that carries git-lfs carries the same official release,
// checked against the same sha256 for each arch.
func TestEachKitImagePinsOneGitLFS(t *testing.T) {
	root := filepath.Join("..", "..", "..")
	paths := []string{
		filepath.Join(root, "operator", "Dockerfile"),
		filepath.Join(root, "deploy", "repo-cache", "Dockerfile"),
		filepath.Join(root, "deploy", "effector", "Dockerfile"),
		filepath.Join(root, "deploy", "guest", "Dockerfile"),
	}
	first := readGitLFSPin(t, paths[0])
	for _, arch := range []string{"amd64", "arm64"} {
		if first.sha[arch] == "" {
			t.Fatalf("git-lfs sha256 for %s: %s has none", arch, paths[0])
		}
	}
	for _, path := range paths[1:] {
		pin := readGitLFSPin(t, path)
		if pin.version != first.version {
			t.Fatalf("git-lfs version: %s %s, %s %s", paths[0], first.version, path, pin.version)
		}
		for _, arch := range []string{"amd64", "arm64"} {
			if pin.sha[arch] != first.sha[arch] {
				t.Fatalf("git-lfs sha256 for %s: %s %q, %s %q", arch, paths[0], first.sha[arch], path, pin.sha[arch])
			}
		}
		if len(pin.sha) != len(first.sha) {
			t.Fatalf("%s and %s pin different arch sets: %v, %v", paths[0], path, first.sha, pin.sha)
		}
	}
}
