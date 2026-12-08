package spawner

// The safe file ops (ADR-0076): a stream read and a stream write of one file, and mkdir, rename and
// remove, each beneath a root that the call names, by the safe open of beneath.go. The package
// comment of spawner.go gives their frames.

import (
	"encoding/base64"
	"errors"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	opStreamRead  = "stream-read"
	opStreamWrite = "stream-write"
	opCredit      = "credit"
	opChunk       = "chunk"
	opClose       = "close"
	opCancel      = "cancel"
	opMkdir       = "mkdir"
	opRename      = "rename"
	opRemove      = "remove"
	opDefaultACL  = "default-acl"
)

// streamPart is the most bytes in one `data` frame of a stream read.
const streamPart = 64 << 10

// maxCredit is the most bytes that one `credit` frame or a stream's first window may give.
const maxCredit = 1 << 30

// maxChunk is the most bytes in one `chunk` frame of a stream write.
const maxChunk = 1 << 20

// maxChunksWaiting is how many chunks of one stream write may wait to be written. The caller sends
// only a window ahead of the counts that it was answered: more is a caller out of step.
const maxChunksWaiting = 64

// removeDepth is the deepest folder that a remove goes into; removeRounds is how many times it
// reads one folder again while the folder still has names (a process can make names during the
// remove).
const (
	removeDepth  = 256
	removeRounds = 64
)

// A stream is a stream read or a stream write that is open: its ID names it until its last frame.
type stream interface{ stop() }

// readStream is the state of one stream read.
type readStream struct {
	mu       sync.Mutex
	cond     *sync.Cond
	credit   int64
	canceled bool
}

func (r *readStream) give(n int64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.credit+n > maxCredit*4 {
		r.credit = maxCredit * 4
	} else {
		r.credit += n
	}
	r.cond.Signal()
}

func (r *readStream) stop() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.canceled = true
	r.cond.Signal()
}

// take waits for credit, and gives at most want bytes of it; 0 when the stream was cancelled.
func (r *readStream) take(want int64) int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	for r.credit == 0 && !r.canceled {
		r.cond.Wait()
	}
	if r.canceled {
		return 0
	}
	n := min(want, r.credit)
	r.credit -= n
	return n
}

// writeStream is the state of one stream write.
type writeStream struct {
	mu       sync.Mutex
	cond     *sync.Cond
	chunks   [][]byte
	closing  bool
	canceled bool
	// broken is the words of a caller out of step (too many chunks waiting), or "".
	broken string
}

func (w *writeStream) push(b []byte) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closing || w.canceled || w.broken != "" {
		if !w.canceled && w.broken == "" {
			w.broken = "a chunk came after the close"
		}
		w.cond.Signal()
		return
	}
	if len(w.chunks) >= maxChunksWaiting {
		w.broken = "more than 64 chunks wait to be written: the caller sends past its window"
		w.cond.Signal()
		return
	}
	w.chunks = append(w.chunks, b)
	w.cond.Signal()
}

func (w *writeStream) close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closing = true
	w.cond.Signal()
}

func (w *writeStream) stop() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.canceled = true
	w.cond.Signal()
}

// next waits for the next thing to do: a chunk, the close, or the end (cancel or broken).
func (w *writeStream) next() (chunk []byte, closing bool, end string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for len(w.chunks) == 0 && !w.closing && !w.canceled && w.broken == "" {
		w.cond.Wait()
	}
	switch {
	case w.canceled:
		return nil, false, "canceled"
	case w.broken != "":
		return nil, false, w.broken
	case len(w.chunks) > 0:
		chunk = w.chunks[0]
		w.chunks = w.chunks[1:]
		return chunk, false, ""
	}
	return nil, true, ""
}

// addStream holds id for a stream, or says that the id is in use.
func (s *spawner) addStream(id string, st stream) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.procs[id]; ok {
		return false
	}
	if _, ok := s.streams[id]; ok {
		return false
	}
	s.streams[id] = st
	return true
}

