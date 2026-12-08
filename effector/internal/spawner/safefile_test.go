package spawner

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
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

// streamed is what a stream read answered: its opened frame, its bytes, and its last frame.
type streamed struct {
	opened map[string]any
	data   []byte
	last   map[string]any
}

// readStream reads root/rel by `stream-read`, giving credit of `step` bytes each time the credit
// given is used up. It checks that the guest agent never sends more than the credit.
func readStreamAll(t *testing.T, h *harness, id, root, rel string, maxBytes, window, step int64) streamed {
	t.Helper()
	h.send(map[string]any{"op": "stream-read", "id": id, "root": root, "path": rel, "max": maxBytes, "window": window})
	var out streamed
	given := window
	for {
		f := h.next(id)
		switch f["op"] {
		case "opened":
			if out.opened != nil {
				t.Fatalf("%s: a second opened frame: %v", id, f)
			}
			out.opened = f
		case "data":
			if out.opened == nil {
				t.Fatalf("%s: data before opened", id)
			}
			b, err := base64.StdEncoding.DecodeString(f["data"].(string))
			if err != nil || len(b) == 0 || len(b) > streamPart {
				t.Fatalf("%s: a data frame of %d bytes (%v)", id, len(b), err)
			}
			out.data = append(out.data, b...)
			if int64(len(out.data)) > given {
				t.Fatalf("%s: %d bytes came, more than the credit of %d", id, len(out.data), given)
			}
			if int64(len(out.data)) == given && step > 0 {
				given += step
				h.send(map[string]any{"op": "credit", "id": id, "bytes": step})
			}
		case "end", "error":
			out.last = f
			return out
		default:
			t.Fatalf("%s: unexpected frame %v", id, f)
		}
		if out.opened != nil && len(out.data) == 0 && given == 0 && step > 0 {
			given += step
			h.send(map[string]any{"op": "credit", "id": id, "bytes": step})
		}
	}
}

func TestAStreamReadSendsTheFileInPartsWithinItsCredit(t *testing.T) {
	h := start(t, nil)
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
	got := readStreamAll(t, h, "r1", dir, "f", 1<<20, 1000, 70_000)
	if got.last["op"] != "end" || !bytes.Equal(got.data, data) || got.last["bytes"] != float64(len(data)) {
		t.Fatalf("%v, %d bytes", got.last, len(got.data))
	}
	if got.opened["size"] != float64(len(data)) || got.opened["links"] != float64(1) {
		t.Fatalf("%v", got.opened)
	}
	deep := readStreamAll(t, h, "r2", dir, "a/b/g", 4, 4, 0)
	if deep.last["op"] != "end" || string(deep.data) != "deep" {
		t.Fatalf("a window the size of the file ends without one more credit: %v %q", deep.last, deep.data)
	}
	empty := filepath.Join(dir, "empty")
	if err := os.WriteFile(empty, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if e := readStreamAll(t, h, "r3", dir, "empty", 0, 0, 0); e.last["op"] != "end" || e.last["bytes"] != float64(0) {
		t.Fatalf("%v", e.last)
	}
	// A hard link: the count of links says it, and the caller judges.
	if err := os.Link(filepath.Join(dir, "a", "b", "g"), filepath.Join(dir, "hard")); err != nil {
		t.Fatal(err)
	}
	if hl := readStreamAll(t, h, "r4", dir, "hard", 10, 10, 0); hl.opened["links"] != float64(2) || string(hl.data) != "deep" {
		t.Fatalf("%v %q", hl.opened, hl.data)
	}
}

func TestAStreamReadWaitsForCreditAndStopsAtCancel(t *testing.T) {
	h := start(t, nil)
	dir := realTemp(t)
	if err := os.WriteFile(filepath.Join(dir, "f"), bytes.Repeat([]byte("x"), 100), 0o644); err != nil {
		t.Fatal(err)
	}
	h.send(map[string]any{"op": "stream-read", "id": "w", "root": dir, "path": "f", "max": 100, "window": 10})
	if f := h.next("w"); f["op"] != "opened" {
		t.Fatalf("%v", f)
	}
	if f := h.next("w"); f["op"] != "data" || f["data"] != base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("x"), 10)) {
		t.Fatalf("%v", f)
	}
	// No more credit: nothing more comes.
	h.send(spawnFrame("probe", "true"))
	h.collect("probe")
	for _, f := range h.held {
		if f["id"] == "w" {
			t.Fatalf("a frame came with no credit: %v", f)
		}
	}
	h.send(map[string]any{"op": "cancel", "id": "w"})
	if f := h.next("w"); f["op"] != "error" || f["code"] != "ECANCELED" {
		t.Fatalf("%v", f)
	}
	// The id is free again.
	if r := readStreamAll(t, h, "w", dir, "f", 100, 100, 0); r.last["op"] != "end" {
		t.Fatalf("%v", r.last)
	}
}

