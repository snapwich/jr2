package proxy

import (
	"encoding/json"
	"testing"
)

// The judge reads a body with its own scan, and the upstream reads it with a JSON parser. A body
// that the scan takes and a parser refuses (or the reverse) is a place where the two could read two
// different requests, so the scan must take exactly the texts that encoding/json takes.
func FuzzJSONScanTakesWhatEncodingJSONTakes(f *testing.F) {
	for _, seed := range []string{
		`{}`, `[]`, `{"a":1}`, `{"a":[1,2,{"b":null}],"c":"d"}`, `{"a":-0.5e+10}`, `{"a":01}`, `{"a":1.}`, `{"a":.5}`,
		`{"a":"\u00e9\ud83d\ude00\n"}`, `{"a":"\x"}`, `{"a":"` + "\x01" + `"}`, `{"a":tru}`, `{"a":nul}`, `{"a" 1}`,
		`{"a":1,}`, `[1,]`, `{,}`, `{"a":1}}`, ` {"a" : [ ] } `, `{"a":"\ud800"}`, `{"a":"` + "\xff" + `"}`, `{"a":-}`,
		`{"a":1e}`, `{"a":--1}`, `{"a":+1}`, `{"a":0x1}`, `{"a":1E5}`, `{"\u0061":1}`, "{\"a\":1\x00}", `{"a":"b"`,
		`"s"`, `1`, `null`, `{"a":{"b":{"c":[[[]]]}}}`, "\ufeff{}", `{"a":1 "b":2}`, `[1 2]`, `{"a":"\u12"}`,
	} {
		f.Add([]byte(seed))
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		s := jsonScan{b: b}
		err := s.skip(0)
		if err == nil {
			s.ws()
			if s.i != len(b) {
				err = errJSON
			}
		}
		if err == errTooDeep {
			t.Skip()
		}
		if got, want := err == nil, json.Valid(b); got != want {
			t.Fatalf("the scan takes %q: %v; encoding/json takes it: %v", b, got, want)
		}
	})
}