func (s *spawner) dropStream(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.streams, id)
}

func (s *spawner) streamOf(id string) stream {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams[id]
}

// stopStreams ends each open stream: the channel has ended. It waits, at most 5 s, for each to
// finish, so a write removes its file before the process of `effector spawner` exits.
func (s *spawner) stopStreams() {
	s.mu.Lock()
	open := make([]stream, 0, len(s.streams))
	for _, st := range s.streams {
		open = append(open, st)
	}
	s.mu.Unlock()
	for _, st := range open {
		st.stop()
	}
	done := make(chan struct{})
	go func() {
		s.streamsRun.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
	}
}

func (s *spawner) failSafe(id string, err *safeError) {
	s.fail(id, err.code, err.msg)
}

// handleSafe takes the frames of the safe file ops. It says false for an op that is not one of them.
//
//nolint:gocyclo // one case for each file op of the wire, each a few lines
func (s *spawner) handleSafe(id string, f *inFrame) bool {
	switch f.Op {
	case opStreamRead:
		if f.Max == nil || *f.Max < 0 {
			s.fail(id, "EINVAL", "stream-read: max is missing or less than 0")
			return true
		}
		window := int64(0)
		if f.Window != nil {
			if *f.Window < 0 || *f.Window > maxCredit {
				s.fail(id, "EINVAL", "stream-read: window is less than 0 or more than 1 GiB")
				return true
			}
			window = *f.Window
		}
		r := &readStream{credit: window}
		r.cond = sync.NewCond(&r.mu)
		if !s.addStream(id, r) {
			s.fail(id, "EINVAL", "stream-read: the id "+quote(id)+" is in use")
			return true
		}
		s.streamsRun.Go(func() {
			s.streamRead(id, r, f.Root, f.Path, *f.Max)
		})
	case opCredit:
		if f.Bytes == nil || *f.Bytes <= 0 || *f.Bytes > maxCredit {
			s.fail(id, "EINVAL", "credit: bytes is missing, not above 0, or more than 1 GiB")
			return true
		}
		// A credit for a stream that has ended does nothing, as a stdin for a process that ended.
		if r, ok := s.streamOf(id).(*readStream); ok {
			r.give(*f.Bytes)
		}
	case opStreamWrite:
		mode := uint32(0o666)
		if f.Mode != nil {
			if *f.Mode < 0 || *f.Mode > 0o777 {
				s.fail(id, "EINVAL", "stream-write: mode is not from 0 to 0777")
				return true
			}
			mode = uint32(*f.Mode)
		}
		w := &writeStream{}
		w.cond = sync.NewCond(&w.mu)
		if !s.addStream(id, w) {
			s.fail(id, "EINVAL", "stream-write: the id "+quote(id)+" is in use")
			return true
		}
		s.streamsRun.Go(func() {
			s.streamWrite(id, w, f.Root, f.Path, mode)
		})
	case opChunk:
		data, ok := decode(f.Data)
		if !ok || f.Data == nil || len(data) > maxChunk {
			if w, isW := s.streamOf(id).(*writeStream); isW {
				w.mu.Lock()
				w.broken = "a chunk with no data, not base64, or more than 1 MiB"
				w.cond.Signal()
				w.mu.Unlock()
			}
			return true
		}
		if w, isW := s.streamOf(id).(*writeStream); isW && len(data) > 0 {
			w.push(data)
		}
	case opClose:
		if w, isW := s.streamOf(id).(*writeStream); isW {
			w.close()
		}
	case opCancel:
		if st := s.streamOf(id); st != nil {
			st.stop()
		}
	case opMkdir:
		go s.safeOp(id, f.Op, f.Root, f.Path, "", false, 0)
	case opRemove:
		// `max` bounds the names that one remove takes, so that each call ends in a short time
		// however large the folder is: the caller asks again while the answer says `more`.
		var budget int64
		if f.Max != nil {
			if *f.Max < 1 {
				s.fail(id, "EINVAL", "remove: max is less than 1")
				return true
			}
			budget = *f.Max
		}
		go s.safeOp(id, f.Op, f.Root, f.Path, "", false, budget)
	case opRename:
		go s.safeOp(id, f.Op, f.Root, f.From, f.To, f.NoReplace, 0)
	case opDefaultACL:
		go s.safeOp(id, f.Op, f.Root, f.Path, "", false, 0)
	default:
		return false
	}
	return true
}