func TestAStreamReadKeepsToItsMax(t *testing.T) {
	h := start(t, nil)
	dir := realTemp(t)
	file := filepath.Join(dir, "f")
	if err := os.WriteFile(file, []byte("0123456789"), 0o644); err != nil {
		t.Fatal(err)
	}
	if r := readStreamAll(t, h, "big", dir, "f", 9, 100, 0); r.last["code"] != "ETOOLARGE" || r.opened != nil {
		t.Fatalf("a file larger than max is refused before opened: %v %v", r.opened, r.last)
	}
	// A file that grows past max after the open: the part that passes max is not sent.
	h.send(map[string]any{"op": "stream-read", "id": "grow", "root": dir, "path": "f", "max": 15, "window": 0})
	if f := h.next("grow"); f["op"] != "opened" || f["size"] != float64(10) {
		t.Fatalf("%v", f)
	}
	fh, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fh.WriteString(strings.Repeat("y", 20))
	_ = fh.Close()
	h.send(map[string]any{"op": "credit", "id": "grow", "bytes": 1000})
	var sent int
	for {
		f := h.next("grow")
		if f["op"] == "data" {
			b, _ := base64.StdEncoding.DecodeString(f["data"].(string))
			sent += len(b)
			continue
		}
		if f["op"] != "error" || f["code"] != "ETOOLARGE" || sent > 15 {
			t.Fatalf("%v after %d bytes", f, sent)
		}
		break
	}
	// A /proc file says 0 bytes and reads longer: the max holds.
	if r := readStreamAll(t, h, "proc", "/proc/self", "status", 8, 100, 0); r.last["op"] != "error" {
		// /proc/self is a link: the root is refused, which is also no read.
		t.Fatalf("%v", r.last)
	}
	for _, bad := range []map[string]any{
		{"op": "stream-read", "id": "m1", "root": dir, "path": "f"},
		{"op": "stream-read", "id": "m2", "root": dir, "path": "f", "max": -1},
		{"op": "stream-read", "id": "m3", "root": dir, "path": "f", "max": 1, "window": -1},
		{"op": "credit", "id": "m4", "bytes": 0},
	} {
		h.send(bad)
		if f := h.next(bad["id"].(string)); f["op"] != "error" || f["code"] != "EINVAL" {
			t.Errorf("%v: %v", bad, f)
		}
	}
}

