package spawner

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// pipeChannel serves a spawner with opts in this process, on a pipe, and gives a send and a read
// of the next frame.
func pipeChannel(t *testing.T, opts Options) (send func(map[string]any), next func() map[string]any) {
	t.Helper()
	a, b := net.Pipe()
	go ServeWith(b, b, io.Discard, opts)
	t.Cleanup(func() { _ = a.Close() })
	frames := make(chan map[string]any, 64)
	go func() {
		r := bufio.NewReader(a)
		for {
			line, err := r.ReadBytes('\n')
			if err != nil {
				close(frames)
				return
			}
			var f map[string]any
			if json.Unmarshal(line, &f) == nil {
				frames <- f
			}
		}
	}()
	send = func(f map[string]any) {
		raw, _ := json.Marshal(f)
		if _, err := a.Write(append(raw, '\n')); err != nil {
			t.Fatal(err)
		}
	}
	next = func() map[string]any {
		select {
		case f := <-frames:
			return f
		case <-time.After(10 * time.Second):
			t.Fatal("no frame in 10 s")
			return nil
		}
	}
	return send, next
}

// output reads the frames of one spawn to its exit, and gives its stdout, or the error frame.
func output(t *testing.T, next func() map[string]any) (string, map[string]any) {
	t.Helper()
	var out strings.Builder
	for {
		f := next()
		switch f["op"] {
		case "error":
			return "", f
		case "out":
			b, _ := base64.StdEncoding.DecodeString(f["data"].(string))
			out.Write(b)
		case "exit":
			return out.String(), f
		}
	}
}

// ADR-0068: the guest agent of a Command pod reads each secret's value from its file, with one
// trailing newline off, or gives the file's path: the caller sends only the names.
func TestASpawnsSecretEnvIsReadFromThePodsSecretFiles(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "token"), []byte("a-token-value\r\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "kube"), []byte("kube-config\n\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	send, next := pipeChannel(t, Options{SecretsDir: dir})
	send(map[string]any{"op": "spawn", "id": "1", "argv": []string{"/usr/bin/env"}, "env": map[string]string{"PATH": "/usr/bin:/bin"},
		"cwd": "/", "secretEnv": map[string]any{"TOKEN": map[string]any{"secret": "token"},
			"KUBE": map[string]any{"secret": "kube"}, "KUBE_FILE": map[string]any{"secret": "kube", "path": true}}})
	out, exit := output(t, next)
	if exit["op"] != "exit" || exit["code"] != float64(0) {
		t.Fatalf("got %v", exit)
	}
	for _, want := range []string{"TOKEN=a-token-value\n", "KUBE=kube-config\n\n", "KUBE_FILE=" + filepath.Join(dir, "kube") + "\n"} {
		if !strings.Contains(out, want) {
			t.Fatalf("%q is not in the env %q", want, out)
		}
	}

	// A secret that is not in the pod, a name that is not a secret's, and a name that `env` sets too.
	for i, refs := range []map[string]any{
		{"A": map[string]any{"secret": "nothere"}},
		{"A": map[string]any{"secret": "../token"}},
		{"PATH": map[string]any{"secret": "token"}},
	} {
		id := string(rune('2' + i))
		send(map[string]any{"op": "spawn", "id": id, "argv": []string{"/usr/bin/env"},
			"env": map[string]string{"PATH": "/usr/bin:/bin"}, "cwd": "/", "secretEnv": refs})
		if _, f := output(t, next); f["op"] != "error" {
			t.Fatalf("%d: got %v", i, f)
		}
	}
}

// ADR-0068: a spawner with no secret folder (the Harness's, and a Sandbox's guest agent) refuses a
// spawn that names a secret.
func TestASpawnerWithNoSecretsDirRefusesSecretEnv(t *testing.T) {
	send, next := pipeChannel(t, Options{})
	send(map[string]any{"op": "spawn", "id": "1", "argv": []string{"/usr/bin/env"}, "env": map[string]string{"PATH": "/usr/bin:/bin"},
		"cwd": "/", "secretEnv": map[string]any{"TOKEN": map[string]any{"secret": "token"}}})
	if _, f := output(t, next); f["op"] != "error" || f["code"] != "EINVAL" {
		t.Fatalf("got %v", f)
	}
}
