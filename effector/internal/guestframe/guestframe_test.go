package guestframe_test

import (
	"bytes"
	"encoding/binary"
	"errors"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/descriptorpb"

	"github.com/snapwich/jr2/effector/internal/guestframe"
	"github.com/snapwich/jr2/effector/internal/guestframe/framecase"
	"github.com/snapwich/jr2/effector/internal/guestpb"
)

const casesFile = "../../../proto/jr2/guest/v1/testdata/cases.json"

func sharedCases(t testing.TB) []framecase.Case {
	t.Helper()
	cases, err := framecase.Read(casesFile)
	if err != nil || len(cases) == 0 {
		t.Fatalf("%d cases of %s: %v", len(cases), casesFile, err)
	}
	return cases
}

func TestTheSharedCases(t *testing.T) {
	for _, c := range sharedCases(t) {
		if wrong := c.Wrong(); wrong != "" {
			t.Error(wrong)
		}
	}
}

func TestTheCasesOfTheDefinition(t *testing.T) {
	cases := framecase.FromDefinition()
	for _, c := range cases {
		if wrong := c.Wrong(); wrong != "" {
			t.Error(wrong)
		}
	}
	t.Logf("%d cases", len(cases))
}

// Each field of the definition states a limit where it needs one: the check of a message refuses the message
// before it reads a byte when one does not, so an empty message of each type shows it.
func TestEachFieldHasItsLimit(t *testing.T) {
	var walk func(protoreflect.MessageDescriptors)
	walk = func(ms protoreflect.MessageDescriptors) {
		for i := range ms.Len() {
			if ms.Get(i).IsMapEntry() {
				continue
			}
			if r := guestframe.Check(ms.Get(i), nil); r != nil && r.Class == guestframe.NoLimit {
				t.Errorf("%s: %v", ms.Get(i).Name(), r)
			}
			walk(ms.Get(i).Messages())
		}
	}
	walk(guestpb.File_jr2_guest_v1_guest_proto.Messages())
}

func TestAFieldWithNoLimitIsRefused(t *testing.T) {
	m := &descriptorpb.UninterpretedOption_NamePart{NamePart: new("a"), IsExtension: new(true)}
	b, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	r := guestframe.Check(m.ProtoReflect().Descriptor(), b)
	if r == nil || r.Class != guestframe.NoLimit || r.Paths[0] != "name_part" {
		t.Fatalf("got %v", r)
	}
}

func TestAFrameThatIsEncodedIsRead(t *testing.T) {
	m := &guestpb.ToGuest{Call: new(uint32(7)), Frame: &guestpb.ToGuest_Read{
		Read: &guestpb.Read{Path: new("/a"), Max: new(uint64(5))}}}
	frame, err := guestframe.AtGuest.Encode(m)
	if err != nil {
		t.Fatal(err)
	}
	length, r := guestframe.AtGuest.Length([4]byte(frame))
	message := frame[guestframe.LengthBytes:]
	if r != nil || length != len(message) {
		t.Fatalf("length %d, %v", length, r)
	}
	start, r := guestframe.AtGuest.Start(length, message[:min(length, guestframe.StartBytes)])
	if r != nil || start != (guestframe.Start{Call: 7, Kind: "read"}) {
		t.Fatalf("start %v, %v", start, r)
	}
	got := &guestpb.ToGuest{}
	if r := guestframe.Decode(message, got); r != nil || !proto.Equal(got, m) {
		t.Fatalf("got %v, %v", got, r)
	}
}

// StartBytes holds the start of a frame with the largest call number, the largest field number and the largest
// length.
func TestTheStartOfTheLargestFrame(t *testing.T) {
	message := []byte{0x08, 0xff, 0xff, 0xff, 0xff, 0x0f, 0x42} // call, then read_result
	const length = 64 << 20
	message = binary.AppendUvarint(message, length-uint64(len(message))-4)
	if len(message) > guestframe.StartBytes {
		t.Fatalf("the start is %d bytes", len(message))
	}
	if s, r := guestframe.AtHarness.Start(length, message); r != nil || s.Kind != guestframe.KindReadResult {
		t.Fatalf("got %v, %v", s, r)
	}
}

