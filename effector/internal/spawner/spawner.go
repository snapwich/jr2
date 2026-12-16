// Package spawner is the guest protocol, which the guest agent serves (package guest, ADR-0084): the frames
// on one connection between the guest agent of a Sandbox or of a Command pod and its peer, the
// Harness or the Effector of the Workspace's Custodian. The guest agent opens the connection. The
// peer asks it to start each process that a model drives and to do each file tool's I/O.
//
// A child holds no fd of the channel: every fd that the serving process opens is close-on-exec, and
// a child's 0, 1 and 2 are its own pipes (or /dev/null). Nor does it hold an fd that the serving
// process inherited: ServeWith marks each one close-on-exec first (CloseOnExecInherited).
//
// A frame is one JSON object on one line. Bytes travel as base64. From the peer:
//
//	{"op":"spawn","id":ID,"argv":[...],"env":{NAME:VALUE},"cwd":PATH,"stdin":BOOL}
//	{"op":"spawn",...,"tty":{"rows":N,"cols":N}}  on a pseudo-terminal (below)
//	{"op":"spawn",...,"oomScoreAdj":N}             -1000 to 1000: the child's oom_score_adj (below)
//	{"op":"spawn",...,"tied":true}                 ends with the channel (below)
//	{"op":"spawn",...,"guestHarness":true}         a guest harness's own process: the guard spares it (below)
//	{"op":"spawn",...,"secretEnv":{NAME:{"secret":S,"path":BOOL}}}  env from the pod's secret files (below)
//	{"op":"stdin","id":ID,"data":B64}
//	{"op":"stdin-end","id":ID}
//	{"op":"signal","id":ID,"signal":"SIGTERM"}     to the process group of spawn ID
//	{"op":"resize","id":ID,"rows":N,"cols":N}      the terminal size of a spawn with a tty
//	{"op":"pause","id":ID}  {"op":"resume","id":ID}  stop and start reading the output of spawn ID
//	{"op":"read","id":ID,"path":ABS}
//	{"op":"read","id":ID,"path":ABS,"max":N}       a file longer than N bytes answers ETOOLARGE (below)
//	{"op":"write","id":ID,"path":ABS,"data":B64}   makes the missing folders, then the file
//	{"op":"stat","id":ID,"path":ABS}               follows links
//	{"op":"lstat","id":ID,"path":ABS}              does not follow a link
//	{"op":"readdir","id":ID,"path":ABS}            the names in a folder
//	{"op":"readdir","id":ID,"path":ABS,"max":N}    a folder with more than N names answers ETOOLARGE
//	{"op":"unlink","id":ID,"path":ABS}             removes one name; never a folder, never what a link names
//	{"op":"env","id":ID}                           the serving process's own start env (below)
//
// The safe file ops (below, and safefile.go), each beneath a ROOT, an absolute folder, with REL a
// path relative to it:
//
//	{"op":"stream-read","id":ID,"root":ROOT,"path":REL,"max":N,"window":N}  one file, in parts
//	{"op":"credit","id":ID,"bytes":N}              N more bytes that the stream read ID may send
//	{"op":"stream-write","id":ID,"root":ROOT,"path":REL,"mode":N}  a NEW file; mode 0 to 0777, default 0666
//	{"op":"chunk","id":ID,"data":B64}              the next bytes of the stream write ID, at most 1 MiB
//	{"op":"close","id":ID}                         the stream write ID has no more bytes
//	{"op":"cancel","id":ID}                        end the stream read or write ID now
//	{"op":"mkdir","id":ID,"root":ROOT,"path":REL}  the folder and each missing folder above it
//	{"op":"rename","id":ID,"root":ROOT,"from":REL,"to":REL,"noReplace":BOOL}
//	{"op":"remove","id":ID,"root":ROOT,"path":REL}  a file, a link, or a folder with all it holds
//	{"op":"remove",...,"max":N}                    at most N names in this call (below)
//	{"op":"default-acl","id":ID,"root":ROOT,"path":REL}  the default ACL of ADR-0005 on a folder (below)
//
// To the Harness:
//
//	{"id":ID,"op":"started","pid":N}
//	{"id":ID,"op":"out","stream":"stdout"|"stderr","data":B64}
//	{"id":ID,"op":"exit","code":N|null,"signal":"SIGKILL"|null}   the last frame of a spawn
//	{"id":ID,"op":"ok"}                                            write, unlink
//	{"id":ID,"op":"ok","data":B64}                                 read
//	{"id":ID,"op":"ok","names":[NAME,...]}                         readdir, sorted
//	{"id":ID,"op":"ok","kind":"file"|"directory"|"other","size":N,"mtimeMs":N,"realpath":ABS}  stat
//	{"id":ID,"op":"ok","kind":"file"|"directory"|"link"|"other","size":N,"mtimeMs":N}  lstat
//	{"id":ID,"op":"ok","kind":"link","size":N,"mtimeMs":N,"target":TEXT}  lstat of a link
//	{"id":ID,"op":"ok","env":{NAME:VALUE}}                         env
//	{"id":ID,"op":"error","code":"ENOENT","message":TEXT}
//	{"id":ID,"op":"opened","size":N,"links":N}                     stream-read: the first answer
//	{"id":ID,"op":"data","data":B64}                               stream-read: the next part, at most 64 KiB
//	{"id":ID,"op":"end","bytes":N}                                 stream-read: the last frame, N bytes in all
//	{"id":ID,"op":"opened"}                                        stream-write: the file is made
//	{"id":ID,"op":"wrote","bytes":N}                               stream-write: N bytes written in all
//	{"id":ID,"op":"ok","bytes":N}                                  stream-write: the last frame, after close
//	{"id":ID,"op":"ok"}                                            mkdir, rename, remove, default-acl
//	{"id":ID,"op":"ok","more":true}                                remove with `max`: names are left
//
// And frames that answer no call, events, with no ID. The guest agent sends them on its
// connection to the Harness (package guest, ADR-0061, ADR-0087):
//
//	{"op":"memory-kill","limitBytes":N,"peakBytes":N,"ageMs":N,"dropped":N,
//	 "top":[{"name":S,"bytes":N}]}                                                       a kill of the guard
//	{"op":"memory-kill","limitBytes":N,"processes":N,"cause":"limit"|"sandbox","ageMs":N,"dropped":N}  a kernel kill
//	{"op":"memory-peak","peakBytes":N,"limitBytes":N}                                   the guard's running peak
//
// A kill of the guard has `peakBytes` and no `processes`; a kernel kill that the guard missed has
// `processes` (1 to 999) and no `peakBytes`, and `cause` only where the guard could tell it.
// `top`, only on a kill of the guard and only when the guard could read one, is the processes of
// the kill that held the most memory, at most 5, largest first: each one's `comm` (data of the
// Sandbox, at most 64 bytes of UTF-8) and its `RssAnon` + `RssShmem` in bytes, read after their
// SIGSTOP and before their SIGKILL. A kernel kill has no `top`: the kernel's count names no
// process. `memory-peak` is the largest usage (anon + shmem) that the guard read since its start,
// which never goes down, and the last limit that it read: once at the start of each connection
// when the guard has read one, then each time the peak passed the last one sent by limitBytes/64,
// at most once a second.
// `ageMs` is how long the kill waited in the guest agent before this send. `dropped`, when it is
// there, is how many older kills the guest agent dropped since its last event, because it keeps a
// bounded list while no connection is live. The guest agent sends a kill before it ends the
// processes of that kill, so the Harness reads it before their exit frames.
//
// `readdir` with `max` answers ETOOLARGE for a folder with more than `max` names, and sends none.
// `read` with `max` reads at most `max` bytes: a file that is longer answers `error` with the code
// ETOOLARGE, which is no errno, and nothing more of the file is read or sent. `lstat` answers a link
// as the kind `link`, with its own size and mtime, and the text that it holds as `target`.
//
// The safe file ops (ADR-0076) open each path with openat2(2) beneath ROOT, with RESOLVE_BENEATH,
// RESOLVE_NO_SYMLINKS, RESOLVE_NO_MAGICLINKS and RESOLVE_NO_XDEV: a link at any part of REL, a magic
// link of /proc, and another mount on the way are refused. ROOT itself is opened with no link in any
// of its parts either (it may cross mounts: /work is one). REL is refused, in words, when it is
// empty, absolute, longer than 4096 bytes, or has an empty part, a `.` or a `..`. A kernel with no
// openat2 answers each of them `error` with the code ENOSYS: there is no safe open there, so the op
// is not done.
//
// `stream-read` opens REL first as O_PATH, whose fstat gives the kind without an open of a device or
// of a FIFO, and reads only a regular file: a folder answers EISDIR, and a FIFO, a socket or a device
// the code ENOTREG, which is no errno. Then it opens the same file for reading, non-blocking (so no
// open waits), and both opens must give the same file. A file whose size is more than `max` answers
// ETOOLARGE before `opened`, and one that grows past `max` answers ETOOLARGE in place of the part
// that would pass it. `opened` says the size and the count of links (a hard link is the caller's to
// judge). The flow is a CREDIT WINDOW: `window` (default 0) and each `credit` give bytes, and the
// guest agent sends `data` frames of at most 64 KiB and never more bytes in all than the credit
// given. It reads one byte ahead while it has no credit, so `end` comes as soon as the file ends.
// `cancel` ends the stream with `error` ECANCELED. After `end` or `error` the ID is free.
//
// `stream-write` makes REL as a new file (O_CREAT|O_EXCL: a name that is there, a link among them,
// is refused with EEXIST) in a folder that is there; `opened` says it is made. Each `chunk` is
// written whole, in order, and answered with `wrote` and the count of bytes written in all, so the
// caller sends only a window ahead of the counts. More than 64 chunks that wait is a caller out of
// step: the stream ends with `error` EINVAL. `close` closes the file and answers `ok` with the
// count. A stream write that ends in any other way (`cancel`, an error, the end of the channel)
// removes the file that it made, when that name is still that file.
//
// `mkdir` makes each missing folder of REL, and each part that is there must be a folder. `rename`
// moves the last part of `from` to `to` (renameat2; with `noReplace` a name at `to` answers EEXIST),
// and follows neither last part: a link moves as a link. `remove` unlinks the last part of REL; a
// folder is removed with all that it holds, depth first, with no link followed and no mount crossed,
// to a depth of 256. With `max` (1 or more) a remove takes at most that many names and then stops:
// it answers `ok` with `more` when names are left, and the caller sends the remove again. Each call
// with a `max` takes at least one name, so a large tree goes in a bounded number of short calls,
// and no call waits on the whole tree (the Harness gives each call a time). `default-acl` sets the
// default ACL `u::rwx,g::rwx,o::r-x` on the folder REL (ADR-0005), by fsetxattr(2) on that folder:
// the guest agent sets it itself, with no program of the image. A file system with no POSIX ACL
// answers ENOTSUP.
//
// An ID is a non-empty string. A spawn's ID names that spawn until its exit frame; a file op's ID
// is answered once. A spawn either answers `error` (it did not start) or `started`, then any `out`,
// then `exit`. `exit` comes when the process has ended and both of its pipes have ended, or
// GraceAfterExit after its last output: a background process that keeps the pipes open does not
// hold the call. Then the spawner closes its ends of the pipes.
//
// A spawn with `tty` gets a pseudo-terminal that the spawner opens (/dev/ptmx), as its stdin, stdout
// and stderr and its controlling terminal, in a session of its own: the shell of a person (`jr2
// workspace shell`, ADR-0076), like each other process that the spawner starts.
// Its output comes as `out` frames on `stdout`, and `stdin` frames go to the terminal; `stdin-end`
// closes nothing that the process reads. The terminal ends with the spawn: when the spawner sends
// `exit`, it closes the terminal, and the kernel hangs up the session.
//
// `oomScoreAdj` is written to the child's `/proc/<pid>/oom_score_adj` by the serving process, after
// the start and before the `started` frame (ADR-0061): 1000 makes the child the kernel's first choice
// at the memory limit. It is best effort: a process that the child starts before the write keeps the
// value that it had. The Harness never writes a `/proc/<pid>` path for a pid that a frame gave it:
// on the guest agent's connection that pid is of the Sandbox (ADR-0084).
//
// `guestHarness` marks the child as the own process of a guest harness (ADR-0086): the guest agent's
// memory guard (ADR-0061) spares that one process, and kills its descendants and each other process
// of the Agents as before; it kills the process too when the memory stays at or above its line after
// the others are killed. The mark is made after the start and before the `started` frame, and it
// ends when the process is reaped. A spawner whose Options have no GuestHarness (the Effector's
// connection, a Command pod) answers it EINVAL.
//
// `env` answers the env that the serving process started with, as data, less each name that starts
// with `JR2_GUEST_` (the guest agent's own config). On the guest agent's connection it is the Sandbox
// container's start env (its image's `ENV`, ADR-0084), from which the Harness makes each Agent's env.
//
// `secretEnv` is for the guest agent of a Command pod alone (ADR-0068): a spawner whose Options
// name no SecretsDir answers it EINVAL. Each NAME gets the value of the secret file S in SecretsDir
// (`/run/jr2/secrets/S`), read by the serving process at the start, with one trailing `\n` or
// `\r\n` taken off; with `path`, NAME gets the file's path in place of its value. So the caller
// sends the names of the secrets, never a value. S is a secret's name (`[A-Za-z0-9._-]`, 1 to 253
// characters, no leading `.`); a file that is not there answers ENOENT, one longer than 1 MiB or
// with a NUL answers EINVAL, and NAME may not be a name that `env` sets too.
//
// `pause` stops the reads of a spawn's output until `resume`. Its pipes or its terminal fill, and then
// its writes block, as a process's writes to a slow terminal do. The Harness pauses a person's shell
// while the socket to the person is full, so the shell's output does not collect in the Harness's
// memory (workspace-shell.ts). While a spawn is paused, the grace after its exit does not count.
//
// `stdin`, `stdin-end`, `signal`, `resize`, `pause` and `resume` have no answer when they succeed;
// a signal to a group that has ended does nothing. A frame that is not JSON, or has no string ID,
// ends the channel (ServeWith gives 2): the Harness and the spawner no longer agree on the channel. A frame
// with an ID and an unknown op or wrong fields answers `error` with code EINVAL.
//
// When the channel ends, the spawner ends. The processes that it started run on, each in its own
// process group, but a spawn with `tied`: the spawner kills its process group (SIGKILL) and waits
// until its process is reaped, at most TiedReap, before it returns. A step of the Harness (the cut,
// ADR-0075) spawns each git with `tied`, and the Harness holds the cut's lock of a clone in its own
// memory: when the connection ends during a step, the step's git is gone before the guest agent
// dials again, so the next step of that clone, which needs the next connection, never runs beside
// it (ADR-0076).
//
// The guest agent serves the frames on each TLS connection that it opens, with ServeWith: one call
// for each connection.
package spawner

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/snapwich/jr2/effector/internal/logline"
)