// refused reads root/rel and wants a refusal with code and words that match.
func refused(t *testing.T, h *harness, id, root, rel, code, words string) {
	t.Helper()
	done := make(chan streamed, 1)
	go func() { done <- readStreamAll(t, h, id, root, rel, 1<<20, 1<<20, 0) }()
	select {
	case r := <-done:
		msg, _ := r.last["message"].(string)
		if r.last["op"] != "error" || r.last["code"] != code || !strings.Contains(msg, words) || r.opened != nil {
			t.Errorf("%s (%s): %v %v", id, rel, r.opened, r.last)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("%s: the open waited", id)
	}
}

func TestAStreamReadRefusesEveryHostilePath(t *testing.T) {
	h := start(t, nil)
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

	if r := readStreamAll(t, h, "ok", dir, "real/sub/f", 10, 10, 0); string(r.data) != "ok" {
		t.Fatalf("the plain path: %v", r.last)
	}
	refused(t, h, "mid-in", dir, "in/sub/f", "ELOOP", "a link is in the path")
	refused(t, h, "mid-out", dir, "out/secret", "ELOOP", "a link is in the path")
	refused(t, h, "mid-rel", dir, "relin/sub/f", "ELOOP", "a link is in the path")
	refused(t, h, "last-out", dir, "real/last", "ELOOP", "a link is in the path")
	refused(t, h, "last-in", dir, "real/near", "ELOOP", "a link is in the path")
	refused(t, h, "dotdot", dir, "real/../real/sub/f", "EINVAL", "`..`")
	refused(t, h, "dotdot-out", dir, "../"+filepath.Base(outside)+"/secret", "EINVAL", "`..`")
	refused(t, h, "dot", dir, "./real/sub/f", "EINVAL", "`.`")
	refused(t, h, "abs", dir, secret, "EINVAL", "is absolute")
	refused(t, h, "empty", dir, "", "EINVAL", "empty")
	refused(t, h, "slashes", dir, "real//sub/f", "EINVAL", "empty part")
	refused(t, h, "fifo", dir, "fifo", "ENOTREG", "a FIFO")
	refused(t, h, "sock", dir, "sock", "ENOTREG", "a socket")
	refused(t, h, "folder", dir, "real", "EISDIR", "a folder")
	refused(t, h, "device", "/dev", "null", "ENOTREG", "a character device")
	refused(t, h, "root-link", filepath.Join(outside, "rootlink"), "real/sub/f", "ELOOP", "a link is in the path")
	refused(t, h, "root-rel", "relative", "f", "EINVAL", "not an absolute, clean path")
	refused(t, h, "root-unclean", dir+"/real/..", "real/sub/f", "EINVAL", "not an absolute, clean path")
	refused(t, h, "missing", dir, "real/none", "ENOENT", "no such file")
	// A mount on the way: /proc is one beneath /.
	refused(t, h, "xdev", "/", "proc/version", "EXDEV", "crosses a mount")
	// A magic link of /proc: /proc/<pid>/root and /proc/<pid>/fd/N.
	pid := strconv.Itoa(os.Getpid())
	refused(t, h, "magic-root", "/proc/"+pid, "root/etc/hostname", "ELOOP", "a link is in the path")
	f, err := os.Open(secret)
	must(err)
	defer func() { _ = f.Close() }()
	refused(t, h, "magic-fd", "/proc/"+pid, fmt.Sprintf("fd/%d", f.Fd()), "ELOOP", "a link is in the path")
}

// A link that a process swaps in while the guest agent opens the path: each read is the file of
// the real folder or a refusal, and never the file that the link names.
func TestAStreamReadRefusesALinkSwappedInDuringTheWalk(t *testing.T) {
	h := start(t, nil)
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
		r := readStreamAll(t, h, "race-"+strconv.Itoa(i), dir, "a/f", 100, 100, 0)
		switch {
		case bytes.Contains(r.data, []byte("SECRET")):
			stop.Store(true)
			wg.Wait()
			t.Fatalf("read %d followed the swapped-in link", i)
		case r.last["op"] == "end":
			plain++
		default:
			refusals++
		}
	}
	stop.Store(true)
	wg.Wait()
	t.Logf("300 reads during the swaps: %d of the real file, %d refused", plain, refusals)
}

// streamWrite writes chunks to root/rel by `stream-write`, then closes; it gives the last frame.
func streamWriteAll(t *testing.T, h *harness, id, root, rel string, chunks ...string) map[string]any {
	t.Helper()
	h.send(map[string]any{"op": "stream-write", "id": id, "root": root, "path": rel})
	f := h.next(id)
	if f["op"] != "opened" {
		return f
	}
	var total int
	for _, c := range chunks {
		h.send(map[string]any{"op": "chunk", "id": id, "data": base64.StdEncoding.EncodeToString([]byte(c))})
		total += len(c)
		if f := h.next(id); f["op"] != "wrote" || f["bytes"] != float64(total) {
			return f
		}
	}
	h.send(map[string]any{"op": "close", "id": id})
	return h.next(id)
}

