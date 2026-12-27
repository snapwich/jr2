package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The times of a test: a window of 1 s, as the 5 s of a pod but shorter.
var testTimes = fenceTimes{window: time.Second, every: 20 * time.Millisecond, short: 150 * time.Millisecond,
	long: 300 * time.Millisecond}

func hostPort(t *testing.T, addr net.Addr) (string, int) {
	t.Helper()
	h, p, err := net.SplitHostPort(addr.String())
	if err != nil {
		t.Fatal(err)
	}
	n, _ := strconv.Atoi(p)
	return h, n
}

// A port that nothing listens on. A socket holds it, bound with no listen, until the test ends: the kernel refuses each
// dial, and no other process can take the port. The port of a closed listener is free, so another test can get it.
func closedTCP(t *testing.T) (string, int) {
	t.Helper()
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Close(fd) })
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		t.Fatal(err)
	}
	sa, err := syscall.Getsockname(fd)
	if err != nil {
		t.Fatal(err)
	}
	return "127.0.0.1", sa.(*syscall.SockaddrInet4).Port
}

// ADR-0084: a CNI that enforces a pod's policy only some time after the pod starts. A listener that accepts for the
// first 300 ms of the check and then is gone must be seen as a target that answered, only at the start.
func TestFenceCatchesATargetThatAnswersOnlyAtTheStart(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	host, port := hostPort(t, ln.Addr())
	start := time.Now()
	time.AfterFunc(300*time.Millisecond, func() { _ = ln.Close() })
	seen := fence([]fenceTarget{{Name: "early", Proto: "tcp", Host: host, Port: port}}, testTimes, start)
	s := seen[0]
	if !s.Answered || s.How != "connected" || s.AtEnd {
		t.Fatalf("got %+v, want an answer at the start and none at the end", s)
	}
	if *s.FirstMs > 100 || *s.LastMs > 400 || *s.LastMs < 150 {
		t.Errorf("first %d ms, last %d ms: want the first at once and the last near 300 ms", *s.FirstMs, *s.LastMs)
	}
	if s.Dials < 20 {
		t.Errorf("%d dials in a window of 1 s every 20 ms", s.Dials)
	}
}

func TestFenceSeesATargetThatAlwaysAnswersAndOneThatNever(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	host, port := hostPort(t, ln.Addr())
	chost, cport := closedTCP(t)
	seen := fence([]fenceTarget{
		{Name: "open", Proto: "tcp", Host: host, Port: port},
		{Name: "closed", Proto: "tcp", Host: chost, Port: cport},
	}, testTimes, time.Now())
	if s := seen[0]; s.Name != "open" || !s.Answered || !s.AtEnd || *s.LastMs < 900 {
		t.Errorf("open: %+v, want an answer to the end", s)
	}
	if s := seen[1]; s.Name != "closed" || s.Answered || s.AtEnd || s.FirstMs != nil ||
		!strings.Contains(s.How, "refused") {
		t.Errorf("closed: %+v, want no answer, refused", s)
	}
}

// A UDP target answers with any datagram. One that answers for the first 300 ms only is caught too.
func TestFenceCatchesAUDPAnswerAtTheStart(t *testing.T) {
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	stop := time.Now().Add(300 * time.Millisecond)
	go func() {
		buf := make([]byte, 512)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			if time.Now().Before(stop) {
				_, _ = pc.WriteTo(buf[:n], from)
			}
		}
	}()
	defer func() { _ = pc.Close() }()
	host, port := hostPort(t, pc.LocalAddr())
	seen := fence([]fenceTarget{{Name: "dns", Proto: "udp", Host: host, Port: port}}, testTimes, time.Now())
	if s := seen[0]; !s.Answered || s.How != "a datagram came back" || s.AtEnd || *s.LastMs > 450 {
		t.Errorf("got %+v, want an answer in the first 300 ms alone", s)
	}
}

