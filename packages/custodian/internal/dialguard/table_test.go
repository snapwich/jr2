package dialguard

import (
	"encoding/json"
	"net/netip"
	"os"
	"path/filepath"
	"testing"
)

// TestTheGuardIsTheSharedTable: packages/operator/testdata/dial-guard.cases.json is the one table of the guard's
// ranges. The Repo cache's own guard (packages/operator/internal/instancecache) reads the same table, because the
// operator's module cannot import this package, and so the two guards cannot drift apart unseen (ADR-0059, ADR-0051).
func TestTheGuardIsTheSharedTable(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "operator", "testdata", "dial-guard.cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Cluster []string `json:"cluster"`
		Cases   []struct {
			Addr    string `json:"addr"`
			Refused string `json:"refused"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}
	g := &Guard{}
	for _, c := range table.Cluster {
		g.Cluster = append(g.Cluster, netip.MustParsePrefix(c))
	}
	for _, c := range table.Cases {
		a := netip.MustParseAddr(c.Addr)
		want, ok := map[string][2]bool{"always": {true, true}, "unlessExact": {true, false}, "never": {false, false}}[c.Refused]
		if !ok {
			t.Fatalf("%s: %q is not always, unlessExact or never", c.Addr, c.Refused)
		}
		for i, exact := range []bool{false, true} {
			if got := g.Check(a, exact) != nil; got != want[i] {
				t.Errorf("%s (exact %v): refused %v, the table says %s", c.Addr, exact, got, c.Refused)
			}
		}
	}
	if len(table.Cases) == 0 {
		t.Fatal("the table has no case")
	}
}