func TestAStreamWriteMakesANewFileAndAnswersEachCount(t *testing.T) {
	h := start(t, nil)
	dir := realTemp(t)
	if err := os.MkdirAll(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if f := streamWriteAll(t, h, "w1", dir, "sub/new", "one ", "two ", "three"); f["op"] != "ok" || f["bytes"] != float64(13) {
		t.Fatalf("%v", f)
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
	for id, c := range map[string]struct{ rel, code string }{
		"exists":     {"sub/new", "EEXIST"},
		"link-last":  {"sub/link", "EEXIST"},
		"link-mid":   {"lnk/new", "ELOOP"},
		"dotdot":     {"sub/../x", "EINVAL"},
		"no-folder":  {"none/x", "ENOENT"},
		"abs":        {"/tmp/x", "EINVAL"},
		"folder-has": {"sub", "EEXIST"},
	} {
		if f := streamWriteAll(t, h, id, dir, c.rel, "x"); f["op"] != "error" || f["code"] != c.code {
			t.Errorf("%s: %v", id, f)
		}
	}
	if b, _ := os.ReadFile(target); string(b) != "kept" {
		t.Fatalf("the link's target changed: %q", b)
	}
	if _, err := os.Stat(filepath.Join(outside, "new")); err == nil {
		t.Fatal("a write went through a link")
	}
	// A cancel removes the file that the stream made.
	h.send(map[string]any{"op": "stream-write", "id": "c", "root": dir, "path": "cancelled"})
	if f := h.next("c"); f["op"] != "opened" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "chunk", "id": "c", "data": base64.StdEncoding.EncodeToString([]byte("part"))})
	if f := h.next("c"); f["op"] != "wrote" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "cancel", "id": "c"})
	if f := h.next("c"); f["op"] != "error" || f["code"] != "ECANCELED" {
		t.Fatalf("%v", f)
	}
	if _, err := os.Lstat(filepath.Join(dir, "cancelled")); !os.IsNotExist(err) {
		t.Fatalf("the cancelled file is still there: %v", err)
	}
	// A mode: no more than 0777, and the umask of the serving process applies.
	h.send(map[string]any{"op": "stream-write", "id": "mode", "root": dir, "path": "mode", "mode": 0o4755})
	if f := h.next("mode"); f["op"] != "error" || f["code"] != "EINVAL" {
		t.Fatalf("a setuid mode: %v", f)
	}
}

func TestAStreamWriteRefusesACallerPastItsWindow(t *testing.T) {
	h := start(t, nil)
	dir := realTemp(t)
	// A FIFO with no reader would hold a write: the write stream makes a new file, so a chunk cannot
	// wait on one. Many chunks sent at once without waiting for the counts: the guest agent either
	// writes them in time or says that the caller sent past its window, and never holds more than 64.
	h.send(map[string]any{"op": "stream-write", "id": "flood", "root": dir, "path": "flood"})
	if f := h.next("flood"); f["op"] != "opened" {
		t.Fatalf("%v", f)
	}
	big := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("z"), maxChunk))
	for range 200 {
		h.send(map[string]any{"op": "chunk", "id": "flood", "data": big})
	}
	h.send(map[string]any{"op": "close", "id": "flood"})
	for {
		f := h.next("flood")
		if f["op"] == "wrote" {
			continue
		}
		if f["op"] == "ok" {
			if f["bytes"] != float64(200*maxChunk) {
				t.Fatalf("%v", f)
			}
		} else if f["code"] != "EINVAL" || !strings.Contains(f["message"].(string), "past its window") {
			t.Fatalf("%v", f)
		} else if _, err := os.Lstat(filepath.Join(dir, "flood")); !os.IsNotExist(err) {
			t.Fatal("the file of a broken stream is still there")
		}
		break
	}
	// A chunk larger than 1 MiB ends the stream.
	h.send(map[string]any{"op": "stream-write", "id": "huge", "root": dir, "path": "huge"})
	if f := h.next("huge"); f["op"] != "opened" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "chunk", "id": "huge",
		"data": base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("z"), maxChunk+1))})
	if f := h.next("huge"); f["op"] != "error" || f["code"] != "EINVAL" {
		t.Fatalf("%v", f)
	}
}

