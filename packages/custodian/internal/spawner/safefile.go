package spawner

// The safe file ops (ADR-0076): a stream read and a stream write of one file, and mkdir, rename and
// remove, each beneath a root that the call names, by the safe open of beneath.go. guest.proto states what each
// one does.

import (
	"errors"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// The names of the operations in an error.
const (
	opStreamRead  = "stream-read"
	opStreamWrite = "stream-write"
	opMkdir       = "mkdir"
	opRename      = "rename"
	opRemove      = "remove"
	opDefaultACL  = "default-acl"
	opFillFile    = "fill-file"
)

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

// A stream is a StreamRead or a StreamWrite that is open: its call names it until its last frame.
type stream interface {
	// stop ends the stream with ECANCELED: a Cancel, or the end of the connection.
	stop()
	// refuse ends the stream with EINVAL, for the reason why.
	refuse(why string)
}

// canceled is the end of a stream that was stopped. Each other end is the words of a refusal.
const canceled = "canceled"

// readStream is the state of one stream read.
type readStream struct {
	mu     sync.Mutex
	cond   *sync.Cond
	credit int64
	// end is why the stream ends before its file does (canceled, or the words of a refusal), or "".
	end string
}

func (r *readStream) give(n int64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	// The sum stays in its type: no file has that many bytes.
	r.credit += min(n, math.MaxInt64-r.credit)
	r.cond.Signal()
}

func (r *readStream) stop() { r.refuse(canceled) }

func (r *readStream) refuse(why string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.end == "" {
		r.end = why
	}
	r.cond.Signal()
}

// take waits for credit, and gives at most want bytes of it, or the reason that the stream ends.
func (r *readStream) take(want int64) (n int64, end string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for r.credit == 0 && r.end == "" {
		r.cond.Wait()
	}
	if r.end != "" {
		return 0, r.end
	}
	n = min(want, r.credit)
	r.credit -= n
	return n, ""
}

// writeStream is the state of one stream write.
type writeStream struct {
	mu      sync.Mutex
	cond    *sync.Cond
	chunks  [][]byte
	closing bool
	// end is why the stream ends with no file (canceled, or the words of a refusal), or "".
	end string
}

func (w *writeStream) push(b []byte) {
	w.mu.Lock()
	defer w.mu.Unlock()
	switch {
	case w.end != "":
	case w.closing:
		w.end = "a chunk came after the close"
	case len(w.chunks) >= maxChunksWaiting:
		w.end = "more than 64 chunks wait to be written: the caller sends past its window"
	default:
		w.chunks = append(w.chunks, b)
	}
	w.cond.Signal()
}

func (w *writeStream) close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closing = true
	w.cond.Signal()
}

func (w *writeStream) stop() { w.refuse(canceled) }

func (w *writeStream) refuse(why string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.end == "" {
		w.end = why
	}
	w.cond.Signal()
}

// next waits for the next thing to do: a chunk, the close, or the end.
func (w *writeStream) next() (chunk []byte, closing bool, end string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for len(w.chunks) == 0 && !w.closing && w.end == "" {
		w.cond.Wait()
	}
	switch {
	case w.end != "":
		return nil, false, w.end
	case len(w.chunks) > 0:
		chunk = w.chunks[0]
		w.chunks = w.chunks[1:]
		return chunk, false, ""
	}
	return nil, true, ""
}

func (s *spawner) addStream(call uint32, st stream) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.streams[call] = st
}

func (s *spawner) dropStream(call uint32) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.streams, call)
}

func (s *spawner) streamOf(call uint32) stream {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams[call]
}

// stopStreams ends each open stream: the connection has ended. It waits, at most 5 s, for each to
// finish, so a write removes its file before ServeWith returns.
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

// openRead starts a StreamRead.
func (s *spawner) openRead(call uint32, f *guestpb.StreamRead) {
	r := &readStream{credit: int64(f.GetWindow())}
	r.cond = sync.NewCond(&r.mu)
	s.addStream(call, r)
	s.streamsRun.Go(func() { s.streamRead(call, r, f.GetRoot(), f.GetPath(), int64(f.GetMax())) })
}

