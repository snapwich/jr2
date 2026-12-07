package proxy

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// tokenSchemesTable is effector/testdata/token-schemes.json: the one table of the swap's token schemes, which
// packages/orchestrator also reads, so the swap of `proxy` and the check of `jr2 up` cannot drift apart unseen
// (ADR-0059, ADR-0068).
type tokenSchemesTable struct {
	Schemes []string `json:"schemes"`
	Cases   []struct {
		Lead    string `json:"lead"`
		Tail    string `json:"tail"`
		Swapped bool   `json:"swapped"`
	} `json:"cases"`
}

func readTokenSchemes(t *testing.T) tokenSchemesTable {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "token-schemes.json"))
	if err != nil {
		t.Fatal(err)
	}
	var table tokenSchemesTable
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Cases) == 0 {
		t.Fatal("the table has no case")
	}
	return table
}

func testSecret(t *testing.T, name, value string, mutate func(*secret)) *secret {
	t.Helper()
	file := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(file, []byte(value), 0o600); err != nil {
		t.Fatal(err)
	}
	s := &secret{name: name, standIn: "jr2-held-" + name, file: file}
	if mutate != nil {
		mutate(s)
	}
	return s
}

func TestTheTokenSchemesAreTheSharedTable(t *testing.T) {
	table := readTokenSchemes(t)
	if !slices.Equal(TokenSchemes, table.Schemes) {
		t.Fatalf("TokenSchemes is %q, the table says %q", TokenSchemes, table.Schemes)
	}
	s := testSecret(t, "K", "real", nil)
	for _, c := range table.Cases {
		v := c.Lead + s.standIn + c.Tail
		out, need, err := s.swap(v)
		if c.Swapped {
			want := c.Lead + "real"
			if err != nil || !need || out != want {
				t.Errorf("%q: %q %v %v, want %q", v, out, need, err, want)
			}
			continue
		}
		if !errors.Is(err, errNoSwap) || need || out != "" {
			t.Errorf("%q: %q %v %v, want no swap", v, out, need, err)
		}
	}
	// The bare Stand-in is swapped as before.
	if out, need, err := s.swap(s.standIn); err != nil || !need || out != "real" {
		t.Errorf("the bare Stand-in: %q %v %v", out, need, err)
	}
}

// The scheme `Basic` is matched in ASCII case alone: `Baſic` (U+017F, a long s, which Unicode folds
// to `s`) is another scheme, so its pair is no swap (ADR-0059).
func TestABasicSchemeWithANonASCIILetterIsNoSwap(t *testing.T) {
	s := testSecret(t, "G", "real-value", func(s *secret) { s.basic = true })
	pair := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + s.standIn))
	for _, scheme := range []string{"Basic", "BASIC", "basic"} {
		if _, need, err := s.swap(scheme + " " + pair); err != nil || !need {
			t.Errorf("%q: %v %v", scheme, need, err)
		}
	}
	for _, scheme := range []string{"Baſic", "baſic", "BAſIC"} {
		if out, need, err := s.swap(scheme + " " + pair); !errors.Is(err, errNoSwap) || need || out != "" {
			t.Errorf("%q: %q %v %v, want no swap", scheme, out, need, err)
		}
	}
}