// The end of the channel stops each stream: a write removes the file that it made.
func TestTheEndOfTheChannelRemovesAnUnclosedWrite(t *testing.T) {
	h := start(t, nil)
	dir := realTemp(t)
	h.send(map[string]any{"op": "stream-write", "id": "w", "root": dir, "path": "half"})
	if f := h.next("w"); f["op"] != "opened" {
		t.Fatalf("%v", f)
	}
	_ = h.in.Close()
	if _, ok := h.wait(5 * time.Second); !ok {
		t.Fatal("the spawner did not end")
	}
	for range 100 {
		if _, err := os.Lstat(filepath.Join(dir, "half")); os.IsNotExist(err) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("the unclosed file is still there")
}

func TestMkdirRenameAndRemoveStayBeneathTheRoot(t *testing.T) {
	h := start(t, nil)
	dir := realTemp(t)
	outside := realTemp(t)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	op := func(frame map[string]any) map[string]any {
		t.Helper()
		h.send(frame)
		return h.next(frame["id"].(string))
	}
	if f := op(map[string]any{"op": "mkdir", "id": "m1", "root": dir, "path": "a/b/c"}); f["op"] != "ok" {
		t.Fatalf("%v", f)
	}
	if f := op(map[string]any{"op": "mkdir", "id": "m2", "root": dir, "path": "a/b/c"}); f["op"] != "ok" {
		t.Fatalf("a folder that is there: %v", f)
	}
	must(os.Symlink(outside, filepath.Join(dir, "a", "out")))
	must(os.WriteFile(filepath.Join(dir, "a", "file"), []byte("f"), 0o644))
	for id, c := range map[string]struct{ rel, code string }{
		"m-link": {"a/out/new", "ELOOP"},
		"m-file": {"a/file/new", "ENOTDIR"},
		"m-dots": {"a/../b", "EINVAL"},
	} {
		if f := op(map[string]any{"op": "mkdir", "id": id, "root": dir, "path": c.rel}); f["op"] != "error" || f["code"] != c.code {
			t.Errorf("%s: %v", id, f)
		}
	}
	if _, err := os.Stat(filepath.Join(outside, "new")); err == nil {
		t.Fatal("mkdir went through a link")
	}

	// rename: a file, then refused onto a name with noReplace, and a link moves as the link.
	if f := op(map[string]any{"op": "rename", "id": "r1", "root": dir, "from": "a/file", "to": "a/b/moved"}); f["op"] != "ok" {
		t.Fatalf("%v", f)
	}
	must(os.WriteFile(filepath.Join(dir, "a", "other"), []byte("o"), 0o644))
	if f := op(map[string]any{"op": "rename", "id": "r2", "root": dir, "from": "a/other", "to": "a/b/moved",
		"noReplace": true}); f["op"] != "error" || f["code"] != "EEXIST" {
		t.Fatalf("%v", f)
	}
	if f := op(map[string]any{"op": "rename", "id": "r3", "root": dir, "from": "a/out", "to": "a/b/out2"}); f["op"] != "ok" {
		t.Fatalf("%v", f)
	}
	if target, err := os.Readlink(filepath.Join(dir, "a", "b", "out2")); err != nil || target != outside {
		t.Fatalf("the link did not move as a link: %q %v", target, err)
	}
	if f := op(map[string]any{"op": "rename", "id": "r4", "root": dir, "from": "a/b/out2/x", "to": "a/y"}); f["op"] != "error" || f["code"] != "ELOOP" {
		t.Fatalf("a rename through a link: %v", f)
	}

	// remove: a link (never what it names), a file, and a folder with a link to outside in it.
	must(os.WriteFile(filepath.Join(outside, "keep"), []byte("k"), 0o644))
	must(os.MkdirAll(filepath.Join(dir, "tree", "x", "y"), 0o755))
	must(os.WriteFile(filepath.Join(dir, "tree", "x", "y", "f"), []byte("f"), 0o644))
	must(os.Symlink(outside, filepath.Join(dir, "tree", "x", "out")))
	must(syscall.Mkfifo(filepath.Join(dir, "tree", "fifo"), 0o644))
	if f := op(map[string]any{"op": "remove", "id": "x1", "root": dir, "path": "a/b/out2"}); f["op"] != "ok" {
		t.Fatalf("%v", f)
	}
	if f := op(map[string]any{"op": "remove", "id": "x2", "root": dir, "path": "tree"}); f["op"] != "ok" {
		t.Fatalf("%v", f)
	}
	if _, err := os.Lstat(filepath.Join(dir, "tree")); !os.IsNotExist(err) {
		t.Fatal("the tree is still there")
	}
	if b, err := os.ReadFile(filepath.Join(outside, "keep")); err != nil || string(b) != "k" {
		t.Fatalf("a remove went through a link: %v", err)
	}
	if f := op(map[string]any{"op": "remove", "id": "x3", "root": dir, "path": "none"}); f["op"] != "error" || f["code"] != "ENOENT" {
		t.Fatalf("%v", f)
	}
	if f := op(map[string]any{"op": "remove", "id": "x4", "root": dir, "path": ".."}); f["op"] != "error" || f["code"] != "EINVAL" {
		t.Fatalf("%v", f)
	}
	must(os.Symlink(outside, filepath.Join(dir, "lnk")))
	if f := op(map[string]any{"op": "remove", "id": "x5", "root": dir, "path": "lnk/keep"}); f["op"] != "error" || f["code"] != "ELOOP" {
		t.Fatalf("%v", f)
	}
	if _, err := os.Stat(filepath.Join(outside, "keep")); err != nil {
		t.Fatal("a remove through a link removed a file outside")
	}
}

// The words of a kernel with no openat2: the op is refused, and says why.
func TestNoOpenat2IsARefusalInWords(t *testing.T) {
	err := words("stream-read", "/work", "f", errNoOpenat2)
	if err.code != "ENOSYS" || !strings.Contains(err.msg, "no openat2") || !strings.Contains(err.msg, "refuses the op") {
		t.Fatalf("%v", err)
	}
}

// `readdir` with `max`: a folder with more names answers ETOOLARGE and sends none of them.
func TestReaddirWithMax(t *testing.T) {
	h := start(t, nil)
	dir := realTemp(t)
	for _, n := range []string{"a", "b", "c"} {
		if err := os.WriteFile(filepath.Join(dir, n), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	h.send(map[string]any{"op": "readdir", "id": "fits", "path": dir, "max": 3})
	if f := h.next("fits"); f["op"] != "ok" || fmt.Sprint(f["names"]) != "[a b c]" {
		t.Fatalf("%v", f)
	}
	h.send(map[string]any{"op": "readdir", "id": "over", "path": dir, "max": 2})
	if f := h.next("over"); f["op"] != "error" || f["code"] != "ETOOLARGE" || f["names"] != nil {
		t.Fatalf("%v", f)
	}
}

// A remove with `max` takes at most that many names in one call and answers `more` while names are
// left, so a large tree goes in calls that each end in a short time; each call takes at least one
// name, even with a deep tree and a `max` of 1 (ADR-0076).
func TestARemoveWithMaxGoesInBoundedCalls(t *testing.T) {
	h := start(t, nil)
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
	for _, max := range []int64{1, 7} {
		calls := 0
		for {
			calls++
			if calls > 100 {
				t.Fatalf("max %d: no end after 100 calls", max)
			}
			id := "rm" + itoa(max) + "-" + itoa(int64(calls))
			h.send(map[string]any{"op": "remove", "id": id, "root": dir, "path": "tree", "max": max})
			f := h.next(id)
			if f["op"] != "ok" {
				t.Fatalf("max %d: %v", max, f)
			}
			if f["more"] != true {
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
	h.send(map[string]any{"op": "remove", "id": "rm0", "root": dir, "path": "tree", "max": 0})
	if f := h.next("rm0"); f["op"] != "error" || f["code"] != "EINVAL" {
		t.Fatalf("max 0: %v", f)
	}
}

// The default ACL of ADR-0005 on a Repo Slot's folder: the guest agent sets it itself, with no
// program of the image, so each file made beneath the folder is group-writable whatever the umask.
func TestDefaultACLMakesEachNewFileGroupWritable(t *testing.T) {
	h := start(t, nil)
	dir := realTemp(t)
	outside := realTemp(t)
	op := func(frame map[string]any) map[string]any {
		t.Helper()
		h.send(frame)
		return h.next(frame["id"].(string))
	}
	if err := os.Mkdir(filepath.Join(dir, "slot"), 0o700); err != nil {
		t.Fatal(err)
	}
	f := op(map[string]any{"op": "default-acl", "id": "a1", "root": dir, "path": "slot"})
	if f["op"] == "error" && f["code"] == "ENOTSUP" {
		t.Skipf("the test's file system has no POSIX ACL: %v", f)
	}
	if f["op"] != "ok" {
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
	for id, c := range map[string]struct{ rel, code string }{
		"a-link":    {"out", "ELOOP"},
		"a-file":    {"file", "ENOTDIR"},
		"a-dots":    {"slot/..", "EINVAL"},
		"a-missing": {"none", "ENOENT"},
	} {
		if f := op(map[string]any{"op": "default-acl", "id": id, "root": dir, "path": c.rel}); f["op"] != "error" || f["code"] != c.code {
			t.Errorf("%s: %v", id, f)
		}
	}
	if n, err := syscall.Getxattr(outside, "system.posix_acl_default", buf); err == nil && n > 0 {
		t.Fatal("the ACL went through a link")
	}
}
