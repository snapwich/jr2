// Package scrub takes secret values out of what the Effector returns (ADR-0068). It runs
// last, before an answer is signed, over every string that leaves: an http body, its headers,
// error text.
//
// It matches every secret the Effector holds — not only the ones the current Effect names — in
// three kinds of form: the exact value; its usual encodings (base64 in both alphabets, with and
// without padding, alone or at any offset inside a longer encoded string; percent-encoding;
// JSON-escaped); and what the Effector itself built from it for
// one Effect (the Authorization header it sent, base64(user:password), the url with the secret in
// its path). Each match becomes `[secret:<name>]`.
//
// Not a goal, and the ADR says so: a transformed secret (a hash, a truncation, an encoding not
// listed here), a partial echo, a side channel. The claim is that an Effector does not return a
// secret it holds in the forms it sent or in common encodings.
package scrub

import (
	"bytes"
	"cmp"
	"encoding/base64"
	"encoding/json"
	"maps"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"unicode/utf16"
)

// MinLength is the shortest Effect secret `jr2 up` and the Effector accept: a shorter one
// would match ordinary text, and every match of it would be scrubbed.
const MinLength = 8

// sorts counts the sorts of a form list; a test reads it. Effects build scrubbers at the same
// time, so the count is atomic.
var sorts atomic.Int64

type form struct {
	value string
	name  string
}

// Scrubber holds the forms it replaces, longest first.
type Scrubber struct {
	forms []form
	// byFirst are the forms by their first byte.
	byFirst map[byte][]string
}

// New builds a scrubber for every secret the Effector holds, by name.
func New(secrets map[string]string) *Scrubber {
	s := &Scrubber{}
	seen := map[string]bool{}
	for _, name := range slices.Sorted(maps.Keys(secrets)) {
		s.add(seen, name, secrets[name])
	}
	s.sort()
	return s
}

// With returns a scrubber that also matches what one Effect built: `built` maps each built string
// (an Authorization header value, base64(user:password), a url) to the secret it carries. It holds
// each form one time and sorts one time, so its cost grows with the count of forms and not with
// its square: a server's answer can give a push many built values.
func (s *Scrubber) With(built map[string]string) *Scrubber {
	out := &Scrubber{forms: slices.Clone(s.forms)}
	seen := make(map[string]bool, len(out.forms))
	for _, f := range out.forms {
		seen[f.value] = true
	}
	for _, value := range slices.Sorted(maps.Keys(built)) {
		out.add(seen, built[value], value)
	}
	out.sort()
	return out
}

// add registers value and its encodings under name. A form in seen is held already, under the
// name that registered it first. The caller sorts after the last add.
func (s *Scrubber) add(seen map[string]bool, name, value string) {
	if value == "" {
		return
	}
	for _, f := range Forms(value) {
		if len(f) == 0 || seen[f] {
			continue
		}
		seen[f] = true
		s.forms = append(s.forms, form{value: f, name: name})
	}
}

// sort puts the forms longest first, so a form that contains another is replaced whole. Forms of
// one length are in the order of their bytes, so the order does not depend on a map's order. It also lists
// them by their first byte.
func (s *Scrubber) sort() {
	sorts.Add(1)
	slices.SortFunc(s.forms, func(a, b form) int {
		return cmp.Or(cmp.Compare(len(b.value), len(a.value)), strings.Compare(a.value, b.value))
	})
	s.byFirst = map[byte][]string{}
	for _, f := range s.forms {
		s.byFirst[f.value[0]] = append(s.byFirst[f.value[0]], f.value)
	}
}

// Forms lists one value's forms: exact; base64 (standard and url-safe, padded and not, and the
// value's own characters at each of the three byte offsets inside a longer encoded string);
// percent-encoded as the common encoders spell it; and JSON-escaped as the common encoders spell
// it. An encoding has more than one spelling: which characters an encoder leaves as they are, and
// whether its hex is upper or lower case. A server echoes a secret in its own encoder's spelling,
// so each common spelling is a form.
func Forms(value string) []string {
	raw := []byte(value)
	forms := make([]string, 0, 7+2*len(percentSpellings)+jsonAll)
	forms = append(forms,
		value,
		base64.StdEncoding.EncodeToString(raw),
		base64.RawStdEncoding.EncodeToString(raw),
		base64.URLEncoding.EncodeToString(raw),
		base64.RawURLEncoding.EncodeToString(raw),
		url.QueryEscape(value),
		url.PathEscape(value),
	)
	forms = append(forms, base64Cores(raw, base64.RawStdEncoding)...)
	forms = append(forms, base64Cores(raw, base64.RawURLEncoding)...)
	for _, p := range percentSpellings {
		for _, hex := range []string{upperHex, lowerHex} {
			forms = append(forms, percentEncoded(value, p.keep, p.spacePlus, hex))
		}
	}
	for opts := range jsonAll {
		forms = append(forms, jsonEscaped(value, opts))
	}
	slices.Sort(forms)
	return slices.Compact(forms)
}

