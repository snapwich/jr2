/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// VsockListenPrefix starts the output line of `/manager vsock-listen`. `jr2 up` and `jr2 cluster init`
// match it (`packages/cli/src/converge/vsock-trial.ts`), and `packages/cli/testdata/trial-lines.cases.json` holds the two sides equal.
const VsockListenPrefix = "jr2.vsock-listen "

// VsockDialPrefix starts the output line of `/manager vsock-dial`. `jr2 up` and `jr2 cluster init`
// match it (`packages/cli/src/converge/vsock-trial.ts`), and `packages/cli/testdata/trial-lines.cases.json` holds the two sides equal.
const VsockDialPrefix = "jr2.vsock-dial "

// VsockControlPrefix starts the output line of `/manager vsock-control`. `jr2 up` and `jr2 cluster init`
// match it (`packages/cli/src/converge/vsock-trial.ts`), and `packages/cli/testdata/trial-lines.cases.json` holds the two sides equal.
const VsockControlPrefix = "jr2.vsock-control "

// The outcomes of `/manager vsock-dial`. A refusal is not the proof of isolation by itself: a host
// that isolates its guests and a port with no listener give the same errno (ECONNRESET, seen on
// Linux 6.6 with QEMU). The trial counts a refusal only with the control of the listener after the
// dial (ADR-0085).
const (
	// DialRefused: the guest's connect got an answer that refused it.
	DialRefused = "refused"
	// DialNoVsock: socket(AF_VSOCK) gave EAFNOSUPPORT, so nothing dialed. The kernel tried to load the family for
	// that call. It is the proof for a process that cannot load a module; for one that can, only with ModulesNone.
	DialNoVsock = "no-vsock"
	// DialNoTransport: the kernel has AF_VSOCK and no transport to that CID (ENODEV at the connect), so
	// nothing dialed. It is no refusal either: a transport can be a module that is not loaded.
	// VsockDialResult.VirtioVsock says whether the guest has a device for one.
	DialNoTransport = "no-transport"
	// DialConnected: the guest reached the host's listener.
	DialConnected = "connected"
	// DialError: any other failure, a connect that got no answer in its bound among them. It is no
	// result: a loaded host also gives no answer.
	DialError = "error"
)

// What the dialer's kernel answered to a request for a kernel module: finit_module with the file descriptor -1,
// which can load nothing.
const (
	// ModulesAbsent: the kernel has no such call, so no process there can load a module, whatever its rights are.
	ModulesAbsent = "absent"
	// ModulesNone: the kernel has the call, and refuses it to a process that has CAP_SYS_MODULE.
	ModulesNone = "none"
	// ModulesTaken: the kernel went on to read the file, so a process with each right can load a module.
	ModulesTaken = "taken"
	// ModulesUnread: each other answer. It says nothing.
	ModulesUnread = "unread"
)

// controlReadTimeout bounds the wait of the listener for the token of one control connection, and
// the wait of the control for the answer: both ends are on the node's loopback, so an answer takes
// far less, and a stranger on the node's loopback that sends nothing cannot hold the listener.
const controlReadTimeout = 2 * time.Second

// maxControlLine bounds the line that the listener reads from a control connection: the token is
// 32 hex characters.
const maxControlLine = 256

// maxPeers bounds the guest addresses that the listener keeps: one is enough to judge the trial.
const maxPeers = 16

// VsockListenResult is what `/manager vsock-listen` reports: the release of the kernel that it runs on (the CLI
// counts an answer only from the node's own kernel: the cluster's default runtime makes this pod), the bound ephemeral
// vsock port and the TCP port of its control on the node's loopback, or that the node's kernel has no AF_VSOCK
// (noVsock), or an error. The final line also says whether a control came (controlled), and how many
// vsock connections the listener accepted, with their CIDs.
type VsockListenResult struct {
	Kernel     string   `json:"kernel,omitempty"`
	Port       uint32   `json:"port,omitempty"`
	Control    int      `json:"control,omitempty"`
	NoVsock    bool     `json:"noVsock,omitempty"`
	Controlled bool     `json:"controlled,omitempty"`
	Accepted   int      `json:"accepted,omitempty"`
	Peers      []uint32 `json:"peers,omitempty"`
	Why        string   `json:"why,omitempty"`
	Error      string   `json:"error,omitempty"`
}