// openWrite starts a StreamWrite.
func (s *spawner) openWrite(call uint32, f *guestpb.StreamWrite) {
	w := &writeStream{}
	w.cond = sync.NewCond(&w.mu)
	s.addStream(call, w)
	s.streamsRun.Go(func() { s.streamWrite(call, w, f.GetRoot(), f.GetPath(), f.GetMode()) })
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
	betweenOpens()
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
func (s *spawner) streamRead(call uint32, r *readStream, root, rel string, maxBytes int64) {
	defer s.dropStream(call)
	f, st, serr := openRegular(opStreamRead, root, rel)
	if serr != nil {
		s.failWith(call, serr)
		return
	}
	defer func() { _ = f.Close() }()
	if st.Size > maxBytes {
		s.fail(call, codeTooLarge, opStreamRead+" "+root+"/"+rel+": the file has "+itoa(st.Size)+
			" bytes, more than the read's max of "+itoa(maxBytes))
		return
	}
	if !s.send(call, &guestpb.FromGuest{Frame: &guestpb.FromGuest_ReadOpened{ReadOpened: &guestpb.ReadOpened{
		Size: new(uint64(st.Size)), Links: new(uint64(st.Nlink)), //nolint:unconvert // Nlink is 32 bits on arm64.
	}}}) {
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
					s.send(call, readEnd(total))
					return
				}
				if err != nil && err != io.EOF {
					s.failWith(call, words(opStreamRead, root, rel, unwrapErrno(err)))
					return
				}
				pending = append(pending, one[:n]...)
			}
		}
		n, end := r.take(streamPart)
		if end == canceled {
			s.fail(call, codeCanceled, opStreamRead+" "+root+"/"+rel+": the read was cancelled")
			return
		}
		if end != "" {
			s.fail(call, codeInvalid, opStreamRead+" "+root+"/"+rel+": "+end)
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
			s.fail(call, codeTooLarge, opStreamRead+" "+root+"/"+rel+": the file grew past the read's max of "+
				itoa(maxBytes)+" bytes")
			return
		}
		if got > 0 {
			total += int64(got)
			if !s.send(call, &guestpb.FromGuest{Frame: &guestpb.FromGuest_Part{Part: &guestpb.Part{Data: buf[:got]}}}) {
				return
			}
		}
		if err == io.EOF && len(pending) == 0 {
			s.send(call, readEnd(total))
			return
		}
		if err != nil && err != io.EOF {
			s.failWith(call, words(opStreamRead, root, rel, unwrapErrno(err)))
			return
		}
	}
}

func readEnd(total int64) *guestpb.FromGuest {
	return &guestpb.FromGuest{Frame: &guestpb.FromGuest_ReadEnd{ReadEnd: &guestpb.ReadEnd{Total: new(uint64(total))}}}
}

// peekEmpty says whether the stream has no credit now and goes on: then the read loop
// reads one byte ahead.
func (r *readStream) peekEmpty() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.credit == 0 && r.end == ""
}

// newFile is a file that an op makes beneath a root. It stays only when keep closed it.
type newFile struct {
	// fd is -1 once it is closed. dirfd is the folder that holds the file by name, and made is the file's fstat.
	fd, dirfd int
	name      string
	made      syscall.Stat_t
	// settled: the file is kept, or removed.
	settled bool
	// folders closes the fds of the folders.
	folders func()
}

// createBeneath makes rel beneath root as a new file of mode, less the umask. The caller calls release at the end.
func createBeneath(op, root, rel string, mode uint32) (*newFile, *safeError) {
	parts, serr := splitRel(op, rel)
	if serr != nil {
		return nil, serr
	}
	rootfd, serr := openRoot(op, root)
	if serr != nil {
		return nil, serr
	}
	dirfd, name, closeDir, serr := parentOf(op, root, rootfd, parts)
	if serr != nil {
		_ = syscall.Close(rootfd)
		return nil, serr
	}
	folders := func() {
		closeDir()
		_ = syscall.Close(rootfd)
	}
	// O_EXCL: a name that is there (a file, a folder, a link) is refused, and a link is never
	// followed.
	fd, err := openat2(dirfd, name, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOCTTY, mode,
		beneathResolve)
	if err != nil {
		folders()
		return nil, words(op, root, rel, err)
	}
	f := &newFile{fd: fd, dirfd: dirfd, name: name, folders: folders}
	if err := syscall.Fstat(fd, &f.made); err != nil {
		_ = syscall.Close(fd)
		folders()
		return nil, words(op, root, rel, err)
	}
	return f, nil
}

