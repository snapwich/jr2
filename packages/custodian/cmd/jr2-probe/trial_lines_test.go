package main

import (
	"bytes"
	"encoding/json"
	"net"
	"os"
	"strings"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/syscallfilter"
)

// The lines of the Fence's Trial and of the Trial of a query pod that jr2 reads: packages/cli/testdata/trial-lines.cases.json holds each case, and a test
// of packages/cli reads the same file with the real parser. Here the real printer prints each case of this package's
// programs. The other programs are in packages/operator/internal/nodefacts.
func TestTheTrialLines(t *testing.T) {
	peer := func(from net.Addr, port standInPort) string {
		var out bytes.Buffer
		(&peerLog{out: &out, seen: map[standInPeer]bool{}}).add(from, port)
		return strings.TrimSuffix(out.String(), "\n")
	}
	trial := func(seen ...fenceSeen) string {
		line, err := fenceLine(seen)
		if err != nil {
			t.Fatal(err)
		}
		return line
	}
	function := func(r functionResult) string {
		line, err := functionLine(r)
		if err != nil {
			t.Fatal(err)
		}
		return line
	}
	first, last := int64(0), int64(5001)
	large := fenceSeen{Name: strings.Repeat("x", 5000), Clause: clauseOutside, Verdict: verdictHolds}
	printed := map[string]string{
		"fence-stand-in: serves its ports":   standInLine([]string{standInPort{protoUDP, 53}.String(), standInPort{protoTCP, 443}.String()}),
		"fence-peer: a peer on TCP":          peer(&net.TCPAddr{IP: net.ParseIP("10.244.0.9"), Port: 40000}, standInPort{protoTCP, 443}),
		"fence-peer: a peer on UDP, on IPv6": peer(&net.UDPAddr{IP: net.ParseIP("fd00::9"), Port: 40000}, standInPort{protoUDP, 53}),
		"fence-trial: each clause and each verdict": trial(
			fenceSeen{Name: "out", Clause: clauseOutside, Verdict: verdictHolds, How: "timeout"},
			fenceSeen{Name: "other tcp/443", Clause: clauseOther, Verdict: verdictBroken, Answered: true, How: "connected",
				FirstMs: &first, LastMs: &last, AtEnd: true},
			fenceSeen{Name: "own tcp/443", Clause: clauseOwn, Verdict: verdictUnread, How: "no socket"}),
		"fence-trial: a result that is too large for a termination message": trial(large),
		"function-trial: each result of a call, and a thing that the pod holds": function(functionResult{
			Dials: []fenceSeen{{Name: "out", Clause: clauseOutside, Verdict: verdictHolds, How: "timeout"}},
			Calls: []syscallfilter.Call{{Call: syscallfilter.CallVsock, Result: syscallfilter.Refused},
				{Call: syscallfilter.CallSocketcall32, Result: syscallfilter.Untried, Why: "arm64 does not have this call"},
				{Call: syscallfilter.CallUnshare, Result: syscallfilter.Allowed},
				{Call: syscallfilter.CallClone3, Result: syscallfilter.Unread, Why: "invalid argument"}},
			Holds: []string{"the variable JR2_TOKEN"}}),
		"function-trial: nothing dialed, asked or held": function(functionResult{
			Dials: []fenceSeen{}, Calls: []syscallfilter.Call{}, Holds: []string{}}),
	}

	raw, err := os.ReadFile("../../../cli/testdata/trial-lines.cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Cases []struct{ Program, Name, Line string }
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	for _, c := range file.Cases {
		if !strings.HasPrefix(c.Program, "fence-") && c.Program != "function-trial" {
			continue
		}
		name := c.Program + ": " + c.Name
		got, ok := printed[name]
		if !ok {
			t.Errorf("%s: this test does not print the case", name)
		} else if got != c.Line {
			t.Errorf("%s: the program prints\n%s\nand the file has\n%s", name, got, c.Line)
		}
		delete(printed, name)
	}
	for name := range printed {
		t.Errorf("%s: the file has no such case", name)
	}
}