// VsockDial is the dial of one CID.
type VsockDial struct {
	CID     uint32 `json:"cid"`
	Outcome string `json:"outcome"`
	// Matched is true when the peer gave the token of the Trial's listener.
	Matched bool   `json:"matched,omitempty"`
	Why     string `json:"why,omitempty"`
}

// VsockDialResult is what `/manager vsock-dial` reports from the RuntimeClass of a Sandbox (ADR-0085): its
// kernel release, its seccomp mode (must be "0" so a refusal comes from VMM/host isolation and not
// guest seccomp), whether it has each right of a privileged container, whether its kernel has a
// virtio-vsock device, and the outcome of the dial of each CID on the listener's port. Outcome is the
// worst one of Dials for the proof, with its Why and Matched (worstDial).
type VsockDialResult struct {
	Kernel  string `json:"kernel"`
	Seccomp string `json:"seccomp"`
	// AllCaps: the process has each capability that its kernel knows. Without a value it was not read,
	// and AllCapsWhy says why.
	AllCaps    *bool  `json:"allCaps,omitempty"`
	AllCapsWhy string `json:"allCapsWhy,omitempty"`
	// VirtioVsock: a device of virtio-vsock is on the kernel's virtio bus. Without a value it was not
	// read, and VirtioVsockWhy says why.
	VirtioVsock    *bool  `json:"virtioVsock,omitempty"`
	VirtioVsockWhy string `json:"virtioVsockWhy,omitempty"`
	// Modules: whether the kernel takes a module (ModulesAbsent, ModulesNone, ModulesTaken, ModulesUnread),
	// and ModulesWhy the answer that says so.
	Modules    string      `json:"modules,omitempty"`
	ModulesWhy string      `json:"modulesWhy,omitempty"`
	Outcome    string      `json:"outcome"`
	Matched    bool        `json:"matched,omitempty"`
	Why        string      `json:"why,omitempty"`
	Dials      []VsockDial `json:"dials,omitempty"`
}

// VsockControlResult is what the listener answers to the control from the node's network after the
// guest's dial: its vsock port, whether its vsock socket still listens, and the vsock connections
// that it accepted since it started, with their CIDs. `/manager vsock-control` reports it, or the
// error of the control.
type VsockControlResult struct {
	Port      uint32   `json:"port,omitempty"`
	Listening bool     `json:"listening"`
	Accepted  int      `json:"accepted"`
	Peers     []uint32 `json:"peers,omitempty"`
	Error     string   `json:"error,omitempty"`
}

// VsockListenLine formats a VsockListenResult line.
func VsockListenLine(r VsockListenResult) string {
	b, _ := json.Marshal(r)
	return VsockListenPrefix + string(b)
}

// VsockDialLine formats a VsockDialResult line.
func VsockDialLine(r VsockDialResult) string {
	b, _ := json.Marshal(r)
	return VsockDialPrefix + string(b)
}

// VsockControlLine formats a VsockControlResult line.
func VsockControlLine(r VsockControlResult) string {
	b, _ := json.Marshal(r)
	return VsockControlPrefix + string(b)
}

