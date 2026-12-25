/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

// Package logline makes the log lines of jr2 in the log form (ADR-0087): one line is a family and
// key=value pairs, and nothing else.
//
//	jr2.<family> [level=] [action=|kind=] [run=] <facts> [cut=] [msg=]
//
// The rules:
//
//  1. A line starts `jr2.<family>`. A family matches `[a-z][a-z0-9-]*`.
//  2. Then only `key=value` pairs, one space apart. No bare words and no timestamp.
//  3. A key matches `[a-z][a-z0-9_]*` and comes once at most.
//  4. The order: `level=` when the line has one, then `action=` or `kind=` when the line has one,
//     then `run=`, then the facts, then `cut=`, then `msg=`.
//  5. A value is bare only if it is not empty and matches `[A-Za-z0-9._:/@+,*-]+`. Each other value
//     goes in double quotes.
//  6. In quotes: `\"`, `\\`, `\n`, `\r`, `\t`, and `\uXXXX` (lower-case hex) for each other code
//     point outside printable ASCII; a code point above U+FFFF is its UTF-16 pair, `\uXXXX\uXXXX`.
//     Each byte that is not a part of valid UTF-8 becomes `\ufffd`, one for each byte.
//  7. Each value is cut at MaxValueBytes bytes, at a UTF-8 boundary, before the escape. Then
//     `cut=<key>[,<key>]` names the cut keys.
//  8. Every value goes through rules 5 to 7, so a value from a Sandbox, a provider, a remote or a
//     person cannot add a pair or a line.
//
// The family and the keys are words of jr2's code, so a wrong one is a defect of the code, never of
// a value: Line panics, as regexp.MustCompile does on a wrong pattern. A value is never refused. An
// error return would make each call site handle a failure that only a change to the code can cause,
// and a line is one statement.
//
// ONE SOURCE, TWO COPIES. This file is in the custodian module (packages/custodian/internal/logline) and in
// the operator module (packages/operator/internal/logline), byte for byte: the two modules share no code.
// logline_test.go, the same in both, fails when the two differ. Change one, copy it to the other.
// The owner of the form is packages/agent-protocol/src/log-line.ts, and
// packages/agent-protocol/testdata/log-line-vectors.json holds the lines that each implementation must make.
package logline

