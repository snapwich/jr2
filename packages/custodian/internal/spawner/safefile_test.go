package spawner

import (
	"bytes"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/frametest"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// Each hostile case here is planted with real files: a link in the middle of the path, a link that
// is swapped in during the walk, a FIFO, a device, a hard link, `..` (ADR-0076).

// realTemp is a test folder by its real path, so a root has no link in it.
func realTemp(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

// streamed is what a stream read answered: its ReadOpened, its bytes, and its last frame.
type streamed struct {
	opened *guestpb.ReadOpened
	data   []byte
	end    *guestpb.ReadEnd
	err    *guestpb.FromGuest
}

func streamRead(root, rel string, most uint64, window uint32) *guestpb.StreamRead {
	return &guestpb.StreamRead{Root: &root, Path: &rel, Max: &most, Window: &window}
}

func credit(n uint32) *guestpb.Credit { return &guestpb.Credit{Bytes: &n} }

// readStreamAll reads root/rel by a StreamRead, giving credit of `step` bytes each time the credit
// given is used up. The Peer checks that the guest agent never sends more than the credit or the max.
func readStreamAll(t *testing.T, h *harness, root, rel string, most uint64, window, step uint32) streamed {
	t.Helper()
	call := h.Open(streamRead(root, rel, most, window))
	var out streamed
	given := int(window)
	for {
		m := h.Next(call)
		switch f := frametest.Body(m).(type) {
		case *guestpb.ReadOpened:
			out.opened = f
		case *guestpb.Part:
			out.data = append(out.data, f.GetData()...)
		case *guestpb.ReadEnd:
			out.end = f
			return out
		default:
			out.err = m
			return out
		}
		if len(out.data) == given && step > 0 {
			given += int(step)
			h.Later(call, credit(step))
		}
	}
}

func TestAStreamReadSendsTheFileInPartsWithinItsCredit(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	data := bytes.Repeat([]byte("0123456789abcdef"), 20_000) // 320000 bytes: five parts and more.
	if err := os.WriteFile(filepath.Join(dir, "f"), data, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "a", "b"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "a", "b", "g"), []byte("deep"), 0o644); err != nil {
		t.Fatal(err)
	}
	got := readStreamAll(t, h, dir, "f", 1<<20, 1000, 70_000)
	if got.end == nil || !bytes.Equal(got.data, data) {
		t.Fatalf("%v, %d bytes", got.err, len(got.data))
	}
	if got.opened.GetSize() != uint64(len(data)) || got.opened.GetLinks() != 1 {
		t.Fatalf("%v", got.opened)
	}
	deep := readStreamAll(t, h, dir, "a/b/g", 4, 4, 0)
	if deep.end == nil || string(deep.data) != "deep" {
		t.Fatalf("a window the size of the file ends without one more credit: %v %q", deep.err, deep.data)
	}
	empty := filepath.Join(dir, "empty")
	if err := os.WriteFile(empty, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if e := readStreamAll(t, h, dir, "empty", 0, 0, 0); e.end == nil {
		t.Fatalf("%v", e.err)
	}
	// A hard link: the count of links says it, and the caller judges.
	if err := os.Link(filepath.Join(dir, "a", "b", "g"), filepath.Join(dir, "hard")); err != nil {
		t.Fatal(err)
	}
	if hl := readStreamAll(t, h, dir, "hard", 10, 10, 0); hl.opened.GetLinks() != 2 || string(hl.data) != "deep" {
		t.Fatalf("%v %q", hl.opened, hl.data)
	}
}

// Each credit counts, also more than one read can use, so a peer that gave enough never waits for a file.
func TestNoCreditIsLost(t *testing.T) {
	r := &readStream{}
	r.cond = sync.NewCond(&r.mu)
	for range 5 {
		r.give(1 << 30)
	}
	if n, end := r.take(6 << 30); n != 5<<30 || end != "" {
		t.Fatalf("%d %q", n, end)
	}
}

// The sum of the credit never wraps, so no peer can make it negative.
func TestTheSumOfTheCreditDoesNotWrap(t *testing.T) {
	r := &readStream{credit: math.MaxInt64 - 5}
	r.cond = sync.NewCond(&r.mu)
	r.give(1 << 30)
	if n, end := r.take(streamPart); n != streamPart || end != "" {
		t.Fatalf("%d %q", n, end)
	}
}

func TestAStreamReadWaitsForCreditAndStopsAtCancel(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	if err := os.WriteFile(filepath.Join(dir, "f"), bytes.Repeat([]byte("x"), 100), 0o644); err != nil {
		t.Fatal(err)
	}
	call := h.Open(streamRead(dir, "f", 100, 10))
	if m := h.Next(call); m.GetReadOpened() == nil {
		t.Fatalf("%v", m)
	}
	if m := h.Next(call); string(m.GetPart().GetData()) != strings.Repeat("x", 10) {
		t.Fatalf("%v", m)
	}
	// No more credit: nothing more comes.
	h.Run(frametest.Spawn("true"))
	if h.Held() != 0 {
		t.Fatalf("a frame came with no credit")
	}
	h.Later(call, &guestpb.Cancel{})
	frametest.WantError(t, "a cancel", h.Next(call), "ECANCELED", "")
	// A later frame of the ended call does nothing.
	h.Later(call, credit(100))
	h.Later(call, &guestpb.Cancel{})
	if r := readStreamAll(t, h, dir, "f", 100, 100, 0); r.end == nil || h.Held() != 0 {
		t.Fatalf("%v", r.err)
	}
}

func TestAStreamReadKeepsToItsMax(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	file := filepath.Join(dir, "f")
	if err := os.WriteFile(file, []byte("0123456789"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := readStreamAll(t, h, dir, "f", 9, 100, 0)
	if frametest.WantError(t, "a file larger than max", r.err, "ETOOLARGE", ""); r.opened != nil {
		t.Fatalf("it is refused before ReadOpened: %v", r.opened)
	}
	// A file that grows past max after the open: the part that passes max is not sent.
	call := h.Open(streamRead(dir, "f", 15, 0))
	if m := h.Next(call); m.GetReadOpened().GetSize() != 10 {
		t.Fatalf("%v", m)
	}
	fh, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fh.WriteString(strings.Repeat("y", 20))
	_ = fh.Close()
	h.Later(call, credit(1000))
	m := h.Next(call)
	for m.GetPart() != nil {
		m = h.Next(call)
	}
	frametest.WantError(t, "a file that grew", m, "ETOOLARGE", "grew past")
	// /proc/self is a link: the root is refused, which is also no read.
	if r := readStreamAll(t, h, "/proc/self", "status", 8, 100, 0); r.err == nil {
		t.Fatalf("%v", r)
	}
	// A file of /proc says 0 bytes and reads longer: the max holds.
	r = readStreamAll(t, h, "/proc/"+strconv.Itoa(os.Getpid()), "status", 8, 100, 0)
	frametest.WantError(t, "a file of /proc", r.err, "ETOOLARGE", "grew past")
	// A Credit of 0 is a wrong value: the stream ends.
	call = h.Open(streamRead(dir, "f", 100, 0))
	h.Next(call)
	h.Later(call, credit(0))
	frametest.WantError(t, "a credit of 0", h.Next(call), "EINVAL", "credit.bytes")
}

// refused reads root/rel and wants a refusal with code and words that match.
func refused(t *testing.T, h *harness, root, rel, code, words string) {
	t.Helper()
	call := h.Open(streamRead(root, rel, 1<<20, 1<<20))
	m := h.Try(call, 5*time.Second)
	if m == nil {
		t.Fatalf("%s: the open waited", rel)
	}
	frametest.WantError(t, root+" "+rel, m, code, words)
}

func TestAStreamReadRefusesEveryHostilePath(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	outside := realTemp(t)
	secret := filepath.Join(outside, "secret")
	if err := os.WriteFile(secret, []byte("not for the Harness"), 0o644); err != nil {
		t.Fatal(err)
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(dir, "real", "sub"), 0o755))
	must(os.WriteFile(filepath.Join(dir, "real", "sub", "f"), []byte("ok"), 0o644))
	// A link in the middle of the path, to a folder inside the root and to one outside it.
	must(os.Symlink(filepath.Join(dir, "real"), filepath.Join(dir, "in")))
	must(os.Symlink(outside, filepath.Join(dir, "out")))
	must(os.Symlink("real", filepath.Join(dir, "relin")))
	// A link as the last part.
	must(os.Symlink(secret, filepath.Join(dir, "real", "last")))
	must(os.Symlink("sub/f", filepath.Join(dir, "real", "near")))
	// A FIFO: an open for reading would wait for a writer.
	must(syscall.Mkfifo(filepath.Join(dir, "fifo"), 0o644))
	// A socket.
	sock := filepath.Join(dir, "sock")
	sfd, err := syscall.Socket(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	must(err)
	must(syscall.Bind(sfd, &syscall.SockaddrUnix{Name: sock}))
	defer func() { _ = syscall.Close(sfd) }()
	// A root whose own path has a link.
	must(os.Symlink(dir, filepath.Join(outside, "rootlink")))

	if r := readStreamAll(t, h, dir, "real/sub/f", 10, 10, 0); string(r.data) != "ok" {
		t.Fatalf("the plain path: %v", r.err)
	}
	refused(t, h, dir, "in/sub/f", "ELOOP", "a link is in the path")
	refused(t, h, dir, "out/secret", "ELOOP", "a link is in the path")
	refused(t, h, dir, "relin/sub/f", "ELOOP", "a link is in the path")
	refused(t, h, dir, "real/last", "ELOOP", "a link is in the path")
	refused(t, h, dir, "real/near", "ELOOP", "a link is in the path")
	// A path that is not beneath a root, or a root that is not clean, is a wrong value: nothing is opened.
	const path, root = "value: stream_read.path", "value: stream_read.root"
	refused(t, h, dir, "real/../real/sub/f", "EINVAL", path)
	refused(t, h, dir, "../"+filepath.Base(outside)+"/secret", "EINVAL", path)
	refused(t, h, dir, "./real/sub/f", "EINVAL", path)
	refused(t, h, dir, secret, "EINVAL", path)
	refused(t, h, dir, "", "EINVAL", path)
	refused(t, h, dir, "real//sub/f", "EINVAL", path)
	refused(t, h, "relative", "f", "EINVAL", root)
	refused(t, h, dir+"/real/..", "real/sub/f", "EINVAL", root)
	refused(t, h, dir, "fifo", "ENOTREG", "a FIFO")
	refused(t, h, dir, "sock", "ENOTREG", "a socket")
	refused(t, h, dir, "real", "EISDIR", "a folder")
	refused(t, h, "/dev", "null", "ENOTREG", "a character device")
	refused(t, h, filepath.Join(outside, "rootlink"), "real/sub/f", "ELOOP", "a link is in the path")
	refused(t, h, dir, "real/none", "ENOENT", "no such file")
	// A mount on the way: /proc is one beneath /.
	refused(t, h, "/", "proc/version", "EXDEV", "crosses a mount")
	// A magic link of /proc: /proc/<pid>/root and /proc/<pid>/fd/N.
	pid := strconv.Itoa(os.Getpid())
	refused(t, h, "/proc/"+pid, "root/etc/hostname", "ELOOP", "a link is in the path")
	f, err := os.Open(secret)
	must(err)
	defer func() { _ = f.Close() }()
	refused(t, h, "/proc/"+pid, fmt.Sprintf("fd/%d", f.Fd()), "ELOOP", "a link is in the path")
}

// A link that a process swaps in while the guest agent opens the path: each read is the file of
// the real folder or a refusal, and never the file that the link names.
func TestAStreamReadRefusesALinkSwappedInDuringTheWalk(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	outside := realTemp(t)
	if err := os.WriteFile(filepath.Join(outside, "f"), []byte("SECRET"), 0o644); err != nil {
		t.Fatal(err)
	}
	real := filepath.Join(dir, "a")
	if err := os.MkdirAll(real, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(real, "f"), []byte("plain"), 0o644); err != nil {
		t.Fatal(err)
	}
	var stop atomic.Bool
	var wg sync.WaitGroup
	wg.Go(func() {
		link := filepath.Join(dir, "a-link")
		held := filepath.Join(dir, "a-held")
		for !stop.Load() {
			// Swap `a` between the real folder and a link to outside.
			_ = os.Remove(link)
			_ = os.Symlink(outside, link)
			_ = os.Rename(real, held)
			_ = os.Rename(link, real)
			_ = os.Remove(real)
			_ = os.Rename(held, real)
		}
	})
	plain, refusals := 0, 0
	for i := range 300 {
		r := readStreamAll(t, h, dir, "a/f", 100, 100, 0)
		switch {
		case bytes.Contains(r.data, []byte("SECRET")):
			stop.Store(true)
			wg.Wait()
			t.Fatalf("read %d followed the swapped-in link", i)
		case r.end != nil:
			plain++
		default:
			refusals++
		}
	}
	stop.Store(true)
	wg.Wait()
	t.Logf("300 reads during the swaps: %d of the real file, %d refused", plain, refusals)
}

func streamWrite(root, rel string) *guestpb.StreamWrite {
	return &guestpb.StreamWrite{Root: &root, Path: &rel, Mode: new(uint32(0o666))}
}

func chunk(data string) *guestpb.Chunk { return &guestpb.Chunk{Data: []byte(data)} }

// streamWriteAll writes chunks to root/rel by a StreamWrite, then closes; it gives the last frame. The Peer checks
// each count.
func streamWriteAll(t *testing.T, h *harness, root, rel string, chunks ...string) *guestpb.FromGuest {
	t.Helper()
	call := h.Open(streamWrite(root, rel))
	m := h.Next(call)
	if m.GetWriteOpened() == nil {
		return m
	}
	for _, c := range chunks {
		h.Later(call, chunk(c))
		if m := h.Next(call); m.GetWrote() == nil {
			return m
		}
	}
	h.Later(call, &guestpb.Close{})
	return h.Next(call)
}

// Workspace code can put another file in the place of a file between the two opens of a call. The call fails, and
// waits at no FIFO. One FIFO has a writer that writes nothing: its open returns at once, and a read of it would never
// end. The other has no writer and no reader: its open would never end.
func TestAFileSwappedInDuringTheOpenIsNeverUsed(t *testing.T) {
	dir := realTemp(t)
	file, other := filepath.Join(dir, "file"), filepath.Join(dir, "other")
	fifo, alone := filepath.Join(dir, "fifo"), filepath.Join(dir, "alone")
	for _, path := range []string{file, other} {
		if err := os.WriteFile(path, []byte("data"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{fifo, alone} {
		if err := syscall.Mkfifo(path, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writer, err := os.OpenFile(fifo, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = writer.Close() }()
	exchange := func(with string) {
		const atFdcwd, renameExchange = -100, 2
		if err := renameat2(atFdcwd, file, atFdcwd, with, renameExchange); err != nil {
			t.Errorf("the exchange with %s: %v", with, err)
		}
	}
	for _, c := range []struct {
		name string
		with string
		body proto.Message
		code string
	}{
		{"stream read, FIFO", fifo, streamRead(dir, "file", 100, 100), "EAGAIN"},
		{"stream read, file", other, streamRead(dir, "file", 100, 100), "EAGAIN"},
		{"read, FIFO", fifo, openRead(file, 100), codeNotRegular},
		{"read, file", other, openRead(file, 100), "EAGAIN"},
		{"stream read, FIFO alone", alone, streamRead(dir, "file", 100, 100), "EAGAIN"},
		{"read, FIFO alone", alone, openRead(file, 100), codeNotRegular},
		{"write, FIFO", fifo, write(file, "new"), codeNotRegular},
		// An open for a write of a FIFO with no reader, which does not wait.
		{"write, FIFO alone", alone, write(file, "new"), "ENXIO"},
	} {
		t.Run(c.name, func(t *testing.T) {
			swaps := 0
			before := betweenOpens
			betweenOpens = func() { swaps++; exchange(c.with) }
			h := serve(t, Options{})
			m := h.Try(h.Open(c.body), 5*time.Second)
			if m == nil {
				// An open for both ends frees the open that waits, so that the spawner can end.
				if f, err := os.OpenFile(file, os.O_RDWR|syscall.O_NONBLOCK, 0); err == nil {
					defer func() { _ = f.Close() }()
				}
			}
			// The spawner has ended before the seam is read and put back.
			h.close()
			betweenOpens = before
			if swaps != 1 {
				t.Fatalf("%d swaps", swaps)
			}
			exchange(c.with)
			if m == nil {
				t.Fatal("the call waits at the FIFO")
			}
			if m.GetError().GetCode() != c.code {
				t.Fatalf("%v, not %s", m, c.code)
			}
			if b, err := os.ReadFile(file); err != nil || string(b) != "data" {
				t.Fatalf("the file is %q (%v) after the call", b, err)
			}
		})
	}
}

func TestAStreamWriteMakesANewFileAndAnswersEachCount(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	if err := os.MkdirAll(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if m := streamWriteAll(t, h, dir, "sub/new", "one ", "two ", "three"); m.GetWriteEnd().GetTotal() != 13 {
		t.Fatalf("%v", m)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "sub", "new")); string(b) != "one two three" {
		t.Fatalf("%q", b)
	}
	// A name that is there is refused, a file or a link, and the link's target is not touched.
	outside := realTemp(t)
	target := filepath.Join(outside, "target")
	if err := os.WriteFile(target, []byte("kept"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, "sub", "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "lnk")); err != nil {
		t.Fatal(err)
	}
	for rel, code := range map[string]string{
		"sub/new":  "EEXIST",
		"sub/link": "EEXIST",
		"lnk/new":  "ELOOP",
		"sub/../x": "EINVAL",
		"none/x":   "ENOENT",
		"/tmp/x":   "EINVAL",
		"sub":      "EEXIST",
	} {
		frametest.WantError(t, rel, streamWriteAll(t, h, dir, rel, "x"), code, "")
	}
	if b, _ := os.ReadFile(target); string(b) != "kept" {
		t.Fatalf("the link's target changed: %q", b)
	}
	if _, err := os.Stat(filepath.Join(outside, "new")); err == nil {
		t.Fatal("a write went through a link")
	}
	// A cancel and a wrong chunk each remove the file that the stream made, before the last frame.
	for code, last := range map[string]proto.Message{
		"ECANCELED": &guestpb.Cancel{}, "EINVAL": chunk(""), "": chunk(strings.Repeat("z", 1<<20+1)),
	} {
		call := h.Open(streamWrite(dir, "ended"+code))
		h.Next(call)
		h.Later(call, chunk("part"))
		if m := h.Next(call); m.GetWrote().GetTotal() != 4 {
			t.Fatalf("%v", m)
		}
		h.Later(call, last)
		if code == "" {
			code = "EINVAL"
		}
		frametest.WantError(t, "a stream that ended", h.Next(call), code, "")
		if left, _ := filepath.Glob(filepath.Join(dir, "ended*")); len(left) != 0 {
			t.Fatalf("still there: %q", left)
		}
	}
	// The mode is the frame's, less the umask of the serving process; no more than 0777.
	private := streamWrite(dir, "private")
	private.Mode = new(uint32(0o600))
	call := h.Open(private)
	h.Next(call)
	h.Later(call, &guestpb.Close{})
	h.Next(call)
	if st, err := os.Stat(filepath.Join(dir, "private")); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("%v %v", st, err)
	}
	setuid := streamWrite(dir, "mode")
	setuid.Mode = new(uint32(0o4755))
	frametest.WantError(t, "a setuid mode", h.Ask(setuid), "EINVAL", "stream_write.mode")
}

func TestAStreamWriteRefusesACallerPastItsWindow(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	// Many chunks sent at once without waiting for the counts: the guest agent either
	// writes them in time or says that the caller sent past its window, and never holds more than 64.
	call := h.Open(streamWrite(dir, "flood"))
	big := chunk(strings.Repeat("z", 1<<20))
	for range 200 {
		h.Later(call, big)
	}
	h.Later(call, &guestpb.Close{})
	m := h.Next(call)
	for m.GetWriteOpened() != nil || m.GetWrote() != nil {
		m = h.Next(call)
	}
	if m.GetWriteEnd() == nil {
		frametest.WantError(t, "a flood", m, "EINVAL", "past its window")
		if _, err := os.Lstat(filepath.Join(dir, "flood")); !os.IsNotExist(err) {
			t.Fatal("the file of a broken stream is still there")
		}
	} else if m.GetWriteEnd().GetTotal() != 200<<20 {
		t.Fatalf("%v", m)
	}
}

// At most 64 chunks wait, and no chunk comes after the close. The first reason that a stream ends is its reason.
func TestWhatEndsAWriteStream(t *testing.T) {
	stream := func() *writeStream {
		w := &writeStream{}
		w.cond = sync.NewCond(&w.mu)
		return w
	}
	w := stream()
	for range maxChunksWaiting {
		w.push([]byte("a"))
	}
	if b, _, end := w.next(); string(b) != "a" || end != "" {
		t.Fatalf("64 chunks: %q", end)
	}
	w.push([]byte("a"))
	w.push([]byte("a"))
	w.stop()
	if _, _, end := w.next(); !strings.Contains(end, "past its window") {
		t.Fatalf("65 chunks: %q", end)
	}
	w = stream()
	w.close()
	w.push([]byte("a"))
	if _, _, end := w.next(); !strings.Contains(end, "after the close") {
		t.Fatalf("a chunk after the close: %q", end)
	}
}

// The end of the connection stops each stream: a write removes the file that it made.
func TestTheEndOfTheConnectionRemovesAnUnclosedWrite(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	if m := h.Ask(streamWrite(dir, "half")); m.GetWriteOpened() == nil {
		t.Fatalf("%v", m)
	}
	_ = h.in.Close()
	if _, ok := h.wait(5 * time.Second); !ok {
		t.Fatal("the spawner did not end")
	}
	if _, err := os.Lstat(filepath.Join(dir, "half")); !os.IsNotExist(err) {
		t.Fatalf("the unclosed file is still there: %v", err)
	}
}

func rename(root, from, to string, ifThere guestpb.IfThere) *guestpb.Rename {
	return &guestpb.Rename{Root: &root, From: &from, To: &to, IfThere: &ifThere}
}

func removeOf(root, rel string, most uint32) *guestpb.Remove {
	return &guestpb.Remove{Root: &root, Path: &rel, Max: &most}
}

func TestMkdirRenameAndRemoveStayBeneathTheRoot(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	outside := realTemp(t)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	done := func(body proto.Message) {
		t.Helper()
		m := h.Ask(body)
		if m.GetDone() == nil && m.GetRemoveResult().GetRemoved() != guestpb.Removed_REMOVED_ALL {
			t.Fatalf("%v: %v", body, m)
		}
	}
	refused := func(body proto.Message, code string) {
		t.Helper()
		frametest.WantError(t, fmt.Sprint(body), h.Ask(body), code, "")
	}
	mkdir := func(rel string) *guestpb.Mkdir { return &guestpb.Mkdir{Root: &dir, Path: &rel} }
	const fail, replace = guestpb.IfThere_IF_THERE_FAIL, guestpb.IfThere_IF_THERE_REPLACE
	done(mkdir("a/b/c"))
	done(mkdir("a/b/c")) // A folder that is there.
	must(os.Symlink(outside, filepath.Join(dir, "a", "out")))
	must(os.WriteFile(filepath.Join(dir, "a", "file"), []byte("f"), 0o644))
	refused(mkdir("a/out/new"), "ELOOP")
	refused(mkdir("a/file/new"), "ENOTDIR")
	refused(mkdir("a/../b"), "EINVAL")
	if _, err := os.Stat(filepath.Join(outside, "new")); err == nil {
		t.Fatal("mkdir went through a link")
	}

	// Rename: a file, then refused onto a name with IF_THERE_FAIL, and a link moves as the link.
	done(rename(dir, "a/file", "a/b/moved", fail))
	must(os.WriteFile(filepath.Join(dir, "a", "other"), []byte("o"), 0o644))
	refused(rename(dir, "a/other", "a/b/moved", fail), "EEXIST")
	if b, _ := os.ReadFile(filepath.Join(dir, "a", "b", "moved")); string(b) != "f" {
		t.Fatalf("IF_THERE_FAIL replaced the file: %q", b)
	}
	done(rename(dir, "a/other", "a/b/moved", replace))
	if b, _ := os.ReadFile(filepath.Join(dir, "a", "b", "moved")); string(b) != "o" {
		t.Fatalf("IF_THERE_REPLACE kept the file: %q", b)
	}
	done(rename(dir, "a/out", "a/b/out2", replace))
	if target, err := os.Readlink(filepath.Join(dir, "a", "b", "out2")); err != nil || target != outside {
		t.Fatalf("the link did not move as a link: %q %v", target, err)
	}
	refused(rename(dir, "a/b/out2/x", "a/y", replace), "ELOOP")

	// Remove: a link (never what it names), a file, and a folder with a link to outside in it.
	must(os.WriteFile(filepath.Join(outside, "keep"), []byte("k"), 0o644))
	must(os.MkdirAll(filepath.Join(dir, "tree", "x", "y"), 0o755))
	must(os.WriteFile(filepath.Join(dir, "tree", "x", "y", "f"), []byte("f"), 0o644))
	must(os.Symlink(outside, filepath.Join(dir, "tree", "x", "out")))
	must(syscall.Mkfifo(filepath.Join(dir, "tree", "fifo"), 0o644))
	done(removeOf(dir, "a/b/out2", 100))
	done(removeOf(dir, "tree", 100))
	if _, err := os.Lstat(filepath.Join(dir, "tree")); !os.IsNotExist(err) {
		t.Fatal("the tree is still there")
	}
	if b, err := os.ReadFile(filepath.Join(outside, "keep")); err != nil || string(b) != "k" {
		t.Fatalf("a remove went through a link: %v", err)
	}
	refused(removeOf(dir, "none", 100), "ENOENT")
	refused(removeOf(dir, "..", 100), "EINVAL")
	must(os.Symlink(outside, filepath.Join(dir, "lnk")))
	refused(removeOf(dir, "lnk/keep", 100), "ELOOP")
	if _, err := os.Stat(filepath.Join(outside, "keep")); err != nil {
		t.Fatal("a remove through a link removed a file outside")
	}
}

// The safe open refuses a path that leaves its root in words, whoever calls it: the definition's limits are the
// first check, and this is the second.
func TestTheSafeOpenRefusesAPathInWords(t *testing.T) {
	for rel, want := range map[string]string{
		"": "empty", "/a": "is absolute", "a//b": "empty part", "./a": "`.`", "a/../b": "`..`", "a\x00": "NUL",
		strings.Repeat("a", 4097): "longer than",
	} {
		if _, err := splitRel("read", rel); err == nil || err.code != "EINVAL" || !strings.Contains(err.msg, want) {
			t.Errorf("%.20q: %v", rel, err)
		}
	}
	for _, root := range []string{"", "relative", "/a/..", "/a//b", "/a/", "/a\x00"} {
		if err := checkRoot("read", root); err == nil || !strings.Contains(err.msg, "not an absolute, clean path") {
			t.Errorf("%q: %v", root, err)
		}
	}
}

// The words of a kernel with no openat2: the op is refused, and says why.
func TestNoOpenat2IsARefusalInWords(t *testing.T) {
	err := words("stream-read", "/work", "f", errNoOpenat2)
	if err.code != "ENOSYS" || !strings.Contains(err.msg, "no openat2") || !strings.Contains(err.msg, "refuses the op") {
		t.Fatalf("%v", err)
	}
}

// A folder with more names than the `max` of a Readdir answers ETOOLARGE and sends none of them.
func TestReaddirWithMax(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	for _, n := range []string{"a", "b", "c"} {
		if err := os.WriteFile(filepath.Join(dir, n), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if m := h.Ask(names(dir, 3)); fmt.Sprint(m.GetReaddirResult().GetNames()) != "[a b c]" {
		t.Fatalf("%v", m)
	}
	frametest.WantError(t, "one name too many", h.Ask(names(dir, 2)), "ETOOLARGE", "more than 2 names")
	frametest.WantError(t, "no name", h.Ask(names(dir, 0)), "ETOOLARGE", "more than 0 names")
	frametest.WantError(t, "a file", h.Ask(names(filepath.Join(dir, "a"), 2)), "ENOTDIR", "")
}

// A Readdir reads no more names than its max and one: the size of the folder is the choice of Workspace code.
func TestAReaddirStopsAtItsMax(t *testing.T) {
	dir := realTemp(t)
	for i := range 20_000 {
		if err := syscall.Mknod(filepath.Join(dir, strconv.Itoa(i)), syscall.S_IFREG|0o600, 0); err != nil {
			t.Fatal(err)
		}
	}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	_, err := readdir(dir, 1)
	runtime.ReadMemStats(&after)
	if large := (*safeError)(nil); !errors.As(err, &large) || large.code != codeTooLarge {
		t.Fatalf("%v", err)
	}
	if got := after.TotalAlloc - before.TotalAlloc; got > 256<<10 {
		t.Errorf("%d bytes for a readdir of at most 1 name", got)
	}
	// All of them, in more than one read of the folder.
	m, err := readdir(dir, 20_000)
	if got := m.GetReaddirResult().GetNames(); err != nil || len(got) != 20_000 || !slices.IsSorted(got) {
		t.Errorf("%d names, %v", len(got), err)
	}
}

// A Remove takes at most its `max` of names in one call and answers REMOVED_PART while names are
// left, so a large tree goes in calls that each end in a short time; each call takes at least one
// name, even with a deep tree and a `max` of 1 (ADR-0076).
func TestARemoveWithMaxGoesInBoundedCalls(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	deep := filepath.Join(dir, "tree", "a", "b", "c")
	if err := os.MkdirAll(deep, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := range 20 {
		if err := os.WriteFile(filepath.Join(dir, "tree", "a", "f"+itoa(int64(i))), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(deep, "leaf"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	// 25 names in all: 20 files, the leaf, and the folders tree, a, b and c.
	for _, max := range []uint32{1, 7} {
		calls := 0
		for {
			calls++
			if calls > 100 {
				t.Fatalf("max %d: no end after 100 calls", max)
			}
			m := h.Ask(removeOf(dir, "tree", max))
			if m.GetRemoveResult() == nil {
				t.Fatalf("max %d: %v", max, m)
			}
			if m.GetRemoveResult().GetRemoved() == guestpb.Removed_REMOVED_ALL {
				break
			}
		}
		if _, err := os.Lstat(filepath.Join(dir, "tree")); !os.IsNotExist(err) {
			t.Fatalf("max %d: the tree is still there", max)
		}
		if want := int((25 + max - 1) / max); calls < want || calls > want+1 {
			t.Fatalf("max %d: %d calls for 25 names", max, calls)
		}
		if max == 1 {
			// Again, for the next max.
			if err := os.MkdirAll(deep, 0o755); err != nil {
				t.Fatal(err)
			}
			for i := range 20 {
				if err := os.WriteFile(filepath.Join(dir, "tree", "a", "f"+itoa(int64(i))), nil, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(deep, "leaf"), nil, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	frametest.WantError(t, "max 0", h.Ask(removeOf(dir, "tree", 0)), "EINVAL", "remove.max")
}

// The default ACL of ADR-0005 on a Repo Slot's folder: the guest agent sets it itself, with no
// program of the image, so each file made beneath the folder is group-writable whatever the umask.
func TestDefaultACLMakesEachNewFileGroupWritable(t *testing.T) {
	h := start(t)
	dir := realTemp(t)
	outside := realTemp(t)
	acl := func(rel string) *guestpb.FromGuest {
		t.Helper()
		return h.Ask(&guestpb.DefaultAcl{Root: &dir, Path: &rel})
	}
	if err := os.Mkdir(filepath.Join(dir, "slot"), 0o700); err != nil {
		t.Fatal(err)
	}
	f := acl("slot")
	if f.GetError().GetCode() == "ENOTSUP" {
		t.Skipf("the test's file system has no POSIX ACL: %v", f)
	}
	if f.GetDone() == nil {
		t.Fatalf("%v", f)
	}
	buf := make([]byte, 256)
	n, err := syscall.Getxattr(filepath.Join(dir, "slot"), "system.posix_acl_default", buf)
	if err != nil {
		t.Fatalf("no default ACL on the folder: %v", err)
	}
	// posix_acl_xattr: version 2, then {tag, perm, id} of u::rwx, g::rwx, o::r-x, little-endian.
	want := []byte{2, 0, 0, 0,
		0x01, 0, 7, 0, 0xff, 0xff, 0xff, 0xff,
		0x04, 0, 7, 0, 0xff, 0xff, 0xff, 0xff,
		0x20, 0, 5, 0, 0xff, 0xff, 0xff, 0xff}
	if string(buf[:n]) != string(want) {
		t.Fatalf("the default ACL is %x, want %x", buf[:n], want)
	}
	old := syscall.Umask(0o077)
	err = os.WriteFile(filepath.Join(dir, "slot", "made"), nil, 0o666)
	syscall.Umask(old)
	if err != nil {
		t.Fatal(err)
	}
	if st, err := os.Stat(filepath.Join(dir, "slot", "made")); err != nil || st.Mode().Perm() != 0o664 {
		t.Fatalf("a file made under umask 077 is %v (%v), want 0664", st.Mode().Perm(), err)
	}

	if err := os.Symlink(outside, filepath.Join(dir, "out")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "file"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	for rel, code := range map[string]string{"out": "ELOOP", "file": "ENOTDIR", "slot/..": "EINVAL", "none": "ENOENT"} {
		frametest.WantError(t, rel, acl(rel), code, "")
	}
	if n, err := syscall.Getxattr(outside, "system.posix_acl_default", buf); err == nil && n > 0 {
		t.Fatal("the ACL went through a link")
	}
}