// VsockListenMain runs `/manager vsock-listen [--token <hex>] [--timeout <dur>] [--result <file>]`.
// It serves until the control with the token comes, or until the timeout.
func VsockListenMain(args []string) int {
	fs := flag.NewFlagSet("vsock-listen", flag.ContinueOnError)
	token := fs.String("token", "", "per-trial token written to each accepted connection and asked of the control")
	timeout := fs.Duration("timeout", 540*time.Second, "maximum time to serve before exiting")
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	kernel := kernelRelease()
	res := runVsockListen(ctx, *token, *timeout, func(r VsockListenResult) {
		r.Kernel = kernel
		_, _ = fmt.Fprintln(os.Stdout, VsockListenLine(r))
	})
	res.Kernel = kernel
	if res.Error != "" {
		_ = write(VsockListenLine(res), *result, os.Stdout)
		return 1
	}
	if res.NoVsock {
		return write(VsockListenLine(res), *result, os.Stdout)
	}
	// Normal exit after serving (control, timeout or signal): write the final line to the result file only
	// (stdout already has the line of the ports).
	if err := os.WriteFile(*result, []byte(VsockListenLine(res)+"\n"), 0o644); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "vsock-listen: cannot write %s: %v\n", *result, err)
		return 1
	}
	return 0
}

// dialOrder is the outcomes from the worst for the proof to the best: a connection breaks the isolation,
// a failure proves nothing, and nothing that did not dial hides a refusal.
var dialOrder = []string{DialConnected, DialError, DialRefused, DialNoTransport, DialNoVsock}

// worstDial is the dial that decides the result of all.
func worstDial(dials []VsockDial) VsockDial {
	for _, outcome := range dialOrder {
		for _, d := range dials {
			if d.Outcome == outcome {
				return d
			}
		}
	}
	return VsockDial{Outcome: DialError, Why: "nothing dialed"}
}

// readCIDs reads the list of --cid.
func readCIDs(list string) ([]uint32, error) {
	var out []uint32
	for one := range strings.SplitSeq(list, ",") {
		n, err := strconv.ParseUint(strings.TrimSpace(one), 10, 32)
		if err != nil {
			return nil, fmt.Errorf("--cid %q is not a list of CIDs", list)
		}
		out = append(out, uint32(n))
	}
	return out, nil
}

// allCaps tells whether the text of /proc/self/status has each capability up to the kernel's last one.
func allCaps(status, lastCap string) (bool, error) {
	last, err := strconv.ParseUint(strings.TrimSpace(lastCap), 10, 6)
	if err != nil {
		return false, fmt.Errorf("the kernel's last capability is not a number: %w", err)
	}
	caps, err := capEff(status)
	if err != nil {
		return false, err
	}
	all := ^uint64(0) >> (63 - last)
	return caps&all == all, nil
}

// capSysModule is the bit of CAP_SYS_MODULE (linux/capability.h).
const capSysModule = 16

// fullUIDMap is the map of users of the kernel's first user namespace (user_namespaces(7)).
const fullUIDMap = "0 0 4294967295"

// classifyModules sorts the answer of finit_module with the file descriptor -1. The kernel judges the right to
// load a module before it reads the file. So EPERM to a process that has the capability is a kernel that takes no
// module from anyone, and EBADF is one that wanted to read the file. The kernel asks for the capability in its first
// user namespace, and CapEff is of the namespace of the process, so EPERM counts only with the full map of users.
// status is the text of /proc/self/status, and uidMap the text of /proc/self/uid_map.
func classifyModules(answer error, status, uidMap string) (modules, why string) {
	said := fmt.Sprintf("finit_module(-1): %v", answer)
	switch {
	case errors.Is(answer, syscall.ENOSYS):
		return ModulesAbsent, said
	case errors.Is(answer, syscall.EBADF):
		return ModulesTaken, said
	case errors.Is(answer, syscall.EPERM):
		caps, err := capEff(status)
		if err != nil {
			return ModulesUnread, fmt.Sprintf("%s, and the capabilities are not known: %v", said, err)
		}
		if caps&(1<<capSysModule) == 0 {
			return ModulesUnread, said + ", and the process does not have CAP_SYS_MODULE"
		}
		if strings.Join(strings.Fields(uidMap), " ") != fullUIDMap {
			return ModulesUnread, said + ", and the process is not known to be in the kernel's first user namespace"
		}
		return ModulesNone, said + " with CAP_SYS_MODULE"
	default:
		return ModulesUnread, said
	}
}

