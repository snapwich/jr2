/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"k8s.io/apimachinery/pkg/api/resource"
)

var update = flag.Bool("update", false, "write the golden files of this package again")

// goldenShape is the one fixed Shape of operator/testdata/repo-cache.objects.json: an Instance
// `demo` in the namespace `jr2-demo`, the published image of the cache, a volume of 20Gi on the
// cluster's default class, the cache's config in the ConfigMap `jr2-repo-cache`, one clone Secret
// for an https token (`jr2-git-<hash of match>`, packages/orchestrator/src/config.ts) and one for an
// ssh key (`jr2-git-ssh`, the scaffold's), the ranges of a kind cluster in both families, the
// default callers (each pod with `jr2.dev/role: custodian`) and the default remote ports (22, 80,
// 443). A test of `packages/cli` compares what `jr2 up` applies for this Shape to the same file, so
// the two writers cannot drift apart unseen.
func goldenShape() Shape {
	return Shape{
		Namespace:         "jr2-demo",
		Image:             "ghcr.io/snapwich/jr2-repo-cache:0.10.0@sha256:9999999999999999999999999999999999999999999999999999999999999999",
		Labels:            map[string]string{"app.kubernetes.io/part-of": "jr2", "jr2.dev/instance": "demo"},
		Storage:           resource.MustParse("20Gi"),
		ConfigMap:         "jr2-repo-cache",
		CredentialSecrets: []string{"jr2-git-0123abcd", "jr2-git-ssh"},
		ClusterCIDRs:      []string{"10.244.0.0/16", "10.96.0.0/16", "fd00:10:244::/56", "fd00:10:96::/112"},
	}
}

// TestTheObjectsAreTheGoldenFile: Objects(goldenShape()) is operator/testdata/repo-cache.objects.json,
// a JSON list of the StatefulSet, the Service and the NetworkPolicy, in that order (ADR-0051,
// ADR-0084). The file holds no `status`, no null and no empty object (a null `creationTimestamp`):
// they are what Go's types write, and no field that `jr2 up` applies. `go test ./internal/instancecache -run TestTheObjectsAreTheGoldenFile -args -update`
// writes the file again.
func TestTheObjectsAreTheGoldenFile(t *testing.T) {
	sts, svc, np := Objects(goldenShape())
	list := make([]any, 0, 3)
	for _, o := range []any{sts, svc, np} {
		b, err := json.Marshal(o)
		if err != nil {
			t.Fatal(err)
		}
		var v map[string]any
		if err := json.Unmarshal(b, &v); err != nil {
			t.Fatal(err)
		}
		delete(v, "status")
		list = append(list, pruneEmpty(v))
	}
	got, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	path := filepath.Join("..", "..", "testdata", "repo-cache.objects.json")
	if *update {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (write it with -args -update)", err)
	}
	if !sameJSON(t, got, want) {
		t.Fatalf("Objects(goldenShape()) differs from %s; if the change is meant, write it with -args -update and "+
			"change what jr2 up applies to match:\n%s", path, got)
	}
}

// pruneEmpty removes each null and each object that is empty after its own prune.
func pruneEmpty(v any) any {
	switch t := v.(type) {
	case map[string]any:
		for k, e := range t {
			e = pruneEmpty(e)
			if m, ok := e.(map[string]any); e == nil || (ok && len(m) == 0) {
				delete(t, k)
				continue
			}
			t[k] = e
		}
		return t
	case []any:
		for i, e := range t {
			t[i] = pruneEmpty(e)
		}
		return t
	}
	return v
}

// sameJSON compares two JSON texts by value, so that the file may be formatted by prettier.
func sameJSON(t *testing.T, a, b []byte) bool {
	t.Helper()
	var x, y any
	if err := json.Unmarshal(a, &x); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &y); err != nil {
		t.Fatalf("the golden file is not JSON: %v", err)
	}
	return reflect.DeepEqual(x, y)
}
