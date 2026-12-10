package proxy

import (
	"encoding/base64"
	"errors"
	"strings"
	"testing"
)

// A secret that states its scheme is swapped in that one form: the scheme (in any case, sent upstream in the case
// that the caller sent), one space, and the Stand-in. Not the bare Stand-in, and not a scheme of the default list.
func TestASecretThatStatesItsSchemeSwapsOnlyThatForm(t *testing.T) {
	s := testSecret(t, "K", "real", func(s *secret) { s.scheme = "Splunk" })
	for _, lead := range []string{"Splunk ", "splunk ", "SPLUNK "} {
		if out, need, err := s.swap(lead + s.standIn); err != nil || !need || out != lead+"real" {
			t.Errorf("%q: %q %v %v", lead, out, need, err)
		}
	}
	for _, v := range []string{s.standIn, "Bearer " + s.standIn, "token " + s.standIn, "Splunk  " + s.standIn,
		"Splunk " + s.standIn + " ", "Splunkx " + s.standIn, "Basic " + base64.StdEncoding.EncodeToString([]byte("u:"+s.standIn))} {
		if out, need, err := s.swap(v); !errors.Is(err, errNoSwap) || need || out != "" {
			t.Errorf("%q: %q %v %v, want no swap", v, out, need, err)
		}
	}
	// A stated scheme of the default list is that scheme alone.
	b := testSecret(t, "B", "real", func(s *secret) { s.scheme = "Bearer" })
	if out, _, err := b.swap("bearer " + b.standIn); err != nil || out != "bearer real" {
		t.Errorf("bearer: %q %v", out, err)
	}
	for _, v := range []string{b.standIn, "Token " + b.standIn} {
		if _, need, err := b.swap(v); !errors.Is(err, errNoSwap) || need {
			t.Errorf("%q: %v %v, want no swap", v, need, err)
		}
	}
}

func TestConfigChecksTheSchemeOfASecret(t *testing.T) {
	cfg := func(extra string) string {
		return `{"address":"10.0.0.1","secrets":[{"name":"K","file":"/x","hosts":["a.test"]` + extra + `}]}`
	}
	for extra, want := range map[string]string{
		`,"scheme":""`:                                   `secrets[0] (K): scheme "" is not a token`,
		`,"scheme":"Splunk"`:                             "",
		`,"scheme":"x!#$%&'*+.^_` + "`" + `|~-9"`:        "",
		`,"scheme":"` + strings.Repeat("a", 64) + `"`:    "",
		`,"scheme":"` + strings.Repeat("a", 65) + `"`:    `secrets[0] (K): scheme "` + strings.Repeat("a", 65) + `" is not a token`,
		`,"scheme":"Two words"`:                          `secrets[0] (K): scheme "Two words" is not a token`,
		`,"scheme":"Bad:colon"`:                          `secrets[0] (K): scheme "Bad:colon" is not a token`,
		`,"scheme":"Tök"`:                                `is not a token`,
		`,"scheme":"bAsIc"`:                              `secrets[0] (K): scheme "bAsIc" is Basic`,
		`,"scheme":"Splunk","basic":true`:                `secrets[0] (K): scheme and basic are two forms`,
		`,"scheme":"Bearer","headers":["authorization"]`: "",
	} {
		_, err := Parse([]byte(cfg(extra)))
		if want == "" {
			if err != nil {
				t.Errorf("%s: %v", extra, err)
			}
			continue
		}
		if err == nil || !strings.Contains(err.Error(), want) || strings.Contains(err.Error(), "\n") {
			t.Errorf("%s: %v, want one line with %q", extra, err, want)
		}
	}
}
