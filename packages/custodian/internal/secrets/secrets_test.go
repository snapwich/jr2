package secrets

import (
	"encoding/json"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestReadTakesEachFileAndOneTrailingNewline(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "jira", "jira-token-value\n")
	write(t, dir, "crlf", "crlf-token-value\r\n")
	write(t, dir, "..data", "kubelet")
	got, err := Read(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got["jira"] != "jira-token-value" || got["crlf"] != "crlf-token-value" {
		t.Fatalf("got %v", got)
	}
}

func TestReadFollowsTheKubeletsSymlinks(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "..2026"), 0o755); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dir, "..2026"), "jira", "jira-token-value")
	if err := os.Symlink("..2026", filepath.Join(dir, "..data")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("..data/jira", filepath.Join(dir, "jira")); err != nil {
		t.Fatal(err)
	}
	got, err := Read(dir)
	if err != nil || got["jira"] != "jira-token-value" {
		t.Fatalf("got %v, %v", got, err)
	}
}

// One mount holds both, as the provision projects it: a secret named `git` is a file, and the push
// credentials are the `@git` directory beside it.
func TestASecretNamedGitAndThePushCredentialsShareTheMount(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "git", "git-secret-value")
	if err := os.MkdirAll(filepath.Join(dir, "@git", "push-0"), 0o755); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dir, "@git", "push-0"), "password", "push-token-value")
	write(t, filepath.Join(dir, "@git", "push-0"), "username", "x-access-token")
	got, err := Read(dir)
	if err != nil || len(got) != 1 || got["git"] != "git-secret-value" {
		t.Fatalf("got %v, %v", got, err)
	}
	creds, err := ReadGit(filepath.Join(dir, "@git"))
	if err != nil || len(creds) != 1 || creds["git:push-0/password"] != "push-token-value" {
		t.Fatalf("got %v, %v", creds, err)
	}
	// A file whose name is no secret's is still refused.
	write(t, dir, "@other", "some-value-here")
	if _, err := Read(dir); err == nil || !strings.Contains(err.Error(), "not a secret name") {
		t.Fatalf("got %v", err)
	}
}

// Each entry's own Secret, projected at @git/<its name>/ (ADR-0051): its `entry.json` says
// what it is, and the directory is its push and its signing key both. The list's order breaks a
// tie on the match's length.
func TestTheGitEntriesAreReadOffTheMount(t *testing.T) {
	dir := t.TempDir()
	for name, entry := range map[string]string{
		"jr2-git-push-aaaa": `{"match":"*","order":1,"push":["ssh","token"],"committer":{"name":"jr2 bot","email":"bot@jr2.test"}}`,
		"jr2-git-push-bbbb": `{"match":"github.com/ourorg/","order":0,"push":["ssh"],` +
			`"sign":{"format":"ssh","name":"jr2 bot","email":"bot@example.com"}}`,
	} {
		if err := os.MkdirAll(filepath.Join(dir, name), 0o755); err != nil {
			t.Fatal(err)
		}
		write(t, filepath.Join(dir, name), EntryFile, entry)
	}
	got, err := ReadGitEntries(dir)
	if err != nil || len(got) != 2 {
		t.Fatalf("got %+v, %v", got, err)
	}
	c := &Config{Git: got}
	ssh := c.EntryFor("", "git@github.com:ourorg/app.git")
	if ssh == nil || ssh.Push.SSHKey != "jr2-git-push-bbbb" || ssh.Sign.SSHKey != "jr2-git-push-bbbb" ||
		ssh.Sign.Email != "bot@example.com" {
		t.Fatalf("got %+v", ssh)
	}
	if other := c.EntryFor("", "https://gitlab.com/x/y.git"); other == nil || other.Push.Token != "jr2-git-push-aaaa" ||
		other.Push.SSHKey != "jr2-git-push-aaaa" || other.Sign != nil || other.Committer == nil ||
		other.Committer.Email != "bot@jr2.test" {
		t.Fatalf("got %+v", other)
	}
	for _, bad := range []string{`{"match":"*","order":0,"push":["both"]}`, `{"match":"*","order":0,"push":["ssh"],"x":1}`,
		`{"match":"","order":0,"push":["ssh"]}`, `{"match":"*","order":0,"push":[]}`,
		`{"match":"*","order":0,"push":["ssh"],"sign":{"format":"ssh","name":"","email":"e@x"}}`,
		`{"match":"*","order":0,"push":["ssh"],"committer":{"name":"x","email":""}}`} {
		write(t, filepath.Join(dir, "jr2-git-push-aaaa"), EntryFile, bad)
		if _, err := ReadGitEntries(dir); err == nil {
			t.Errorf("%s was read", bad)
		}
	}
	if got, err := ReadGitEntries(filepath.Join(dir, "absent")); err != nil || got != nil {
		t.Fatalf("no mount: %v %v", got, err)
	}
}

