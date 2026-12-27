/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package nodefacts

import (
	"encoding/binary"
	"strings"
	"syscall"
	"testing"
)

func TestClassifyKVM(t *testing.T) {
	cases := []struct {
		name         string
		isChar       bool
		major, minor uint32
		err          error
		want         string
	}{
		{"kvm", true, 10, 232, nil, "yes"},
		{"absent", false, 0, 0, syscall.ENOENT, "no"},
		{"masked with /dev/null", true, 1, 3, nil, "no"},
		{"a file", false, 0, 0, nil, "no"},
		{"unreadable", false, 0, 0, syscall.EACCES, "unknown"},
	}
	for _, c := range cases {
		got, why := classifyKVM(c.isChar, c.major, c.minor, c.err)
		if got != c.want {
			t.Errorf("%s: %q (%s), want %q", c.name, got, why, c.want)
		}
		if got != "yes" && why == "" {
			t.Errorf("%s: no reason", c.name)
		}
	}
}

// Only a link of the first PID namespace says that the node is the top of its kernel. A link that cannot be read, or of
// another form, is absent with the cause: it never reads as the first one (ADR-0085).
func TestClassifyPIDNamespace(t *testing.T) {
	for _, c := range []struct {
		name, link string
		err        error
		want       string
	}{
		{"the first namespace", "pid:[4026531836]", nil, "yes"},
		{"a kind node", "pid:[4026532221]", nil, "no"},
		{"unreadable", "", syscall.EACCES, "unread"},
		{"no link", "", nil, "unread"},
		{"another namespace's link", "net:[4026531836]", nil, "unread"},
	} {
		first, why := classifyPIDNamespace(c.link, c.err)
		got := "unread"
		if first != nil {
			got = map[bool]string{true: "yes", false: "no"}[*first]
		}
		if got != c.want {
			t.Errorf("%s: %s (%s), want %s", c.name, got, why, c.want)
		}
		if (got == "unread") != (why != "") {
			t.Errorf("%s: %s with the reason %q", c.name, got, why)
		}
	}
	no, yes := false, true
	for r, want := range map[*bool]string{&no: `"firstPidNamespace":false`, &yes: `"firstPidNamespace":true`} {
		if line := Line(Result{FirstPIDNamespace: r}); !strings.Contains(line, want) {
			t.Errorf("the line %s has no %s", line, want)
		}
	}
}

// message builds one netlink message of the answer.
func message(typ uint16, data []byte) []byte {
	n := nlmsgHdrLen + len(data)
	b := make([]byte, (n+3)&^3)
	binary.NativeEndian.PutUint32(b[0:], uint32(n))
	binary.NativeEndian.PutUint16(b[4:], typ)
	copy(b[nlmsgHdrLen:], data)
	return b
}

func diag(typ, state uint8, cid, port uint32) []byte {
	d := make([]byte, diagMsgLen)
	d[0], d[1], d[2] = afVsock, typ, state
	binary.NativeEndian.PutUint32(d[4:], cid)
	binary.NativeEndian.PutUint32(d[8:], port)
	return d
}

func TestParseDump(t *testing.T) {
	buf := append(message(sockDiagByFamily, diag(1, stateListen, 0xffffffff, 3974318763)),
		message(sockDiagByFamily, diag(5, stateListen, 2, 1024))...)
	buf = append(buf, message(sockDiagByFamily, diag(1, 1, 3, 9))...) // an established socket: not a listener
	ls, done, err := parseDump(buf)
	if err != nil || done {
		t.Fatalf("done=%v err=%v", done, err)
	}
	if len(ls) != 2 || ls[0].Port != 3974318763 || ls[0].Type != "stream" || ls[1].Type != "seqpacket" {
		t.Fatalf("%+v", ls)
	}
	ls, done, err = parseDump(message(nlmsgDone, make([]byte, 4)))
	if err != nil || !done || len(ls) != 0 {
		t.Fatalf("done: %v %v %v", ls, done, err)
	}
}

func TestParseDumpError(t *testing.T) {
	e := make([]byte, 4)
	binary.NativeEndian.PutUint32(e, uint32(0xfffffffe)) // -ENOENT
	_, _, err := parseDump(message(nlmsgError, e))
	if err == nil || !strings.Contains(err.Error(), "vsock_diag") {
		t.Fatalf("%v", err)
	}
}

// NLMSG_DONE carries the dump's result: a negative errno is a dump that the kernel cut short, not a
// complete list.
func TestParseDumpDoneWithAnError(t *testing.T) {
	e := make([]byte, 4)
	binary.NativeEndian.PutUint32(e, uint32(0xfffffff4)) // -ENOMEM
	buf := append(message(sockDiagByFamily, diag(1, stateListen, 2, 1024)), message(nlmsgDone, e)...)
	if ls, done, err := parseDump(buf); err == nil || !strings.Contains(err.Error(), "errno 12") {
		t.Fatalf("done=%v %+v err=%v", done, ls, err)
	}
}

func TestDumpRequest(t *testing.T) {
	b := dumpRequest(7)
	if len(b) != 40 || binary.NativeEndian.Uint32(b) != 40 || b[16] != afVsock {
		t.Fatalf("% x", b)
	}
	if binary.NativeEndian.Uint32(b[20:]) != 1<<stateListen {
		t.Fatal("the request must ask for listening sockets only")
	}
}

func TestSortListeners(t *testing.T) {
	got := sortListeners([]Listener{{CID: 2, Port: 9}, {CID: 1, Port: 1}, {CID: 2, Port: 9}})
	if len(got) != 2 || got[0].Port != 1 {
		t.Fatalf("%+v", got)
	}
	// Two listeners on one port and CID with other types stay apart, and the same one twice is one.
	got = sortListeners([]Listener{{CID: 2, Port: 9, Type: "stream"}, {CID: 2, Port: 9, Type: "seqpacket"},
		{CID: 2, Port: 9, Type: "stream"}})
	if len(got) != 2 || got[0].Type != "seqpacket" || got[1].Type != "stream" {
		t.Fatalf("%+v", got)
	}
}

func TestLine(t *testing.T) {
	l := Line(Result{KVM: "yes", VsockOK: true})
	if !strings.HasPrefix(l, Prefix+`{"kvm":"yes"`) {
		t.Fatal(l)
	}
}