// The names of the answer frames' fields that more than one answer writes.
const (
	keyData  = "data"
	keySize  = "size"
	keyBytes = "bytes"
)

// TiedReap is the most time that the end of a channel waits for the processes of its tied spawns to
// be reaped, after their SIGKILL. A process in an uninterruptible wait (a hung disk) can take longer.
var TiedReap = 10 * time.Second

// GraceAfterExit is how long a spawn's pipes may stay quiet after its process ended before the
// spawner sends `exit`: the Harness's own grace (shell.ts, EXIT_STDIO_GRACE_MS).
var GraceAfterExit = 100 * time.Millisecond

// maxFrame is the longest line the spawner reads: a write of a large file is one frame.
const maxFrame = 1 << 30

// keepExited is how long a spawn's process group stays signallable by its ID after its exit
// frame: the Harness ends the group of a `command` Effect when its top process exits (exec.ts).
const keepExited = 5 * time.Minute

// The ops that the spawner names in more than one place.
const (
	opSpawn   = "spawn"
	opRead    = "read"
	opWrite   = "write"
	opStat    = "stat"
	opLstat   = "lstat"
	opReaddir = "readdir"
	opUnlink  = "unlink"
	opEnv     = "env"
)

// guestEnvPrefix starts each name of the guest agent's own config, which `env` never answers.
const guestEnvPrefix = "JR2_GUEST_"