// write writes all of b. It gives how many bytes it wrote.
func (f *newFile) write(b []byte) (int64, error) {
	var total int64
	for len(b) > 0 {
		n, err := syscall.Write(f.fd, b)
		if n > 0 {
			b = b[n:]
			total += int64(n)
		}
		if err == syscall.EINTR || err == syscall.EAGAIN {
			continue
		}
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

// keep closes the file and keeps it. A close that fails removes it.
func (f *newFile) keep() error {
	err := syscall.Close(f.fd)
	f.fd = -1
	if err != nil {
		f.abort()
		return err
	}
	f.settled = true
	return nil
}

// abort closes the file and removes it, when it is not settled. It goes before the last frame of a call: a caller
// that reads the error finds no file.
func (f *newFile) abort() {
	if f.settled {
		return
	}
	f.settled = true
	if f.fd >= 0 {
		_ = syscall.Close(f.fd)
		f.fd = -1
	}
	unlinkIfSame(f.dirfd, f.name, f.made)
}

// release ends the use of the file: one that is not kept is removed.
func (f *newFile) release() {
	f.abort()
	f.folders()
}

// streamWrite makes a new file beneath root, writes each chunk to it in order, and answers each
// count of bytes written. A stream that does not end with its close (a cancel, an error, the end of
// the connection) removes the file that it made.
func (s *spawner) streamWrite(call uint32, w *writeStream, root, rel string, mode uint32) {
	defer s.dropStream(call)
	const op = opStreamWrite
	f, serr := createBeneath(op, root, rel, mode)
	if serr != nil {
		s.failWith(call, serr)
		return
	}
	defer f.release()
	if !s.send(call, &guestpb.FromGuest{Frame: &guestpb.FromGuest_WriteOpened{WriteOpened: &guestpb.WriteOpened{}}}) {
		return
	}
	var total int64
	for {
		chunk, closing, end := w.next()
		switch {
		case end == canceled:
			f.abort()
			s.fail(call, codeCanceled, op+" "+root+"/"+rel+": the write was cancelled, and the file is removed")
			return
		case end != "":
			f.abort()
			s.fail(call, codeInvalid, op+" "+root+"/"+rel+": "+end+"; the file is removed")
			return
		case closing:
			if err := f.keep(); err != nil {
				s.failWith(call, words(op, root, rel, err))
				return
			}
			s.send(call, &guestpb.FromGuest{Frame: &guestpb.FromGuest_WriteEnd{
				WriteEnd: &guestpb.WriteEnd{Total: new(uint64(total))},
			}})
			return
		}
		n, err := f.write(chunk)
		total += n
		if err != nil {
			f.abort()
			s.failWith(call, words(op, root, rel, err))
			return
		}
		if !s.send(call, &guestpb.FromGuest{Frame: &guestpb.FromGuest_Wrote{
			Wrote: &guestpb.Wrote{Total: new(uint64(total))},
		}}) {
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

// remove answers a Remove.
func remove(f *guestpb.Remove) (*guestpb.FromGuest, error) {
	more, serr := removeBeneath(f.GetRoot(), f.GetPath(), int64(f.GetMax()))
	if serr != nil {
		return nil, serr
	}
	removed := guestpb.Removed_REMOVED_ALL
	if more {
		removed = guestpb.Removed_REMOVED_PART
	}
	return &guestpb.FromGuest{Frame: &guestpb.FromGuest_RemoveResult{
		RemoveResult: &guestpb.RemoveResult{Removed: &removed}}}, nil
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
// with all that it holds. It goes into no link and crosses no mount. maxNames is the most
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
	budget := &removeBudget{left: maxNames}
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
type removeBudget struct{ left int64 }

// check gives errMore when the budget is used.
func (b *removeBudget) check() error {
	if b.left <= 0 {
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