// quote is a short id in quotes, for words.
func quote(id string) string {
	if len(id) > 64 {
		id = id[:64]
	}
	return `"` + id + `"`
}

// openRegular opens rel beneath root for reading, and only a regular file: first as O_PATH, whose
// fstat says the kind without an open of a device or a FIFO, then for reading, non-blocking, and the
// two must be the same file. It gives the file and its fstat.
func openRegular(op, root, rel string) (*os.File, syscall.Stat_t, *safeError) {
	var st syscall.Stat_t
	parts, serr := splitRel(op, rel)
	if serr != nil {
		return nil, st, serr
	}
	rootfd, serr := openRoot(op, root)
	if serr != nil {
		return nil, st, serr
	}
	defer func() { _ = syscall.Close(rootfd) }()
	rel = strings.Join(parts, "/")
	pfd, serr := openBeneath(op, root, rootfd, rel, oPath)
	if serr != nil {
		return nil, st, serr
	}
	err := syscall.Fstat(pfd, &st)
	_ = syscall.Close(pfd)
	if err != nil {
		return nil, st, words(op, root, rel, err)
	}
	if st.Mode&syscall.S_IFMT == syscall.S_IFDIR {
		return nil, st, refuse("EISDIR", "%s %s/%s: it is a folder, not a regular file", op, root, rel)
	}
	if st.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return nil, st, refuse(codeNotRegular, "%s %s/%s: it is %s, not a regular file, and the guest agent "+
			"reads only a regular file (ADR-0076)", op, root, rel, kindWords(st.Mode))
	}
	fd, serr := openBeneath(op, root, rootfd, rel, syscall.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOCTTY)
	if serr != nil {
		return nil, st, serr
	}
	var again syscall.Stat_t
	if err := syscall.Fstat(fd, &again); err != nil {
		_ = syscall.Close(fd)
		return nil, st, words(op, root, rel, err)
	}
	if again.Dev != st.Dev || again.Ino != st.Ino || again.Mode&syscall.S_IFMT != syscall.S_IFREG {
		_ = syscall.Close(fd)
		return nil, st, refuse("EAGAIN", "%s %s/%s: the file changed during the open; try again", op, root, rel)
	}
	return os.NewFile(uintptr(fd), root+"/"+rel), again, nil
}

