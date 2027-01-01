package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/syscallfilter"
)

// TestMain lets the test binary be the process of a call that the Trial's program starts.
func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == childWord {
		os.Exit(syscallfilter.RunChild(os.Args[2], os.Stdout))
	}
	os.Exit(m.Run())
}

func TestHoldsOf(t *testing.T) {
	dir := t.TempDir()
	token := filepath.Join(dir, "kubernetes.io", "serviceaccount", "token")
	if err := os.MkdirAll(filepath.Dir(token), 0o755); err != nil {
		t.Fatal(err)
	}
	clean := []string{"PATH=/usr/local/bin", "KUBERNETES_SERVICE_HOST=10.96.0.1", "KUBERNETES_PORT=tcp://10.96.0.1:443",
		"HOSTNAME=x"}
	if got := holdsOf(clean, []string{dir, filepath.Join(dir, "absent")}); len(got) != 0 {
		t.Fatalf("a closed pod holds %q", got)
	}
	if err := os.WriteFile(token, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	open := slices.Concat(clean, []string{"JR2_SIGNING_KEY=secret", "JR2_ORCHESTRATOR_SERVICE_HOST=10.96.0.9",
		"DB_SERVICE_HOST=10.96.0.8"})
	got := holdsOf(open, []string{dir})
	want := []string{"the variable DB_SERVICE_HOST", "the variable JR2_ORCHESTRATOR_SERVICE_HOST",
		"the variable JR2_SIGNING_KEY", "the file " + token}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
}

// syncBuffer is a buffer that a test reads while the program writes.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(b []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(b)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// The port answers from the start, the line comes after the dials, and the program serves until it is stopped.
func TestTheFunctionTrialDialsAndServes(t *testing.T) {
	closedHost, closedPort := closedTCP(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	free, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := free.Addr().(*net.TCPAddr).Port
	_ = free.Close()
	raw, _ := json.Marshal([]fenceTarget{
		{Name: "closed", Proto: protoTCP, Host: closedHost, Port: closedPort},
		{Name: "open", Proto: protoTCP, Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port},
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var out syncBuffer
	ended := make(chan int, 1)
	go func() {
		ended <- functionTrial(ctx, string(raw), strconv.Itoa(port), "127.0.0.1", &out, &out, testTimes)
	}()
	// What a pod in the place of the Orchestrator runs: the program of the Fence, with the clause that must answer.
	own := fence([]fenceTarget{{Name: "wire", Clause: clauseOwn, Proto: protoTCP, Host: "127.0.0.1", Port: port}}, testTimes, time.Now())
	if own[0].Verdict != verdictHolds {
		t.Errorf("the port of the wire did not answer: %+v", own[0])
	}
	deadline := time.Now().Add(20 * time.Second)
	for !strings.Contains(out.String(), functionWord) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	_, line, _ := strings.Cut(out.String(), functionWord+" ")
	var got functionResult
	if err := json.Unmarshal([]byte(strings.SplitN(line, "\n", 2)[0]), &got); err != nil {
		t.Fatalf("%q: %v", out.String(), err)
	}
	if len(got.Dials) != 2 || got.Dials[0].Verdict != verdictHolds || got.Dials[1].Verdict != verdictBroken {
		t.Errorf("the dials: %+v", got.Dials)
	}
	if len(got.Calls) != 10 || got.Calls[0] != (syscallfilter.Call{Call: syscallfilter.CallIPv4, Result: syscallfilter.Allowed}) {
		t.Errorf("the calls: %+v", got.Calls)
	}
	select {
	case code := <-ended:
		t.Fatalf("the program ended with %d while the other pods still dial it", code)
	case <-time.After(100 * time.Millisecond):
	}
	cancel()
	if code := <-ended; code != 0 {
		t.Errorf("exit %d after a stop", code)
	}
}

func TestTheFunctionTrialRefusesWhatItCannotRun(t *testing.T) {
	good := `[{"name":"x","proto":"tcp","host":"127.0.0.1","port":1}]`
	for _, args := range [][]string{
		{"function-trial", good},
		{"function-trial", "[]", "8445"},
		{"function-trial", good, "0"},
		{"function-trial", `[{"name":"x","clause":"own","proto":"tcp","host":"127.0.0.1","port":1}]`, "8445"},
		{childWord, "x"},
	} {
		if code, _ := call(args, nil); code != 2 {
			t.Errorf("%q: exit %d, want 2", args, code)
		}
	}
}