// inFrame is every field a frame from the Harness can carry.
type inFrame struct {
	Op     string            `json:"op"`
	ID     *string           `json:"id"`
	Argv   []string          `json:"argv"`
	Env    map[string]string `json:"env"`
	Cwd    string            `json:"cwd"`
	Stdin  bool              `json:"stdin"`
	Data   *string           `json:"data"`
	Signal string            `json:"signal"`
	Path   string            `json:"path"`
	Tty    *ttySize          `json:"tty"`
	Rows   int               `json:"rows"`
	Cols   int               `json:"cols"`
	// OomScoreAdj is a spawn's oom_score_adj, or nil: the child keeps the value that it inherits.
	OomScoreAdj *int `json:"oomScoreAdj"`
	// Tied: the spawn's process group is killed when the channel ends (endTied).
	Tied bool `json:"tied"`
	// GuestHarness: the child is a guest harness's own process, which the memory guard spares
	// (Options.GuestHarness).
	GuestHarness bool `json:"guestHarness"`
	// SecretEnv names env variables whose values the serving process reads from its secret files
	// (Options.SecretsDir): a Command pod's (ADR-0068).
	SecretEnv map[string]SecretRef `json:"secretEnv"`
	// Max is the most bytes that a `read` or a `stream-read` reads, or nil: no bound (`read` alone).
	Max *int64 `json:"max"`
	// Root is the folder beneath which a safe file op works (safefile.go).
	Root string `json:"root"`
	// From and To are the two paths of a `rename`, beneath Root.
	From string `json:"from"`
	To   string `json:"to"`
	// NoReplace refuses a `rename` onto a name that is there.
	NoReplace bool `json:"noReplace"`
	// Window is the first credit of a `stream-read`, in bytes.
	Window *int64 `json:"window"`
	// Bytes is the credit that a `credit` frame adds.
	Bytes *int64 `json:"bytes"`
	// Mode is the mode of the file that a `stream-write` makes, 0 to 0777, before the umask.
	Mode *int64 `json:"mode"`
}

// SecretRef is one variable of a spawn's `secretEnv`: the value of the secret file Secret, or with
// Path its path.
type SecretRef struct {
	Secret string `json:"secret"`
	Path   bool   `json:"path,omitempty"`
}

// ttySize is the size of a spawn's pseudo-terminal, in characters.
type ttySize struct {
	Rows int `json:"rows"`
	Cols int `json:"cols"`
}

// Options are the seams of a spawner that another program runs: the guest agent (ADR-0084).
type Options struct {
	// Start starts a child. Nil: cmd.Start. The guest agent as PID 1 starts each child under the
	// lock of its reaper of orphans, so that reaper never takes a child's exit status.
	Start func(cmd *exec.Cmd) error
	// Wait takes the exit status of a child that Start started. Nil: p.Wait.
	Wait func(p *os.Process) (*os.ProcessState, error)
	// Env is the env that `env` answers, as os.Environ gives it. Nil: os.Environ() when the channel
	// starts.
	Env []string
	// Attach is called when the channel starts, with a send of event frames (a frame with no ID). It
	// gives a detach, which is called when the channel ends. send gives false when the frame did not
	// go on the channel. Nil: no event is sent. The guest agent sends its memory kills by it.
	Attach func(send func(frame map[string]any) bool) (detach func())
	// SecretsDir is the folder of the pod's secret files, which a spawn's `secretEnv` reads: the
	// guest agent of a Command pod sets it (ADR-0068). Empty: `secretEnv` is refused.
	SecretsDir string
	// Seat is what each spawned program's env gets beside the frame's: PATH's suffix and git's
	// default identity (ADR-0037). The guest agent sets it; the zero Seat adds nothing.
	Seat Seat
	// GuestHarness marks the pid of a spawn with `guestHarness`, which the memory guard then spares
	// (ADR-0061). It gives the unmark, which the spawner calls when the process is reaped. Nil: a
	// spawn with `guestHarness` is refused. The guest agent sets it on the Harness's connection.
	GuestHarness func(pid int) (unmark func())
}

// spawner is the state of one channel.
type spawner struct {
	opts  Options
	outMu sync.Mutex
	out   *bufio.Writer
	dead  bool

	mu    sync.Mutex
	procs map[string]*proc
	// streams are the stream reads and writes that are open, by id (safefile.go). Under mu.
	streams map[string]stream
	// streamsRun counts the goroutines of the streams, which the end of the channel waits for.
	streamsRun sync.WaitGroup
}

// proc is one spawned process.
type proc struct {
	pgid   int
	stdin  *stdinQueue
	exited bool
	// tty is the fd of the terminal's master side, for `resize`, or -1: no tty, or it is closed.
	// Read and changed under spawner.mu.
	tty int
	// paused is true from `pause` to `resume`: readOutput does not read the output. Under spawner.mu.
	paused bool
	// ctl is the write end of a pipe that wakes readOutput at each `pause` and `resume`, or -1: not
	// open yet, or closed. Under spawner.mu.
	ctl int
	// tied: the end of the channel kills the process group (`tied`). reaped is closed when the
	// process's exit status is taken.
	tied   bool
	reaped chan struct{}
	// unmark ends the mark of a spawn with `guestHarness`, or nil. Set before relay starts.
	unmark func()
}

// ServeWith runs the channel on in and out until it ends, with the seams of opts. It gives 0 when
// the channel ended, and 2 on a frame that breaks the channel. stderr gets the guest agent's log
// line (package logline) that says why a channel broke.
func ServeWith(in io.Reader, out io.Writer, stderr io.Writer, opts Options) int {
	CloseOnExecInherited()
	if opts.Env == nil {
		opts.Env = os.Environ()
	}
	s := &spawner{opts: opts, out: bufio.NewWriter(out), procs: map[string]*proc{}, streams: map[string]stream{}}
	// A stream that is open when the channel ends stops: a read sends no more, and a write removes
	// the file that it made.
	defer s.stopStreams()
	// A tied spawn ends with the channel, and is reaped before this returns.
	defer s.endTied()
	// A paused spawn is resumed at the end of the channel, so that its relay reads its output to the
	// end and closes its fds. Paused, the relay would wait in EpollWait for ever.
	defer s.resumeAll()
	if opts.Attach != nil {
		detach := opts.Attach(s.send)
		defer detach()
	}
	r := bufio.NewReaderSize(in, 64<<10)
	for {
		line, err := readLine(r)
		if errors.Is(err, io.EOF) && len(line) == 0 {
			return 0
		}
		if err != nil && !errors.Is(err, io.EOF) {
			logline.Write(stderr, "guest", "action", "channel-fail", "error", err)
			return 2
		}
		if len(bytes.TrimSpace(line)) == 0 {
			if err != nil {
				return 0
			}
			continue
		}
		var f inFrame
		if jerr := json.Unmarshal(line, &f); jerr != nil || f.ID == nil || *f.ID == "" {
			logline.Write(stderr, "guest", "action", "channel-fail", "reason", "not-a-frame", "frame", truncate(line),
				"msg", "a frame that is not a JSON object with a string id")
			return 2
		}
		s.handle(&f)
		if s.isDead() {
			return 2
		}
		if err != nil {
			return 0
		}
	}
}

