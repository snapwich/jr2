package proxy

import (
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strconv"
	"sync"
	"time"
)

// The bounds of the resolver. A query is one question; with EDNS it is well under 512 bytes.
const (
	MaxQueryBytes = 1232
	// DNSTTL is the TTL of an answer. The answer of a permitted name never changes while the
	// Sandbox lives.
	DNSTTL = 60
	// MaxDNSConns bounds the TCP connections of the resolver; MaxQueriesPerConn the queries of one.
	MaxDNSConns       = 64
	MaxQueriesPerConn = 1000
	dnsIdle           = 10 * time.Second
)

// DNS record types and codes.
const (
	typeA    = 1
	typeAAAA = 28
	classIN  = 1

	rcodeOK      = 0
	rcodeFormErr = 1
	rcodeNXDom   = 3
	rcodeNotImp  = 4
	rcodeRefused = 5
)

var errDrop = errors.New("drop")

// bucket is a token bucket: the rate of the resolver. A Sandbox that sends more queries loses its
// own queries alone (ADR-0084: "A Sandbox can fill only its own Custodian").
type bucket struct {
	mu     sync.Mutex
	tokens float64
	last   time.Time
	rate   float64
	burst  float64
}

func newBucket(rate, burst int) *bucket {
	return &bucket{tokens: float64(burst), rate: float64(rate), burst: float64(burst), last: time.Now()}
}

func (b *bucket) take() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now()
	b.tokens += now.Sub(b.last).Seconds() * b.rate
	if b.tokens > b.burst {
		b.tokens = b.burst
	}
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// give gives back one token that take took, up to the burst.
func (b *bucket) give() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.tokens = min(b.tokens+1, b.burst)
}

// answer is the answer to one query, or errDrop for a message that gets none (an answer, a message
// too short to hold an ID). It never panics on any input: each read is checked against the length.
func (s *Server) answer(q []byte) ([]byte, error) {
	if len(q) < 12 || len(q) > MaxQueryBytes {
		return nil, errDrop
	}
	flags := binary.BigEndian.Uint16(q[2:4])
	if flags&0x8000 != 0 {
		return nil, errDrop
	}
	opcode := (flags >> 11) & 0xf
	head := func(rcode uint16, question []byte, answers int) []byte {
		out := make([]byte, 12, 12+len(question)+28)
		copy(out[0:2], q[0:2])
		// QR, the opcode, AA, RD as asked, RA, and the rcode.
		f := uint16(0x8000) | opcode<<11 | 0x0400 | (flags & 0x0100) | 0x0080 | rcode
		binary.BigEndian.PutUint16(out[2:4], f)
		if question != nil {
			binary.BigEndian.PutUint16(out[4:6], 1)
		}
		binary.BigEndian.PutUint16(out[6:8], uint16(answers))
		return append(out, question...)
	}
	if opcode != 0 {
		return head(rcodeNotImp, nil, 0), nil
	}
	// One question, and no answer, authority or additional record.
	be := binary.BigEndian
	if be.Uint16(q[4:6]) != 1 || be.Uint16(q[6:8]) != 0 || be.Uint16(q[8:10]) != 0 {
		return head(rcodeFormErr, nil, 0), nil
	}
	// The question: labels with no compression, then the type and the class.
	i := 12
	var name []byte
	for {
		if i >= len(q) {
			return head(rcodeFormErr, nil, 0), nil
		}
		l := int(q[i])
		if l == 0 {
			i++
			break
		}
		if l > 63 || i+1+l > len(q) || len(name)+l+1 > 255 {
			return head(rcodeFormErr, nil, 0), nil
		}
		if len(name) > 0 {
			name = append(name, '.')
		}
		name = append(name, q[i+1:i+1+l]...)
		i += 1 + l
	}
	if i+4 > len(q) {
		return head(rcodeFormErr, nil, 0), nil
	}
	qtype := binary.BigEndian.Uint16(q[i : i+2])
	qclass := binary.BigEndian.Uint16(q[i+2 : i+4])
	question := q[12 : i+4]
	tname := strconv.Itoa(int(qtype))
	if qclass != classIN {
		s.log.Refuse("action", "refuse", "via", "dns", "name", string(name), "type", tname, "reason", "class")
		return head(rcodeRefused, question, 0), nil
	}
	n, ok := normalName(string(name))
	if !ok || !s.rules.Resolves(n) {
		// A refused query is counted apart from the Egress list refusals: one lookup can send
		// several queries (ADR-0087).
		s.refusals.dns.Add(1)
		s.log.Refuse("action", "refuse", "via", "dns", "name", string(name), "type", tname, "reason", "not-listed")
		return head(rcodeNXDom, question, 0), nil
	}
	a := s.rules.address
	want := uint16(typeA)
	rdata := a.AsSlice()
	if a.Is6() {
		want = typeAAAA
	}
	if qtype != want {
		// One address of one family: each other record of the name is empty, at once.
		return head(rcodeOK, question, 0), nil
	}
	out := head(rcodeOK, question, 1)
	rr := make([]byte, 12, 12+len(rdata))
	binary.BigEndian.PutUint16(rr[0:2], 0xc00c)
	binary.BigEndian.PutUint16(rr[2:4], want)
	binary.BigEndian.PutUint16(rr[4:6], classIN)
	binary.BigEndian.PutUint32(rr[6:10], DNSTTL)
	binary.BigEndian.PutUint16(rr[10:12], uint16(len(rdata)))
	return append(append(out, rr...), rdata...), nil
}

// serveUDP answers each datagram of pc until it is closed.
func (s *Server) serveUDP(pc net.PacketConn) {
	buf := make([]byte, MaxQueryBytes+1)
	for {
		n, from, err := pc.ReadFrom(buf)
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		if !s.dnsRate.take() {
			s.log.Refuse("action", "refuse", "via", "dns", "reason", "rate")
			continue
		}
		out, err := s.answer(buf[:n])
		if err != nil {
			continue
		}
		_, _ = pc.WriteTo(out, from)
	}
}

// serveTCP answers the queries of each connection of l until it is closed.
func (s *Server) serveTCP(l net.Listener) {
	sem := make(chan struct{}, MaxDNSConns)
	for {
		c, err := l.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		select {
		case sem <- struct{}{}:
		default:
			s.log.Refuse("action", "refuse", "via", "dns", "reason", "limit")
			_ = c.Close()
			continue
		}
		go func() {
			defer func() { <-sem; _ = c.Close() }()
			s.dnsConn(c)
		}()
	}
}

func (s *Server) dnsConn(c net.Conn) {
	var lenBuf [2]byte
	buf := make([]byte, MaxQueryBytes)
	for range MaxQueriesPerConn {
		_ = c.SetDeadline(time.Now().Add(dnsIdle))
		if _, err := io.ReadFull(c, lenBuf[:]); err != nil {
			return
		}
		n := int(binary.BigEndian.Uint16(lenBuf[:]))
		if n > MaxQueryBytes {
			return
		}
		if _, err := io.ReadFull(c, buf[:n]); err != nil {
			return
		}
		if !s.dnsRate.take() {
			s.log.Refuse("action", "refuse", "via", "dns", "reason", "rate")
			return
		}
		out, err := s.answer(buf[:n])
		if err != nil {
			return
		}
		msg := make([]byte, 2+len(out))
		binary.BigEndian.PutUint16(msg, uint16(len(out)))
		copy(msg[2:], out)
		if _, err := c.Write(msg); err != nil {
			return
		}
	}
}
