/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

// Package nodefacts is `/manager node-read`: the read of one node that `jr2 up` makes at each converge of an Instance
// with a Sandbox (ADR-0085). It answers four facts, as one result line in the pod's termination message:
//
//   - KVM: whether the node has the KVM device. The pod sees the node's /dev, read-only, and stats `kvm` there: a
//     character device with the numbers of KVM (10:232) is KVM. The pod cannot open it (it has no privilege), so the
//     Kata install and the start of a pod on jr2's RuntimeClass prove that KVM works.
//   - vsock: each vsock listener in the node's network namespace (the pod is on the node's network). A process in a
//     Kata guest can connect to each one. The list comes from the kernel's sock_diag interface (what `ss -l -A vsock`
//     reads), which needs no capability. The kernel gives only the sockets of the caller's network namespace, and a
//     guest can reach a listener in any network namespace of the node's kernel, so the list is never all of them:
//     `jr2 up` says that the listeners of the other network namespaces are unknown. When the kernel has vsock and
//     no vsock_diag, the request makes the kernel load the module vsock_diag, as `ss` does; it stays loaded.
//   - /dev/shm: the size of the node's /dev/shm. jr2's Kata keeps the memory of each VM in a file there, so a node
//     whose /dev/shm is smaller than a Sandbox's VM cannot start it.
//   - the PID namespace: whether the node's is the first one of its kernel (the pod is in the node's PID namespace, by
//     `hostPID`). A node that is a container on another machine's kernel, such as a kind node, is not the first, and its
//     list of vsock listeners says nothing of the listeners of that machine.
//
// A fact that the read cannot get is `unknown` or absent, with the cause, never `no` or none: `jr2 up` stops on an
// unknown KVM, and an unknown vsock list or PID namespace proves no Level.
package nodefacts

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
)

// Prefix starts the result line. `jr2 up` matches it
// (packages/cli/src/converge/node-read.ts), and packages/cli/testdata/trial-lines.cases.json holds the two sides equal.
const Prefix = "jr2.node-read "

// The numbers of the KVM device (the misc device KVM_MINOR, in linux/miscdevice.h).
const (
	kvmMajor = 10
	kvmMinor = 232
)

// firstPIDNamespace is the link of /proc/self/ns/pid in the first PID namespace of a kernel: the inode is fixed
// (PROC_PID_INIT_INO, 0xEFFFFFFC, in linux/proc_ns.h).
const firstPIDNamespace = "pid:[4026531836]"

// Listener is one vsock listener: its address (CID, VMADDR_CID_ANY for any) and port, and its socket type.
type Listener struct {
	CID  uint32 `json:"cid"`
	Port uint32 `json:"port"`
	Type string `json:"type"`
}

// Result is the read of one node.
type Result struct {
	// KVM is "yes", "no" or "unknown".
	KVM    string `json:"kvm"`
	KVMWhy string `json:"kvmWhy,omitempty"`
	// Vsock is each listener, empty for none, and absent when the read failed (VsockWhy says why).
	Vsock    []Listener `json:"vsock,omitempty"`
	VsockOK  bool       `json:"vsockOk"`
	VsockWhy string     `json:"vsockWhy,omitempty"`
	// ShmBytes is the size of the node's /dev/shm, absent when the read failed (ShmWhy says why).
	ShmBytes uint64 `json:"shmBytes,omitempty"`
	ShmWhy   string `json:"shmWhy,omitempty"`
	// FirstPIDNamespace is whether the node's PID namespace is the first one of its kernel, absent when the read failed
	// (PIDNamespaceWhy says why).
	FirstPIDNamespace *bool  `json:"firstPidNamespace,omitempty"`
	PIDNamespaceWhy   string `json:"pidNamespaceWhy,omitempty"`
}

// classifyPIDNamespace judges what a read of the link /proc/self/ns/pid gave. A link of another form is not read.
func classifyPIDNamespace(link string, err error) (*bool, string) {
	if err != nil {
		return nil, fmt.Sprintf("cannot read /proc/self/ns/pid: %v", err)
	}
	if !strings.HasPrefix(link, "pid:[") {
		return nil, fmt.Sprintf("/proc/self/ns/pid is %q, not the link of a PID namespace", link)
	}
	first := link == firstPIDNamespace
	return &first, ""
}

// classifyKVM judges what a stat of the node's `/dev/kvm` gave.
func classifyKVM(isChar bool, major, minor uint32, err error) (string, string) {
	if err != nil {
		if os.IsNotExist(err) {
			return "no", "the node has no /dev/kvm"
		}
		return "unknown", fmt.Sprintf("cannot stat /dev/kvm: %v", err)
	}
	if !isChar {
		return "no", "/dev/kvm on the node is not a character device"
	}
	if major != kvmMajor || minor != kvmMinor {
		return "no", fmt.Sprintf("/dev/kvm on the node is the device %d:%d, not KVM (%d:%d)", major, minor, kvmMajor, kvmMinor)
	}
	return "yes", ""
}

// Line is the result line of a read.
func Line(r Result) string {
	b, _ := json.Marshal(r)
	return Prefix + string(b)
}

// Main runs `/manager node-read [--dev <dir>] [--result <file>]`.
func Main(args []string) int {
	fs := flag.NewFlagSet("node-read", flag.ContinueOnError)
	dev := fs.String("dev", "/host/dev", "the node's /dev, mounted read-only")
	result := fs.String("result", "/dev/termination-log", "the file of the result line")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	r := Result{}
	r.KVM, r.KVMWhy = statKVM(*dev + "/kvm")
	listeners, err := vsockListeners()
	if err != nil {
		r.VsockWhy = err.Error()
	} else {
		r.Vsock, r.VsockOK = listeners, true
	}
	if size, err := shmSize(*dev + "/shm"); err != nil {
		r.ShmWhy = err.Error()
	} else {
		r.ShmBytes = size
	}
	r.FirstPIDNamespace, r.PIDNamespaceWhy = classifyPIDNamespace(os.Readlink("/proc/self/ns/pid"))
	return write(Line(r), *result, os.Stdout)
}

func write(line, result string, out io.Writer) int {
	_, _ = fmt.Fprintln(out, line)
	if err := os.WriteFile(result, []byte(line+"\n"), 0o644); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "node-read: cannot write %s: %v\n", result, err)
		return 1
	}
	return 0
}