// readLine reads one line, its newline removed, up to maxFrame bytes.
func readLine(r *bufio.Reader) ([]byte, error) {
	var buf []byte
	for {
		chunk, err := r.ReadSlice('\n')
		buf = append(buf, chunk...)
		if len(buf) > maxFrame {
			return nil, fmt.Errorf("a frame is longer than %d bytes", maxFrame)
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		return bytes.TrimSuffix(buf, []byte("\n")), err
	}
}

func truncate(b []byte) []byte {
	if len(b) > 200 {
		return b[:200]
	}
	return b
}

func (s *spawner) isDead() bool {
	s.outMu.Lock()
	defer s.outMu.Unlock()
	return s.dead
}

// send writes one frame, and says whether it went on the channel. A channel that cannot be written
// ends the spawner at its next frame or at the end of its input: the Harness is gone.
func (s *spawner) send(frame map[string]any) bool {
	b, err := json.Marshal(frame)
	if err != nil {
		panic(err) // Every frame is made here, of strings, numbers and nil.
	}
	s.outMu.Lock()
	defer s.outMu.Unlock()
	if s.dead {
		return false
	}
	if _, err := s.out.Write(append(b, '\n')); err == nil {
		err = s.out.Flush()
		if err == nil {
			return true
		}
	}
	s.dead = true
	return false
}

// sendOut sends one chunk of a process's stdout or stderr.
func (s *spawner) sendOut(id, stream string, b []byte) {
	s.send(map[string]any{"id": id, "op": "out", "stream": stream, keyData: base64.StdEncoding.EncodeToString(b)})
}

func (s *spawner) fail(id, code, message string) {
	s.send(map[string]any{"id": id, "op": "error", "code": code, "message": message})
}

//nolint:gocyclo // one case for each op of the wire, each a few lines
func (s *spawner) handle(f *inFrame) {
	id := *f.ID
	switch f.Op {
	case opSpawn:
		s.spawn(id, f)
	case "stdin":
		data, ok := decode(f.Data)
		if !ok {
			s.fail(id, "EINVAL", "stdin: data is not base64")
			return
		}
		if p := s.proc(id); p != nil && p.stdin != nil {
			p.stdin.push(data)
		}
	case "stdin-end":
		if p := s.proc(id); p != nil && p.stdin != nil {
			p.stdin.end()
		}
	case "resize":
		if f.Rows <= 0 || f.Cols <= 0 || f.Rows > 0xffff || f.Cols > 0xffff {
			s.fail(id, "EINVAL", fmt.Sprintf("resize: %dx%d is no terminal size", f.Rows, f.Cols))
			return
		}
		s.mu.Lock()
		if p := s.procs[id]; p != nil && p.tty >= 0 {
			// Under the lock, so the fd is not closed (and its number used again) during the call.
			_ = setWinsize(p.tty, f.Rows, f.Cols)
		}
		s.mu.Unlock()
	case "pause", "resume":
		s.mu.Lock()
		if p := s.procs[id]; p != nil {
			p.paused = f.Op == "pause"
			if p.ctl >= 0 {
				// Under the lock, so the fd is not closed (and its number used again) during the call.
				// A full pipe holds wakes already, and readOutput reads `paused` at each wake.
				_, _ = syscall.Write(p.ctl, []byte{1})
			}
		}
		s.mu.Unlock()
	case "signal":
		sig, ok := signalNumbers[f.Signal]
		if !ok {
			s.fail(id, "EINVAL", fmt.Sprintf("signal: %q is no signal name", f.Signal))
			return
		}
		if p := s.proc(id); p != nil {
			// ESRCH: the group has ended. Nothing to do, as a kill of an ended process.
			_ = syscall.Kill(-p.pgid, sig)
		}
	case opEnv:
		s.send(map[string]any{"id": id, "op": "ok", "env": startEnv(s.opts.Env)})
	case opRead, opWrite, opStat, opLstat, opReaddir, opUnlink:
		if !filepath.IsAbs(f.Path) {
			s.fail(id, "EINVAL", fmt.Sprintf("%s: the path %q is not absolute", f.Op, f.Path))
			return
		}
		var data []byte
		if f.Op == opWrite {
			var ok bool
			if data, ok = decode(f.Data); !ok || f.Data == nil {
				s.fail(id, "EINVAL", "write: data is missing or not base64")
				return
			}
		}
		maxBytes := int64(-1)
		if (f.Op == opRead || f.Op == opReaddir) && f.Max != nil {
			if *f.Max < 0 {
				s.fail(id, "EINVAL", fmt.Sprintf("%s: max %d is less than 0", f.Op, *f.Max))
				return
			}
			maxBytes = *f.Max
		}
		go s.fileOp(id, f.Op, f.Path, data, maxBytes)
	default:
		if !s.handleSafe(id, f) {
			s.fail(id, "EINVAL", fmt.Sprintf("%q is no op", f.Op))
		}
	}
}

// startEnv is env as a map, less each name of the guest agent's own config. An entry with no `=`,
// or an empty name, is not an env entry, and is left out.
func startEnv(env []string) map[string]string {
	out := make(map[string]string, len(env))
	for _, e := range env {
		name, value, ok := strings.Cut(e, "=")
		if !ok || name == "" || strings.HasPrefix(name, guestEnvPrefix) {
			continue
		}
		out[name] = value
	}
	return out
}

func decode(data *string) ([]byte, bool) {
	if data == nil {
		return nil, true
	}
	b, err := base64.StdEncoding.DecodeString(*data)
	return b, err == nil
}

func (s *spawner) proc(id string) *proc {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.procs[id]
}

// spawn starts argv in its own process group, with exactly env, in cwd.
func (s *spawner) spawn(id string, f *inFrame) {
	if len(f.Argv) == 0 || f.Argv[0] == "" {
		s.fail(id, "EINVAL", "spawn: argv is empty")
		return
	}
	if f.Cwd != "" && !filepath.IsAbs(f.Cwd) {
		s.fail(id, "EINVAL", fmt.Sprintf("spawn: cwd %q is not absolute", f.Cwd))
		return
	}
	if f.Tty != nil && (f.Tty.Rows <= 0 || f.Tty.Cols <= 0 || f.Tty.Rows > 0xffff || f.Tty.Cols > 0xffff) {
		s.fail(id, "EINVAL", fmt.Sprintf("spawn: %dx%d is no terminal size", f.Tty.Rows, f.Tty.Cols))
		return
	}
	if f.OomScoreAdj != nil && (*f.OomScoreAdj < -1000 || *f.OomScoreAdj > 1000) {
		s.fail(id, "EINVAL", fmt.Sprintf("spawn: oomScoreAdj %d is not from -1000 to 1000", *f.OomScoreAdj))
		return
	}
	if f.GuestHarness && s.opts.GuestHarness == nil {
		s.fail(id, "EINVAL", "spawn: guestHarness: this guest agent runs no guest harness")
		return
	}
	s.mu.Lock()
	_, isStream := s.streams[id]
	if _, ok := s.procs[id]; ok || isStream {
		s.mu.Unlock()
		s.fail(id, "EINVAL", fmt.Sprintf("spawn: the id %q is in use", id))
		return
	}
	// Held from here, so a second spawn with this id is refused while this one starts.
	p := &proc{tty: -1, ctl: -1, tied: f.Tied, reaped: make(chan struct{})}
	s.procs[id] = p
	s.mu.Unlock()
	if err := s.start(id, p, f); err != nil {
		s.mu.Lock()
		delete(s.procs, id)
		s.mu.Unlock()
		s.fail(id, errnoName(err), err.Error())
	}
}

func (s *spawner) start(id string, p *proc, f *inFrame) error {
	for k, v := range f.Env {
		if k == "" || strings.ContainsAny(k, "=\x00") || strings.Contains(v, "\x00") {
			return &os.PathError{Op: opSpawn, Path: k, Err: syscall.EINVAL}
		}
	}
	// The seat's PATH and git identity, before the program is looked up: a program that only
	// /opt/jr2/bin holds (`rg` in an image with none) is found there (ADR-0037).
	given := s.opts.Seat.apply(f.Env)
	env := make([]string, 0, len(given))
	for k, v := range given {
		env = append(env, k+"="+v)
	}
	secret, err := secretEnv(s.opts.SecretsDir, f.SecretEnv, given)
	if err != nil {
		return err
	}
	env = append(env, secret...)
	path, err := lookPath(f.Argv[0], given["PATH"], f.Cwd)
	if err != nil {
		return err
	}
	if f.Tty != nil {
		return s.startTty(id, p, f, path, env)
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		return err
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		closeAll(outR, outW)
		return err
	}
	cmd := &exec.Cmd{Path: path, Args: f.Argv, Env: env, Dir: f.Cwd, Stdout: outW, Stderr: errW,
		SysProcAttr: &syscall.SysProcAttr{Setpgid: true}}
	var inW *os.File
	if f.Stdin {
		var inR *os.File
		if inR, inW, err = os.Pipe(); err != nil {
			closeAll(outR, outW, errR, errW)
			return err
		}
		cmd.Stdin = inR
		defer func() { _ = inR.Close() }()
	}
	// No Stdin: os/exec opens /dev/null.
	if err := s.startCmd(cmd); err != nil {
		closeAll(outR, outW, errR, errW, inW)
		return err
	}
	// The child holds the write ends now; the spawner keeps only the read ends, so a pipe ends when
	// every process that holds it has ended or closed it.
	closeAll(outW, errW)
	pid := cmd.Process.Pid
	markOom(pid, f.OomScoreAdj)
	s.markGuestHarness(p, pid, f)
	s.mu.Lock()
	p.pgid = pid
	if inW != nil {
		p.stdin = newStdinQueue(inW)
	}
	s.mu.Unlock()
	s.send(map[string]any{"id": id, "op": "started", "pid": pid})
	go s.relay(id, p, cmd, outR, errR)
	return nil
}

// maxSecretFile is the most bytes of one secret file that `secretEnv` reads.
const maxSecretFile = 1 << 20

var secretFileName = regexp.MustCompile(`^[A-Za-z0-9._-]{1,253}$`)

// secretEnv is the env entries of a spawn's `secretEnv`, read from the files of dir.
func secretEnv(dir string, refs map[string]SecretRef, plain map[string]string) ([]string, error) {
	if len(refs) == 0 {
		return nil, nil
	}
	if dir == "" {
		// Only a Command pod's guest agent reads secret files.
		return nil, &os.PathError{Op: opSpawn, Path: "secretEnv (this guest agent holds no secret file)", Err: syscall.EINVAL}
	}
	out := make([]string, 0, len(refs))
	for name, ref := range refs {
		if _, both := plain[name]; both || name == "" || strings.ContainsAny(name, "=\x00") {
			return nil, &os.PathError{Op: opSpawn, Path: name, Err: syscall.EINVAL}
		}
		if !secretFileName.MatchString(ref.Secret) || strings.HasPrefix(ref.Secret, ".") {
			return nil, &os.PathError{Op: opSpawn, Path: "secret " + ref.Secret, Err: syscall.EINVAL}
		}
		file := filepath.Join(dir, ref.Secret)
		value, err := readSecret(file)
		if err != nil {
			return nil, err
		}
		if ref.Path {
			value = file
		}
		out = append(out, name+"="+value)
	}
	return out, nil
}

// readSecret reads one secret file, at most maxSecretFile bytes, with one trailing newline off, as
// the Effector and `proxy` read theirs (ADR-0068). A Secret volume's file is a link through
// `..data`, so the last part may be a link.
func readSecret(file string) (string, error) {
	f, err := os.Open(file)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	raw, err := io.ReadAll(io.LimitReader(f, maxSecretFile+1))
	if err != nil {
		return "", err
	}
	if len(raw) > maxSecretFile || bytes.IndexByte(raw, 0) >= 0 {
		return "", &os.PathError{Op: opSpawn, Path: file, Err: syscall.EINVAL}
	}
	v := string(raw)
	if t, ok := strings.CutSuffix(v, "\r\n"); ok {
		v = t
	} else {
		v = strings.TrimSuffix(v, "\n")
	}
	return v, nil
}

// startTty starts a spawn with `tty`: on a new pseudo-terminal, as the leader of a new session
// whose controlling terminal it is. The process group is the session's first; a job that the shell
// starts has a group of its own, and the kernel signals it from the terminal (Ctrl-C) or its hang-up.
func (s *spawner) startTty(id string, p *proc, f *inFrame, path string, env []string) error {
	master, slave, err := openPty()
	if err != nil {
		return err
	}
	// Fd once, here: it puts the file in blocking mode, and readOutput sets it back.
	mfd := int(master.Fd())
	if err := setWinsize(mfd, f.Tty.Rows, f.Tty.Cols); err != nil {
		closeAll(master, slave)
		return err
	}
	// A dup for the writes, so `stdin-end` closes it and not the terminal that the output comes on.
	wfd, _, errno := syscall.Syscall(syscall.SYS_FCNTL, uintptr(mfd), syscall.F_DUPFD_CLOEXEC, 0)
	if errno != 0 {
		closeAll(master, slave)
		return &os.SyscallError{Syscall: "fcntl", Err: errno}
	}
	writer := &ttyWriter{fd: int(wfd)}
	cmd := &exec.Cmd{Path: path, Args: f.Argv, Env: env, Dir: f.Cwd, Stdin: slave, Stdout: slave, Stderr: slave,
		SysProcAttr: &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}}
	if err := s.startCmd(cmd); err != nil {
		closeAll(master, slave)
		_ = writer.Close()
		return err
	}
	// Only the child holds the terminal's slave side now: the master reads EIO when it closes it.
	_ = slave.Close()
	pid := cmd.Process.Pid
	markOom(pid, f.OomScoreAdj)
	s.markGuestHarness(p, pid, f)
	s.mu.Lock()
	p.pgid = pid
	p.tty = mfd
	p.stdin = newStdinQueue(writer)
	s.mu.Unlock()
	s.send(map[string]any{"id": id, "op": "started", "pid": pid})
	go s.relay(id, p, cmd, master, nil)
	return nil
}