func TestReadRefusesAShortOrEmptyValueByName(t *testing.T) {
	for value, want := range map[string]string{"short": "shorter than 8", "\n": "is empty"} {
		dir := t.TempDir()
		write(t, dir, "tiny", value)
		_, err := Read(dir)
		if err == nil || !strings.Contains(err.Error(), "secret tiny") || !strings.Contains(err.Error(), want) {
			t.Fatalf("value %q: got %v", value, err)
		}
	}
}

func TestNoMountHoldsNothing(t *testing.T) {
	got, err := Read(filepath.Join(t.TempDir(), "absent"))
	if err != nil || len(got) != 0 {
		t.Fatalf("got %v, %v", got, err)
	}
}

func TestConfigAllowsATargetWithItsSecretsOnly(t *testing.T) {
	path := filepath.Join(t.TempDir(), "effector.json")
	write(t, filepath.Dir(path), "effector.json",
		`{"version":1,"placement":"instance","targets":[{"scheme":"https","host":"jira.example.com","port":443,"secrets":["jira"]}]}`)
	c, err := ReadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	if !c.Allows("https", "JIRA.example.com", 443, []string{"jira"}) {
		t.Fatal("the configured target is refused")
	}
	if !c.Allows("https", "jira.example.com", 443, nil) {
		t.Fatal("the configured target with no secret is refused")
	}
	for _, refused := range [][]any{
		{"https", "evil.example.com", 443, []string{"jira"}},
		{"http", "jira.example.com", 443, []string{"jira"}},
		{"https", "jira.example.com", 8443, []string{"jira"}},
		{"https", "jira.example.com", 443, []string{"github"}},
	} {
		if c.Allows(refused[0].(string), refused[1].(string), refused[2].(int), refused[3].([]string)) {
			t.Fatalf("%v is allowed", refused)
		}
	}
}

func TestConfigRefusesAnUnknownField(t *testing.T) {
	path := filepath.Join(t.TempDir(), "effector.json")
	write(t, filepath.Dir(path), "effector.json", `{"version":1,"placement":"instance","targets":[],"extra":1}`)
	if _, err := ReadConfig(path); err == nil {
		t.Fatal("an unknown field is accepted")
	}
}

func write(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// The MCP servers its mcp Effects name (ADR-0079): each one a server name, an http(s) url with no
// userinfo, a secret name when it has one, and a timeout.
func TestConfigReadsItsMcpServers(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "effector.json")
	write(t, dir, "effector.json", `{"version":1,"placement":"instance","targets":[],`+
		`"mcp":{"slack-acme":{"url":"https://mcp.slack.example/mcp","secret":"SLACK_TOKEN","timeoutMs":60000}}}`)
	c, err := ReadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := c.Mcp["slack-acme"]; got.URL != "https://mcp.slack.example/mcp" || got.Secret != "SLACK_TOKEN" ||
		got.TimeoutMs != 60000 {
		t.Fatalf("got %+v", got)
	}
	for _, bad := range []string{
		`{"Slack_Acme":{"url":"https://mcp.slack.example/mcp","timeoutMs":1}}`,
		`{"a":{"url":"ftp://mcp.slack.example/mcp","timeoutMs":1}}`,
		`{"a":{"url":"https://u:p@mcp.slack.example/mcp","timeoutMs":1}}`,
		`{"a":{"url":"https://mcp.slack.example/mcp","timeoutMs":0}}`,
		`{"a":{"url":"https://mcp.slack.example/mcp","secret":"../x","timeoutMs":1}}`,
	} {
		write(t, dir, "effector.json", `{"version":1,"placement":"instance","targets":[],"mcp":`+bad+`}`)
		if _, err := ReadConfig(path); err == nil {
			t.Fatalf("%s is accepted", bad)
		}
	}
}

