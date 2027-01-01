package guestwire

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// orderConn takes the frames that the client sends, and gives each to the order rules of the tests.
type orderConn struct {
	net.Conn
	t     *testing.T
	order *frametest.Order
}

func (c *orderConn) Write(b []byte) (int, error) {
	_, message, err := guestframe.AtGuest.Read(bytes.NewReader(b))
	m := &guestpb.ToGuest{}
	if err != nil || proto.Unmarshal(message, m) != nil {
		c.t.Fatalf("the client sent a wrong frame: %v", err)
	}
	c.order.Sent(m)
	return len(b), nil
}

func (c *orderConn) SetWriteDeadline(time.Time) error { return nil }
func (c *orderConn) Close() error                     { return nil }

// script opens calls and sends later frames, one for each letter, and gives the streams and the outputs:
//
//	s  a process          r  a stream of at most 100 bytes     R  a stream of at most 1 GiB
//	e  the env            w  a new file                        m  a folder       d  a remove
//	c  a chunk of 3 bytes for the last file                    C  the close of the last file
//	g  the caller gives up the last process or stream
func script(t *testing.T, c *Conn, letters string) (streams []*Stream, outputs []*output) {
	ctx := context.Background()
	var file *FileWriter
	giveUp := func() {}
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	ask := func(request *guestpb.ToGuest, isAnswer func(*guestpb.FromGuest) bool) {
		_, err := c.open(request, &question{flow: newFlow(), isAnswer: isAnswer})
		must(err)
	}
	for _, letter := range letters {
		switch letter {
		case 's':
			out := &output{to: io.Discard, most: 1000, tailMax: 10, over: make(chan struct{})}
			p, err := c.askSpawn(Spawn{Argv: []string{"x"}, Cwd: "/"}, out.take)
			must(err)
			outputs, giveUp = append(outputs, out), p.kill
		case 'r', 'R':
			most := int64(100)
			if letter == 'R' {
				most = 1 << 30
			}
			s, err := c.askStream(ctx, "/", "x", most)
			must(err)
			streams, giveUp = append(streams, s), func() { _ = s.Close() }
		case 'w':
			var err error
			file, err = c.askFile(ctx, "/", "x", 0o600)
			must(err)
		case 'c':
			if file != nil && !file.closing {
				file.mu.Lock()
				room := file.add(3)
				file.mu.Unlock()
				if room {
					must(c.send(file.number, &guestpb.ToGuest{Frame: &guestpb.ToGuest_Chunk{
						Chunk: &guestpb.Chunk{Data: []byte("abc")}}}))
				}
			}
		case 'C':
			if file != nil {
				must(file.sendClose())
			}
		case 'g':
			giveUp()
		case 'e':
			ask(&guestpb.ToGuest{Frame: &guestpb.ToGuest_Env{Env: &guestpb.Env{}}}, isEnv)
		case 'm':
			ask(mkdirRequest("/", "x"), isDone)
		case 'd':
			ask(removeRequest("/", "x"), isRemoved)
		case 't':
			ask(statRequest("/x"), isStat)
		}
	}
	return streams, outputs
}

// scriptOf is a session as an input of FuzzClient: the letters of what the client sends, and all that the guest agent
// answers.
func scriptOf(f *testing.F, s frametest.Session) (letters string, answers []byte) {
	for _, step := range s.Steps {
		if step.GiveUp != 0 {
			letters += "g"
		}
		if step.To != nil {
			m, err := step.ToGuest()
			if err != nil {
				f.Fatal(err)
			}
			letters += map[string]string{"Spawn": "s", "StreamRead": "r", "StreamWrite": "w", "Chunk": "c", "Close": "C",
				"Env": "e", "Mkdir": "m", "Remove": "d", "Stat": "t"}[string(frametest.Body(m).ProtoReflect().Descriptor().Name())]
		}
		if step.From != nil || step.FromHex != "" {
			b, err := step.Bytes()
			if err != nil {
				f.Fatal(err)
			}
			answers = append(answers, b...)
		}
	}
	return letters, answers
}

// FuzzClient: whatever the guest agent sends, the client does not panic or wait, takes each frame that the order rules
// of guest.proto take and no other (frametest.Order holds them a second time), and holds no more than its window
// of a stream and its tail of an output. reads says whether the callers of the streams read.
func FuzzClient(f *testing.F) {
	sessions, err := frametest.ReadSessions(sessionsFile, "/r")
	if err != nil {
		f.Fatal(err)
	}
	for _, s := range sessions {
		letters, answers := scriptOf(f, s)
		f.Add(letters, answers, true)
	}
	// A stream that passes its credit when no one reads it, and does not when its caller reads.
	flood := frameOf(f, 1, &guestpb.FromGuest{Frame: &guestpb.FromGuest_ReadOpened{ReadOpened: opened(10)}})
	part := frameOf(f, 1, &guestpb.FromGuest{Frame: &guestpb.FromGuest_Part{Part: &guestpb.Part{
		Data: make([]byte, 64<<10)}}})
	for range 6 {
		flood = append(flood, part...)
	}
	f.Add("R", flood, false)
	f.Add("R", flood, true)
	f.Add("Rg", flood, true)

	f.Fuzz(func(t *testing.T, letters string, answers []byte, reads bool) {
		if len(letters) > 100 {
			return
		}
		order := &frametest.Order{At: guestframe.AtEffector, Greeted: true}
		c := newConn(&orderConn{t: t, order: order}, func(string) {})
		streams, outputs := script(t, c, letters)
		ours, theirs := bytes.NewReader(answers), bytes.NewReader(answers)
		for {
			err := c.take(ours)
			_, want := order.Read(theirs)
			if (err == nil) != (want == nil) || errors.Is(err, io.EOF) != errors.Is(want, io.EOF) {
				t.Fatalf("the client says %v, and the order says %v", err, want)
			}
			for _, s := range streams {
				if len(s.held) > Window {
					t.Fatalf("a stream holds %d bytes", len(s.held))
				}
				if reads && len(s.held) > 0 {
					if _, err := s.Read(make([]byte, 100<<10)); err != nil {
						t.Fatal(err)
					}
				}
			}
			for _, o := range outputs {
				if len(o.tail) > o.tailMax {
					t.Fatalf("an output holds %d bytes", len(o.tail))
				}
			}
			if err != nil {
				c.Close()
				return
			}
		}
	})
}

func frameOf(f *testing.F, call uint32, m *guestpb.FromGuest) []byte {
	m.Call = &call
	b, err := guestframe.AtEffector.Encode(m)
	if err != nil {
		f.Fatal(err)
	}
	return b
}