// markOom writes a child's oom_score_adj, when the spawn names one (ADR-0061). Best effort: a
// child that has ended, or a kernel with no /proc, leaves nothing to mark.
func markOom(pid int, adj *int) {
	if adj == nil {
		return
	}
	_ = os.WriteFile("/proc/"+strconv.Itoa(pid)+"/oom_score_adj", []byte(strconv.Itoa(*adj)), 0)
}

// markGuestHarness marks the child of a spawn with `guestHarness`, so the memory guard spares it.
func (s *spawner) markGuestHarness(p *proc, pid int, f *inFrame) {
	if f.GuestHarness {
		p.unmark = s.opts.GuestHarness(pid)
	}
}

// startCmd starts cmd by the Start seam.
func (s *spawner) startCmd(cmd *exec.Cmd) error {
	if s.opts.Start != nil {
		return s.opts.Start(cmd)
	}
	return cmd.Start()
}

// waitProc takes a child's exit status by the Wait seam.
func (s *spawner) waitProc(p *os.Process) (*os.ProcessState, error) {
	if s.opts.Wait != nil {
		return s.opts.Wait(p)
	}
	return p.Wait()
}

// openPty opens a new pseudo-terminal: its master side and its slave side, each close-on-exec.
func openPty() (master, slave *os.File, err error) {
	master, err = os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, err
	}
	fd := master.Fd()
	var unlock int32
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, syscall.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock)))
	if errno != 0 {
		_ = master.Close()
		return nil, nil, &os.SyscallError{Syscall: "ioctl(TIOCSPTLCK)", Err: errno}
	}
	var n uint32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, syscall.TIOCGPTN, uintptr(unsafe.Pointer(&n))); errno != 0 {
		_ = master.Close()
		return nil, nil, &os.SyscallError{Syscall: "ioctl(TIOCGPTN)", Err: errno}
	}
	slave, err = os.OpenFile(fmt.Sprintf("/dev/pts/%d", n), os.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		_ = master.Close()
		return nil, nil, err
	}
	return master, slave, nil
}

// setWinsize sets a terminal's size; the kernel sends SIGWINCH to its foreground group.
func setWinsize(fd, rows, cols int) error {
	ws := struct{ row, col, x, y uint16 }{uint16(rows), uint16(cols), 0, 0}
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.TIOCSWINSZ, uintptr(unsafe.Pointer(&ws)))
	if errno != 0 {
		return &os.SyscallError{Syscall: "ioctl(TIOCSWINSZ)", Err: errno}
	}
	return nil
}

// ttyWriter writes to a terminal's master side. readOutput puts the master in non-blocking mode,
// and a dup shares that mode, so a full terminal answers EAGAIN: the write waits and tries again.
type ttyWriter struct{ fd int }

