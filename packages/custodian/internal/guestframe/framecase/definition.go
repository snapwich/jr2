package framecase

import (
	"encoding/hex"
	"fmt"
	"math"
	"strings"

	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// FromDefinition makes cases for every field of ToGuest and of FromGuest, at any depth, from the definition alone:
// the field absent, twice, of another type, and with an unknown field beside it; each number and each length at its
// limit and one past it; each enum value, 0 and one with no name; each text kind with texts that are not of it. So a
// new message or a new field has its cases with no word here.
func FromDefinition() []Case {
	var out []Case
	for _, m := range []proto.Message{&guestpb.ToGuest{}, &guestpb.FromGuest{}} {
		desc := m.ProtoReflect().Descriptor()
		for _, v := range ofMessage(desc) {
			c := Case{Name: string(desc.Name()) + v.name, Message: string(desc.Name()), Pieces: v.pieces, Verdict: v.verdict}
			if v.verdict != Accept {
				c.Paths = []string{v.path}
			}
			out = append(out, c)
		}
	}
	return out
}

// variant is one way to write a value, a field or a message, and what the check says of it.
type variant struct {
	name    string
	pieces  []Piece
	verdict string
	path    string
}

func good(name string, pieces ...Piece) variant {
	return variant{name: name, pieces: pieces, verdict: Accept}
}

func bad(class guestframe.Class, path, name string, pieces ...Piece) variant {
	return variant{name: name, pieces: pieces, verdict: string(class), path: path}
}

// at puts v, a variant of what is beneath path, into its place.
func (v variant) at(name, path string, wrap func([]Piece) []Piece) variant {
	v.name = name + v.name
	v.pieces = wrap(v.pieces)
	if v.verdict != Accept {
		v.path = strings.TrimSuffix(path+"."+v.path, ".")
	}
	return v
}

func raw(b []byte) Piece { return Piece{Hex: hex.EncodeToString(b)} }

func text(s string) Piece { return raw([]byte(s)) }

func varint(v uint64) Piece { return raw(protowire.AppendVarint(nil, v)) }

func size(pieces []Piece) int {
	n := 0
	for _, p := range pieces {
		n += len(p.Hex) / 2 * max(p.Times, 1)
	}
	return n
}

func join(lists ...[]Piece) []Piece {
	var out []Piece
	for _, l := range lists {
		out = append(out, l...)
	}
	return out
}

// sized is pieces with their length before them.
func sized(pieces []Piece) []Piece { return join([]Piece{varint(uint64(size(pieces)))}, pieces) }

func isBytes(kind protoreflect.Kind) bool {
	return kind == protoreflect.StringKind || kind == protoreflect.BytesKind || kind == protoreflect.MessageKind
}

// field is one field with value, which is a number or, for a kind of bytes, the bytes with no length.
func field(number protoreflect.FieldNumber, kind protoreflect.Kind, value []Piece) []Piece {
	if isBytes(kind) {
		return join([]Piece{varint(uint64(number)<<3 | 2)}, sized(value))
	}
	return join([]Piece{varint(uint64(number) << 3)}, value)
}

// slot is one thing that a message must have, or a list or a map: a good one, and each variant of it.
type slot struct {
	good     []Piece
	variants []variant
}

func ofMessage(desc protoreflect.MessageDescriptor) []variant {
	var slots []slot
	for i := range desc.Fields().Len() {
		f := desc.Fields().Get(i)
		one := f.ContainingOneof()
		switch {
		case f.IsMap():
			slots = append(slots, ofMap(f))
		case f.IsList():
			slots = append(slots, ofList(f))
		case one == nil:
			slots = append(slots, ofField(f))
		case one.Fields().Get(0) == f:
			slots = append(slots, ofOneof(one))
		}
	}
	whole := func(but int, with []Piece) []Piece {
		var out []Piece
		for i, s := range slots {
			if i == but {
				out = join(out, with)
			} else {
				out = join(out, s.good)
			}
		}
		return out
	}
	base := whole(-1, nil)
	unknown := field(1000, protoreflect.BoolKind, []Piece{varint(1)})
	out := []variant{
		good("", base...),
		bad(guestframe.Unknown, "", " with an unknown field after", join(base, unknown)...),
		bad(guestframe.Unknown, "", " with an unknown field before", join(unknown, base)...),
		bad(guestframe.WrongBytes, "", " with a cut tag after", join(base, []Piece{text("\x80")})...),
	}
	for i, s := range slots {
		for _, v := range s.variants {
			v.pieces = whole(i, v.pieces)
			out = append(out, v)
		}
	}
	return out
}

// sampleOf is a good value of f, with no tag and no length.
func sampleOf(f protoreflect.FieldDescriptor, limit *guestpb.Limit) []Piece {
	for _, v := range ofValue(f, limit) {
		if v.verdict == Accept {
			return v.pieces
		}
	}
	panic("the definition gives no good value of " + string(f.FullName()))
}

func limitOf(f protoreflect.FieldDescriptor) *guestpb.Limit {
	limit, _ := proto.GetExtension(f.Options(), guestpb.E_Limit).(*guestpb.Limit)
	return limit
}

// present are the variants of a field that is there: its values, two of it, and it with another type.
func present(f protoreflect.FieldDescriptor) (sample []Piece, out []variant) {
	name := string(f.Name())
	wrap := func(p []Piece) []Piece { return field(f.Number(), f.Kind(), p) }
	sample = wrap(sampleOf(f, limitOf(f)))
	for _, v := range ofValue(f, limitOf(f)) {
		out = append(out, v.at("."+name, name, wrap))
	}
	out = append(out, bad(guestframe.Twice, name, "."+name+" twice", join(sample, sample)...),
		bad(guestframe.WrongBytes, name, "."+name+" with another wire type",
			join([]Piece{varint(uint64(f.Number())<<3 | 5)}, []Piece{text("\x01\x00\x00\x00")})...))
	return sample, out
}

func ofField(f protoreflect.FieldDescriptor) slot {
	sample, variants := present(f)
	name := string(f.Name())
	return slot{good: sample, variants: append(variants, bad(guestframe.Absent, name, "."+name+" absent"))}
}

func ofOneof(one protoreflect.OneofDescriptor) slot {
	name := string(one.Name())
	s := slot{variants: []variant{bad(guestframe.Absent, name, "."+name+" not set")}}
	for i := range one.Fields().Len() {
		f := one.Fields().Get(i)
		sample, variants := present(f)
		s.variants = append(s.variants, variants...)
		if i == 0 {
			s.good = sample
			continue
		}
		s.variants = append(s.variants, bad(guestframe.Twice, string(f.Name()),
			"."+string(f.Name())+" with another member of its oneof", join(s.good, sample)...))
	}
	return s
}

func ofList(f protoreflect.FieldDescriptor) slot {
	name, limit := string(f.Name()), limitOf(f)
	wrap := func(p []Piece) []Piece { return field(f.Number(), f.Kind(), p) }
	item := wrap(sampleOf(f, limit))
	s := slot{good: item, variants: []variant{good("." + name + " empty")}}
	for _, v := range ofValue(f, limit) {
		s.variants = append(s.variants, v.at("."+name, name, wrap))
	}
	// The items are equal, so the list is one piece many times.
	one := Piece{}
	for _, p := range item {
		one.Hex += strings.Repeat(p.Hex, max(p.Times, 1))
	}
	one.Times = int(limit.GetMaxItems())
	more := one
	more.Times++
	s.variants = append(s.variants, good("."+name+" with the most items", one),
		bad(guestframe.WrongValue, name, "."+name+" with one item too many", more))
	return s
}

func ofMap(f protoreflect.FieldDescriptor) slot {
	name, limit := string(f.Name()), limitOf(f)
	keyField, valueField := f.MapKey(), f.MapValue()
	key := field(1, keyField.Kind(), sampleOf(keyField, limit.Key))
	value := field(2, valueField.Kind(), sampleOf(valueField, limit))
	entry := func(parts ...[]Piece) []Piece {
		return field(f.Number(), protoreflect.MessageKind, join(parts...))
	}
	s := slot{good: entry(key, value), variants: []variant{
		good("." + name + " empty"),
		bad(guestframe.Absent, name+".key", "."+name+" with no key", entry(value)...),
		bad(guestframe.Absent, name, "."+name+" with no value", entry(key)...),
		bad(guestframe.Twice, name+".key", "."+name+" with two keys in an entry", entry(key, key, value)...),
		bad(guestframe.Twice, name, "."+name+" with two values in an entry", entry(key, value, value)...),
		bad(guestframe.Twice, name, "."+name+" with a key twice", join(entry(key, value), entry(key, value))...),
		bad(guestframe.Unknown, name, "."+name+" with an unknown field in an entry",
			entry(key, value, field(3, protoreflect.BoolKind, []Piece{varint(1)}))...),
	}}
	for _, v := range ofValue(keyField, limit.Key) {
		s.variants = append(s.variants, v.at("."+name+".key", name+".key", func(p []Piece) []Piece {
			return entry(field(1, keyField.Kind(), p), value)
		}))
	}
	for _, v := range ofValue(valueField, limit) {
		s.variants = append(s.variants, v.at("."+name, name, func(p []Piece) []Piece {
			return entry(key, field(2, valueField.Kind(), p))
		}))
	}
	var most strings.Builder
	add := func(i uint32) {
		for _, p := range entry(field(1, keyField.Kind(), []Piece{text(fmt.Sprintf("k%d", i))}), value) {
			most.WriteString(strings.Repeat(p.Hex, max(p.Times, 1)))
		}
	}
	for i := range limit.GetMaxItems() {
		add(i)
	}
	s.variants = append(s.variants, good("."+name+" with the most items", Piece{Hex: most.String()}))
	add(limit.GetMaxItems())
	s.variants = append(s.variants,
		bad(guestframe.WrongValue, name, "."+name+" with one item too many", Piece{Hex: most.String()}))
	return s
}

// ofValue are the variants of one value of f, with no tag and no length. The first one that is good is the sample.
func ofValue(f protoreflect.FieldDescriptor, limit *guestpb.Limit) []variant {
	switch kind := f.Kind(); kind {
	case protoreflect.BoolKind:
		return []variant{good(" = false", varint(0)), good(" = true", varint(1)),
			bad(guestframe.WrongBytes, "", " = 2", varint(2))}
	case protoreflect.EnumKind:
		return ofEnum(f.Enum().Values())
	case protoreflect.StringKind:
		return ofText(limit)
	case protoreflect.BytesKind:
		return ofBytes(limit)
	case protoreflect.MessageKind:
		return ofMessage(f.Message())
	default:
		return ofNumber(kind, limit)
	}
}

func ofEnum(values protoreflect.EnumValueDescriptors) []variant {
	out := []variant{bad(guestframe.WrongEnum, "", " = 0", varint(0))}
	largest := protoreflect.EnumNumber(0)
	for i := range values.Len() {
		n := values.Get(i).Number()
		largest = max(largest, n)
		if n != 0 {
			out = append(out, good(fmt.Sprintf(" = %d", n), varint(uint64(n))))
		}
	}
	minus := int64(-1)
	return append(out, bad(guestframe.WrongEnum, "", " with no name", varint(uint64(largest)+1)),
		bad(guestframe.WrongEnum, "", " = -1", varint(uint64(minus))),
		bad(guestframe.WrongBytes, "", " above 32 bits", varint(1<<32|1)))
}

func ofNumber(kind protoreflect.Kind, limit *guestpb.Limit) []variant {
	least, most := limit.GetMin(), limit.GetMax()
	out := []variant{
		good(" at its min", varint(uint64(least))), good(" at its max", varint(uint64(most))),
		bad(guestframe.WrongBytes, "", " longer than its shortest form", text("\x80\x00")),
		bad(guestframe.WrongBytes, "", " above 64 bits", text("\xff\xff\xff\xff\xff\xff\xff\xff\xff\x02")),
	}
	past := func(name string, v int64) {
		class := guestframe.WrongValue
		if kind == protoreflect.Uint32Kind && (v < 0 || v > math.MaxUint32) ||
			kind == protoreflect.Int32Kind && v != int64(int32(v)) {
			class = guestframe.WrongBytes
		}
		out = append(out, bad(class, "", name, varint(uint64(v))))
	}
	past(" below its min", least-1)
	past(" above its max", most+1)
	past(" = -1 far below", math.MinInt64)
	return out
}

func ofBytes(limit *guestpb.Limit) []variant {
	fill := func(n uint32) []Piece {
		if n == 0 {
			return nil
		}
		return []Piece{{Hex: "ff", Times: int(n)}}
	}
	out := []variant{good(" at its least length", fill(limit.GetMinBytes())...),
		good(" at its largest length", fill(limit.GetMaxBytes())...),
		bad(guestframe.WrongValue, "", " one byte too long", fill(limit.GetMaxBytes()+1)...)}
	if n := limit.GetMinBytes(); n > 0 {
		out = append(out, bad(guestframe.WrongValue, "", " one byte too short", fill(n-1)...))
	}
	return out
}

// textCases says for each kind how a good text starts, and which texts are not of the kind.
var textCases = map[guestpb.TextKind]struct {
	start string
	wrong []string
	// ascii: the kind has ASCII characters alone.
	ascii bool
}{
	guestpb.TextKind_TEXT_KIND_UNSPECIFIED:   {},
	guestpb.TextKind_TEXT_KIND_NO_NUL:        {wrong: []string{"a\x00b"}},
	guestpb.TextKind_TEXT_KIND_ABSOLUTE_PATH: {start: "/", wrong: []string{"a", "./a", "/a\x00"}},
	guestpb.TextKind_TEXT_KIND_CLEAN_ABSOLUTE_PATH: {start: "/",
		wrong: []string{"a", "//", "/a/", "/a//b", "/./a", "/a/..", "/a\x00"}},
	guestpb.TextKind_TEXT_KIND_RELATIVE_PATH: {
		wrong: []string{"/a", "a/", "a//b", ".", "./a", "..", "a/../b", "a/..", "a\x00"}},
	guestpb.TextKind_TEXT_KIND_FILE_NAME: {wrong: []string{".", "..", "/", "a/b", "a\x00"}},
	guestpb.TextKind_TEXT_KIND_ENV_NAME:  {wrong: []string{"=", "a=b", "a\x00"}},
	guestpb.TextKind_TEXT_KIND_ERRNO: {start: "E", ascii: true,
		wrong: []string{"AA", "Ea", "E_A", "EA\n", "eA", "E\x00"}},
	guestpb.TextKind_TEXT_KIND_SIGNAL_NAME: {start: "SIG", ascii: true,
		wrong: []string{"KILL", "SIGa", "SIG-A", "SIGA\n", "sigA", "SIG\x00"}},
	guestpb.TextKind_TEXT_KIND_SECRET_NAME: {ascii: true,
		wrong: []string{".", ".a", "a/b", "a b", "a\n", "..", "a\x00"}},
}

func ofText(limit *guestpb.Limit) []variant {
	kind, ok := textCases[limit.GetKind()]
	if !ok {
		panic(fmt.Sprintf("textCases has no %s", limit.GetKind()))
	}
	// fill is a text of n bytes, or its start when that is longer: the kind's start, and then unit.
	fill := func(unit string, n int) []Piece {
		if n <= len(kind.start) {
			return []Piece{text(kind.start[:n])}
		}
		p := text(unit)
		p.Times = (n - len(kind.start)) / len(unit)
		return []Piece{text(kind.start), p}
	}
	least, most := int(limit.GetMinBytes()), int(limit.GetMaxBytes())
	out := []variant{good(" at its least length", fill("A", least)...), good(" at its largest length", fill("A", most)...),
		bad(guestframe.WrongValue, "", " one byte too long", fill("A", most+1)...),
		bad(guestframe.WrongBytes, "", " that is not UTF-8", text(kind.start+"\xff")),
		bad(guestframe.WrongBytes, "", " with half of a surrogate pair", text(kind.start+"\xed\xa0\x80"))}
	if least > 0 {
		out = append(out, bad(guestframe.WrongValue, "", " one byte too short", fill("A", least-1)...))
	}
	if !kind.ascii {
		// Fewer characters than the limit, and more bytes.
		out = append(out, bad(guestframe.WrongValue, "", " too long in bytes and not in characters", fill("é", most+2)...),
			good(" with a byte order mark", text(kind.start+"\ufeff")))
	}
	if limit.MaxJsonBytes != nil {
		// A quote is 2 bytes of JSON text, and a character with no short escape is 6.
		n := int(limit.GetMaxJsonBytes()) - len(kind.start)
		many := func(s string, times int) []Piece {
			p := text(s)
			p.Times = times
			return []Piece{text(kind.start), p}
		}
		out = append(out, good(" at its largest length as JSON text", many(`"`, n/2)...),
			bad(guestframe.WrongValue, "", " too long as JSON text", many(`"`, n/2+1)...),
			bad(guestframe.WrongValue, "", " too long as JSON text of 6 bytes", many("\x1f", n/6+1)...))
	}
	for _, w := range kind.wrong {
		out = append(out, bad(guestframe.WrongValue, "", fmt.Sprintf(" = %q", w), text(w)))
	}
	return out
}
