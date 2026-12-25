package spawner

import (
	"math"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

const sessionsFile = "../../../../proto/jr2/guest/v1/testdata/sessions.json"

// Each shared session that the guest agent can run (ADR-0088): the spawner answers each frame as the session says, and
// it ends the connection where the session says so, and nowhere else.
func TestTheSharedSessions(t *testing.T) {
	all, err := frametest.ReadSessions(sessionsFile, "/unused")
	if err != nil {
		t.Fatal(err)
	}
	ran := 0
	for i, s := range all {
		if !slices.Contains(s.Run, frametest.Guest) {
			continue
		}
		ran++
		t.Run(s.Name, func(t *testing.T) {
			root := realTemp(t)
			again, err := frametest.ReadSessions(sessionsFile, root)
			if err != nil {
				t.Fatal(err)
			}
			runSession(t, again[i], root)
		})
	}
	if ran < 30 {
		t.Fatalf("%d sessions ran", ran)
	}
}

func runSession(t *testing.T, s frametest.Session, root string) {
	for name, data := range s.Files {
		if err := os.WriteFile(filepath.Join(root, name), []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	h := serve(t, Options{})
	good := true
	for _, step := range s.Steps {
		switch {
		case step.Ends == frametest.Guest:
			h.Ended()
			if code := h.result(); code != 2 {
				t.Fatalf("a wrong frame gave %d", code)
			}
			good = false
		case step.Ends == frametest.PeerEnd:
			h.close()
			good = false
		case step.From != nil:
			want, err := step.FromGuest()
			if err != nil {
				t.Fatal(err)
			}
			got := h.Next(want.GetCall())
			asExample(got, want)
			if !proto.Equal(got, want) {
				t.Fatalf("got %v, want %v", got, want)
			}
		case step.To != nil && step.Append == "" && step.Cut == 0:
			m, err := step.ToGuest()
			if err != nil {
				t.Fatal(err)
			}
			h.Send(m)
		case step.GiveUp == 0:
			b, err := step.Bytes()
			if err != nil {
				t.Fatal(err)
			}
			h.Raw(b)
		}
	}
	if good {
		// The connection still serves, and no frame came that the session does not have.
		if h.LastCall() != math.MaxUint32 {
			if st := h.Ask(&guestpb.Stat{Path: new("/")}); st.GetStatResult() == nil {
				t.Fatalf("after the session: %v", st)
			}
		}
	}
	if h.Held() != 0 {
		t.Fatalf("%d frames came that the session does not have", h.Held())
	}
	for name, want := range s.After {
		b, err := os.ReadFile(filepath.Join(root, name))
		if want == nil && !os.IsNotExist(err) {
			t.Errorf("%s is there: %v", name, err)
		} else if want != nil && (err != nil || string(b) != *want) {
			t.Errorf("%s: %q (%v), want %q", name, b, err, *want)
		}
	}
}

// asExample gives got the values of want that are an example in a session: a pid, a time, and the words of an Error.
func asExample(got, want *guestpb.FromGuest) {
	if g, w := got.GetStarted(), want.GetStarted(); g != nil && w != nil {
		g.Pid = w.Pid
	}
	if g, w := got.GetStatResult(), want.GetStatResult(); g != nil && w != nil {
		g.MtimeMs = w.MtimeMs
	}
	if g, w := got.GetLstatResult(), want.GetLstatResult(); g != nil && w != nil {
		g.MtimeMs = w.MtimeMs
	}
	if g, w := got.GetError(), want.GetError(); g != nil && w != nil {
		g.Message = w.Message
	}
}
