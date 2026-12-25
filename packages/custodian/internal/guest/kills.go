package guest

import (
	"sync"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe"
	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
	"github.com/snapwich/jr2/packages/custodian/internal/memguard"
)

// KeptKills is how many memory kills the guest agent keeps while no connection is live: the
// Harness's own list keeps 16 (`KEPT_KILLS`, wire.ts). An older kill is dropped, and the count of
// the dropped goes with the next kill that is sent.
const KeptKills = 16

// Kills is the guest agent's list of the memory kills that it has not sent to the Harness
// (ADR-0061). The guard reports each kill here. While a connection is live, a sender sends each
// kill in order; while none is, the kills wait, at most KeptKills of them, and the next connection
// sends them after its hello. A kill counts as sent when its frame went on the connection: a
// connection that ends after that write loses it.
type Kills struct {
	mu      sync.Mutex
	kept    []pendingKill
	dropped int
	// live is the send of the live connection, and wake the sender's signal; nil while none is live.
	live *liveSend
	// peak is the guard's running peak (memguard.Guard.Peak); nil: no MemoryPeak is sent.
	peak func() (peak, limit uint64)
}

// PeakEvery is the shortest time between two MemoryPeaks on one connection (ADR-0087).
var PeakEvery = time.Second

// PeakStep is the part of the limit by which the peak must pass the last peak sent before the
// next MemoryPeak: limit/64.
const PeakStep = 64

// SetPeak gives the list the guard's running peak: each connection then gets a MemoryPeak
// at its start, and another each time the peak passed the last one sent by limit/PeakStep, at most
// one each PeakEvery.
func (k *Kills) SetPeak(peak func() (peak, limit uint64)) {
	k.mu.Lock()
	k.peak = peak
	k.mu.Unlock()
}

type pendingKill struct {
	kill memguard.Kill
	// sent closes when the kill is on the wire, or when it is dropped.
	sent chan struct{}
}

type liveSend struct {
	send func(event *guestpb.FromGuest) bool
	wake chan struct{}
	stop chan struct{}
}

// NewKills is an empty list.
func NewKills() *Kills { return &Kills{} }

// Report keeps kill and wakes the sender. It gives a channel that closes when the kill is on the
// wire, or nil when no connection is live.
func (k *Kills) Report(kill memguard.Kill) <-chan struct{} {
	k.mu.Lock()
	defer k.mu.Unlock()
	if len(k.kept) >= KeptKills {
		close(k.kept[0].sent)
		k.kept = k.kept[1:]
		k.dropped++
	}
	p := pendingKill{kill: kill, sent: make(chan struct{})}
	k.kept = append(k.kept, p)
	if k.live == nil {
		return nil
	}
	select {
	case k.live.wake <- struct{}{}:
	default:
	}
	return p.sent
}

// Attach is spawner.Options.Attach: a connection is live, and its sender starts. The kills that
// waited are sent first, oldest first.
func (k *Kills) Attach(send func(event *guestpb.FromGuest) bool) func() {
	l := &liveSend{send: send, wake: make(chan struct{}, 1), stop: make(chan struct{})}
	k.mu.Lock()
	k.live = l
	k.mu.Unlock()
	l.wake <- struct{}{}
	done := make(chan struct{})
	go func() {
		defer close(done)
		k.sender(l)
	}()
	return func() {
		k.mu.Lock()
		if k.live == l {
			k.live = nil
		}
		k.mu.Unlock()
		close(l.stop)
		<-done
	}
}

// sender sends the kept kills on l until l stops or a send fails. A kill whose send failed stays
// first in the list, for the next connection. It also sends the MemoryPeaks of l: one after
// the kills that waited, and then at most one each PeakEvery.
func (k *Kills) sender(l *liveSend) {
	// A tick of a quarter of PeakEvery: a rise is sent at most PeakEvery and a quarter after the
	// last frame, and never sooner than PeakEvery after it.
	tick := time.NewTicker(PeakEvery / 4)
	defer tick.Stop()
	var ps peakSent
	first := true
	for {
		select {
		case <-l.stop:
			return
		case <-tick.C:
			if !k.sendPeak(l, &ps, false) {
				return
			}
			continue
		case <-l.wake:
		}
		if !k.sendKept(l) {
			return
		}
		if first {
			first = false
			if !k.sendPeak(l, &ps, true) {
				return
			}
		}
	}
}

