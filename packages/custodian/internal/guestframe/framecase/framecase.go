// Package framecase is the shared cases of the guest protocol, for tests (ADR-0088): a message, and what a reader
// says of it. proto/jr2/guest/v1/testdata/cases.json holds the cases that a person wrote, and FromDefinition makes
// the cases that the definition itself gives, for every field. packages/harness/test/support/frame-cases.ts is the
// same in TypeScript: each language judges the cases that the other one makes.
package framecase

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"

	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// Accept is the verdict of a message that is good.
const Accept = "accept"

// Piece is a part of a message: bytes, `times` times. So a case of 64 MiB is a short line.
type Piece struct {
	// Hex is the bytes, with a space where a person wants one.
	Hex string `json:"hex"`
	// Times is how many times. 0: once.
	Times int `json:"times,omitempty"`
}

// Case is one message and its verdict.
type Case struct {
	Name string `json:"name"`
	// At is the reader of the frame: `guest`, `harness` or `effector`. The case is judged from its length on. Empty:
	// the case is a message alone, and the check judges it.
	At string `json:"at,omitempty"`
	// Message is the message when At is empty: `ToGuest` or `FromGuest`.
	Message string  `json:"message,omitempty"`
	Pieces  []Piece `json:"pieces"`
	// Length is the length that the frame says, when it is not that of Pieces. Then Pieces are the start of the
	// message, and the case is judged on its start alone.
	Length uint32 `json:"length,omitempty"`
	// Verdict is Accept, or the class of the refusal.
	Verdict string `json:"verdict"`
	// Paths are the paths of the refusal, sorted.
	Paths []string `json:"paths,omitempty"`
}

// Judged is what this language says of a case.
type Judged struct {
	Verdict string   `json:"verdict"`
	Paths   []string `json:"paths"`
}

// Read reads a file of cases.
func Read(file string) ([]Case, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var cases []Case
	return cases, json.Unmarshal(b, &cases)
}

// Bytes is the message of the case.
func (c Case) Bytes() ([]byte, error) {
	var out []byte
	for _, p := range c.Pieces {
		b, err := hex.DecodeString(strings.ReplaceAll(p.Hex, " ", ""))
		if err != nil {
			return nil, fmt.Errorf("%s: %w", c.Name, err)
		}
		for range max(p.Times, 1) {
			out = append(out, b...)
		}
	}
	return out, nil
}

var readers = map[string]guestframe.Reader{
	"guest": guestframe.AtGuest, "harness": guestframe.AtHarness, "effector": guestframe.AtEffector,
}

// Judge says what this language's reader says of the case.
func (c Case) Judge() (Judged, error) {
	b, err := c.Bytes()
	if err != nil {
		return Judged{}, err
	}
	var into proto.Message = &guestpb.FromGuest{}
	if c.At == "guest" || c.At == "" && c.Message == "ToGuest" {
		into = &guestpb.ToGuest{}
	}
	if c.At == "" {
		return judged(guestframe.Decode(b, into)), nil
	}
	reader, ok := readers[c.At]
	if !ok {
		return Judged{}, fmt.Errorf("%s: %q is no reader", c.Name, c.At)
	}
	said := uint32(len(b))
	if c.Length != 0 {
		said = c.Length
	}
	length, refusal := reader.Length([4]byte{byte(said >> 24), byte(said >> 16), byte(said >> 8), byte(said)})
	if refusal != nil {
		return judged(refusal), nil
	}
	if _, refusal = reader.Start(length, b[:min(len(b), guestframe.StartBytes)]); refusal != nil || c.Length != 0 {
		return judged(refusal), nil
	}
	return judged(guestframe.Decode(b, into)), nil
}

func judged(r *guestframe.Refusal) Judged {
	if r == nil {
		return Judged{Verdict: Accept, Paths: []string{}}
	}
	return Judged{Verdict: string(r.Class), Paths: slices.Sorted(slices.Values(r.Paths))}
}

// Wrong says how the verdict of this language differs from the case's own, or "".
func (c Case) Wrong() string {
	got, err := c.Judge()
	if err != nil {
		return err.Error()
	}
	if got.Verdict != c.Verdict || !slices.Equal(got.Paths, c.Paths) {
		return fmt.Sprintf("%s: %s %q, and the case says %s %q", c.Name, got.Verdict, got.Paths, c.Verdict, c.Paths)
	}
	return ""
}