// virtioVsockID is the device id of virtio-vsock (virtio 1.2, section 5).
const virtioVsockID = 19

// virtioVsock tells whether the virtio bus in sysfs has a device of virtio-vsock. A kernel with no
// virtio bus has none.
func virtioVsock(sysfs string) (bool, error) {
	if _, err := os.ReadDir(filepath.Join(sysfs, "bus")); err != nil {
		return false, err
	}
	devices := filepath.Join(sysfs, "bus", "virtio", "devices")
	list, err := os.ReadDir(devices)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	for _, d := range list {
		b, err := os.ReadFile(filepath.Join(devices, d.Name(), "device"))
		if err != nil {
			return false, err
		}
		id, err := strconv.ParseUint(strings.TrimSpace(string(b)), 0, 32)
		if err != nil {
			return false, fmt.Errorf("the id of the virtio device %s is not a number: %w", d.Name(), err)
		}
		if id == virtioVsockID {
			return true, nil
		}
	}
	return false, nil
}

// known gives a fact with no cause, or no fact with its cause.
func known(v bool, err error) (*bool, string) {
	if err != nil {
		return nil, err.Error()
	}
	return &v, ""
}

// VsockDialMain runs `/manager vsock-dial --port <port> [--cid 2,1] [--token <hex>] [--timeout <dur>] [--result <file>]`.
// It exits 0 whatever the trial observed so the caller judges the structured termination message.
func VsockDialMain(args []string) int {
	fs := flag.NewFlagSet("vsock-dial", flag.ContinueOnError)
	port := fs.Uint("port", 0, "the host vsock port to dial")
	cid := fs.String("cid", "2", "the vsock CIDs to dial: 2 is the host, and 1 is the kernel's own loopback, "+
		"which is the host's where the pod runs on the node's kernel")
	token := fs.String("token", "", "expected per-trial token from the host listener")
	timeout := fs.Duration("timeout", 5*time.Second, "dial timeout")
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	r := VsockDialResult{Kernel: kernelRelease()}
	status, err := os.ReadFile("/proc/self/status")
	if err == nil {
		r.Seccomp = seccompMode(string(status))
	}
	last, lastErr := os.ReadFile("/proc/sys/kernel/cap_last_cap")
	if err = errors.Join(err, lastErr); err != nil {
		r.AllCapsWhy = err.Error()
	} else {
		r.AllCaps, r.AllCapsWhy = known(allCaps(string(status), string(last)))
	}
	r.VirtioVsock, r.VirtioVsockWhy = known(virtioVsock("/sys"))
	// A map that cannot be read is empty, which is not the full one.
	uidMap, _ := os.ReadFile("/proc/self/uid_map")
	r.Modules, r.ModulesWhy = classifyModules(askForModule(), string(status), string(uidMap))
	cids, err := readCIDs(*cid)
	if *port == 0 || *port > math.MaxUint32 {
		err = errors.New("--port is required")
	}
	if err != nil {
		r.Outcome, r.Why = DialError, err.Error()
		return write(VsockDialLine(r), *result, os.Stdout)
	}
	for _, c := range cids {
		d := VsockDial{CID: c}
		d.Outcome, d.Matched, d.Why = runVsockDial(c, uint32(*port), *token, *timeout)
		r.Dials = append(r.Dials, d)
	}
	worst := worstDial(r.Dials)
	r.Outcome, r.Matched, r.Why = worst.Outcome, worst.Matched, worst.Why
	return write(VsockDialLine(r), *result, os.Stdout)
}