func (w *ttyWriter) Write(b []byte) (int, error) {
	done := 0
	for done < len(b) {
		n, err := syscall.Write(w.fd, b[done:])
		if n > 0 {
			done += n
		}
		switch {
		case err == syscall.EAGAIN || err == syscall.EINTR:
			time.Sleep(5 * time.Millisecond)
		case err != nil:
			return done, err
		}
	}
	return done, nil
}

func (w *ttyWriter) Close() error { return syscall.Close(w.fd) }

func closeAll(files ...*os.File) {
	for _, f := range files {
		if f != nil {
			_ = f.Close()
		}
	}
}

// relay sends the output of one spawn, then its exit.
//
// One loop reads both pipes and sends each chunk as it reads it, so `out` frames keep the order in
// which the child wrote to its two streams (the Harness shows them together in that order). Two
// readers, one for each pipe, can swap a stdout chunk and a stderr chunk under load.
func (s *spawner) relay(id string, p *proc, cmd *exec.Cmd, outR, errR *os.File) {
	done := make(chan *os.ProcessState, 1)
	// wake tells the loop that the process ended, so the grace starts at once.
	var wake [2]int
	wakeErr := syscall.Pipe2(wake[:], syscall.O_CLOEXEC|syscall.O_NONBLOCK)
	if wakeErr != nil {
		wake = [2]int{-1, -1}
	}
	// ctl wakes the loop at each `pause` and `resume`.
	var ctl [2]int
	if err := syscall.Pipe2(ctl[:], syscall.O_CLOEXEC|syscall.O_NONBLOCK); err != nil {
		ctl = [2]int{-1, -1}
	}
	s.mu.Lock()
	p.ctl = ctl[1]
	s.mu.Unlock()
	go func() {
		state, _ := s.waitProc(cmd.Process)
		if p.unmark != nil {
			p.unmark()
		}
		close(p.reaped)
		// Write the wake first: the loop closes the pipe after it receives the state.
		if wake[1] >= 0 {
			_, _ = syscall.Write(wake[1], []byte{1})
		}
		done <- state
	}()
	state := s.readOutput(id, p, outR, errR, wake[0], ctl[0], done)
	if wake[0] >= 0 {
		_ = syscall.Close(wake[0])
		_ = syscall.Close(wake[1])
	}
	// A terminal's fd and the ctl pipe are closed below: no `resize` or `pause` may use their
	// numbers from here.
	s.mu.Lock()
	p.tty = -1
	p.ctl = -1
	s.mu.Unlock()
	if ctl[0] >= 0 {
		_ = syscall.Close(ctl[0])
		_ = syscall.Close(ctl[1])
	}
	closeAll(outR, errR)
	if p.stdin != nil {
		p.stdin.end()
	}

	frame := map[string]any{"id": id, "op": "exit", "code": nil, "signal": nil}
	if state != nil {
		if ws, ok := state.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			frame["signal"] = signalName(ws.Signal())
		} else {
			frame["code"] = state.ExitCode()
		}
	}
	s.mu.Lock()
	p.exited = true
	s.mu.Unlock()
	s.send(frame)
	time.AfterFunc(keepExited, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.procs[id] == p {
			delete(s.procs, id)
		}
	})
}

// resumeAll resumes each paused spawn and wakes its relay. The serving loop has ended, so no frame
// pauses a spawn again.
func (s *spawner) resumeAll() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.procs {
		if !p.paused {
			continue
		}
		p.paused = false
		if p.ctl >= 0 {
			// Under the lock, so the fd is not closed (and its number used again) during the call.
			_, _ = syscall.Write(p.ctl, []byte{1})
		}
	}
}

// endTied kills the process group of each tied spawn whose process has not been reaped, and waits
// until each is reaped, at most TiedReap in all. The serving loop has ended, so no spawn starts
// during it.
func (s *spawner) endTied() {
	s.mu.Lock()
	var wait []chan struct{}
	for _, p := range s.procs {
		if !p.tied || p.pgid <= 0 {
			continue
		}
		select {
		case <-p.reaped:
			continue
		default:
		}
		_ = syscall.Kill(-p.pgid, syscall.SIGKILL)
		wait = append(wait, p.reaped)
	}
	s.mu.Unlock()
	deadline := time.After(TiedReap)
	for _, c := range wait {
		select {
		case <-c:
		case <-deadline:
			return
		}
	}
}

// readOutput reads a spawn's two pipes in one loop and sends each chunk, until both pipes end or
// the process has ended and the pipes stayed quiet for GraceAfterExit. A spawn with a tty has one:
// the terminal's master side as outR, and errR nil; it ends with EIO when no process holds the
// terminal. It returns the process's
// state, which comes on done. wake is a pipe that becomes readable when the state is on done, or
// -1: then the loop looks at done every 10 ms. ctl is a pipe that becomes readable at each `pause`
// and `resume`, or -1: then the loop looks at `paused` every 10 ms. While the spawn is paused, its
// output fds are out of the epoll set, and the grace after the exit does not count.
func (s *spawner) readOutput(
	id string, p *proc, outR, errR *os.File, wake, ctl int, done <-chan *os.ProcessState,
) *os.ProcessState {
	// Fd puts the file in blocking mode; set it back, so that a read after a spurious wake-up
	// cannot hold the loop.
	outFd, errFd := int(outR.Fd()), -1
	streams := map[int]string{outFd: "stdout"}
	if errR != nil {
		errFd = int(errR.Fd())
		streams[errFd] = "stderr"
	}
	ep, err := pollFds(outFd, errFd, wake, ctl)
	if ep >= 0 {
		defer func() { _ = syscall.Close(ep) }()
	}
	if err != nil {
		// The spawner cannot read the pipes: end the process, and say why on its stderr.
		s.sendOut(id, "stderr", []byte("jr2-guest: cannot read the output: "+err.Error()+"\n"))
		_ = syscall.Kill(-p.pgid, syscall.SIGKILL)
		return <-done
	}

	var state *os.ProcessState
	ended := false
	var deadline time.Time
	end := func(st *os.ProcessState) {
		state, ended = st, true
		deadline = time.Now().Add(GraceAfterExit)
	}
	buf := make([]byte, 64<<10)
	events := make([]syscall.EpollEvent, 4)
	// watched says whether the output fds are in the epoll set: not while the spawn is paused.
	watched := true
	for len(streams) > 0 {
		s.mu.Lock()
		paused := p.paused
		s.mu.Unlock()
		if paused == watched {
			watched = !paused
			watchStreams(ep, streams, watched)
			if watched && ended {
				// The grace counts again from the resume.
				deadline = time.Now().Add(GraceAfterExit)
			}
		}
		timeout := -1
		if !ended && wake < 0 {
			select {
			case st := <-done:
				end(st)
			default:
				timeout = 10
			}
		}
		if paused {
			if ctl < 0 || (!ended && wake < 0) {
				timeout = 10
			}
		} else if ended {
			var over bool
			if timeout, over = graceLeft(deadline); over {
				break
			}
		}
		n, err := syscall.EpollWait(ep, events, timeout)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			break
		}
		ready := map[int]bool{}
		for _, ev := range events[:n] {
			ready[int(ev.Fd)] = true
		}
		if s.readReady(id, ep, streams, ready, buf, outFd, errFd) && ended {
			// The grace counts from the end of the last send: a slow channel is not a quiet pipe.
			deadline = time.Now().Add(GraceAfterExit)
		}
		if wake >= 0 && ready[wake] {
			_ = syscall.EpollCtl(ep, syscall.EPOLL_CTL_DEL, wake, nil)
			end(<-done)
		}
		if ctl >= 0 && ready[ctl] {
			drain(ctl, buf)
		}
	}
	if !ended {
		state = <-done
	}
	return state
}

// pollFds makes an epoll set that watches each fd that is not -1 for input, each in non-blocking
// mode. It gives -1 when it cannot make the set, and the set with the error when it cannot add an
// fd: the caller closes a set that is not -1.
func pollFds(fds ...int) (int, error) {
	ep, err := syscall.EpollCreate1(syscall.EPOLL_CLOEXEC)
	if err != nil {
		return -1, err
	}
	for _, fd := range fds {
		if fd < 0 {
			continue
		}
		if err = syscall.SetNonblock(fd, true); err != nil {
			return ep, err
		}
		err = syscall.EpollCtl(ep, syscall.EPOLL_CTL_ADD, fd, &syscall.EpollEvent{Events: syscall.EPOLLIN, Fd: int32(fd)})
		if err != nil {
			return ep, err
		}
	}
	return ep, nil
}

