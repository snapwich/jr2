package frametest

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"

	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// The ends of a connection, as a session names them.
const (
	Guest    = "guest"
	Harness  = "harness"
	Effector = "effector"
	// PeerEnd is the Harness or the Effector, whichever runs the session.
	PeerEnd = "peer"
)

// Session is one recorded exchange (testdata/sessions.json; testdata/README.md says how each end runs it).
type Session struct {
	Name string `json:"name"`
	// Run are the ends that can run it: Guest, Harness and Effector.
	Run []string `json:"run"`
	// Files are the files in ROOT before the session: name and text.
	Files map[string]string `json:"files,omitempty"`
	// Greeting says that the steps start before the Hello. Without it they start after a good one.
	Greeting bool   `json:"greeting,omitempty"`
	Steps    []Step `json:"steps"`
	// After are the files in ROOT after the session, each with its text, or null for a name that is not there.
	After map[string]*string `json:"after,omitempty"`
}

// Step is one thing that happens. One field is set.
type Step struct {
	// To and From are a frame to the guest agent and one from it, in the JSON form of protobuf.
	To   json.RawMessage `json:"to,omitempty"`
	From json.RawMessage `json:"from,omitempty"`
	// ToHex and FromHex are bytes on the connection, for what the JSON form cannot say.
	ToHex   string `json:"toHex,omitempty"`
	FromHex string `json:"fromHex,omitempty"`
	// Append is bytes after the message of To or From, which its length counts. Cut is how many bytes of the frame,
	// at its end, never come: the connection ends in the frame.
	Append string `json:"append,omitempty"`
	Cut    int    `json:"cut,omitempty"`
	// GiveUp is a call that the caller of the peer gives up. The peer reads its frames until the last one.
	GiveUp uint32 `json:"giveUp,omitempty"`
	// Ends is the end that closes the connection now, for the step before: Guest or PeerEnd.
	Ends string `json:"ends,omitempty"`
}

// ReadSessions reads a file of sessions, with root in the place of ROOT.
func ReadSessions(file, root string) ([]Session, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var out []Session
	in := json.NewDecoder(strings.NewReader(strings.ReplaceAll(string(b), "ROOT", root)))
	in.DisallowUnknownFields()
	return out, in.Decode(&out)
}

// ToGuest is the message of To.
func (s Step) ToGuest() (*guestpb.ToGuest, error) {
	m := &guestpb.ToGuest{}
	return m, protojson.Unmarshal(s.To, m)
}

// FromGuest is the message of From.
func (s Step) FromGuest() (*guestpb.FromGuest, error) {
	m := &guestpb.FromGuest{}
	return m, protojson.Unmarshal(s.From, m)
}

// Bytes are what goes on the connection in this step, in either direction; none for GiveUp and Ends.
func (s Step) Bytes() ([]byte, error) {
	var m proto.Message
	var err error
	switch {
	case s.To != nil:
		m, err = s.ToGuest()
	case s.From != nil:
		m, err = s.FromGuest()
	default:
		return unhex(s.ToHex + s.FromHex)
	}
	if err != nil {
		return nil, err
	}
	message, err := proto.Marshal(m)
	if err != nil {
		return nil, err
	}
	more, err := unhex(s.Append)
	if err != nil {
		return nil, err
	}
	message = append(message, more...)
	frame := append(binary.BigEndian.AppendUint32(nil, uint32(len(message))), message...)
	return frame[:len(frame)-s.Cut], nil
}

func unhex(s string) ([]byte, error) { return hex.DecodeString(strings.ReplaceAll(s, " ", "")) }

// Replay runs the session as the peer at would, by the rules of Order alone. The error is how the session differs from
// what it says: a frame that is refused with no `ends` after it, or a wrong one that is taken.
func (s Session) Replay(at string) error {
	o := &Order{At: guestframe.AtHarness, Greeted: !s.Greeting}
	if at == Effector {
		o.At = guestframe.AtEffector
	}
	for i, step := range s.Steps {
		if step.Ends != "" && i != len(s.Steps)-1 {
			return errors.New("a step after the end")
		}
		if step.To != nil {
			m, err := step.ToGuest()
			if err != nil {
				return err
			}
			o.Sent(m)
		}
		if step.From == nil && step.FromHex == "" {
			continue
		}
		frame, err := step.Bytes()
		if err != nil {
			return err
		}
		_, got := o.Read(bytes.NewReader(frame))
		ends := i+1 < len(s.Steps) && s.Steps[i+1].Ends == PeerEnd
		if ends != (got != nil) {
			return fmt.Errorf("step %d: the peer ends: %v, and it says %v", i, ends, got)
		}
	}
	return nil
}