// streamRead sends one file beneath root in parts, within the credit that the caller gives, and at
// most maxBytes bytes of it.
func (s *spawner) streamRead(id string, r *readStream, root, rel string, maxBytes int64) {
	defer s.dropStream(id)
	f, st, serr := openRegular(opStreamRead, root, rel)
	if serr != nil {
		s.failSafe(id, serr)
		return
	}
	defer func() { _ = f.Close() }()
	if st.Size > maxBytes {
		s.fail(id, codeTooLarge, opStreamRead+" "+root+"/"+rel+": the file has "+itoa(st.Size)+
			" bytes, more than the read's max of "+itoa(maxBytes))
		return
	}
	if !s.send(map[string]any{"id": id, "op": "opened", keySize: st.Size, "links": st.Nlink}) {
		return
	}
	buf := make([]byte, streamPart)
	var total int64
	// pending is one byte read ahead while the credit was 0: so the end comes as soon as the file
	// ends, and not only after one more credit.
	var pending []byte
	for {
		if len(pending) == 0 {
			if r.peekEmpty() {
				var one [1]byte
				n, err := f.Read(one[:])
				if n == 0 && err == io.EOF {
					s.send(map[string]any{"id": id, "op": "end", keyBytes: total})
					return
				}
				if err != nil && err != io.EOF {
					s.failSafe(id, words(opStreamRead, root, rel, unwrapErrno(err)))
					return
				}
				pending = append(pending, one[:n]...)
			}
		}
		n := r.take(streamPart)
		if n == 0 {
			s.fail(id, codeCanceled, opStreamRead+" "+root+"/"+rel+": the read was cancelled")
			return
		}
		got := copy(buf, pending[:min(int64(len(pending)), n)])
		pending = pending[got:]
		var err error
		if int64(got) < n {
			var m int
			m, err = f.Read(buf[got:n])
			got += m
		}
		if int64(got) < n {
			// The part was shorter than the credit taken: give the rest back.
			r.give(n - int64(got))
		}
		if total+int64(got) > maxBytes {
			s.fail(id, codeTooLarge, opStreamRead+" "+root+"/"+rel+": the file grew past the read's max of "+
				itoa(maxBytes)+" bytes")
			return
		}
		if got > 0 {
			total += int64(got)
			if !s.send(map[string]any{"id": id, "op": "data", keyData: base64.StdEncoding.EncodeToString(buf[:got])}) {
				return
			}
		}
		if err == io.EOF && len(pending) == 0 {
			s.send(map[string]any{"id": id, "op": "end", keyBytes: total})
			return
		}
		if err != nil && err != io.EOF {
			s.failSafe(id, words(opStreamRead, root, rel, unwrapErrno(err)))
			return
		}
	}
}

// peekEmpty says whether the stream has no credit now and is not cancelled: then the read loop
// reads one byte ahead.
func (r *readStream) peekEmpty() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.credit == 0 && !r.canceled
}

// streamWrite makes a new file beneath root, writes each chunk to it in order, and answers each
// count of bytes written. A stream that does not end with its close (a cancel, an error, the end of
// the channel) removes the file that it made.
func (s *spawner) streamWrite(id string, w *writeStream, root, rel string, mode uint32) {
	defer s.dropStream(id)
	const op = opStreamWrite
	parts, serr := splitRel(op, rel)
	if serr != nil {
		s.failSafe(id, serr)
		return
	}
	rootfd, serr := openRoot(op, root)
	if serr != nil {
		s.failSafe(id, serr)
		return
	}
	defer func() { _ = syscall.Close(rootfd) }()
	dirfd, name, closeDir, serr := parentOf(op, root, rootfd, parts)
	if serr != nil {
		s.failSafe(id, serr)
		return
	}
	defer closeDir()
	// O_EXCL: a name that is there (a file, a folder, a link) is refused, and a link is never
	// followed.
	fd, err := openat2(dirfd, name, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOCTTY, mode,
		beneathResolve)
	if err != nil {
		s.failSafe(id, words(op, root, rel, err))
		return
	}
	var made syscall.Stat_t
	if err := syscall.Fstat(fd, &made); err != nil {
		_ = syscall.Close(fd)
		s.failSafe(id, words(op, root, rel, err))
		return
	}
	// abort closes the file and removes it, before the last frame is sent: a caller that reads the
	// error finds no file. It does its work once.
	aborted := false
	abort := func() {
		if aborted {
			return
		}
		aborted = true
		if fd >= 0 {
			_ = syscall.Close(fd)
			fd = -1
		}
		unlinkIfSame(dirfd, name, made)
	}
	defer abort()
	if !s.send(map[string]any{"id": id, "op": "opened"}) {
		return
	}
	var total int64
	for {
		chunk, closing, end := w.next()
		switch {
		case end == "canceled":
			abort()
			s.fail(id, codeCanceled, op+" "+root+"/"+rel+": the write was cancelled, and the file is removed")
			return
		case end != "":
			abort()
			s.fail(id, "EINVAL", op+" "+root+"/"+rel+": "+end+"; the file is removed")
			return
		case closing:
			err := syscall.Close(fd)
			fd = -1
			if err != nil {
				abort()
				s.failSafe(id, words(op, root, rel, err))
				return
			}
			aborted = true // A closed file is kept.
			s.send(map[string]any{"id": id, "op": "ok", keyBytes: total})
			return
		}
		for len(chunk) > 0 {
			n, err := syscall.Write(fd, chunk)
			if n > 0 {
				chunk = chunk[n:]
				total += int64(n)
			}
			if err == syscall.EINTR || err == syscall.EAGAIN {
				continue
			}
			if err != nil {
				abort()
				s.failSafe(id, words(op, root, rel, err))
				return
			}
		}
		if !s.send(map[string]any{"id": id, "op": "wrote", keyBytes: total}) {
			return
		}
	}
}

