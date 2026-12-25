package proxy

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// TestTheOperatorsFilesLoad: each `proxy.json` and `repos.json` that the operator writes into a
// pair's ConfigMap (packages/operator/testdata/pair-config.composed.json, which a test of the operator
// compares to its composition) loads with this package's own reader, which refuses an unknown
// field (ADR-0059, ADR-0084). So the operator's ProxyFile and this Config cannot drift apart
// unseen.
func TestTheOperatorsFilesLoad(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "operator", "testdata", "pair-config.composed.json"))
	if err != nil {
		t.Fatal(err)
	}
	var pairs map[string]map[string]json.RawMessage
	if err := json.Unmarshal(data, &pairs); err != nil {
		t.Fatal(err)
	}
	if len(pairs) == 0 {
		t.Fatal("the file holds no pair")
	}
	for id, files := range pairs {
		dir := t.TempDir()
		for _, name := range []string{"proxy.json", ReposFile} {
			if len(files[name]) == 0 {
				t.Fatalf("%s: the operator wrote no %s", id, name)
			}
			if err := os.WriteFile(filepath.Join(dir, name), files[name], 0o600); err != nil {
				t.Fatal(err)
			}
		}
		r, err := Load(filepath.Join(dir, "proxy.json"))
		if err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		if r.cache.host == "" || !r.sandbox || r.HealthAddr() != "127.0.0.1:9081" {
			t.Fatalf("%s: the cache %+v, the role, or the health listener", id, r.cache)
		}
		if r.capability == "" {
			t.Fatalf("%s: a pair with a cache has no capability (ADR-0051)", id)
		}
	}
}
