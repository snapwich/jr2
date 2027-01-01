package server

import (
	"bufio"
	"crypto/ed25519"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/commandkind"
)

// TestScriptsPeer serves the routes of a pinned Script and of a command to the client of the Orchestrator: packages/orchestrator starts it as
// a process (test/function/script-in-command-pod.test.ts) and gives the Orchestrator's public key in
// JR2_SCRIPTS_PEER_KEY. It writes one line of JSON that says where it is, and each line of its stdin is the value of a
// Command object: the operator would start its pod, and here a real guest agent starts. It ends with its stdin.
func TestScriptsPeer(t *testing.T) {
	theirs := os.Getenv("JR2_SCRIPTS_PEER_KEY")
	if theirs == "" {
		t.Skip("a test of packages/orchestrator starts it")
	}
	raw, err := base64.StdEncoding.DecodeString(theirs)
	if err != nil {
		t.Fatal(err)
	}
	mine := orchestratorPub
	orchestratorPub = raw
	t.Cleanup(func() { orchestratorPub = mine })
	r := newScriptRig(t)
	host := strings.TrimPrefix(r.url, "https://")
	conn, err := tls.Dial("tcp", host, &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS13}) //nolint:gosec // it only reads the key
	if err != nil {
		t.Fatal(err)
	}
	own := conn.ConnectionState().PeerCertificates[0].PublicKey.(ed25519.PublicKey)
	_ = conn.Close()
	said, err := json.Marshal(map[string]string{"peer": host, "key": base64.StdEncoding.EncodeToString(own),
		"tip": r.pod.Tip(), "clone": r.inClone("")})
	if err != nil {
		t.Fatal(err)
	}
	fmt.Printf("%s\n", said)
	for lines := bufio.NewScanner(os.Stdin); lines.Scan(); {
		r.startGuest(lines.Text())
	}
}

// TestTheCloneIsTheSharedPath: packages/custodian/testdata/script-clone.json is `$.cwd` of a pinned Script, which the
// Orchestrator gives to the function.
func TestTheCloneIsTheSharedPath(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/script-clone.json")
	if err != nil {
		t.Fatal(err)
	}
	var shared struct{ Clone string }
	if err := json.Unmarshal(raw, &shared); err != nil {
		t.Fatal(err)
	}
	if shared.Clone != commandkind.ScriptClone {
		t.Fatalf("the clone of a pinned Script is %s, and the file says %s", commandkind.ScriptClone, shared.Clone)
	}
}
