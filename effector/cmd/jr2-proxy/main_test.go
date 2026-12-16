package main

import (
	"bytes"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestMain runs the program itself when the test binary is started as jr2-proxy, so a test can see
// its exit code and its stderr.
func TestMain(m *testing.M) {
	if os.Getenv("JR2_PROXY_TEST_RUN") == "1" {
		os.Exit(run(os.Args[1:]))
	}
	os.Exit(m.Run())
}

func runSelf(t *testing.T, env []string, args ...string) (int, string) {
	t.Helper()
	cmd := exec.Command(os.Args[0], args...)
	cmd.Env = append(append(os.Environ(), "JR2_PROXY_TEST_RUN=1"), env...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode(), stderr.String()
	}
	if err != nil {
		t.Fatal(err)
	}
	return 0, stderr.String()
}

func TestAWrongConfigIsOneLineAndExit2(t *testing.T) {
	dir := t.TempDir()
	bad := filepath.Join(dir, "bad.json")
	_ = os.WriteFile(bad, []byte(`{"address":"10.0.0.1","egress":[{"host":"10.0.0.9"}]}`), 0o600)
	for _, env := range [][]string{
		{"JR2_PROXY_CONFIG="},
		{"JR2_PROXY_CONFIG=" + filepath.Join(dir, "none.json")},
		{"JR2_PROXY_CONFIG=" + bad},
	} {
		code, stderr := runSelf(t, env)
		if code != 2 || strings.Count(stderr, "\n") != 1 || !strings.HasPrefix(stderr, "jr2.custodian action=exit step=config error=") {
			t.Errorf("%v: exit %d, stderr %q", env, code, stderr)
		}
		// The exec probe answers the person who reads the probe's result, not the log.
		code, stderr = runSelf(t, env, "healthcheck")
		if code != 2 || strings.Count(stderr, "\n") != 1 || !strings.HasPrefix(stderr, "jr2-proxy: ") {
			t.Errorf("%v healthcheck: exit %d, stderr %q", env, code, stderr)
		}
	}
	// A good config with no key folder: the Sandbox's CA has nowhere to live.
	good := filepath.Join(dir, "good.json")
	_ = os.WriteFile(good, []byte(`{"address":"10.0.0.1"}`), 0o600)
	code, stderr := runSelf(t, []string{"JR2_PROXY_CONFIG=" + good, "JR2_KEY_DIR="})
	if code != 2 || !strings.HasPrefix(stderr, "jr2.custodian action=exit step=start error=") ||
		!strings.Contains(stderr, "JR2_KEY_DIR is not set") {
		t.Errorf("no key folder: exit %d, stderr %q", code, stderr)
	}
}

func TestAListenerThatCannotBindIsOneLineAndExit1(t *testing.T) {
	taken, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = taken.Close() }()
	dir := t.TempDir()
	cfg := filepath.Join(dir, "cfg.json")
	_ = os.WriteFile(cfg, []byte(`{"address":"10.0.0.1","listen":{"health":"`+taken.Addr().String()+`"}}`), 0o600)
	code, stderr := runSelf(t, []string{"JR2_PROXY_CONFIG=" + cfg, "JR2_KEY_DIR=" + t.TempDir()})
	if code != 1 || strings.Count(stderr, "\n") != 1 || !strings.HasPrefix(stderr, "jr2.custodian action=exit step=listen error=") {
		t.Errorf("exit %d, stderr %q", code, stderr)
	}
}