// unlinkIfSame removes name in dirfd when it is still the file that a stream write made: a process
// of the Sandbox may have put another file there since.
func unlinkIfSame(dirfd int, name string, made syscall.Stat_t) {
	var now syscall.Stat_t
	if fstatat(dirfd, name, &now, atSymlinkNofollow) != nil {
		return
	}
	if now.Dev == made.Dev && now.Ino == made.Ino {
		_ = unlinkat(dirfd, name, 0)
	}
}

const (
	atSymlinkNofollow = 0x100
	atRemovedir       = 0x200
	renameNoreplace   = 1
)

func fstatat(dirfd int, name string, st *syscall.Stat_t, flags int) error {
	p, err := syscall.BytePtrFromString(name)
	if err != nil {
		return syscall.EINVAL
	}
	_, _, errno := syscall.Syscall6(sysFstatat, uintptr(dirfd), uintptr(unsafe.Pointer(p)),
		uintptr(unsafe.Pointer(st)), uintptr(flags), 0, 0)
	if errno != 0 {
		return errno
	}
	return nil
}

func unlinkat(dirfd int, name string, flags int) error {
	p, err := syscall.BytePtrFromString(name)
	if err != nil {
		return syscall.EINVAL
	}
	_, _, errno := syscall.Syscall(syscall.SYS_UNLINKAT, uintptr(dirfd), uintptr(unsafe.Pointer(p)), uintptr(flags))
	if errno != 0 {
		return errno
	}
	return nil
}

func renameat2(olddir int, oldname string, newdir int, newname string, flags int) error {
	o, err := syscall.BytePtrFromString(oldname)
	if err != nil {
		return syscall.EINVAL
	}
	n, err := syscall.BytePtrFromString(newname)
	if err != nil {
		return syscall.EINVAL
	}
	_, _, errno := syscall.Syscall6(sysRenameat2, uintptr(olddir), uintptr(unsafe.Pointer(o)), uintptr(newdir),
		uintptr(unsafe.Pointer(n)), uintptr(flags), 0)
	if errno != 0 {
		return errno
	}
	return nil
}

// safeOp does one mkdir, rename, remove or default-acl beneath root, and answers `ok` or `error`. maxNames, when
// it is above 0, is the most names that a remove takes in this call: a remove that stops there
// answers `ok` with `"more":true`.
func (s *spawner) safeOp(id, op, root, a, b string, noReplace bool, maxNames int64) {
	var serr *safeError
	more := false
	switch op {
	case opMkdir:
		serr = mkdirBeneath(root, a)
	case opRemove:
		more, serr = removeBeneath(root, a, maxNames)
	case opRename:
		serr = renameBeneath(root, a, b, noReplace)
	case opDefaultACL:
		serr = defaultACLBeneath(root, a)
	}
	if serr != nil {
		s.failSafe(id, serr)
		return
	}
	if more {
		s.send(map[string]any{"id": id, "op": "ok", "more": true})
		return
	}
	s.send(map[string]any{"id": id, "op": "ok"})
}

