package guest

import (
	"sync"
	"time"

	"github.com/snapwich/jr2/effector/internal/memguard"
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
}

type pendingKill struct {
	kill memguard.Kill
	// sent closes when the kill is on the wire, or when it is dropped.
	sent chan struct{}
}

type liveSend struct {
	send func(frame map[string]any) bool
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
func (k *Kills) Attach(send func(frame map[string]any) bool) func() {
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
// first in the list, for the next connection.
func (k *Kills) sender(l *liveSend) {
	for {
		select {
		case <-l.stop:
			return
		case <-l.wake:
		}
		for {
			k.mu.Lock()
			if len(k.kept) == 0 {
				k.mu.Unlock()
				break
			}
			p := k.kept[0]
			dropped := k.dropped
			k.mu.Unlock()
			if !l.send(killFrame(p.kill, dropped)) {
				return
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
}

// Pending is how many kills wait to be sent, and how many were dropped since the last send.
func (k *Kills) Pending() (kept, dropped int) {
	k.mu.Lock()
	defer k.mu.Unlock()
	return len(k.kept), k.dropped
}

// killFrame is the event of one kill (the contract: package spawner).
func killFrame(kill memguard.Kill, dropped int) map[string]any {
	f := map[string]any{"op": "memory-kill", "limitBytes": kill.Limit, "ageMs": max(time.Since(kill.At).Milliseconds(), 0)}
	if kill.Processes > 0 {
		f["processes"] = kill.Processes
		if kill.Cause != "" {
			f["cause"] = kill.Cause
		}
	} else {
		f["peakBytes"] = kill.Peak
	}
	if dropped > 0 {
		f["dropped"] = dropped
	}
	return f
}

// The env names of the guard's folders: seams for a test, which points them at folders of its own.
// A pod sets neither, and the guest agent that is PID 1 reads neither: a name in its env must not
// move the guard off its container's cgroup, or make it empty a folder that is not /dev/shm.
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

// GuardConfigFromEnv reads the seams; pid1 says whether this process is PID 1. PID 1 is the guest
// agent of a pod: it ignores the seams and guards the pod's own folders.
func GuardConfigFromEnv(getenv func(string) string, pid1 bool) GuardConfig {
	if pid1 {
		return GuardConfig{Cgroup: DefaultCgroup, Shm: DefaultShm, ClearAtStart: true}
	}
	c := GuardConfig{Cgroup: getenv(EnvCgroup), Shm: getenv(EnvShm)}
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

// StartGuard empties the shm folder when the config says so, and runs the memory guard (ADR-0061)
// until stop is closed. Each kill goes to kills. self is the guest agent's pid, which the guard
// spares.
func StartGuard(cfg GuardConfig, kills *Kills, self int, log func(string), stop <-chan struct{}) {
	// shm files outlive a restart of the container and stay charged to the pod (ADR-0060): a guest
	// agent that started again after a memory kill would start against the memory that killed it.
	if cfg.ClearAtStart {
		memguard.ClearDir(cfg.Shm)
	}
	cg := memguard.Cgroup{Root: cfg.Cgroup}
	g := memguard.New(cg, memguard.Effects{
		Agents:   func() []int { return memguard.Alive(memguard.AgentPids(cg.Procs(), self)) },
		Kill:     memguard.KillPids,
		ClearShm: func() { memguard.ClearDir(cfg.Shm) },
		Report:   kills.Report,
		Log:      log,
	}, nil)
	go g.Run(stop)
}