import (
	"fmt"
	"io"
	"log"
	"math"
	"reflect"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// MaxValueBytes is the most bytes of one value, before the escape (rule 7).
const MaxValueBytes = 300

// Line is the line of family with the pairs kv, in their order, by rules 1 to 8. kv is a key, then
// its value, then the next key, and so on: Line("custodian", "action", "ready", "via", "dns").
//
// A value is a string (its bytes, and invalid UTF-8 becomes U+FFFD), a []byte (bytes as they are,
// which can be invalid UTF-8), an error (its Error text), a fmt.Stringer (its String text), or a
// number of an integer or float kind (its JavaScript spelling, as the TypeScript copy writes it). A
// nil value, or a nil pointer, leaves its pair out of the line.
//
// Line panics when the family or a key is not of the form, when a key comes twice, when the order
// of rule 4 is not kept, when a pair is named `cut` (Line writes it), when kv has no value for its
// last key, or when a value is of another type.
func Line(family string, kv ...any) string {
	if !isFamily(family) {
		panic(fmt.Sprintf("log line: the family %q is not of the form", family))
	}
	if len(kv)%2 != 0 {
		panic(fmt.Sprintf("log line jr2.%s: the key %v has no value", family, kv[len(kv)-1]))
	}
	type pair struct {
		key   string
		value []byte
	}
	present := make([]pair, 0, len(kv)/2)
	seen := make(map[string]bool, len(kv)/2)
	for i := 0; i < len(kv); i += 2 {
		key, ok := kv[i].(string)
		if !ok || !isKey(key) {
			panic(fmt.Sprintf("log line jr2.%s: the key %#v is not of the form", family, kv[i]))
		}
		if key == "cut" {
			panic(fmt.Sprintf("log line jr2.%s: the key cut is written by the log line", family))
		}
		if seen[key] {
			panic(fmt.Sprintf("log line jr2.%s: the key %s comes twice", family, key))
		}
		seen[key] = true
		if b, ok := bytesOf(family, key, kv[i+1]); ok {
			present = append(present, pair{key, b})
		}
	}
	headAt := 0
	if len(present) > 0 && present[0].key == "level" {
		headAt = 1
	}
	runAt := headAt
	if len(present) > headAt && isHead(present[headAt].key) {
		runAt = headAt + 1
	}
	for i, p := range present {
		if p.key == "level" && i != 0 {
			panic(fmt.Sprintf("log line jr2.%s: level= must come first", family))
		}
		if isHead(p.key) && i != headAt {
			panic(fmt.Sprintf("log line jr2.%s: %s= must come first, or after level=", family, p.key))
		}
		if p.key == "run" && i != runAt {
			panic(fmt.Sprintf("log line jr2.%s: run= must come after level=, action= or kind=, or first", family))
		}
		if p.key == "msg" && i != len(present)-1 {
			panic(fmt.Sprintf("log line jr2.%s: msg= must come last", family))
		}
	}

	var b strings.Builder
	b.WriteString("jr2.")
	b.WriteString(family)
	var cut []string
	msg := ""
	for _, p := range present {
		kept := cutAt(p.value, MaxValueBytes)
		if len(kept) < len(p.value) {
			cut = append(cut, p.key)
		}
		word := p.key + "=" + render(kept)
		if p.key == "msg" {
			msg = word
			continue
		}
		b.WriteByte(' ')
		b.WriteString(word)
	}
	if len(cut) > 0 {
		b.WriteString(" cut=")
		b.WriteString(strings.Join(cut, ","))
	}
	if msg != "" {
		b.WriteByte(' ')
		b.WriteString(msg)
	}
	return b.String()
}

// Write writes the line of family and kv, and a newline, to w in one Write. An error of w is
// ignored: a log line has nowhere else to go.
func Write(w io.Writer, family string, kv ...any) {
	_, _ = io.WriteString(w, Line(family, kv...)+"\n")
}

// Parts is a text that can be longer than MaxValueBytes, and whose every byte matters (a program's
// last stderr, for example), as pairs to put in kv: key with its first MaxValueBytes bytes, then
// key2, key3 and so on with the rest, each cut at a UTF-8 boundary. No part is cut by rule 7, so the
// line keeps the whole text; a reader joins the parts in their order. An empty text is one empty
// part.
func Parts(key, text string) []any {
	if text == "" {
		return []any{key, ""}
	}
	var kv []any
	for n := 1; text != ""; n++ {
		// cutAt keeps at least one unit, and a unit is at most utf8.UTFMax bytes.
		part := string(cutAt([]byte(text), MaxValueBytes))
		name := key
		if n > 1 {
			name = key + strconv.Itoa(n)
		}
		kv = append(kv, name, part)
		text = text[len(part):]
	}
	return kv
}

// Logger is a *log.Logger that writes to w with no date and no prefix: the container runtime stamps
// each line. Give it a line of Line: l.Print(logline.Line(...)).
func Logger(w io.Writer) *log.Logger {
	return log.New(w, "", 0)
}

func isFamily(s string) bool {
	if s == "" || !isLower(s[0]) {
		return false
	}
	for i := 1; i < len(s); i++ {
		if c := s[i]; !isLower(c) && !isDigit(c) && c != '-' {
			return false
		}
	}
	return true
}

func isKey(s string) bool {
	if s == "" || !isLower(s[0]) {
		return false
	}
	for i := 1; i < len(s); i++ {
		if c := s[i]; !isLower(c) && !isDigit(c) && c != '_' {
			return false
		}
	}
	return true
}

func isHead(key string) bool { return key == "action" || key == "kind" }
func isLower(c byte) bool    { return c >= 'a' && c <= 'z' }
func isUpper(c byte) bool    { return c >= 'A' && c <= 'Z' }
func isDigit(c byte) bool    { return c >= '0' && c <= '9' }

// bytesOf is the bytes of one value, and false for a value that leaves its pair out.
func bytesOf(family, key string, v any) ([]byte, bool) {
	switch x := v.(type) {
	case nil:
		return nil, false
	case string:
		return []byte(x), true
	case []byte:
		return x, true
	}
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Pointer, reflect.Interface, reflect.Map, reflect.Slice, reflect.Func, reflect.Chan:
		if rv.IsNil() {
			return nil, false
		}
	}
	switch x := v.(type) {
	case error:
		return []byte(x.Error()), true
	case fmt.Stringer:
		return []byte(x.String()), true
	}
	switch rv.Kind() {
	case reflect.String:
		return []byte(rv.String()), true
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return strconv.AppendInt(nil, rv.Int(), 10), true
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return strconv.AppendUint(nil, rv.Uint(), 10), true
	case reflect.Float32, reflect.Float64:
		return []byte(jsNumber(rv.Float())), true
	}
	panic(fmt.Sprintf("log line jr2.%s: the value of %s is a %T, not a value of the form", family, key, v))
}