// base64Cores are the characters of base64 that hold only the value's own bits, when the value sits
// inside a longer string at a byte offset of 0, 1 or 2 mod 3: a server that base64-encodes a dump
// of the request's headers puts the value at any offset. The characters at each end that also
// hold bits of the bytes before or after the value change with those bytes, so they are left out.
func base64Cores(raw []byte, enc *base64.Encoding) []string {
	cores := make([]string, 0, 3)
	for offset := range 3 {
		encoded := enc.EncodeToString(append(make([]byte, offset), raw...))
		first := (8*offset + 5) / 6         // the first character with no bit of the bytes before
		last := 8 * (offset + len(raw)) / 6 // one past the last character with no bit of the bytes after
		if last > first {
			cores = append(cores, encoded[first:last])
		}
	}
	return cores
}

const (
	upperHex = "0123456789ABCDEF"
	lowerHex = "0123456789abcdef"
)

// percentSpellings are the sets of bytes the common percent-encoders leave as they are. Go's
// QueryEscape and PathEscape are listed in Forms itself.
var percentSpellings = []struct {
	keep      string
	spacePlus bool
}{
	{keep: ""},                   // RFC 3986 unreserved only (Python quote(safe=""), most libraries)
	{keep: "/"},                  // Python quote's default
	{keep: "!'()*"},              // JavaScript encodeURIComponent
	{keep: "!'()*;,/?:@&=+$#"},   // JavaScript encodeURI
	{keep: "*", spacePlus: true}, // application/x-www-form-urlencoded (URLSearchParams)
	{keep: "!$&'()*+,;=:@/"},     // a path's characters (RFC 3986 pchar and "/")
}

// percentEncoded encodes every byte but the unreserved ones and those in keep, in hex.
func percentEncoded(value, keep string, spacePlus bool, hex string) string {
	var b strings.Builder
	for i := 0; i < len(value); i++ {
		c := value[i]
		switch {
		case 'A' <= c && c <= 'Z', 'a' <= c && c <= 'z', '0' <= c && c <= '9',
			c == '-', c == '.', c == '_', c == '~' && !spacePlus:
			b.WriteByte(c)
		case c == ' ' && spacePlus:
			b.WriteByte('+')
		case strings.IndexByte(keep, c) >= 0:
			b.WriteByte(c)
		default:
			b.WriteByte('%')
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&15])
		}
	}
	return b.String()
}

// JSON spellings: each bit is one choice a common JSON encoder makes differently.
const (
	jsonSlash   = 1 << iota // `/` as `\/` (PHP's json_encode)
	jsonHTML                // `<`, `>`, `&` as `\u003c`, `\u003e`, `\u0026` (Go's encoding/json)
	jsonASCII               // every non-ASCII rune as \uXXXX (Python's json.dumps)
	jsonUpper               // \u hex in upper case
	jsonShort               // \b and \f rather than \u0008 and \u000c (JavaScript's JSON.stringify)
	jsonLineSep             // U+2028 and U+2029 as `\u2028` and `\u2029` (Go's encoding/json)
	jsonAll     = 1 << iota
)

// jsonEscaped is the value as it sits inside a JSON string, without the quotes, in one spelling.
func jsonEscaped(value string, opts int) string {
	hex := lowerHex
	if opts&jsonUpper != 0 {
		hex = upperHex
	}
	var b strings.Builder
	u := func(r rune) {
		b.WriteString(`\u`)
		for shift := 12; shift >= 0; shift -= 4 {
			b.WriteByte(hex[(r>>shift)&15])
		}
	}
	for _, r := range value {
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
		case r == '\b' && opts&jsonShort != 0:
			b.WriteString(`\b`)
		case r == '\f' && opts&jsonShort != 0:
			b.WriteString(`\f`)
		case r < 0x20:
			u(r)
		case r == '/' && opts&jsonSlash != 0:
			b.WriteString(`\/`)
		case (r == '<' || r == '>' || r == '&') && opts&jsonHTML != 0:
			u(r)
		case (r == '\u2028' || r == '\u2029') && (opts&jsonLineSep != 0 || opts&jsonASCII != 0):
			u(r)
		case r > 0x7f && opts&jsonASCII != 0:
			if r > 0xffff {
				r1, r2 := utf16.EncodeRune(r)
				u(r1)
				u(r2)
			} else {
				u(r)
			}
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// Replacement is what a match of name becomes.
func Replacement(name string) string { return "[secret:" + name + "]" }

// String scrubs one string.
func (s *Scrubber) String(in string) string {
	for _, f := range s.forms {
		if strings.Contains(in, f.value) {
			in = strings.ReplaceAll(in, f.value, Replacement(f.name))
		}
	}
	return in
}

// Folded scrubs a string that was case-folded before the scrubber saw it — a response header's
// name, which Go canonicalizes and the Effector writes in lower case. It returns the string in
// lower case, each form matched in lower case too.
func (s *Scrubber) Folded(in string) string {
	in = strings.ToLower(in)
	for _, f := range s.forms {
		if folded := strings.ToLower(f.value); strings.Contains(in, folded) {
			in = strings.ReplaceAll(in, folded, Replacement(f.name))
		}
	}
	return in
}

// JSON scrubs every string of a JSON value, each object key included, and writes it again. A
// match is replaced inside the decoded string, so the replacement can never break the JSON. A
// value that is not JSON leaves as one scrubbed JSON string.
func (s *Scrubber) JSON(raw []byte) []byte {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return encode(s.String(string(raw)))
	}
	out := encode(s.value(v))
	if out == nil {
		return encode(s.String(string(raw)))
	}
	return out
}

func (s *Scrubber) value(v any) any {
	switch x := v.(type) {
	case string:
		return s.String(x)
	case []any:
		for i := range x {
			x[i] = s.value(x[i])
		}
		return x
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			key := s.String(k)
			if prev, ok := out[key]; ok {
				// Two keys that scrub to one keep both values.
				out[key] = []any{prev, s.value(val)}
				continue
			}
			out[key] = s.value(val)
		}
		return out
	}
	return v
}