// mkdirBeneath makes the folder rel beneath root, and each missing folder above it. A part that is
// there must be a folder, not a link.
func mkdirBeneath(root, rel string) *safeError {
	parts, serr := splitRel(opMkdir, rel)
	if serr != nil {
		return serr
	}
	dirfd, serr := openRoot(opMkdir, root)
	if serr != nil {
		return serr
	}
	defer func() { _ = syscall.Close(dirfd) }()
	for i, part := range parts {
		at := strings.Join(parts[:i+1], "/")
		if err := syscall.Mkdirat(dirfd, part, 0o777); err != nil && err != syscall.EEXIST {
			return words(opMkdir, root, at, err)
		}
		next, err := openat2(dirfd, part, oPath|syscall.O_DIRECTORY, 0, beneathResolve)
		if err != nil {
			return words(opMkdir, root, at, err)
		}
		_ = syscall.Close(dirfd)
		dirfd = next
	}
	return nil
}

// workACL is the default ACL of ADR-0005, `u::rwx,g::rwx,o::r-x`, as the kernel's
// system.posix_acl_default value: version 2, then one {tag, perm, id} entry each for the owner,
// the group and the others, little-endian, with no id (ACL_UNDEFINED_ID).
var workACL = []byte{
	2, 0, 0, 0,
	0x01, 0, 7, 0, 0xff, 0xff, 0xff, 0xff, // ACL_USER_OBJ rwx
	0x04, 0, 7, 0, 0xff, 0xff, 0xff, 0xff, // ACL_GROUP_OBJ rwx
	0x20, 0, 5, 0, 0xff, 0xff, 0xff, 0xff, // ACL_OTHER r-x
}

// defaultACLBeneath sets workACL as the default ACL of the folder rel beneath root (ADR-0005): each
// file and folder made beneath it later inherits it, so each seat's writes are group-writable
// whatever its umask. The guest agent sets it itself, so no image owes a program for it. A file
// system with no POSIX ACL answers ENOTSUP, and the caller warns and goes on.
func defaultACLBeneath(root, rel string) *safeError {
	if _, serr := splitRel(opDefaultACL, rel); serr != nil {
		return serr
	}
	rootfd, serr := openRoot(opDefaultACL, root)
	if serr != nil {
		return serr
	}
	defer func() { _ = syscall.Close(rootfd) }()
	// A real open, not O_PATH: fsetxattr takes no O_PATH fd.
	fd, serr := openBeneath(opDefaultACL, root, rootfd, rel, syscall.O_RDONLY|syscall.O_DIRECTORY)
	if serr != nil {
		return serr
	}
	defer func() { _ = syscall.Close(fd) }()
	if err := fsetxattr(fd, "system.posix_acl_default", workACL); err != nil {
		return words(opDefaultACL, root, rel, err)
	}
	return nil
}

// fsetxattr is fsetxattr(2) with no flags.
func fsetxattr(fd int, name string, value []byte) error {
	n, err := syscall.BytePtrFromString(name)
	if err != nil {
		return syscall.EINVAL
	}
	for {
		_, _, errno := syscall.Syscall6(syscall.SYS_FSETXATTR, uintptr(fd), uintptr(unsafe.Pointer(n)),
			uintptr(unsafe.Pointer(&value[0])), uintptr(len(value)), 0, 0)
		if errno == syscall.EINTR {
			continue
		}
		if errno != 0 {
			return errno
		}
		return nil
	}
}

// renameBeneath moves from to to, both beneath root. Neither last part is followed: a link moves as
// the link. With noReplace a name that is at to is refused (EEXIST).
func renameBeneath(root, from, to string, noReplace bool) *safeError {
	fromParts, serr := splitRel(opRename, from)
	if serr != nil {
		return serr
	}
	toParts, serr := splitRel(opRename, to)
	if serr != nil {
		return serr
	}
	rootfd, serr := openRoot(opRename, root)
	if serr != nil {
		return serr
	}
	defer func() { _ = syscall.Close(rootfd) }()
	fromDir, fromName, closeFrom, serr := parentOf(opRename, root, rootfd, fromParts)
	if serr != nil {
		return serr
	}
	defer closeFrom()
	toDir, toName, closeTo, serr := parentOf(opRename, root, rootfd, toParts)
	if serr != nil {
		return serr
	}
	defer closeTo()
	flags := 0
	if noReplace {
		flags = renameNoreplace
	}
	if err := renameat2(fromDir, fromName, toDir, toName, flags); err != nil {
		return words(opRename, root, from+" to "+to, err)
	}
	return nil
}