// VsockControlMain runs `/manager vsock-control --port <tcp port> --token <hex> [--result <file>]` on the
// node's network: it connects to the listener's control on the node's loopback, sends the token, and
// writes the listener's answer. It exits 0 whatever it observed so the caller judges the result line.
func VsockControlMain(args []string) int {
	fs := flag.NewFlagSet("vsock-control", flag.ContinueOnError)
	port := fs.Int("port", 0, "the TCP port of the listener's control on the node's loopback")
	token := fs.String("token", "", "the per-trial token of the listener")
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *port <= 0 || *port > 65535 {
		return write(VsockControlLine(VsockControlResult{Error: "--port is required"}), *result, os.Stdout)
	}
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(*port))
	return write(VsockControlLine(askControl(addr, *token)), *result, os.Stdout)
}

// askControl connects to the listener's control at addr, sends the token, and reads its answer.
func askControl(addr, token string) VsockControlResult {
	conn, err := net.DialTimeout("tcp", addr, controlReadTimeout)
	if err != nil {
		return VsockControlResult{Error: fmt.Sprintf("connect to the listener's control at %s failed: %v", addr, err)}
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(controlReadTimeout))
	if _, err := fmt.Fprintln(conn, token); err != nil {
		return VsockControlResult{Error: fmt.Sprintf("send to the listener's control failed: %v", err)}
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		return VsockControlResult{Error: fmt.Sprintf("the listener's control did not answer: %v", err)}
	}
	var r VsockControlResult
	if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &r); err != nil {
		return VsockControlResult{Error: fmt.Sprintf("the listener's control answered no result: %v", err)}
	}
	return r
}

// acceptLog counts the vsock connections that the listener accepted, with their CIDs.
type acceptLog struct {
	mu       sync.Mutex
	accepted int
	peers    []uint32
}

func (a *acceptLog) add(cid uint32) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.accepted++
	if len(a.peers) < maxPeers {
		a.peers = append(a.peers, cid)
	}
}

func (a *acceptLog) read() (int, []uint32) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.accepted, append([]uint32(nil), a.peers...)
}

// serveControl answers each control connection of l. A connection that sends the token gets the answer
// of report(), and then serveControl sends on done and returns: the trial has its control, and the
// listener ends. A connection that sends another line, or nothing in its bound, is closed with no
// answer. It returns when l is closed.
func serveControl(l net.Listener, token string, report func() VsockControlResult, done chan<- VsockControlResult) {
	for {
		conn, err := l.Accept()
		if err != nil {
			return
		}
		_ = conn.SetDeadline(time.Now().Add(controlReadTimeout))
		line, err := bufio.NewReader(io.LimitReader(conn, maxControlLine)).ReadString('\n')
		if err != nil || token == "" || strings.TrimSpace(line) != token {
			_ = conn.Close()
			continue
		}
		r := report()
		b, _ := json.Marshal(r)
		_, _ = conn.Write(append(b, '\n'))
		_ = conn.Close()
		done <- r
		return
	}
}

// socketOutcome sorts the errno of socket(AF_VSOCK). EAFNOSUPPORT alone says that the kernel has no such family.
func socketOutcome(err syscall.Errno) string {
	if err == syscall.EAFNOSUPPORT {
		return DialNoVsock
	}
	return DialError
}

// classifyDialErrno sorts the errno of a guest's connect. The socket exists by then, so the kernel has the
// family whatever the errno is, and ENODEV is a kernel with no transport to that CID. A refusal is an answer
// of the guest's vsock stack or of the host. ETIMEDOUT is no answer, and no answer proves nothing: a loaded host gives it
// too. EPIPE is no errno of connect. Each other errno is an error.
func classifyDialErrno(err syscall.Errno) (outcome string) {
	switch err {
	case syscall.ENODEV:
		return DialNoTransport
	case syscall.ECONNREFUSED, syscall.ECONNRESET, syscall.ENETUNREACH, syscall.EHOSTUNREACH:
		return DialRefused
	default:
		return DialError
	}
}

func isNoVsockErrno(err syscall.Errno) bool {
	return err == syscall.EAFNOSUPPORT || err == syscall.ENODEV || err == syscall.EPROTONOSUPPORT
}
