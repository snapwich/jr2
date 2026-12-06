package spawner

// The safe open of the guest agent (ADR-0076): each file op that names a root opens its path with
// openat2(2) beneath that root, so that no link, no `..`, no magic link of /proc and no other mount
// on the way can take the op out of the place that the Harness named. A Sandbox can change its
// files at any time, also during the walk of a path: openat2 resolves the whole path in the kernel,
// in one call, so a link that is put in during the walk is refused too.

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

// sysOpenat2 is openat2(2). Its number is the same on every architecture (Linux 5.6).
const sysOpenat2 = 437

// The resolve flags of openat2(2) (linux/openat2.h).
const (
	resolveNoXdev       = 0x01
	resolveNoMagiclinks = 0x02
	resolveNoSymlinks   = 0x04
	resolveBeneath      = 0x08
)

// beneathResolve is how each path beneath a root is resolved: it stays beneath the root, it follows
// no link of any kind, and it crosses no mount.
const beneathResolve = resolveBeneath | resolveNoSymlinks | resolveNoMagiclinks | resolveNoXdev

// openHow is struct open_how of openat2(2).
type openHow struct {
	flags   uint64
	mode    uint64
	resolve uint64
}

// maxRelPath is the longest path beneath a root that an op takes: Linux's PATH_MAX.
const maxRelPath = 4096

// errNoOpenat2 is the refusal of a kernel with no openat2: there is no safe open there, so the op
// is not done at all.
var errNoOpenat2 = errors.New("this kernel has no openat2(2) (Linux 5.6 or later), so the guest agent " +
	"cannot open a path safely, and it refuses the op (ADR-0076)")

// openat2 opens path relative to dirfd with how. It tries again after EINTR, and after EAGAIN,
// which the kernel gives when a rename races the walk.
func openat2(dirfd int, path string, flags int, mode uint32, resolve uint64) (int, error) {
	p, err := syscall.BytePtrFromString(path)
	if err != nil {
		return -1, syscall.EINVAL
	}
	how := openHow{flags: uint64(flags) | syscall.O_CLOEXEC, mode: uint64(mode), resolve: resolve}
	for range 16 {
		fd, _, errno := syscall.Syscall6(sysOpenat2, uintptr(dirfd), uintptr(unsafe.Pointer(p)),
			uintptr(unsafe.Pointer(&how)), unsafe.Sizeof(how), 0, 0)
		switch errno {
		case 0:
			return int(fd), nil
		case syscall.EINTR, syscall.EAGAIN:
			continue
		case syscall.ENOSYS:
			return -1, errNoOpenat2
		default:
			return -1, errno
		}
	}
	return -1, syscall.EAGAIN
}

// safeError is a refusal or a failure of a safe op: its code (an errno's C name, or one of jr2's)
// and its words.
type safeError struct {
	code string
	msg  string
}

func (e *safeError) Error() string { return e.msg }

func refuse(code, format string, args ...any) *safeError {
	return &safeError{code: code, msg: fmt.Sprintf(format, args...)}
}

// codeNotRegular is the code of a safe read of a FIFO, a socket or a device: no errno says it.
const codeNotRegular = "ENOTREG"

// codeCanceled is the code of a stream that the caller cancelled.
const codeCanceled = "ECANCELED"

// checkRoot refuses a root that is not an absolute, clean path.
func checkRoot(op, root string) *safeError {
	if root == "" || !filepath.IsAbs(root) || filepath.Clean(root) != root || strings.ContainsRune(root, 0) ||
		len(root) > maxRelPath {
		return refuse("EINVAL", "%s: the root %q is not an absolute, clean path", op, root)
	}
	return nil
}

