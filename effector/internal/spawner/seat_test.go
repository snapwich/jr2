package spawner

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// ADR-0037: /opt/jr2/bin goes last on PATH, never first and never twice; an empty or relative
// entry (the current folder, which is the Agent's /work) is dropped; a PATH with no entry gets the
// POSIX default under jr2's folder, so the image's toolchain is not deleted.
func TestAppendBinPutsJr2sFolderLast(t *testing.T) {
	const bin = "/opt/jr2/bin"
	cases := map[string]string{
		"/usr/local/bin:/usr/bin:/bin":              "/usr/local/bin:/usr/bin:/bin:" + bin,
		bin + ":/usr/bin":                           "/usr/bin:" + bin,
		"/usr/bin:" + bin:                           "/usr/bin:" + bin,
		"/usr/bin::.:bin:/x/" + bin[1:] + ":" + bin: "/usr/bin:/x/opt/jr2/bin:" + bin,
		"":    DefaultPath + ":" + bin,
		":.:": DefaultPath + ":" + bin,
	}
	for in, want := range cases {
		if got := AppendBin(in, bin); got != want {
			t.Errorf("AppendBin(%q) = %q, want %q", in, got, want)
		}
	}
}

// ADR-0037: the seat sets GIT_CONFIG_SYSTEM unless the frame chose about git's system level
// itself (jr2's own git calls set GIT_CONFIG_NOSYSTEM); the zero seat changes nothing; the frame's
// map is never changed.
func TestTheSeatsGitIdentityKeepsTheFramesChoice(t *testing.T) {
	seat := Seat{Bin: "/opt/jr2/bin", GitConfigSystem: "/opt/jr2/etc/gitconfig"}
	frame := map[string]string{"PATH": "/usr/bin"}
	got := seat.apply(frame)
	if got["GIT_CONFIG_SYSTEM"] != "/opt/jr2/etc/gitconfig" || got["PATH"] != "/usr/bin:/opt/jr2/bin" {
		t.Fatalf("got %v", got)
	}
	if len(frame) != 1 {
		t.Fatalf("the frame's env changed: %v", frame)
	}
	for _, name := range []string{"GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"} {
		got := seat.apply(map[string]string{name: ""})
		if got[name] != "" || (name == "GIT_CONFIG_NOSYSTEM" && hasKey(got, "GIT_CONFIG_SYSTEM")) {
			t.Fatalf("%s set by the frame: got %v", name, got)
		}
	}
	if got := (Seat{Bin: "/opt/jr2/bin"}).apply(map[string]string{}); hasKey(got, "GIT_CONFIG_SYSTEM") {
		t.Fatalf("a seat with no git identity set one: %v", got)
	}
	if got := (Seat{}).apply(map[string]string{"PATH": ":."}); got["PATH"] != ":." {
		t.Fatalf("the zero seat changed PATH: %v", got)
	}
}

func hasKey(m map[string]string, k string) bool {
	_, ok := m[k]
	return ok
}

// ADR-0037, end to end in the spawner: the spawned program's env has the seat's PATH and git
// identity, and a program that only the seat's folder holds is found there.
func TestASpawnedProgramGetsTheSeatsEnv(t *testing.T) {
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "jr2-only"), []byte("#!/bin/sh\nenv\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	seat := Seat{Bin: bin, GitConfigSystem: "/opt/jr2/etc/gitconfig"}
	env := spawnEnv(t, Options{Seat: seat}, map[string]string{"PATH": "/usr/bin:/bin", "A": "b"})
	if env["PATH"] != "/usr/bin:/bin:"+bin || env["GIT_CONFIG_SYSTEM"] != "/opt/jr2/etc/gitconfig" || env["A"] != "b" {
		t.Fatalf("env %v", env)
	}
	env = spawnEnv(t, Options{Seat: seat}, map[string]string{"PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1"})
	if hasKey(env, "GIT_CONFIG_SYSTEM") || env["GIT_CONFIG_NOSYSTEM"] != "1" {
		t.Fatalf("the frame's GIT_CONFIG_NOSYSTEM was not kept alone: %v", env)
	}
	// With no seat, the program is not on PATH, and the env is exactly the frame's.
	if f := spawnFrameOf(t, Options{}, map[string]string{"PATH": "/usr/bin:/bin"}); f["op"] != "error" {
		t.Fatalf("got %v", f)
	}
}

// spawnEnv spawns `jr2-only` (found by PATH) in a spawner with opts, and gives the env it printed.
func spawnEnv(t *testing.T, opts Options, env map[string]string) map[string]string {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan int, 1)
	go func() {
		done <- ServeWith(inR, outW, io.Discard, opts)
		_ = outW.Close()
	}()
	frame, err := json.Marshal(map[string]any{"op": "spawn", "id": "s", "argv": []string{"jr2-only"}, "env": env,
		"cwd": "/"})
	if err != nil {
		t.Fatal(err)
	}
	go func() { _, _ = inW.Write(append(frame, '\n')) }()
	r := bufio.NewReader(outR)
	var stdout strings.Builder
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		line, err := r.ReadBytes('\n')
		if err != nil {
			t.Fatal(err)
		}
		var f map[string]any
		if err := json.Unmarshal(line, &f); err != nil {
			t.Fatal(err)
		}
		switch f["op"] {
		case "out":
			b, _ := base64.StdEncoding.DecodeString(f["data"].(string))
			stdout.WriteString(string(b))
		case "exit":
			_ = inW.Close()
			<-done
			out := map[string]string{}
			for l := range strings.SplitSeq(strings.TrimSpace(stdout.String()), "\n") {
				if k, v, ok := strings.Cut(l, "="); ok {
					out[k] = v
				}
			}
			return out
		case "error":
			t.Fatalf("spawn: %v", f)
		}
	}
	t.Fatal("no exit within 10 s")
	return nil
}

// spawnFrameOf spawns `jr2-only` and gives the first frame of the answer.
func spawnFrameOf(t *testing.T, opts Options, env map[string]string) map[string]any {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan int, 1)
	go func() {
		done <- ServeWith(inR, outW, io.Discard, opts)
		_ = outW.Close()
	}()
	frame, _ := json.Marshal(map[string]any{"op": "spawn", "id": "s", "argv": []string{"jr2-only"}, "env": env,
		"cwd": "/"})
	go func() { _, _ = inW.Write(append(frame, '\n')) }()
	line, err := bufio.NewReader(outR).ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	_ = inW.Close()
	<-done
	var f map[string]any
	if err := json.Unmarshal(line, &f); err != nil {
		t.Fatal(err)
	}
	return f
}