// peakSent is what one connection was last sent of the peak.
type peakSent struct {
	peak uint64
	at   time.Time
	any  bool
}

// sendPeak sends a MemoryPeak on l when the peak is known and, unless at is the start of
// the connection, when it passed the last one sent by limit/PeakStep and PeakEvery has passed. It
// gives false when the send failed.
func (k *Kills) sendPeak(l *liveSend, ps *peakSent, start bool) bool {
	k.mu.Lock()
	read := k.peak
	k.mu.Unlock()
	if read == nil {
		return true
	}
	peak, limit := read()
	if peak == 0 {
		return true
	}
	if !start && ps.any && (peak < ps.peak+limit/PeakStep || time.Since(ps.at) < PeakEvery) {
		return true
	}
	if !l.send(peakFrame(peak, limit)) {
		return false
	}
	*ps = peakSent{peak: peak, at: time.Now(), any: true}
	return true
}

// sendKept sends the kept kills on l, oldest first. It gives false when a send failed.
func (k *Kills) sendKept(l *liveSend) bool {
	for {
		k.mu.Lock()
		if len(k.kept) == 0 {
			k.mu.Unlock()
			return true
		}
		p := k.kept[0]
		dropped := k.dropped
		k.mu.Unlock()
		if !l.send(killFrame(p.kill, dropped)) {
			return false
		}
		k.mu.Lock()
		// Report may have dropped it while it was sent: then it is no longer first.
		if len(k.kept) > 0 && k.kept[0].sent == p.sent {
			k.kept = k.kept[1:]
			close(p.sent)
		}
		k.dropped -= dropped
		k.mu.Unlock()
	}
}

// Pending is how many kills wait to be sent, and how many were dropped since the last send.
func (k *Kills) Pending() (kept, dropped int) {
	k.mu.Lock()
	defer k.mu.Unlock()
	return len(k.kept), k.dropped
}

// killFrame is the event of one kill. Each number is held to its limit in the definition: the peer ends the
// connection on a wrong one, and the kill would then go again on each new connection.
func killFrame(kill memguard.Kill, dropped int) *guestpb.FromGuest {
	m := &guestpb.MemoryKill{
		AgeMs: new(uint64(max(time.Since(kill.At).Milliseconds(), 0))),
	}
	m.LimitBytes = new(held(m, "limit_bytes", kill.Limit))
	m.Dropped = new(uint32(held(m, "dropped", uint64(dropped))))
	if kill.Processes > 0 {
		k := &guestpb.KernelKill{Cause: new(causeOf(kill.Cause))}
		k.Processes = new(uint32(held(k, "processes", uint64(kill.Processes))))
		m.By = &guestpb.MemoryKill_Kernel{Kernel: k}
	} else {
		g := &guestpb.GuardKill{}
		g.PeakBytes = new(held(g, "peak_bytes", kill.Peak))
		// The top processes of a kill of the guard; a kernel kill names none (ADR-0061). The guard gives each name in
		// its limit (memguard.Top).
		for _, p := range kill.Top {
			top := &guestpb.KilledProcess{Name: &p.Name}
			top.Bytes = new(held(top, "bytes", p.Bytes))
			g.Top = append(g.Top, top)
		}
		m.By = &guestpb.MemoryKill_Guard{Guard: g}
	}
	return &guestpb.FromGuest{Frame: &guestpb.FromGuest_MemoryKill{MemoryKill: m}}
}

func peakFrame(peak, limit uint64) *guestpb.FromGuest {
	m := &guestpb.MemoryPeak{}
	m.PeakBytes = new(held(m, "peak_bytes", peak))
	m.LimitBytes = new(held(m, "limit_bytes", limit))
	return &guestpb.FromGuest{Frame: &guestpb.FromGuest_MemoryPeak{MemoryPeak: m}}
}

// held is n inside the limit of the number field of m.
func held(m proto.Message, field protoreflect.Name, n uint64) uint64 {
	limit := guestframe.LimitOf(m, field)
	return min(max(n, uint64(limit.GetMin())), uint64(limit.GetMax()))
}

// causeOf is the cause of a kernel kill, as package memguard names it.
func causeOf(cause string) guestpb.KillCause {
	switch cause {
	case memguard.CauseLimit:
		return guestpb.KillCause_KILL_CAUSE_LIMIT
	case memguard.CauseSandbox:
		return guestpb.KillCause_KILL_CAUSE_SANDBOX
	}
	return guestpb.KillCause_KILL_CAUSE_UNKNOWN
}

