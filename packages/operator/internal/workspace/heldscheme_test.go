package workspace

import (
	"encoding/json"
	"strings"
	"testing"
)

// A Held secret's stated `scheme` is checked at converge by `proxy`'s own rule (ADR-0059): an RFC
// 7235 token of at most 64 characters, never Basic in any ASCII case, never with `basic`. A stated
// empty scheme is a refusal, not the default swap; a secret that states none composes no scheme.
func TestAHeldSecretsSchemeIsProxysRule(t *testing.T) {
	scheme := func(s string, basic bool) error {
		_, err := ParseConverged(edit(t, func(m map[string]any) {
			h := coder(m)["proxy"].(map[string]any)["held"].([]any)[0].(map[string]any)
			h["scheme"] = s
			if basic {
				h["basic"] = true
			}
		}), "0123456789ab")
		return err
	}
	for _, s := range []string{"", "Bearer token", "Splünk", strings.Repeat("a", 65), "Basic", "bAsIc"} {
		if err := scheme(s, false); err == nil || !strings.Contains(err.Error(), "scheme") {
			t.Errorf("the scheme %q: %v", s, err)
		}
	}
	if err := scheme("Splunk", true); err == nil || !strings.Contains(err.Error(), "basic") {
		t.Errorf("a scheme with basic: %v", err)
	}
	for _, s := range []string{"Splunk", "x-My.Scheme~1", strings.Repeat("a", 64)} {
		c, err := ParseConverged(edit(t, func(m map[string]any) {
			coder(m)["proxy"].(map[string]any)["held"].([]any)[0].(map[string]any)["scheme"] = s
		}), "0123456789ab")
		if err != nil {
			t.Fatalf("the scheme %q: %v", s, err)
		}
		p := ComposeProxyFile(inputOf(c, "ticket/coder"), contractPair)
		if p.Secrets[0].Scheme != s {
			t.Errorf("the composed scheme is %q, want %q", p.Secrets[0].Scheme, s)
		}
	}
	c, err := ParseConverged(edit(t, func(m map[string]any) {
		delete(coder(m)["proxy"].(map[string]any)["held"].([]any)[0].(map[string]any), "scheme")
	}), "0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(ComposeProxyFile(inputOf(c, "ticket/coder"), contractPair).Secrets[0])
	if strings.Contains(string(b), "scheme") {
		t.Errorf("a secret with no scheme composes none: %s", b)
	}
}
