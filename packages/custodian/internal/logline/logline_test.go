/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

// The log form (ADR-0087): the vectors that each implementation is held to, the claim that no value
// can break a line, and the claim that the copies in the custodian and operator modules are the same.
// This file is the same in both modules.

package logline

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

// root is the root of the repository: the first folder above this package that has pnpm-workspace.yaml. The two
// modules can be at different depths, and this file is the same in both.
var root = checkout()

func checkout() string {
	dir := ".."
	for range 6 {
		if _, err := os.Stat(filepath.Join(dir, "pnpm-workspace.yaml")); err == nil {
			return dir
		}
		dir = filepath.Join("..", dir)
	}
	panic("no pnpm-workspace.yaml above this package: these tests run in a checkout of jr2")
}

type vector struct {
	Name   string              `json:"name"`
	Family string              `json:"family"`
	Pairs  [][]json.RawMessage `json:"pairs"`
	Line   string              `json:"line"`
}

func readVectors(t *testing.T) (lines, refused []vector) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(root, "packages", "orchestrator", "test", "lib", "log-line-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v struct{ Lines, Refused []vector }
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Lines) == 0 || len(v.Refused) == 0 {
		t.Fatal("the vectors file has no vectors")
	}
	return v.Lines, v.Refused
}

// kvOf is a vector's pairs as Line takes them: a string, a number (float64, as JSON gives it), bytes
// for {"hex": …}, and nil for null.
func kvOf(t *testing.T, v vector) []any {
	t.Helper()
	kv := make([]any, 0, 2*len(v.Pairs))
	for _, p := range v.Pairs {
		var key string
		if err := json.Unmarshal(p[0], &key); err != nil {
			t.Fatal(err)
		}
		var val any
		if err := json.Unmarshal(p[1], &val); err != nil {
			t.Fatal(err)
		}
		if m, ok := val.(map[string]any); ok {
			b, err := hex.DecodeString(m["hex"].(string))
			if err != nil {
				t.Fatal(err)
			}
			val = b
		}
		kv = append(kv, key, val)
	}
	return kv
}

func panics(f func()) (did bool) {
	defer func() { did = recover() != nil }()
	f()
	return false
}

func TestTheVectors(t *testing.T) {
	lines, refused := readVectors(t)
	for _, v := range lines {
		t.Run(v.Name, func(t *testing.T) {
			if got := Line(v.Family, kvOf(t, v)...); got != v.Line {
				t.Fatalf("got  %s\nwant %s", got, v.Line)
			}
		})
	}
	for _, v := range refused {
		t.Run("refused: "+v.Name, func(t *testing.T) {
			if !panics(func() { Line(v.Family, kvOf(t, v)...) }) {
				t.Fatal("the line is made")
			}
		})
	}
}

func TestANumberOfEachKindIsItsJavaScriptSpelling(t *testing.T) {
	type size uint64
	for _, c := range []struct {
		v    any
		want string
	}{
		{137, "137"}, {int64(-1), "-1"}, {uint8(0), "0"}, {size(1 << 40), "1099511627776"},
		{0.5, "0.5"}, {1.5e-7, "1.5e-7"}, {1e21, "1e+21"}, {123456789012.0, "123456789012"}, {math.Copysign(0, -1), "0"},
	} {
		if got := Line("t", "v", c.v); got != "jr2.t v="+c.want {
			t.Errorf("%T %v: %s", c.v, c.v, got)
		}
	}
}

type stringer struct{}

func (stringer) String() string { return "a b" }

func TestAnErrorAStringerAndANilValue(t *testing.T) {
	var nilErr *os.PathError
	got := Line("t", "kind", nil, "run", "r", "error", errors.New("no such file"), "s", stringer{},
		"d", 1500*time.Millisecond, "gone", nilErr)
	if want := `jr2.t run=r error="no such file" s="a b" d=1.5s`; got != want {
		t.Fatalf("got %s, want %s", got, want)
	}
}

func TestAWrongCallPanics(t *testing.T) {
	for name, kv := range map[string][]any{
		"a key with no value":     {"a"},
		"a key that is not text":  {1, "a"},
		"a value of another type": {"v", struct{}{}},
		"a value of a slice":      {"v", []string{"a"}},
	} {
		if !panics(func() { Line("t", kv...) }) {
			t.Errorf("%s: the line is made", name)
		}
	}
}

func TestWriteAndLoggerWriteOneLineWithNoDate(t *testing.T) {
	var b bytes.Buffer
	Write(&b, "t", "action", "ready")
	Logger(&b).Print(Line("t", "action", "stop"))
	if got := b.String(); got != "jr2.t action=ready\njr2.t action=stop\n" {
		t.Fatalf("%q", got)
	}
}

// partsVector is one entry of the vectors' `parts`: a text (Lead, then Unit Times times, then Tail)
// and the byte lengths of the parts that it is split into.
type partsVector struct {
	Name  string `json:"name"`
	Key   string `json:"key"`
	Lead  string `json:"lead"`
	Unit  string `json:"unit"`
	Times int    `json:"times"`
	Tail  string `json:"tail"`
	Bytes []int  `json:"bytes"`
}

func TestThePartsVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(root, "packages", "orchestrator", "test", "lib", "log-line-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v struct{ Parts []partsVector }
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Parts) == 0 {
		t.Fatal("the vectors file has no parts")
	}
	for _, p := range v.Parts {
		t.Run(p.Name, func(t *testing.T) {
			text := p.Lead + strings.Repeat(p.Unit, p.Times) + p.Tail
			kv := Parts(p.Key, text)
			if len(kv) != 2*len(p.Bytes) {
				t.Fatalf("%d parts, want %d", len(kv)/2, len(p.Bytes))
			}
			var joined strings.Builder
			for i, want := range p.Bytes {
				key := p.Key
				if i > 0 {
					key += strconv.Itoa(i + 1)
				}
				part := kv[2*i+1].(string)
				if kv[2*i] != key || len(part) != want {
					t.Fatalf("part %d is %v with %d bytes, want %s with %d", i+1, kv[2*i], len(part), key, want)
				}
				joined.WriteString(part)
			}
			if joined.String() != text {
				t.Fatal("the parts do not join to the text")
			}
		})
	}
}

func TestPartsKeepTheWholeOfALongText(t *testing.T) {
	if got := Line("t", Parts("stderr", "short")...); got != "jr2.t stderr=short" {
		t.Fatalf("a short text: %q", got)
	}
	cause := " fatal: bad object deadbeef"
	long := strings.Repeat("progress é ", 90) + cause
	line := Line("t", append([]any{"action", "x"}, Parts("stderr", long)...)...)
	keys, values := parse(t, line)
	if strings.Contains(line, "cut=") || strings.Join(keys, " ") != "action stderr stderr2 stderr3 stderr4" {
		t.Fatalf("%q", line)
	}
	if strings.Join(values[1:], "") != long || !strings.HasSuffix(line, `deadbeef"`) {
		t.Fatalf("the parts do not join to the text: %q", line)
	}
	// Invalid UTF-8 at a bound: each part still ends at a unit, so no byte is lost or made.
	if got := Parts("e", strings.Repeat("a", MaxValueBytes-1)+"\xff\xfe"); len(got) != 4 || got[1].(string)+got[3].(string) !=
		strings.Repeat("a", MaxValueBytes-1)+"\xff\xfe" {
		t.Fatalf("%q", got)
	}
}

var (
	pairWord = regexp.MustCompile(`^ ([a-z][a-z0-9_]*)=("(?:[ !#-\[\]-~]|\\["\\nrt]|\\u[0-9a-f]{4})*"|[A-Za-z0-9._:/@+,*-]+)`)
	escape   = regexp.MustCompile(`\\(["\\nrt]|ud[89ab][0-9a-f]{2}\\ud[c-f][0-9a-f]{2}|u[0-9a-f]{4})`)
)

// parse reads a line back: its pairs, with each quoted value unescaped (a UTF-16 pair as two units).
func parse(t *testing.T, line string) (keys []string, values []string) {
	t.Helper()
	rest, ok := strings.CutPrefix(line, "jr2.t")
	if !ok {
		t.Fatalf("no family: %q", line)
	}
	for rest != "" {
		m := pairWord.FindStringSubmatch(rest)
		if m == nil {
			t.Fatalf("not a pair at %q", rest)
		}
		rest = rest[len(m[0]):]
		v := m[2]
		if strings.HasPrefix(v, `"`) {
			v = escape.ReplaceAllStringFunc(v[1:len(v)-1], func(e string) string {
				switch e[1] {
				case 'n':
					return "\n"
				case 'r':
					return "\r"
				case 't':
					return "\t"
				case 'u':
					hi, _ := strconv.ParseUint(e[2:6], 16, 16)
					if len(e) == 12 {
						lo, _ := strconv.ParseUint(e[8:], 16, 16)
						return string(utf16.DecodeRune(rune(hi), rune(lo)))
					}
					return string(rune(hi))
				}
				return e[1:]
			})
		}
		keys, values = append(keys, m[1]), append(values, v)
	}
	return keys, values
}

func TestNoValueOfRandomBytesAddsAPairOrALine(t *testing.T) {
	seed := uint32(7)
	next := func() int { seed = (seed*1103515245 + 12345) & 0x7fffffff; return int(seed) }
	// Bytes that are likely to make trouble: quotes, backslashes, spaces, `=`, controls, the starts of
	// multi-byte sequences, and continuation bytes.
	pool := []byte{0x22, 0x5c, 0x20, 0x3d, 0x0a, 0x0d, 0x00, 0x7f, 0x61, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f,
		0x80, 0xff}
	for range 2000 {
		n := next() % 340
		v := make([]byte, n)
		for i := range v {
			v[i] = pool[next()%len(pool)]
		}
		line := Line("t", "kind", "k", "v", v, "msg", "m")
		if strings.ContainsAny(line, "\n\r") {
			t.Fatalf("two lines: %q", line)
		}
		keys, values := parse(t, line)
		want := "kind v msg"
		if n > MaxValueBytes {
			want = "kind v cut msg"
		}
		if strings.Join(keys, " ") != want {
			t.Fatalf("the keys %v of %q", keys, line)
		}
		if n <= MaxValueBytes && utf8.Valid(v) && values[1] != string(v) {
			t.Fatalf("valid UTF-8 does not read back as itself: %q", line)
		}
	}
}

// TestTheCopiesInTheTwoModulesAreTheSame: the custodian and operator modules share no code, so each
// holds this package, and the two must be the same byte for byte.
func TestTheCopiesInTheTwoModulesAreTheSame(t *testing.T) {
	for _, file := range []string{"logline.go", "logline_test.go"} {
		a, errA := os.ReadFile(filepath.Join(root, "packages", "custodian", "internal", "logline", file))
		b, errB := os.ReadFile(filepath.Join(root, "packages", "operator", "internal", "logline", file))
		if errA != nil || errB != nil {
			t.Fatalf("%s: %v %v", file, errA, errB)
		}
		if !bytes.Equal(a, b) {
			t.Errorf("packages/custodian/internal/logline/%s and packages/operator/internal/logline/%s differ: copy one to the other",
				file, file)
		}
	}
}