// The env names of the guard's folders: seams for a test, which points them at folders of its own.
// A pod sets neither.
const (
	EnvCgroup = "JR2_GUEST_CGROUP"
	EnvShm    = "JR2_GUEST_SHM"
)

// The guard's folders in a pod: the container's own cgroup (cgroup namespace) and its `/dev/shm`.
const (
	DefaultCgroup = "/sys/fs/cgroup"
	DefaultShm    = "/dev/shm"
)

// GuardConfig is where the guard reads and what it clears.
type GuardConfig struct {
	Cgroup string
	Shm    string
	// ClearAtStart is whether the shm folder is emptied at the start: when the guest agent is the
	// first process of its container (PID 1), or a test named the folder. A guest agent that is
	// neither runs beside other programs, and their /dev/shm is not its to empty.
	ClearAtStart bool
}

// GuardConfigFromEnv reads the seams; pid1 says whether this process is PID 1.
func GuardConfigFromEnv(getenv func(string) string, pid1 bool) GuardConfig {
	c := GuardConfig{Cgroup: getenv(EnvCgroup), Shm: getenv(EnvShm), ClearAtStart: pid1}
	if c.Cgroup == "" {
		c.Cgroup = DefaultCgroup
	}
	if c.Shm == "" {
		c.Shm = DefaultShm
	} else {
		c.ClearAtStart = true
	}
	return c
}

// Spared are the pids that the memory guard spares beside the guest agent: the own process of each
// guest harness (ADR-0061, ADR-0086). The guard kills each descendant of such a process, and each
// other process of the Agents, as before. It kills a spared process only when the usage stays near
// the limit after the others are gone. The spawner marks a pid after the start of a Spawn with
// `guest_harness`, and unmarks it when it reaps the process.
type Spared struct {
	mu   sync.Mutex
	pids map[int]int
}

// NewSpared is an empty set.
func NewSpared() *Spared { return &Spared{pids: map[int]int{}} }

// Mark is spawner.Options.GuestHarness: it spares pid until the unmark that it gives is called.
func (s *Spared) Mark(pid int) (unmark func()) {
	s.mu.Lock()
	s.pids[pid]++
	s.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.pids[pid]--; s.pids[pid] <= 0 {
				delete(s.pids, pid)
			}
		})
	}
}

// Has says whether pid is spared.
func (s *Spared) Has(pid int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pids[pid] > 0
}

// without is pids less each spared pid. A nil set spares none.
func (s *Spared) without(pids []int) []int { return s.split(pids, false) }

// only is each spared pid of pids. A nil set spares none.
func (s *Spared) only(pids []int) []int { return s.split(pids, true) }

func (s *Spared) split(pids []int, spared bool) []int {
	if s == nil {
		if spared {
			return nil
		}
		return pids
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := pids[:0:0]
	for _, pid := range pids {
		if (s.pids[pid] > 0) == spared {
			out = append(out, pid)
		}
	}
	return out
}

// StartGuard empties the shm folder when the config says so, and runs the memory guard (ADR-0061)
// until stop is closed. Each kill goes to kills. self is the guest agent's pid, which the guard
// spares, and so each pid of spared (nil: none) while the usage falls below the line after the
// kill of the others.
func StartGuard(cfg GuardConfig, kills *Kills, self int, spared *Spared, log func(string), stop <-chan struct{}) {
	// shm files outlive a restart of the container and stay charged to the pod (ADR-0060): a guest
	// agent that started again after a memory kill would start against the memory that killed it.
	if cfg.ClearAtStart {
		memguard.ClearDir(cfg.Shm)
	}
	cg := memguard.Cgroup{Root: cfg.Cgroup}
	g := memguard.New(cg, memguard.Effects{
		Agents:   func() []int { return memguard.Alive(spared.without(memguard.AgentPids(cg.Procs(), self))) },
		Spared:   func() []int { return memguard.Alive(spared.only(memguard.AgentPids(cg.Procs(), self))) },
		Stop:     memguard.StopPids,
		Top:      func(pids []int) []memguard.Process { return memguard.Top("/proc", pids) },
		Kill:     memguard.KillPids,
		ClearShm: func() { memguard.ClearDir(cfg.Shm) },
		Report:   kills.Report,
		Log:      log,
	}, nil)
	kills.SetPeak(g.Peak)
	go g.Run(stop)
}