// graceLeft gives the epoll timeout in milliseconds until the grace deadline, at least 1, and
// says whether the deadline is past.
func graceLeft(deadline time.Time) (int, bool) {
	rem := time.Until(deadline)
	if rem <= 0 {
		return 0, true
	}
	return max(int(rem/time.Millisecond), 1), false
}

// watchStreams adds the output fds to the epoll set, or takes them out of it.
func watchStreams(ep int, streams map[int]string, watched bool) {
	for fd := range streams {
		if watched {
			_ = syscall.EpollCtl(ep, syscall.EPOLL_CTL_ADD, fd,
				&syscall.EpollEvent{Events: syscall.EPOLLIN, Fd: int32(fd)})
		} else {
			_ = syscall.EpollCtl(ep, syscall.EPOLL_CTL_DEL, fd, nil)
		}
	}
}

// readReady reads each ready output fd once and sends what it read, stdout first when both are
// ready in one wait. An fd that ends or fails leaves the epoll set and streams. It says whether it
// sent a chunk.
func (s *spawner) readReady(
	id string, ep int, streams map[int]string, ready map[int]bool, buf []byte, outFd, errFd int,
) bool {
	sent := false
	for _, fd := range []int{outFd, errFd} {
		stream, open := streams[fd]
		if !ready[fd] || !open {
			continue
		}
		r, err := syscall.Read(fd, buf)
		switch {
		case r > 0:
			s.sendOut(id, stream, buf[:r])
			sent = true
		case err == syscall.EAGAIN || err == syscall.EINTR:
		default:
			_ = syscall.EpollCtl(ep, syscall.EPOLL_CTL_DEL, fd, nil)
			delete(streams, fd)
		}
	}
	return sent
}

// drain reads a wake pipe until it is empty. The wakes say only "look at paused again", which the
// next turn of the read loop does.
func drain(fd int, buf []byte) {
	for {
		if r, _ := syscall.Read(fd, buf); r <= 0 {
			return
		}
	}
}

// stdinQueue writes a child's stdin in order, without holding the channel: a child that does not
// read its stdin stops only its own queue.
type stdinQueue struct {
	mu     sync.Mutex
	cond   *sync.Cond
	chunks [][]byte
	ending bool
}

func newStdinQueue(w io.WriteCloser) *stdinQueue {
	q := &stdinQueue{}
	q.cond = sync.NewCond(&q.mu)
	go func() {
		defer func() { _ = w.Close() }()
		for {
			q.mu.Lock()
			for len(q.chunks) == 0 && !q.ending {
				q.cond.Wait()
			}
			if len(q.chunks) == 0 {
				q.mu.Unlock()
				return
			}
			chunk := q.chunks[0]
			q.chunks = q.chunks[1:]
			q.mu.Unlock()
			if _, err := w.Write(chunk); err != nil {
				// The child closed its stdin: what is left goes nowhere.
				q.mu.Lock()
				q.chunks, q.ending = nil, true
				q.mu.Unlock()
				return
			}
		}
	}()
	return q
}

func (q *stdinQueue) push(b []byte) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.ending && len(b) > 0 {
		q.chunks = append(q.chunks, b)
		q.cond.Signal()
	}
}

func (q *stdinQueue) end() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.ending = true
	q.cond.Signal()
}

// lookPath finds file on path, the child's own PATH. A name with a slash is a path, relative to
// cwd. An empty or relative entry of PATH is never searched: it is the current folder, which is
// the Agent's.
func lookPath(file, path, cwd string) (string, error) {
	if strings.Contains(file, "/") {
		if !filepath.IsAbs(file) {
			if cwd == "" {
				var err error
				if cwd, err = os.Getwd(); err != nil {
					return "", err
				}
			}
			file = filepath.Join(cwd, file)
		}
		return file, nil
	}
	for _, dir := range filepath.SplitList(path) {
		if !filepath.IsAbs(dir) {
			continue
		}
		candidate := filepath.Join(dir, file)
		info, err := os.Stat(candidate)
		if err != nil || info.IsDir() {
			continue
		}
		if syscall.Access(candidate, 1) == nil { // X_OK
			return candidate, nil
		}
	}
	return "", &os.PathError{Op: opSpawn, Path: file, Err: syscall.ENOENT}
}

// fileOp does one file tool's I/O, in this process.
func (s *spawner) fileOp(id, op, path string, data []byte, maxBytes int64) {
	switch op {
	case opRead:
		b, err := readBounded(path, maxBytes)
		if errors.Is(err, errTooLarge) {
			s.fail(id, codeTooLarge, err.Error())
			return
		}
		var nr *notRegularError
		if errors.As(err, &nr) {
			s.fail(id, codeNotRegular, err.Error())
			return
		}
		if err != nil {
			s.fail(id, errnoName(err), err.Error())
			return
		}
		s.send(map[string]any{"id": id, "op": "ok", keyData: base64.StdEncoding.EncodeToString(b)})
	case opWrite:
		if err := os.MkdirAll(filepath.Dir(path), 0o777); err != nil {
			s.fail(id, errnoName(err), err.Error())
			return
		}
		if err := writeRegular(path, data); err != nil {
			code := errnoName(err)
			if nr := (*notRegularError)(nil); errors.As(err, &nr) {
				code = codeNotRegular
			}
			s.fail(id, code, err.Error())
			return
		}
		s.send(map[string]any{"id": id, "op": "ok"})
	case opStat:
		info, err := os.Stat(path)
		if err != nil {
			s.fail(id, errnoName(err), err.Error())
			return
		}
		real, err := filepath.EvalSymlinks(path)
		if err != nil {
			s.fail(id, errnoName(err), err.Error())
			return
		}
		kind := "other"
		switch {
		case info.Mode().IsRegular():
			kind = "file"
		case info.IsDir():
			kind = "directory"
		}
		s.send(map[string]any{"id": id, "op": "ok", "kind": kind, keySize: info.Size(),
			"mtimeMs": info.ModTime().UnixMilli(), "realpath": real})
	case opLstat:
		info, err := os.Lstat(path)
		if err != nil {
			s.fail(id, errnoName(err), err.Error())
			return
		}
		frame := map[string]any{"id": id, "op": "ok", keySize: info.Size(), "mtimeMs": info.ModTime().UnixMilli()}
		switch {
		case info.Mode()&fs.ModeSymlink != 0:
			target, err := os.Readlink(path)
			if err != nil {
				s.fail(id, errnoName(err), err.Error())
				return
			}
			frame["kind"], frame["target"] = "link", target
		case info.Mode().IsRegular():
			frame["kind"] = "file"
		case info.IsDir():
			frame["kind"] = "directory"
		default:
			frame["kind"] = "other"
		}
		s.send(frame)
	case opReaddir:
		// The names alone, sorted. A name that is not UTF-8 travels with U+FFFD in place of each bad
		// byte (JSON text), so the Harness names a folder by such a name only to show it.
		entries, err := os.ReadDir(path)
		if err != nil {
			s.fail(id, errnoName(err), err.Error())
			return
		}
		if maxBytes >= 0 && int64(len(entries)) > maxBytes {
			s.fail(id, codeTooLarge, fmt.Sprintf("readdir %s: the folder has %d names, more than the max of %d",
				path, len(entries), maxBytes))
			return
		}
		names := make([]string, len(entries))
		for i, e := range entries {
			names[i] = e.Name()
		}
		s.send(map[string]any{"id": id, "op": "ok", "names": names})
	case opUnlink:
		// unlink(2) alone, not os.Remove, which also tries rmdir: the op removes one file's name.
		if err := syscall.Unlink(path); err != nil {
			perr := &os.PathError{Op: opUnlink, Path: path, Err: err}
			s.fail(id, errnoName(perr), perr.Error())
			return
		}
		s.send(map[string]any{"id": id, "op": "ok"})
	}
}