// jsNumber is JavaScript's String(f): the shortest digits that read back as f, in plain notation
// from 1e-6 up to 1e21 and in exponent notation outside it.
func jsNumber(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	if a := math.Abs(f); a >= 1e-6 && a < 1e21 {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	s := strconv.FormatFloat(f, 'e', -1, 64) // 1.5e-07, 1e+21
	mant, exp, _ := strings.Cut(s, "e")
	sign, digits := exp[:1], strings.TrimLeft(exp[1:], "0")
	return mant + "e" + sign + digits
}

// cutAt is the longest start of b of at most limit bytes that does not end inside a unit of UTF-8: a
// valid encoded code point, or one byte that does not start one.
func cutAt(b []byte, limit int) []byte {
	if len(b) <= limit {
		return b
	}
	end := 0
	for end < len(b) {
		_, n := utf8.DecodeRune(b[end:])
		if end+n > limit {
			break
		}
		end += n
	}
	return b[:end]
}

// isBare is rule 5: these bytes, and at least one of them, give a bare value.
func isBare(b []byte) bool {
	if len(b) == 0 {
		return false
	}
	for _, c := range b {
		if !isLower(c) && !isDigit(c) && !isUpper(c) && !strings.ContainsRune("._:/@+,*-", rune(c)) {
			return false
		}
	}
	return true
}

const hexDigits = "0123456789abcdef"

func hex4(b *strings.Builder, r rune) {
	b.WriteString(`\u`)
	for shift := 12; shift >= 0; shift -= 4 {
		b.WriteByte(hexDigits[(r>>shift)&0xf])
	}
}

// render is rules 5 and 6.
func render(v []byte) string {
	if isBare(v) {
		return string(v)
	}
	var b strings.Builder
	b.WriteByte('"')
	for i := 0; i < len(v); {
		r, n := utf8.DecodeRune(v[i:])
		i += n
		switch {
		case r == '"':
			b.WriteString(`\"`)
		case r == '\\':
			b.WriteString(`\\`)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\r':
			b.WriteString(`\r`)
		case r == '\t':
			b.WriteString(`\t`)
		case r >= 0x20 && r <= 0x7e:
			b.WriteByte(byte(r))
		case r > 0xffff:
			hi, lo := utf16.EncodeRune(r)
			hex4(&b, hi)
			hex4(&b, lo)
		default:
			// An invalid byte decodes as utf8.RuneError, U+FFFD, with n == 1.
			hex4(&b, r)
		}
	}
	b.WriteByte('"')
	return b.String()
}