// errMore stops a remove whose budget of names is used: the rest stays for the next call.
var errMore = errors.New("the remove's budget of names is used")

// removeBeneath removes rel beneath root: a file or a link (never what the link names), or a folder
// with all that it holds. It goes into no link and crosses no mount. maxNames above 0 is the most
// names that it removes: when it stops there with names left, more is true and rel is still there,
// with fewer names in it.
func removeBeneath(root, rel string, maxNames int64) (more bool, serr *safeError) {
	parts, serr := splitRel(opRemove, rel)
	if serr != nil {
		return false, serr
	}
	rootfd, serr := openRoot(opRemove, root)
	if serr != nil {
		return false, serr
	}
	defer func() { _ = syscall.Close(rootfd) }()
	dirfd, name, closeDir, serr := parentOf(opRemove, root, rootfd, parts)
	if serr != nil {
		return false, serr
	}
	defer closeDir()
	budget := &removeBudget{left: maxNames, bounded: maxNames > 0}
	if err := removeName(dirfd, name, 0, budget); err != nil {
		if errors.Is(err, errMore) {
			return true, nil
		}
		return false, words(opRemove, root, rel, err)
	}
	return false, nil
}

// removeBudget counts the names that one remove may still take. Only a name that goes counts, so
// each call with a budget of 1 or more removes at least one name, and a large tree goes in a
// bounded number of calls.
type removeBudget struct {
	left    int64
	bounded bool
}

// check gives errMore when the budget is used.
func (b *removeBudget) check() error {
	if b.bounded && b.left <= 0 {
		return errMore
	}
	return nil
}

// took counts one name that went.
func (b *removeBudget) took() { b.left-- }

// removeName removes name in the folder dirfd: unlink, and for a folder its names first, then the
// folder. depth counts the folders above. Each name that goes takes one of the budget.
func removeName(dirfd int, name string, depth int, budget *removeBudget) error {
	if err := budget.check(); err != nil {
		return err
	}
	err := unlinkat(dirfd, name, 0)
	if err == nil {
		budget.took()
	}
	if err != syscall.EISDIR && err != syscall.EPERM {
		return err
	}
	// A folder (Linux answers EISDIR; some file systems EPERM).
	if depth >= removeDepth {
		return refuse("ELOOP", "the folders are deeper than %d", removeDepth)
	}
	fd, err := openat2(dirfd, name, syscall.O_RDONLY|syscall.O_DIRECTORY, 0, beneathResolve)
	if err == syscall.ELOOP || err == syscall.ENOTDIR {
		// It became a link or a file since the unlink: unlink that.
		err := unlinkat(dirfd, name, 0)
		if err == nil {
			budget.took()
		}
		return err
	}
	if err != nil {
		return err
	}
	dir := os.NewFile(uintptr(fd), name)
	defer func() { _ = dir.Close() }()
	for range removeRounds {
		if _, err := dir.Seek(0, io.SeekStart); err != nil {
			return err
		}
		removed := 0
		for {
			names, rerr := dir.Readdirnames(1024)
			for _, n := range names {
				if err := removeName(fd, n, depth+1, budget); err != nil && err != syscall.ENOENT {
					return err
				}
				removed++
			}
			if rerr == io.EOF || len(names) == 0 {
				break
			}
			if rerr != nil {
				return unwrapErrno(rerr)
			}
		}
		if err := budget.check(); err != nil {
			return err
		}
		err := unlinkat(dirfd, name, atRemovedir)
		if err == nil {
			budget.took()
		}
		if err != syscall.ENOTEMPTY && err != syscall.EEXIST {
			return err
		}
		if removed == 0 {
			// Names that a read does not see, and that the folder still holds.
			return err
		}
	}
	return refuse("ENOTEMPTY", "the folder %s kept getting new names during the remove", name)
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }
