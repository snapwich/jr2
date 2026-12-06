// Package guestprobe is how the exec probe of a `sandbox` container, and of a Command pod's
// `command` container, asks the guest agent whether it holds its connections to its Custodian
// (ADR-0063). Only the guest agent can answer.
//
// The guest agent binds an abstract unix socket, Name, before it starts any program, and answers
// each connection with one line, `ready` or `waiting: <why>`, and closes it. The probe connects,
// and believes the line only when the kernel says that the socket's owner (SO_PEERCRED) is pid 1
// of the probe's own pid namespace, with the probe's own uid:
//
//   - The guest agent is the command of its container, and the pod does not share its process
//     namespace, so it is pid 1 there; no other process of the container is pid 1. Workspace code
//     runs as the same uid as the guest agent, so the uid alone tells nothing: the pid does.
//
//   - A process of another pid namespace (the User Container, which shares the pod's network and so
//     its abstract sockets) is not pid 1 in the probe's namespace: the kernel gives its pid as 0
//     there.
//
//   - An abstract socket has no file, so no mount, no folder mode and no link can put another
//     socket in its place. While the guest agent lives it holds the name; when it ends, every
//     process of its pid namespace ends with it, and the container restarts.
//
//   - The guest agent makes itself not dumpable (PR_SET_DUMPABLE 0) before it binds the socket, so
//     a process of the same uid cannot ptrace it, read its memory, or take its listening socket
//     with pidfd_getfd, also on a guest kernel with no Yama or with ptrace_scope 0.
//
// So Workspace code can make the probe fail (it can end the guest agent, which ends its own
// Sandbox's work), but it cannot make the probe pass. This holds only while Workspace code is not
// root with CAP_SYS_PTRACE in the guest. With Docker access (ADR-0085), the privileged dockerd
// makes Workspace code root in the VM: there it can take the socket or write the guest agent's
// memory, and so make the probe pass. ADR-0085 accepts this: the boundary is the VM, and the probe
// is then a report of health, not a control.
package guestprobe

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"syscall"
	"time"
)

// Name is the abstract socket of the guest agent's answer: "@" is the abstract namespace, which is
// the network namespace's (the pod's).
const Name = "@jr2/guest-agent"

// EnvName is the env name of another socket name for the guest agent: a seam for a test, which runs
// many guest agents in one network namespace, where one name serves one of them. A pod does not
// set it. The probe does not read it: it asks Name always, so a Sandbox Image that sets it gets a
// Sandbox that is never Ready, and nothing more.
const EnvName = "JR2_GUEST_PROBE"

// NameFrom gives the socket name that the guest agent binds: Name, or the value of EnvName, which
// must be an abstract name ("@" and one byte or more), so that no file can stand for the socket.
func NameFrom(getenv func(string) string) (string, error) {
	name := getenv(EnvName)
	if name == "" {
		return Name, nil
	}
	if len(name) < 2 || name[0] != '@' {
		return "", fmt.Errorf("%s must be an abstract socket name, `@` and a name: got %q", EnvName, name)
	}
	return name, nil
}

// Ready is the answer of a guest agent that holds each connection that it dials.
const Ready = "ready"

// maxAnswer bounds the line that the probe reads.
const maxAnswer = 512

// Peer is the owner that the probe accepts: the guest agent.
type Peer struct {
	PID int32
	UID uint32
}

// GuestAgent is the Peer of the guest agent, as a probe in its container sees it: pid 1, with
// uid the probe's own.
func GuestAgent(uid int) Peer { return Peer{PID: 1, UID: uint32(uid)} }

// Ask connects to the socket name, checks that its owner is want, and reads the answer. It gives
// nil only when the answer is Ready. timeout bounds the whole ask.
func Ask(name string, want Peer, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	var d net.Dialer
	c, err := d.DialContext(ctx, "unix", name)
	if err != nil {
		return fmt.Errorf("the guest agent does not answer on %s: %w", name, err)
	}
	conn := c.(*net.UnixConn)
	defer func() { _ = conn.Close() }()
	deadline, _ := ctx.Deadline()
	_ = conn.SetDeadline(deadline)
	got, err := PeerOf(conn)
	if err != nil {
		return err
	}
	if err := Check(got, want); err != nil {
		return err
	}
	line, err := bufio.NewReaderSize(io.LimitReader(conn, maxAnswer), maxAnswer).ReadString('\n')
	if err != nil {
		return fmt.Errorf("the guest agent gave no answer: %w", err)
	}
	line = strings.TrimSuffix(line, "\n")
	if line != Ready {
		return fmt.Errorf("the guest agent is not ready: %q", line)
	}
	return nil
}

// PeerOf is the owner of the socket at the other end of conn, as the kernel gives it.
func PeerOf(conn *net.UnixConn) (Peer, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return Peer{}, err
	}
	var cred *syscall.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil {
		return Peer{}, err
	}
	if credErr != nil {
		return Peer{}, fmt.Errorf("SO_PEERCRED: %w", credErr)
	}
	return Peer{PID: cred.Pid, UID: cred.Uid}, nil
}

// ErrNotTheGuestAgent is the refusal of an answer whose owner is not the guest agent.
var ErrNotTheGuestAgent = errors.New("the socket is not the guest agent's")

// Check says whether got is want.
func Check(got, want Peer) error {
	if got.PID != want.PID {
		return fmt.Errorf("%w: its owner is pid %d, not pid %d", ErrNotTheGuestAgent, got.PID, want.PID)
	}
	if got.UID != want.UID {
		return fmt.Errorf("%w: its owner is uid %d, not uid %d", ErrNotTheGuestAgent, got.UID, want.UID)
	}
	return nil
}

// maxOpen bounds the answers in flight. A connection past the bound is closed at once, so a flood
// from Workspace code costs the guest agent no goroutine; the probe then fails, which is the pod's
// own loss.
const maxOpen = 8

// answerTimeout bounds the write of one answer.
const answerTimeout = time.Second

// Listen binds name. The guest agent calls it before it starts any program: a name that is taken
// (EADDRINUSE) means that another process of the pod's network holds it, and the guest agent must
// not start, since its probe could then never pass.
func Listen(name string) (*net.UnixListener, error) {
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: name, Net: "unix"})
	if err != nil {
		return nil, fmt.Errorf("bind the guest agent's socket %s: %w", name, err)
	}
	return ln, nil
}

// Serve answers each connection on ln with state(), one line, until ln closes or ctx ends. It reads
// nothing from the peer.
func Serve(ctx context.Context, ln *net.UnixListener, state func() string) {
	stop := context.AfterFunc(ctx, func() { _ = ln.Close() })
	defer stop()
	slots := make(chan struct{}, maxOpen)
	for {
		conn, err := ln.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return
			}
			// A transient error (EMFILE): wait a little, and accept again.
			time.Sleep(50 * time.Millisecond)
			continue
		}
		select {
		case slots <- struct{}{}:
		default:
			_ = conn.Close()
			continue
		}
		go func() {
			defer func() { <-slots }()
			defer func() { _ = conn.Close() }()
			_ = conn.SetWriteDeadline(time.Now().Add(answerTimeout))
			_, _ = io.WriteString(conn, oneLine(state())+"\n")
		}()
	}
}

// oneLine keeps an answer on one line of at most maxAnswer-1 bytes.
func oneLine(s string) string {
	s = strings.ReplaceAll(s, "\n", " ")
	if len(s) > maxAnswer-1 {
		s = s[:maxAnswer-1]
	}
	return s
}
