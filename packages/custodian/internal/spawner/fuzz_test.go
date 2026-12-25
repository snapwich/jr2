package spawner

import (
	"bytes"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// confine keeps a fuzz input on this host harmless: each path and each root that a decoder finds in a frame goes
// beneath root, whatever the check says of the frame. (No program of the input starts either: see FuzzServe.) No
// request makes a link, so nothing leads out of root. Bytes that no decoder reads stay as they are.
func confine(root string, input []byte) (out []byte) {
	in := bytes.NewReader(input)
	for {
		at := len(input) - in.Len()
		_, message, err := guestframe.AtGuest.Read(in)
		if err != nil {
			// The spawner reads no byte after this frame.
			return append(out, input[at:]...)
		}
		m := &guestpb.ToGuest{}
		if proto.Unmarshal(message, m) != nil {
			return append(out, input[at:len(input)-in.Len()]...)
		}
		body := frametest.Body(m)
		if body == nil {
			return out
		}
		r := body.ProtoReflect()
		rooted := r.Descriptor().Fields().ByName("root")
		if rooted == nil {
			rooted = r.Descriptor().Fields().ByName("path")
		}
		if rooted != nil && r.Has(rooted) {
			value := r.Get(rooted).String()
			if filepath.IsAbs(value) {
				r.Set(rooted, protoreflect.ValueOfString(filepath.Join(root, filepath.Clean(value))))
			} else {
				r.Set(rooted, protoreflect.ValueOfString(""))
			}
		}
		frame, err := guestframe.AtGuest.Encode(m)
		if err != nil {
			return out
		}
		out = append(out, frame...)
	}
}

// FuzzServe: no input stops the process or holds it, and each frame that the spawner sends is one that its peer takes,
// in the order of its call. When the input ends, each stream has ended, and each process that ends with the connection
// is gone.
func FuzzServe(f *testing.F) {
	sessions, err := frametest.ReadSessions(sessionsFile, "/r")
	if err != nil {
		f.Fatal(err)
	}
	for _, s := range sessions {
		var input []byte
		for _, step := range s.Steps {
			if step.To == nil && step.ToHex == "" {
				continue
			}
			b, err := step.Bytes()
			if err != nil {
				f.Fatal(err)
			}
			input = append(input, b...)
		}
		if len(input) > 0 {
			f.Add(input)
		}
	}
	f.Fuzz(func(t *testing.T, input []byte) {
		root, err := os.MkdirTemp("", "jr2-fuzz-serve-")
		if err != nil {
			t.Fatal(err)
		}
		// A file operation that was open at the end of the connection finishes after it, so the folder can get a name
		// while it goes.
		defer func() {
			for range 100 {
				if os.RemoveAll(root) == nil {
					return
				}
				time.Sleep(10 * time.Millisecond)
			}
			t.Error("the folder of the test stays")
		}()
		if err := os.MkdirAll(filepath.Join(root, "r"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "r", "f"), []byte("0123456789"), 0o600); err != nil {
			t.Fatal(err)
		}
		confined := confine(root, input)
		var mu sync.Mutex
		var pids []int
		defer func() {
			for _, pid := range pids {
				_ = syscall.Kill(-pid, syscall.SIGKILL)
			}
		}()
		out := &lockedBuffer{}
		done := make(chan struct{})
		go func() {
			defer close(done)
			ServeWith(bytes.NewReader(confined), out, io.Discard, Options{
				Env: []string{"A=b"}, SecretsDir: filepath.Join(root, "r"),
				GuestHarness: func(int) func() { return func() {} },
				// Each program is `cat`, with no argument and no env of the input.
				Start: func(cmd *exec.Cmd) error {
					cmd.Path, cmd.Args, cmd.Env, cmd.Dir = "/bin/cat", []string{"cat"}, nil, root
					err := cmd.Start()
					if err == nil {
						mu.Lock()
						pids = append(pids, cmd.Process.Pid)
						mu.Unlock()
					}
					return err
				},
			})
		}()
		select {
		case <-done:
		case <-time.After(20 * time.Second):
			t.Fatal("the spawner did not end")
		}
		// The input is one long write, so the order knows each request before the first answer: it does not see
		// an answer that comes before its request, and the sessions do.
		order := requests(confined)
		for answers := strings.NewReader(out.String()); ; {
			if _, err := order.Read(answers); errors.Is(err, io.EOF) {
				break
			} else if err != nil {
				t.Fatal(err)
			}
		}
	})
}

// requests is the order of the frames in input, up to the first one that ends the connection.
func requests(input []byte) *frametest.Order {
	order := &frametest.Order{At: guestframe.AtHarness, Greeted: true}
	last := uint32(0)
	for in := bytes.NewReader(input); ; {
		start, message, err := guestframe.AtGuest.Read(in)
		m := &guestpb.ToGuest{}
		if err != nil || proto.Unmarshal(message, m) != nil {
			return order
		}
		if opensCall[start.Kind] {
			if start.Call <= last {
				return order
			}
			last = start.Call
		}
		order.Sent(m)
	}
}