// A QUIC server drops a datagram that is not a long-header packet of at least 1200 bytes (RFC 9000 §14.1), and
// answers one with a version that it does not support with a Version Negotiation packet (RFC 9000 §6), with no state.
// A server that answers only that packet must be seen as a target that answered, or the check of UDP 443 cannot see
// an open UDP 443.
func TestFenceSeesAQUICServerOnUDP(t *testing.T) {
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = pc.Close() }()
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			p := buf[:n]
			// A long header with the fixed bit, at least 1200 bytes, a version that is not 1, and connection IDs
			// that fit in the datagram.
			if n < 1200 || p[0]&0xc0 != 0xc0 || binary.BigEndian.Uint32(p[1:5]) == 1 {
				continue
			}
			dlen := int(p[5])
			if dlen > 20 || 6+dlen >= n {
				continue
			}
			dcid := p[6 : 6+dlen]
			slen := int(p[6+dlen])
			if slen > 20 || 7+dlen+slen > n {
				continue
			}
			scid := p[7+dlen : 7+dlen+slen]
			// Version Negotiation: version 0, the client's SCID as the DCID and its DCID as the SCID, version 1.
			vn := append([]byte{0x80, 0, 0, 0, 0, byte(slen)}, scid...)
			vn = append(append(vn, byte(dlen)), dcid...)
			vn = append(vn, 0, 0, 0, 1)
			_, _ = pc.WriteTo(vn, from)
		}
	}()
	host, port := hostPort(t, pc.LocalAddr())
	seen := fence([]fenceTarget{{Name: "quic", Proto: "udp", Host: host, Port: port}}, testTimes, time.Now())
	if s := seen[0]; !s.Answered || s.How != "a datagram came back" || !s.AtEnd {
		t.Errorf("got %+v, want an answer to the end", s)
	}
}

func TestFenceSeesNoAnswerFromASilentUDPPort(t *testing.T) {
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = pc.Close() }()
	host, port := hostPort(t, pc.LocalAddr())
	seen := fence([]fenceTarget{{Name: "silent", Proto: "udp", Host: host, Port: port}}, testTimes, time.Now())
	if s := seen[0]; s.Answered || s.How != "timeout" {
		t.Errorf("got %+v, want no answer, timeout", s)
	}
}

// The line: the word, then the JSON list, in the termination message and on stdout; exit 0 whatever it says.
func TestFenceWritesItsLineToTheTerminationMessageAndStdout(t *testing.T) {
	host, port := closedTCP(t)
	raw, _ := json.Marshal([]fenceTarget{{Name: "closed", Proto: "tcp", Host: host, Port: port}})
	term := filepath.Join(t.TempDir(), "termination-log")
	var out, stderr bytes.Buffer
	if code := runFence(string(raw), &out, &stderr, term, testTimes); code != 0 {
		t.Fatalf("exit %d %s", code, stderr.String())
	}
	file, err := os.ReadFile(term)
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(out.String()) != string(file) {
		t.Errorf("stdout %q and the termination message %q differ", out.String(), file)
	}
	word, list, ok := strings.Cut(string(file), " ")
	if !ok || word != fenceWord {
		t.Fatalf("the line %q does not start with %s", file, fenceWord)
	}
	var seen []map[string]any
	if err := json.Unmarshal([]byte(list), &seen); err != nil || len(seen) != 1 || seen[0]["answered"] != false ||
		seen[0]["name"] != "closed" {
		t.Errorf("the list %s: %v", list, err)
	}
}

func TestFenceRefusesTargetsItCannotRead(t *testing.T) {
	for _, raw := range []string{"", "{}", "[]", `[{"name":"x","proto":"sctp","host":"1.1.1.1","port":1}]`,
		`[{"name":"x","proto":"tcp","host":"1.1.1.1","port":0}]`,
		`[{"name":"x","clause":"others","proto":"tcp","host":"1.1.1.1","port":1}]`,
		`[{"name":"x","claus":"other","proto":"tcp","host":"1.1.1.1","port":1}]`, `[{"proto":"tcp","host":"1.1.1.1","port":1}]`} {
		if code, _ := call([]string{"fence", raw}, nil); code != 2 {
			t.Errorf("%q: exit %d, want 2", raw, code)
		}
	}
	if code, _ := call([]string{"fence"}, nil); code != 2 {
		t.Errorf("fence with no targets: exit %d, want 2", code)
	}
}

// A path whose MTU is below the QUIC packet makes its write fail with EMSGSIZE; the DNS query went,
// so the check still reads its answer. A datagram larger than UDP can carry makes a real EMSGSIZE.
func TestAUDPCheckReadsTheDNSAnswerWhenTheQUICWriteIsTooLarge(t *testing.T) {
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = pc.Close() }()
	go func() {
		buf := make([]byte, 512)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			_, _ = pc.WriteTo(buf[:n], from)
		}
	}()
	old := quicVersionProbe
	quicVersionProbe = make([]byte, 70000)
	t.Cleanup(func() { quicVersionProbe = old })
	r := dialUDP(pc.LocalAddr().String(), 2*time.Second, time.Now(), false)
	if !r.answered || r.how != "a datagram came back" {
		t.Fatalf("got %+v, want the DNS answer", r)
	}
}
