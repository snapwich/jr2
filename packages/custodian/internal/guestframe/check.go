package guestframe

import (
	"math"
	"regexp"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"

	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// The wire types that the definition uses.
const (
	wireVarint = 0
	wireBytes  = 2
)

// maxSafe is the largest safe integer of JavaScript: a limit outside it is no limit (limit.proto).
const maxSafe = 1<<53 - 1

// Check reads message as one message of desc, and finds each wrong shape and each wrong value in it, at any
// depth, by the definition alone (guest.proto). It reads the bytes and not a decoded message, because a decode
// loses what it must find: a decoder takes the last of two values, drops an unknown field of a map's entry, cuts
// a number that is too large, and makes an object of each item of a list that is too long.
//
// Nil: a decode of message gives each field that the definition names, once, inside its limit. A refusal of a
// wrong value says that no shape in the whole message is wrong, and has the path of each wrong value.
//
// The entry of a map is no message of its own: its limits are the map's. Check refuses its descriptor with NoLimit.
func Check(desc protoreflect.MessageDescriptor, message []byte) *Refusal {
	if desc.IsMapEntry() {
		return refuse(NoLimit, "")
	}
	c := &check{}
	if _, r := c.message(rulesOf(desc), message, "", nil); r != nil {
		return r
	}
	if len(c.values) > 0 {
		return &Refusal{Class: WrongValue, Paths: c.values}
	}
	return nil
}

// check is one run of Check: the paths of the wrong values so far, each once. The definition names a bounded
// number of paths, so the list is bounded too.
type check struct{ values []string }

func (c *check) wrongValue(path string) {
	if !slices.Contains(c.values, path) {
		c.values = append(c.values, path)
	}
}

// rule is what the definition says of one field.
type rule struct {
	field protoreflect.FieldDescriptor
	name  string
	// limit is the limit of the field, or nil: a bool, an enum or a message.
	limit *guestpb.Limit
	// slot is the field's place in the count of what a message holds: its own, or that of its `oneof`.
	slot int
}

// rules are the rules of one message.
type rules struct {
	fields map[protoreflect.FieldNumber]*rule
	// slots are the names of the fields and of the `oneof`s that must be there; "" for a list and a map.
	slots []string
	// noLimit is the name of a field that needs a limit and has none, or "".
	noLimit string
}

// known holds the rules of each message, which are made one time from the definition.
var known sync.Map // protoreflect.FullName -> *rules

func rulesOf(desc protoreflect.MessageDescriptor) *rules {
	if r, ok := known.Load(desc.FullName()); ok {
		return r.(*rules)
	}
	fields := desc.Fields()
	out := &rules{fields: map[protoreflect.FieldNumber]*rule{}}
	oneofs := map[protoreflect.FullName]int{}
	for i := range fields.Len() {
		f := fields.Get(i)
		r := &rule{field: f, name: string(f.Name()), slot: len(out.slots), limit: limitOf(f)}
		// The two fields of a map's entry have no option of their own: the map's limit is theirs (check.message).
		if out.noLimit == "" && !desc.IsMapEntry() && !limited(f, r.limit) {
			out.noLimit = r.name
		}
		out.fields[f.Number()] = r
		one := f.ContainingOneof()
		switch {
		case f.IsList() || f.IsMap():
			out.slots = append(out.slots, "")
		case one == nil:
			out.slots = append(out.slots, r.name)
		default:
			slot, there := oneofs[one.FullName()]
			if !there {
				slot = len(out.slots)
				oneofs[one.FullName()] = slot
				out.slots = append(out.slots, string(one.Name()))
			}
			r.slot = slot
		}
	}
	known.Store(desc.FullName(), out)
	return out
}

// LimitOf is the limit that the definition states for the field name of m, for a writer that makes a value fit. It is
// nil for a field with none.
func LimitOf(m proto.Message, name protoreflect.Name) *guestpb.Limit {
	return limitOf(m.ProtoReflect().Descriptor().Fields().ByName(name))
}

func limitOf(f protoreflect.FieldDescriptor) *guestpb.Limit {
	if !proto.HasExtension(f.Options(), guestpb.E_Limit) {
		return nil
	}
	return proto.GetExtension(f.Options(), guestpb.E_Limit).(*guestpb.Limit)
}

// limited says whether limit states all that a value of f needs.
func limited(f protoreflect.FieldDescriptor, limit *guestpb.Limit) bool {
	if f.IsMap() {
		return limit != nil && limit.MaxItems != nil && limitedValue(f.MapKey().Kind(), limit.Key) &&
			limitedValue(f.MapValue().Kind(), limit)
	}
	if f.IsList() && (limit == nil || limit.MaxItems == nil || wireOf(f.Kind()) != wireBytes) {
		// A list of numbers is packed: the definition has none, and the check reads none.
		return false
	}
	return limitedValue(f.Kind(), limit)
}

func limitedValue(kind protoreflect.Kind, limit *guestpb.Limit) bool {
	switch kind {
	case protoreflect.BoolKind, protoreflect.EnumKind, protoreflect.MessageKind:
		return true
	case protoreflect.Int32Kind, protoreflect.Uint32Kind, protoreflect.Int64Kind, protoreflect.Uint64Kind:
		return limit != nil && limit.Min != nil && limit.Max != nil && *limit.Min >= -maxSafe && *limit.Max <= maxSafe
	case protoreflect.StringKind:
		return limit != nil && limit.MaxBytes != nil && (limit.Kind == nil || textKinds[*limit.Kind] != nil)
	case protoreflect.BytesKind:
		return limit != nil && limit.MaxBytes != nil
	default:
		return false
	}
}

func wireOf(kind protoreflect.Kind) uint64 {
	switch kind {
	case protoreflect.StringKind, protoreflect.BytesKind, protoreflect.MessageKind:
		return wireBytes
	default:
		return wireVarint
	}
}

// message checks one message, whose path is path. entry is nil, or the limit of the map whose entry the message
// is: then the path is the map's, and message gives the bytes of the entry's key.
//
//nolint:gocyclo // one pass over the fields, with one refusal in each branch
func (c *check) message(rs *rules, b []byte, path string, entry *guestpb.Limit) ([]byte, *Refusal) {
	if rs.noLimit != "" {
		return nil, refuse(NoLimit, join(path, rs.noLimit))
	}
	var key []byte
	seen := make([]uint32, len(rs.slots))
	var keys map[int]map[string]struct{}
	for len(b) > 0 {
		tag, n := varint(b)
		if n == 0 || tag > math.MaxUint32 {
			return nil, refuse(WrongBytes, path)
		}
		b = b[n:]
		r := rs.fields[protoreflect.FieldNumber(tag>>3)]
		if r == nil {
			return nil, refuse(Unknown, path)
		}
		at, limit := join(path, r.name), r.limit
		isKey := entry != nil && r.field.Number() == 1
		if isKey {
			limit = entry.Key
		} else if entry != nil {
			at, limit = path, entry
		}
		if tag&7 != wireOf(r.field.Kind()) {
			return nil, refuse(WrongBytes, at)
		}
		v, n := varint(b)
		if n == 0 {
			return nil, refuse(WrongBytes, at)
		}
		raw := b[:n]
		b = b[n:]
		if tag&7 == wireBytes {
			if v > uint64(len(b)) {
				return nil, refuse(WrongBytes, at)
			}
			raw, b = b[:v], b[v:]
		}
		if isKey {
			key = raw
		}
		if rs.slots[r.slot] != "" && seen[r.slot] > 0 {
			return nil, refuse(Twice, at)
		}
		seen[r.slot]++
		if !r.field.IsMap() {
			if ref := c.value(r.field, limit, v, raw, at); ref != nil {
				return nil, ref
			}
			if r.field.IsList() && seen[r.slot] > limit.GetMaxItems() {
				c.wrongValue(at)
			}
			continue
		}
		k, ref := c.message(rulesOf(r.field.Message()), raw, at, limit)
		if ref != nil {
			return nil, ref
		}
		if keys == nil {
			keys = map[int]map[string]struct{}{}
		}
		if keys[r.slot] == nil {
			keys[r.slot] = map[string]struct{}{}
		}
		if _, there := keys[r.slot][string(k)]; there {
			return nil, refuse(Twice, at)
		}
		if seen[r.slot] > limit.GetMaxItems() {
			// The keys after the most that the map may have are not kept: the message is refused already.
			c.wrongValue(at)
			continue
		}
		keys[r.slot][string(k)] = struct{}{}
	}
	for slot, name := range rs.slots {
		if name == "" || seen[slot] > 0 {
			continue
		}
		if entry != nil && slot == 1 {
			return nil, refuse(Absent, path)
		}
		return nil, refuse(Absent, join(path, name))
	}
	return key, nil
}

// value checks one value of f, which is not a map: the number v, or the bytes raw.
func (c *check) value(f protoreflect.FieldDescriptor, limit *guestpb.Limit, v uint64, raw []byte, at string) *Refusal {
	number := int64(v)
	switch f.Kind() {
	case protoreflect.BoolKind:
		if v > 1 {
			return refuse(WrongBytes, at)
		}
	case protoreflect.EnumKind:
		if number != int64(int32(number)) {
			return refuse(WrongBytes, at)
		}
		if number == 0 || f.Enum().Values().ByNumber(protoreflect.EnumNumber(number)) == nil {
			return refuse(WrongEnum, at)
		}
	case protoreflect.Int32Kind, protoreflect.Uint32Kind, protoreflect.Int64Kind, protoreflect.Uint64Kind:
		if f.Kind() == protoreflect.Int32Kind && number != int64(int32(number)) ||
			f.Kind() == protoreflect.Uint32Kind && v > math.MaxUint32 {
			return refuse(WrongBytes, at)
		}
		if f.Kind() == protoreflect.Uint64Kind && v > math.MaxInt64 || number < limit.GetMin() || number > limit.GetMax() {
			c.wrongValue(at)
		}
	case protoreflect.StringKind:
		if !utf8.Valid(raw) {
			return refuse(WrongBytes, at)
		}
		if !fits(raw, limit) || !textFits(raw, limit) {
			c.wrongValue(at)
		}
	case protoreflect.BytesKind:
		if !fits(raw, limit) {
			c.wrongValue(at)
		}
	default: // A message: rulesOf refuses each other kind (limitedValue).
		_, ref := c.message(rulesOf(f.Message()), raw, at, nil)
		return ref
	}
	return nil
}

func fits(raw []byte, limit *guestpb.Limit) bool {
	return uint64(len(raw)) >= uint64(limit.GetMinBytes()) && uint64(len(raw)) <= uint64(limit.GetMaxBytes())
}

// textFits says whether a text is inside the limits that only a text has.
func textFits(raw []byte, limit *guestpb.Limit) bool {
	return (limit.MaxJsonBytes == nil || jsonBytes(raw) <= uint64(*limit.MaxJsonBytes)) &&
		(limit.Kind == nil || textKinds[*limit.Kind](string(raw)))
}

// jsonBytes is the length of a text as JSON text, its quotes not counted (limit.proto).
func jsonBytes(raw []byte) uint64 {
	n := uint64(len(raw))
	for _, c := range raw {
		switch {
		case c == '"' || c == '\\' || c >= '\b' && c <= '\r' && c != '\v':
			n++
		case c < 0x20:
			n += 5
		}
	}
	return n
}

func join(path, name string) string {
	if path == "" {
		return name
	}
	return path + "." + name
}

// varint reads the number at the start of b, and gives its value and its length in bytes. 0: b does not start
// with a number, or it is not written in its shortest form, which is the one form that a writer uses.
func varint(b []byte) (uint64, int) {
	var v uint64
	for i, c := range b {
		if i == 9 && c > 1 {
			return 0, 0
		}
		v |= uint64(c&0x7f) << (7 * i)
		if c < 0x80 {
			if c == 0 && i > 0 {
				return 0, 0
			}
			return v, i + 1
		}
	}
	return 0, 0
}

var (
	errnoText  = regexp.MustCompile(`^E[A-Z0-9]{1,20}$`)
	signalText = regexp.MustCompile(`^SIG[A-Z0-9]{1,10}$`)
	secretText = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9._-]*$`)
)

// textKinds says for each TextKind whether a text is of it. The words of each kind are in limit.proto.
var textKinds = map[guestpb.TextKind]func(string) bool{
	guestpb.TextKind_TEXT_KIND_NO_NUL:              noNUL,
	guestpb.TextKind_TEXT_KIND_ABSOLUTE_PATH:       func(s string) bool { return noNUL(s) && strings.HasPrefix(s, "/") },
	guestpb.TextKind_TEXT_KIND_CLEAN_ABSOLUTE_PATH: cleanAbsolute,
	guestpb.TextKind_TEXT_KIND_RELATIVE_PATH:       relative,
	guestpb.TextKind_TEXT_KIND_FILE_NAME:           fileName,
	guestpb.TextKind_TEXT_KIND_ENV_NAME:            envName,
	guestpb.TextKind_TEXT_KIND_ERRNO:               errnoText.MatchString,
	guestpb.TextKind_TEXT_KIND_SIGNAL_NAME:         signalText.MatchString,
	guestpb.TextKind_TEXT_KIND_SECRET_NAME:         secretText.MatchString,
}

func fileName(s string) bool { return relative(s) && !strings.Contains(s, "/") }

func envName(s string) bool { return s != "" && !strings.ContainsAny(s, "=\x00") }

func noNUL(s string) bool { return !strings.Contains(s, "\x00") }

func cleanAbsolute(s string) bool {
	rest, ok := strings.CutPrefix(s, "/")
	return ok && (rest == "" || relative(rest))
}

func relative(s string) bool {
	for part := range strings.SplitSeq(s, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return noNUL(s)
}
