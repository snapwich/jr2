/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"encoding/json"
	"maps"
	"os"
	"strings"
	"testing"
)

// The result lines that jr2 reads: packages/cli/testdata/trial-lines.cases.json holds each case of each program, and a
// test of packages/cli reads the same file with the real parser. Here the real printer prints each case of the programs
// of this package. The programs of the Fence are in packages/custodian/cmd/jr2-probe.
func TestTheTrialLines(t *testing.T) {
	const nodeBoot, guestBoot = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
	node, own := Kernel{Kernel: "6.12.0", BootID: nodeBoot}, Kernel{Kernel: "6.18.5", BootID: guestBoot}
	yes, no := true, false
	dial := func(outcome, why, modules, modulesWhy string, edit func(*VsockDialResult)) string {
		r := VsockDialResult{Kernel: "6.18.5", Seccomp: "0", AllCaps: &yes, VirtioVsock: &no, Modules: modules, ModulesWhy: modulesWhy,
			Outcome: outcome, Why: why, Dials: []VsockDial{{CID: 2, Outcome: outcome, Why: why}}}
		if edit != nil {
			edit(&r)
		}
		return VsockDialLine(r)
	}
	device := func(r *VsockDialResult) { r.VirtioVsock = &yes }
	function := func(line func(FunctionResult) string, program, brokenWhy, unreadWhy string) map[string]string {
		return map[string]string{
			program + ": works":  line(FunctionResult{Result: Works}),
			program + ": broken": line(broken("%s", brokenWhy)),
			program + ": unread": line(unread("%s", unreadWhy)),
		}
	}
	printed := map[string]string{
		"kernel-read: the node's kernel":                         KernelLine(node),
		"kernel-read: a fact that was not read":                  KernelLine(Kernel{Kernel: "6.12.0", Why: "open boot_id: permission denied"}),
		"guest-read: the boot_id alone is the node's":            GuestLine(Guest{Kernel: Kernel{Kernel: "6.18.5", BootID: nodeBoot}, Seccomp: "0", BlockedCall: CallBlocked}),
		"guest-read: a kernel of its own, and the profile holds": GuestLine(Guest{Kernel: own, Seccomp: "2", BlockedCall: CallBlocked}),
		"guest-read: the node's kernel, and the profile does not hold": GuestLine(
			Guest{Kernel: node, Seccomp: "0", BlockedCall: CallAllowed}),
		"guest-read: no fact was read": GuestLine(Guest{Kernel: Kernel{Why: "no osrelease"}, SeccompWhy: "no status",
			BlockedCall: CallUnread, BlockedCallWhy: "the control failed"}),
		"guest-read: the call was not judged": GuestLine(Guest{Kernel: own, Seccomp: "2", BlockedCall: CallUnread,
			BlockedCallWhy: "the control failed"}),

		"vsock-listen: serves":                  VsockListenLine(VsockListenResult{Kernel: "6.12.0", Port: 41234, Control: 38001}),
		"vsock-listen: the kernel has no vsock": VsockListenLine(VsockListenResult{Kernel: "6.12.0", NoVsock: true, Why: "no AF_VSOCK"}),
		"vsock-listen: an error":                VsockListenLine(VsockListenResult{Kernel: "6.12.0", Error: "the bind failed"}),

		"vsock-dial: refused": dial(DialRefused, "connection reset by peer", ModulesNone, "EPERM", nil),
		"vsock-dial: connected": dial(DialConnected, "reached the listener", ModulesTaken, "EBADF", func(r *VsockDialResult) {
			device(r)
			r.Matched, r.Dials[0].Matched = true, true
		}),
		"vsock-dial: an error":     dial(DialError, "no answer in 5s", ModulesUnread, "EIO", device),
		"vsock-dial: no transport": dial(DialNoTransport, "ENODEV", ModulesNone, "EPERM", nil),
		"vsock-dial: no vsock, and a kernel that has no call for a module": dial(DialNoVsock, "EAFNOSUPPORT", ModulesAbsent, "ENOSYS",
			func(r *VsockDialResult) { r.AllCaps = &no }),
		"vsock-dial: no vsock, and a kernel that refuses a module":       dial(DialNoVsock, "EAFNOSUPPORT", ModulesNone, "EPERM", nil),
		"vsock-dial: no vsock, and a kernel that takes a module":         dial(DialNoVsock, "EAFNOSUPPORT", ModulesTaken, "EBADF", nil),
		"vsock-dial: no vsock, and the answer for a module says nothing": dial(DialNoVsock, "EAFNOSUPPORT", ModulesUnread, "EIO", nil),
		"vsock-dial: the rights and the device were not read": dial(DialNoVsock, "EAFNOSUPPORT", ModulesAbsent, "ENOSYS",
			func(r *VsockDialResult) {
				r.AllCaps, r.AllCapsWhy, r.VirtioVsock, r.VirtioVsockWhy = nil, "no status", nil, "no sysfs"
			}),

		"vsock-control: the listener accepted nothing": VsockControlLine(VsockControlResult{Port: 41234, Listening: true}),
		"vsock-control: the listener accepted a guest": VsockControlLine(
			VsockControlResult{Port: 41234, Listening: true, Accepted: 1, Peers: []uint32{77}}),
		"vsock-control: the listener does not listen": VsockControlLine(VsockControlResult{Port: 41234}),
		"vsock-control: an error":                     VsockControlLine(VsockControlResult{Error: "connection refused"}),

		"node-read: each fact, and no listener": Line(Result{KVM: "yes", VsockOK: true, ShmBytes: 1 << 30, FirstPIDNamespace: &yes}),
		"node-read: no KVM, and a listener": Line(Result{KVM: "no", KVMWhy: "the node has no /dev/kvm",
			Vsock: []Listener{{CID: 1<<32 - 1, Port: 1024, Type: "stream"}}, VsockOK: true, ShmBytes: 1 << 30, FirstPIDNamespace: &no}),
		"node-read: no fact was read": Line(Result{KVM: "unknown", KVMWhy: "cannot stat", VsockWhy: "no sock_diag", ShmWhy: "no shm",
			PIDNamespaceWhy: "no link"}),
		"work-trial: the group alone":               WorkLine(FunctionResult{Result: WorksForGroup, Why: "the volume takes no default ACL"}),
		"node-read: the PID namespace was not read": Line(Result{KVM: "yes", VsockOK: true, ShmBytes: 1 << 30, PIDNamespaceWhy: "no link"}),
	}
	for _, of := range []map[string]string{
		function(WorkLine, "work-trial", "the volume is not of the pod's fsGroup", "the step `acl` left no result"),
		function(DockerLine, "docker-read", "the overlay was not mounted", "the container is not privileged"),
	} {
		maps.Copy(printed, of)
	}

	raw, err := os.ReadFile("../../../cli/testdata/trial-lines.cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Cases []struct{ Program, Name, Line string }
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	for _, c := range file.Cases {
		if strings.HasPrefix(c.Program, "fence-") || c.Program == "function-trial" {
			continue
		}
		name := c.Program + ": " + c.Name
		got, ok := printed[name]
		if !ok {
			t.Errorf("%s: this test does not print the case", name)
		} else if got != c.Line {
			t.Errorf("%s: the program prints\n%s\nand the file has\n%s", name, got, c.Line)
		}
		delete(printed, name)
	}
	for name := range printed {
		t.Errorf("%s: the file has no such case", name)
	}
}