// codeTooLarge is the code of a `read` whose file is longer than its `max`: no errno has it, so the
// Harness tells it from each failure of the system.
const codeTooLarge = "ETOOLARGE"

var errTooLarge = errors.New("the file is longer than the read's max")

// readBounded reads the file at path, and at most maxBytes bytes of it when maxBytes is not -1: a file that
// is longer gives errTooLarge, and no more of it is read. The size from fstat is checked first; a
// file that grows, or that fstat gives as 0 bytes (a file of /proc), is bounded by the read itself.
func readBounded(path string, maxBytes int64) ([]byte, error) {
	f, err := openRegularPath(opRead, path, syscall.O_RDONLY)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	if maxBytes < 0 {
		b, err := io.ReadAll(f)
		if err != nil {
			return nil, &os.PathError{Op: "read", Path: path, Err: unwrapErrno(err)}
		}
		return b, nil
	}
	tooLarge := func(size string) error {
		return fmt.Errorf("read %s: %w: %s bytes, more than %d", path, errTooLarge, size, maxBytes)
	}
	if info, err := f.Stat(); err == nil && info.Mode().IsRegular() && info.Size() > maxBytes {
		return nil, tooLarge(strconv.FormatInt(info.Size(), 10))
	}
	b, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, &os.PathError{Op: "read", Path: path, Err: unwrapErrno(err)}
	}
	if int64(len(b)) > maxBytes {
		return nil, tooLarge("at least " + strconv.FormatInt(maxBytes+1, 10))
	}
	return b, nil
}

// notRegularError is a `read` or a `write` of a FIFO, a socket or a device: its code is
// codeNotRegular.
type notRegularError struct{ op, path, kind string }

func (e *notRegularError) Error() string {
	return e.op + " " + e.path + ": it is " + e.kind + ", not a regular file, and the guest agent reads and " +
		"writes only a regular file (ADR-0076)"
}

// opOpen names the open of a path in an error.
const opOpen = "open"

// openRegularPath opens path for `read` (flags O_RDONLY) or `write` (O_WRONLY|O_CREAT|O_TRUNC), and
// only a regular file, so that no open waits on a FIFO or a device and holds a thread of the guest
// agent for ever. It reads the kind first with an O_PATH open, which opens no device and no FIFO;
// a folder gives EISDIR. Then it opens the path non-blocking, and the second open must be the same
// regular file (or, for a write, a regular file that the open made). A link is followed, as the
// path's own op does.
func openRegularPath(op, path string, flags int) (*os.File, error) {
	var before syscall.Stat_t
	existed := true
	pfd, err := syscall.Open(path, oPath|syscall.O_CLOEXEC, 0)
	if err != nil {
		if flags&syscall.O_CREAT == 0 || !errors.Is(err, syscall.ENOENT) {
			return nil, &os.PathError{Op: opOpen, Path: path, Err: err}
		}
		existed = false
	} else {
		err = syscall.Fstat(pfd, &before)
		_ = syscall.Close(pfd)
		if err != nil {
			return nil, &os.PathError{Op: opOpen, Path: path, Err: err}
		}
		switch before.Mode & syscall.S_IFMT {
		case syscall.S_IFREG:
		case syscall.S_IFDIR:
			return nil, &os.PathError{Op: op, Path: path, Err: syscall.EISDIR}
		default:
			return nil, &notRegularError{op: op, path: path, kind: kindWords(before.Mode)}
		}
	}
	fd, err := syscall.Open(path, flags|syscall.O_NONBLOCK|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0o666)
	if err != nil {
		return nil, &os.PathError{Op: opOpen, Path: path, Err: err}
	}
	var after syscall.Stat_t
	if err := syscall.Fstat(fd, &after); err != nil {
		_ = syscall.Close(fd)
		return nil, &os.PathError{Op: opOpen, Path: path, Err: err}
	}
	if after.Mode&syscall.S_IFMT != syscall.S_IFREG {
		_ = syscall.Close(fd)
		return nil, &notRegularError{op: op, path: path, kind: kindWords(after.Mode)}
	}
	if existed && (after.Dev != before.Dev || after.Ino != before.Ino) {
		_ = syscall.Close(fd)
		return nil, &os.PathError{Op: op, Path: path, Err: syscall.EAGAIN}
	}
	return os.NewFile(uintptr(fd), path), nil
}

// writeRegular writes data to the regular file at path, which it makes when it is not there.
func writeRegular(path string, data []byte) error {
	f, err := openRegularPath(opWrite, path, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_TRUNC)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return &os.PathError{Op: "write", Path: path, Err: unwrapErrno(err)}
	}
	return f.Close()
}

// unwrapErrno is err's errno where it has one, so the error keeps Go's `<op> <path>: <text>` form.
func unwrapErrno(err error) error {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno
	}
	return err
}

// errnoName is the errno of err by its C name (EACCES, ENOENT), as Node names an error's code.
func errnoName(err error) string {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		if name, ok := errnoNames[errno]; ok {
			return name
		}
		return fmt.Sprintf("E%d", int(errno))
	}
	if errors.Is(err, fs.ErrNotExist) {
		return "ENOENT"
	}
	if errors.Is(err, fs.ErrPermission) {
		return "EACCES"
	}
	return "EIO"
}

var errnoNames = map[syscall.Errno]string{
	syscall.EPERM: "EPERM", syscall.ENOENT: "ENOENT", syscall.ESRCH: "ESRCH", syscall.EINTR: "EINTR",
	syscall.EIO: "EIO", syscall.ENXIO: "ENXIO", syscall.E2BIG: "E2BIG", syscall.ENOEXEC: "ENOEXEC",
	syscall.EBADF: "EBADF", syscall.ECHILD: "ECHILD", syscall.EAGAIN: "EAGAIN", syscall.ENOMEM: "ENOMEM",
	syscall.EACCES: "EACCES", syscall.EFAULT: "EFAULT", syscall.EBUSY: "EBUSY", syscall.EEXIST: "EEXIST",
	syscall.EXDEV: "EXDEV", syscall.ENODEV: "ENODEV", syscall.ENOTDIR: "ENOTDIR", syscall.EISDIR: "EISDIR",
	syscall.EINVAL: "EINVAL", syscall.ENFILE: "ENFILE", syscall.EMFILE: "EMFILE", syscall.ETXTBSY: "ETXTBSY",
	syscall.EFBIG: "EFBIG", syscall.ENOSPC: "ENOSPC", syscall.ESPIPE: "ESPIPE", syscall.EROFS: "EROFS",
	syscall.EMLINK: "EMLINK", syscall.EPIPE: "EPIPE", syscall.ENAMETOOLONG: "ENAMETOOLONG",
	syscall.ENOTEMPTY: "ENOTEMPTY", syscall.ELOOP: "ELOOP", syscall.EOVERFLOW: "EOVERFLOW",
	syscall.EDQUOT: "EDQUOT", syscall.ENOTSUP: "ENOTSUP",
}

// The signals of Linux on amd64 and arm64 (the same numbers on both), by Node's names.
var signalNumbers = map[string]syscall.Signal{
	"SIGHUP": 1, "SIGINT": 2, "SIGQUIT": 3, "SIGILL": 4, "SIGTRAP": 5, "SIGABRT": 6, "SIGBUS": 7,
	"SIGFPE": 8, "SIGKILL": 9, "SIGUSR1": 10, "SIGSEGV": 11, "SIGUSR2": 12, "SIGPIPE": 13, "SIGALRM": 14,
	"SIGTERM": 15, "SIGSTKFLT": 16, "SIGCHLD": 17, "SIGCONT": 18, "SIGSTOP": 19, "SIGTSTP": 20,
	"SIGTTIN": 21, "SIGTTOU": 22, "SIGURG": 23, "SIGXCPU": 24, "SIGXFSZ": 25, "SIGVTALRM": 26,
	"SIGPROF": 27, "SIGWINCH": 28, "SIGIO": 29, "SIGPWR": 30, "SIGSYS": 31,
}

func signalName(sig syscall.Signal) string {
	for name, n := range signalNumbers {
		if n == sig {
			return name
		}
	}
	return fmt.Sprintf("SIG%d", int(sig))
}
