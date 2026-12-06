/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bytes"
	"strings"
	"testing"
)

// FuzzParseRequest: no request makes the check panic, and a request that it
// accepts is ls-refs or fetch within its bounds.
func FuzzParseRequest(f *testing.F) {
	id := strings.Repeat("a", 40)
	f.Add(v2("ls-refs", []string{"agent=git/2.43"}, "peel", "symrefs", "ref-prefix refs/heads/"))
	f.Add(v2("fetch", []string{"object-format=sha1"}, "want "+id, "have "+id, "filter blob:limit=1m", "done"))
	f.Add([]byte("0000"))
	f.Add([]byte("0001000200030004"))
	f.Add([]byte("ffff"))
	lim := DefaultLimits()
	lim.MaxWants, lim.MaxHaves, lim.MaxLines = 5, 5, 50
	f.Fuzz(func(t *testing.T, body []byte) {
		req, err := parseRequest(body, lim)
		if err != nil {
			return
		}
		if req.command != "ls-refs" && req.command != "fetch" {
			t.Fatalf("accepted the command %q", req.command)
		}
		if len(req.wants) > lim.MaxWants {
			t.Fatalf("accepted %d wants", len(req.wants))
		}
		if bytes.Count(body, []byte("filter ")) > 0 && !bytes.Contains(body, []byte("filter blob:")) {
			t.Fatalf("accepted a filter that is not a blob filter: %q", body)
		}
	})
}

func TestTheStaleLineGoesAtTheStartOfThePackfileSection(t *testing.T) {
	answer := string(pktLine("acknowledgments\n")) + string(pktLine("ready\n")) + "0001" +
		string(pktLine("packfile\n")) + string(pktLine("\x01PACK...")) + "0000"
	var out bytes.Buffer
	if err := copyAnswer(&out, strings.NewReader(answer), "warning: jr2: x"); err != nil {
		t.Fatal(err)
	}
	want := string(pktLine("acknowledgments\n")) + string(pktLine("ready\n")) + "0001" +
		string(pktLine("packfile\n")) + string(pktLine("\x02warning: jr2: x\n")) + string(pktLine("\x01PACK...")) + "0000"
	if out.String() != want {
		t.Fatalf("got %q\nwant %q", out.String(), want)
	}
	// An answer with no packfile section is copied as it is.
	out.Reset()
	short := string(pktLine("acknowledgments\n")) + "0000"
	_ = copyAnswer(&out, strings.NewReader(short), "warning: jr2: x")
	if out.String() != short {
		t.Fatalf("got %q", out.String())
	}
}

func TestCutKeepsNoControlCharacter(t *testing.T) {
	got := cut("fatal: \x1b[31mred\x1b[0m\r\nline\x07 two\u0085")
	if strings.ContainsAny(got, "\x1b\r\n\x07\u0085") {
		t.Fatalf("cut kept a control character: %q", got)
	}
}