// TestTheOperatorsConfigReads: each `effector.json` that the operator writes into a pair's
// ConfigMap (packages/operator/testdata/pair-config.composed.json) reads with ReadConfig, which refuses an
// unknown field (ADR-0068).
func TestTheOperatorsConfigReads(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "operator", "testdata", "pair-config.composed.json"))
	if err != nil {
		t.Fatal(err)
	}
	var pairs map[string]map[string]json.RawMessage
	if err := json.Unmarshal(data, &pairs); err != nil {
		t.Fatal(err)
	}
	for id, files := range pairs {
		p := filepath.Join(t.TempDir(), "effector.json")
		if err := os.WriteFile(p, files["effector.json"], 0o600); err != nil {
			t.Fatal(err)
		}
		c, err := ReadConfig(p)
		if err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		if c.Placement == "" {
			t.Fatalf("%s: no placement", id)
		}
	}
}

// The cluster's ranges, in the field and the shape of `proxy`'s config (`clusterCidrs`): the
// Effector's dial guard refuses them (ADR-0059). A value that is not a CIDR stops the start.
func TestConfigReadsTheClusterRanges(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "effector.json")
	write(t, dir, "effector.json", `{"version":1,"placement":"sandbox","targets":[],`+
		`"clusterCidrs":["10.244.0.0/16","203.0.113.7/24","fd00:10:96::/112"]}`)
	c, err := ReadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	want := []netip.Prefix{netip.MustParsePrefix("10.244.0.0/16"), netip.MustParsePrefix("203.0.113.0/24"),
		netip.MustParsePrefix("fd00:10:96::/112")}
	if !slices.Equal(c.Cluster, want) {
		t.Fatalf("got %v", c.Cluster)
	}
	write(t, dir, "effector.json", `{"version":1,"placement":"sandbox","targets":[],"clusterCidrs":["10.244.0.0"]}`)
	if _, err := ReadConfig(path); err == nil || !strings.Contains(err.Error(), "clusterCidrs[0]") {
		t.Fatalf("got %v", err)
	}
	write(t, dir, "effector.json", `{"version":1,"placement":"sandbox","targets":[]}`)
	if c, err := ReadConfig(path); err != nil || len(c.Cluster) != 0 {
		t.Fatalf("absent: %v %v", c, err)
	}
}

// The pair's capability at the Repo cache is read as two base64url parts with no padding: a value
// with another character, a newline among them, would be another header of the fetch (ADR-0051).
func TestConfigReadsTheCacheCapability(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "effector.json")
	write(t, dir, "effector.json", `{"version":1,"placement":"sandbox","targets":[],"cacheCapability":"eyJ2IjoxfQ.c2ln-_"}`)
	c, err := ReadConfig(path)
	if err != nil || c.CacheCapability != "eyJ2IjoxfQ.c2ln-_" {
		t.Fatalf("%+v %v", c, err)
	}
	for _, bad := range []string{`"a.b\r\nX: y"`, `"abc"`, `"a.b.c"`, `"a=.b"`, `"a b.c"`} {
		write(t, dir, "effector.json", `{"version":1,"placement":"sandbox","targets":[],"cacheCapability":`+bad+`}`)
		if _, err := ReadConfig(path); err == nil {
			t.Errorf("%s is accepted", bad)
		}
	}
}