func TestEncodeRefusesWhatItsReaderRefuses(t *testing.T) {
	answer := func(call uint32, size int) *guestpb.FromGuest {
		return &guestpb.FromGuest{Call: &call, Frame: &guestpb.FromGuest_Part{Part: &guestpb.Part{Data: make([]byte, size)}}}
	}
	for name, c := range map[string]struct {
		m     proto.Message
		class guestframe.Class
	}{
		"nothing":         {&guestpb.FromGuest{}, guestframe.WrongLength},
		"no kind":         {&guestpb.FromGuest{Call: new(uint32(1))}, guestframe.WrongFrame},
		"no call":         {&guestpb.FromGuest{Frame: &guestpb.FromGuest_Done{Done: &guestpb.Done{}}}, guestframe.WrongFrame},
		"call 0":          {answer(0, 1), guestframe.WrongFrame},
		"above the bound": {answer(1, 256<<10), guestframe.WrongLength},
	} {
		_, err := guestframe.AtEffector.Encode(c.m)
		var r *guestframe.Refusal
		if !errors.As(err, &r) || r.Class != c.class {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := guestframe.AtHarness.Encode(answer(1, 256<<10)); err != nil {
		t.Errorf("the Harness takes a part of 256 KiB: %v", err)
	}
}

// A wrong value leaves the message decoded: the guest agent answers its call with EINVAL, and the Harness keeps a
// kill whose list is wrong. A wrong shape decodes nothing.
func TestDecodeAfterARefusal(t *testing.T) {
	m := &guestpb.ToGuest{Call: new(uint32(7)), Frame: &guestpb.ToGuest_Signal{Signal: &guestpb.Signal{Name: new("no")}}}
	b, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	got := &guestpb.ToGuest{}
	if r := guestframe.Decode(b, got); r == nil || r.Class != guestframe.WrongValue || got.GetCall() != 7 {
		t.Errorf("a wrong value: %v, %v", r, got)
	}
	got = &guestpb.ToGuest{}
	if r := guestframe.Decode(append(b, 0x08, 0x01), got); r == nil || r.Class != guestframe.Twice || got.Call != nil {
		t.Errorf("a wrong shape: %v, %v", r, got)
	}
}

// A decoder makes an object of each item, also of a list that is too long. So a large message with a wrong value
// decodes nothing, and the only one that a reader can want, a kill, is always small.
func TestALargeMessageWithAWrongValueIsNotDecoded(t *testing.T) {
	names := make([]string, 100_002)
	for i := range names {
		names[i] = "a"
	}
	b, err := proto.Marshal(&guestpb.FromGuest{Call: new(uint32(1)),
		Frame: &guestpb.FromGuest_ReaddirResult{ReaddirResult: &guestpb.ReaddirResult{Names: names}}})
	if err != nil {
		t.Fatal(err)
	}
	got := &guestpb.FromGuest{}
	if r := guestframe.Decode(b, got); r == nil || r.Class != guestframe.WrongValue || got.Call != nil {
		t.Errorf("a list that is too long: %v, and %d names", r, len(got.GetReaddirResult().GetNames()))
	}
	six := make([]*guestpb.KilledProcess, 6)
	for i := range six {
		six[i] = &guestpb.KilledProcess{Name: new(strings.Repeat("a", 500)), Bytes: new(uint64(1))}
	}
	b, err = proto.Marshal(&guestpb.FromGuest{Call: new(uint32(0)), Frame: &guestpb.FromGuest_MemoryKill{
		MemoryKill: &guestpb.MemoryKill{LimitBytes: new(uint64(9)), AgeMs: new(uint64(0)), Dropped: new(uint32(0)),
			By: &guestpb.MemoryKill_Guard{Guard: &guestpb.GuardKill{PeakBytes: new(uint64(5)), Top: six}}}}})
	if err != nil {
		t.Fatal(err)
	}
	r := guestframe.Decode(b, got)
	if r == nil || !r.Within("memory_kill.guard.top") || got.GetMemoryKill().GetGuard().GetPeakBytes() != 5 {
		t.Errorf("a kill with a wrong list: %v, %v", r, got)
	}
}

// The entry of a map has no option of its own, so it is no message for Check.
func TestTheEntryOfAMapIsNoMessage(t *testing.T) {
	desc := (&guestpb.Spawn{}).ProtoReflect().Descriptor().Fields().ByName("env").Message()
	if r := guestframe.Check(desc, []byte{0x0a, 0x00, 0x12, 0x00}); r == nil || r.Class != guestframe.NoLimit {
		t.Fatalf("got %v", r)
	}
}

func TestWithin(t *testing.T) {
	const top = "memory_kill.guard.top"
	for _, c := range []struct {
		paths []string
		want  bool
	}{
		{[]string{top}, true},
		{[]string{top, top + ".name"}, true},
		{[]string{top + ".name", "memory_kill.limit_bytes"}, false},
		{[]string{"memory_kill.guard"}, false},
		{[]string{top + "most"}, false},
	} {
		if got := (&guestframe.Refusal{Class: guestframe.WrongValue, Paths: c.paths}).Within(top); got != c.want {
			t.Errorf("%q: %v", c.paths, got)
		}
	}
}

// No bytes stop the check, and bytes that it takes are one message: a decode takes them, and what it gives is a
// message that the check takes again, with the same fields.
func FuzzDecode(f *testing.F) {
	for _, c := range sharedCases(f) {
		b, err := c.Bytes()
		if err != nil {
			f.Fatal(err)
		}
		if len(b) > 1<<20 {
			continue // Go's fuzzing holds no value of this size.
		}
		f.Add(c.At == "guest", b)
	}
	f.Fuzz(func(t *testing.T, toGuest bool, b []byte) {
		var got, again proto.Message = &guestpb.FromGuest{}, &guestpb.FromGuest{}
		reader := guestframe.AtHarness
		if toGuest {
			got, again, reader = &guestpb.ToGuest{}, &guestpb.ToGuest{}, guestframe.AtGuest
		}
		_, _ = reader.Start(len(b), b[:min(len(b), guestframe.StartBytes)])
		if r := guestframe.Decode(b, got); r != nil {
			if guestframe.Check(got.ProtoReflect().Descriptor(), b) == nil {
				t.Fatal("the check took bytes that the decoder refuses")
			}
			return
		}
		once, err := proto.MarshalOptions{Deterministic: true}.Marshal(got)
		if err != nil {
			t.Fatal(err)
		}
		if len(once) != len(b) {
			t.Fatalf("%d bytes were read, and %d are in the message", len(b), len(once))
		}
		if r := guestframe.Decode(once, again); r != nil || !proto.Equal(got, again) {
			t.Fatalf("again: %v", r)
		}
		twice, _ := proto.MarshalOptions{Deterministic: true}.Marshal(again)
		if !bytes.Equal(once, twice) {
			t.Fatal("the two encodings differ")
		}
	})
}