// splitRel checks a path beneath a root and gives its parts. It refuses an empty path, an absolute
// path, a part that is empty, `.` or `..`, and a NUL. The kernel refuses a way out too; this check
// says why in words first.
func splitRel(op, path string) ([]string, *safeError) {
	if path == "" {
		return nil, refuse("EINVAL", "%s: the path is empty", op)
	}
	if len(path) > maxRelPath || strings.ContainsRune(path, 0) {
		return nil, refuse("EINVAL", "%s: the path is longer than %d bytes or holds a NUL", op, maxRelPath)
	}
	if strings.HasPrefix(path, "/") {
		return nil, refuse("EINVAL", "%s: the path %q is absolute: a path beneath a root is relative to it", op, path)
	}
	parts := strings.Split(path, "/")
	for _, p := range parts {
		switch p {
		case "":
			return nil, refuse("EINVAL", "%s: the path %q has an empty part", op, path)
		case ".":
			return nil, refuse("EINVAL", "%s: the path %q has a part `.`", op, path)
		case "..":
			return nil, refuse("EINVAL", "%s: the path %q has a part `..`, which could leave the root", op, path)
		}
	}
	return parts, nil
}

// openRoot opens the root itself, as a path to start from (O_PATH). No part of the root may be a
// link either: a root that a link names could be anywhere.
func openRoot(op, root string) (int, *safeError) {
	if err := checkRoot(op, root); err != nil {
		return -1, err
	}
	fd, err := openat2(-100 /* AT_FDCWD */, root, oPath|syscall.O_DIRECTORY, 0,
		resolveNoSymlinks|resolveNoMagiclinks)
	if err != nil {
		return -1, words(op, root, "", err)
	}
	return fd, nil
}

// openBeneath opens rel beneath the folder dirfd with the beneath rules.
func openBeneath(op, root string, dirfd int, rel string, flags int, mode uint32) (int, *safeError) {
	fd, err := openat2(dirfd, rel, flags, mode, beneathResolve)
	if err != nil {
		return -1, words(op, root, rel, err)
	}
	return fd, nil
}

// parentOf opens the folder that holds the last part of parts, beneath the root folder rootfd, as
// O_PATH. It gives that folder's fd, the last part, and a close. With one part the folder is the
// root itself, and the close does nothing.
func parentOf(op, root string, rootfd int, parts []string) (int, string, func(), *safeError) {
	name := parts[len(parts)-1]
	if len(parts) == 1 {
		return rootfd, name, func() {}, nil
	}
	dir := strings.Join(parts[:len(parts)-1], "/")
	fd, err := openBeneath(op, root, rootfd, dir, oPath|syscall.O_DIRECTORY, 0)
	if err != nil {
		return -1, "", nil, err
	}
	return fd, name, func() { _ = syscall.Close(fd) }, nil
}

// words says why an op on rel beneath root failed, in words that a person reads, with the errno's
// code.
func words(op, root, rel string, err error) *safeError {
	var se *safeError
	if errors.As(err, &se) {
		return se
	}
	at := root
	if rel != "" {
		at = root + "/" + rel
	}
	if errors.Is(err, errNoOpenat2) {
		return refuse("ENOSYS", "%s %s: %v", op, at, err)
	}
	var errno syscall.Errno
	if !errors.As(err, &errno) {
		return refuse("EIO", "%s %s: %v", op, at, err)
	}
	code := errnoName(errno)
	switch errno {
	case syscall.ELOOP:
		return refuse(code, "%s %s: a link is in the path, and the guest agent follows no link (ADR-0076)", op, at)
	case syscall.EXDEV:
		return refuse(code, "%s %s: the path crosses a mount, or leaves its root (ADR-0076)", op, at)
	case syscall.ENOTDIR:
		return refuse(code, "%s %s: a part of the path is not a folder", op, at)
	}
	return refuse(code, "%s %s: %v", op, at, errno)
}

// kindWords names the kind of a file by its mode, for a refusal.
func kindWords(mode uint32) string {
	switch mode & syscall.S_IFMT {
	case syscall.S_IFDIR:
		return "a folder"
	case syscall.S_IFIFO:
		return "a FIFO"
	case syscall.S_IFSOCK:
		return "a socket"
	case syscall.S_IFCHR:
		return "a character device"
	case syscall.S_IFBLK:
		return "a block device"
	case syscall.S_IFLNK:
		return "a link"
	}
	return "not a regular file"
}

// oPath is O_PATH, which the syscall package does not name: the same value on amd64 and arm64.
const oPath = 0x200000