// encode writes v as JSON without HTML escaping, so a string is the bytes the scrubber matched; nil
// when it cannot.
func encode(v any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil
	}
	return bytes.TrimRight(buf.Bytes(), "\n")
}

// Bytes scrubs one byte slice.
func (s *Scrubber) Bytes(in []byte) []byte {
	for _, f := range s.forms {
		v := []byte(f.value)
		if bytes.Contains(in, v) {
			in = bytes.ReplaceAll(in, v, []byte(Replacement(f.name)))
		}
	}
	return in
}

// Stream scrubs a stream that arrives in chunks. It holds back only the bytes that can be the start of a form, at most
// one byte fewer than the longest form, until the next chunk or Flush tells what they are. So each other byte leaves at
// once, and what leaves does not depend on where the chunks were cut.
type Stream struct {
	s *Scrubber
	// pending are the bytes that are held back, as they came. The first `covered` of them are of a match whose
	// replacement left already.
	pending []byte
	covered int
}

// Stream starts a stream scrubber.
func (s *Scrubber) Stream() *Stream { return &Stream{s: s} }

// Write takes one chunk and returns what may leave now, scrubbed.
func (st *Stream) Write(chunk []byte) []byte {
	buf := append(st.pending, chunk...)
	return st.release(buf, st.s.undecided(buf))
}

// Flush returns what is held back, scrubbed. The stream is then empty.
func (st *Stream) Flush() []byte { return st.release(st.pending, len(st.pending)) }

// release gives the bytes of buf before `until`, scrubbed, and holds back the others. Matches that overlap become one
// replacement, so no part of a value stays beside the replacement of another one.
func (st *Stream) release(buf []byte, until int) []byte {
	out := make([]byte, 0, until)
	// The bytes before `at` left, as they are or as a replacement. A match that starts before it overlaps the last one.
	at := st.covered
	for _, m := range st.s.matches(buf, until) {
		if m.from >= at {
			out = append(append(out, buf[at:m.from]...), Replacement(m.name)...)
		}
		at = max(at, m.to)
	}
	if at < until {
		out = append(out, buf[at:until]...)
		at = until
	}
	st.pending, st.covered = slices.Clone(buf[until:]), at-until
	return out
}

// match is where a form is in some bytes.
type match struct {
	from, to int
	name     string
}

// matches gives each match in buf that starts before `until`, in the order of their starts, the longer one first.
func (s *Scrubber) matches(buf []byte, until int) []match {
	var found []match
	for _, f := range s.forms {
		value := []byte(f.value)
		for from := 0; from < until; from++ {
			next := bytes.Index(buf[from:], value)
			if next < 0 || from+next >= until {
				break
			}
			from += next
			found = append(found, match{from: from, to: from + len(value), name: f.name})
		}
	}
	slices.SortStableFunc(found, func(a, b match) int {
		return cmp.Or(cmp.Compare(a.from, b.from), cmp.Compare(b.to, a.to))
	})
	return found
}

// undecided is the first place in buf from which the bytes to its end are the start of a longer form, or the length of
// buf.
func (s *Scrubber) undecided(buf []byte) int {
	if len(s.forms) == 0 {
		return len(buf)
	}
	for i := max(0, len(buf)-len(s.forms[0].value)+1); i < len(buf); i++ {
		for _, form := range s.byFirst[buf[i]] {
			if len(form) > len(buf)-i && form[:len(buf)-i] == string(buf[i:]) {
				return i
			}
		}
	}
	return len(buf)
}
