package workspace

import (
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// reservedEnvTable is testdata/reserved-env.json: the one table of jr2's own env names (ADR-0059,
// ADR-0084), which packages/orchestrator and packages/harness check their lists against too.
type reservedEnvTable struct {
	Names []struct {
		Name string `json:"name"`
		Role string `json:"role"`
	} `json:"names"`
	KitHeld []string `json:"kitHeld"`
}

func readReservedEnvTable(t *testing.T) reservedEnvTable {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "reserved-env.json"))
	if err != nil {
		t.Fatal(err)
	}
	var tab reservedEnvTable
	if err := json.Unmarshal(raw, &tab); err != nil {
		t.Fatal(err)
	}
	return tab
}

// names gives the table's names whose role is one of roles, sorted.
func (tab reservedEnvTable) names(roles ...string) []string {
	var out []string
	for _, n := range tab.Names {
		if slices.Contains(roles, n.Role) {
			out = append(out, n.Name)
		}
	}
	slices.Sort(out)
	return out
}

func sortedKeys(m map[string]bool) []string {
	return slices.Sorted(maps.Keys(m))
}

// The env that a Workspace or a Command states refuses the trust, proxy, loader and container
// names, and a Held secret's name refuses each name of the table: the lists are the table's.
func TestTheReservedNamesAreTheTable(t *testing.T) {
	tab := readReservedEnvTable(t)
	if got, want := sortedKeys(reservedEnv), tab.names("trust", "proxy", "loader", "container"); !slices.Equal(got, want) {
		t.Errorf("reservedEnv is %v, the table's is %v", got, want)
	}
	if got, want := sortedKeys(reservedHeld), tab.names("trust", "proxy", "loader", "container", "domain"); !slices.Equal(got, want) {
		t.Errorf("reservedHeld is %v, the table's is %v", got, want)
	}
	if got, want := sortedKeys(kitHeld), slices.Sorted(slices.Values(tab.KitHeld)); !slices.Equal(got, want) {
		t.Errorf("kitHeld is %v, the table's is %v", got, want)
	}
	for _, v := range trustEnv() {
		if !reservedEnv[v.Name] {
			t.Errorf("trustEnv sets %s, which is not reserved", v.Name)
		}
	}
}

// A Held secret's name is refused at converge when it is a name of the table or starts with
// `JR2_`, except a name of a Held secret that jr2 itself makes (ADR-0059).
func TestAHeldSecretTakesNoNameOfJr2(t *testing.T) {
	tab := readReservedEnvTable(t)
	held := func(name string) error {
		_, err := ParseConverged(edit(t, func(m map[string]any) {
			p := coder(m)["proxy"].(map[string]any)
			p["held"] = append(p["held"].([]any), map[string]any{"name": name, "secret": "s", "key": "k"})
		}), "0123456789ab")
		return err
	}
	refused := append(tab.names("trust", "proxy", "loader", "container", "domain"), "JR2_GUEST_VALUE", "JR2_SANDBOX_TOKEN")
	for _, name := range refused {
		if err := held(name); err == nil || !strings.Contains(err.Error(), "jr2's own") || !strings.Contains(err.Error(), name) {
			t.Errorf("a Held secret named %s: %v", name, err)
		}
	}
	for _, name := range tab.KitHeld {
		// The example's Workspace can already hold it: a second one is held two times, not jr2's.
		if err := held(name); err != nil && strings.Contains(err.Error(), "jr2's own") {
			t.Errorf("the kit's Held secret %s is refused: %v", name, err)
		}
	}
}

// A proxy variable is refused in any ASCII case, in a Workspace's env, a Command's env and a Held
// secret's name: programs read these names in more than one case (ADR-0059, ADR-0084).
func TestAProxyVariableIsRefusedInAnyCase(t *testing.T) {
	tab := readReservedEnvTable(t)
	cases := func(name string) map[string]func(m map[string]any) {
		return map[string]func(m map[string]any){
			"a Workspace's env": func(m map[string]any) {
				coder(m)["env"] = []any{map[string]any{"name": name, "value": "x"}}
			},
			"a Command's env": func(m map[string]any) {
				coder(m)["commands"].(map[string]any)["deploy"].(map[string]any)["env"] =
					[]any{map[string]any{"name": name, "value": "x"}}
			},
			"a Held secret's name": func(m map[string]any) {
				p := coder(m)["proxy"].(map[string]any)
				p["held"] = append(p["held"].([]any), map[string]any{"name": name, "secret": "s", "key": "k"})
			},
		}
	}
	for _, name := range tab.names("proxy") {
		mixed := name[:1] + strings.ToLower(name[1:])
		for _, form := range []string{name, strings.ToLower(name), mixed} {
			for where, f := range cases(form) {
				_, err := ParseConverged(edit(t, f), "0123456789ab")
				if err == nil || !strings.Contains(err.Error(), "jr2's own") || !strings.Contains(err.Error(), form) {
					t.Errorf("%s in %s: %v", form, where, err)
				}
			}
		}
	}
	// The fold is of the proxy names alone, and of ASCII alone: `ſ` (U+017F) is not `S`.
	for _, name := range []string{"path", "Ssl_Cert_File", "HTTPS_PROXY_2", "MY_HTTPS_PROXY", "HTTPſ_PROXY"} {
		if isReservedEnv(name) || isReservedHeld(name) {
			t.Errorf("%s is reserved", name)
		}
	}
	for where, f := range cases("Ssl_Cert_File") {
		if where == "a Held secret's name" {
			continue
		}
		if _, err := ParseConverged(edit(t, f), "0123456789ab"); err != nil {
			t.Errorf("Ssl_Cert_File in %s: %v", where, err)
		}
	}
}
