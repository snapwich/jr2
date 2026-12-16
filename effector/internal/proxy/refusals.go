package proxy

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"sync/atomic"
)

// RouteRefusals is the route of the Harness's listener that gives `proxy`'s counts of its refusals
// since it started (ADR-0087). The Harness reads it on the pod's loopback for its Workspace's report:
//
//	GET /_jr2/refusals  200 {"boot":B,"egress":n,"dns":n,"dialGuard":n}; another method 405
//
// `egress` counts the connections and requests that the Egress list refused (a name that is not
// on it), `dns` the queries of the resolver for a name that is not on it, apart from `egress`, and
// `dialGuard` the dials of `proxy` that the dial guard refused. The dial guard refusals of the
// Effector are not in it. Each refusal is counted, also one whose log line the limit of
// RefusalsPerSecond held back.
//
// `boot` is a random id that `proxy` makes once at its start: the counts start at 0 again with a
// new `boot`, and within one `boot` a count only goes up. So a reader takes the largest count of
// each `boot`, and the sum over the boots.
const RouteRefusals = "/_jr2/refusals"

// Refusals is the body of RouteRefusals.
type Refusals struct {
	Boot      string `json:"boot"`
	Egress    uint64 `json:"egress"`
	DNS       uint64 `json:"dns"`
	DialGuard uint64 `json:"dialGuard"`
}

// refusalCounts are the counts of one start of `proxy`.
type refusalCounts struct {
	boot                   string
	egress, dns, dialGuard atomic.Uint64
}

// newBoot is a random id of one start of `proxy`: 16 hex digits.
func newBoot() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// Refusals gives the counts now.
func (s *Server) Refusals() Refusals {
	return Refusals{Boot: s.refusals.boot, Egress: s.refusals.egress.Load(), DNS: s.refusals.dns.Load(),
		DialGuard: s.refusals.dialGuard.Load()}
}

// serveRefusals is RouteRefusals on the Harness's listener.
func (s *Server) serveRefusals(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		harnessError(w, http.StatusMethodNotAllowed, "GET only")
		return
	}
	b, _ := json.Marshal(s.Refusals())
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(append(b, '\n'))
}
