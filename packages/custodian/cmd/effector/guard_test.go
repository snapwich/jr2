package main

import (
	"net/netip"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/dialguard"
	"github.com/snapwich/jr2/packages/custodian/internal/secrets"
)

// The guard of each kind of the Effector refuses the cluster's ranges of its config, also a public
// one (ADR-0059), as `proxy`'s does; a target that the config names exactly still reaches them.
func TestTheEffectorsGuardRefusesTheClustersRanges(t *testing.T) {
	old := dialGuard
	dialGuard = nil
	t.Cleanup(func() { dialGuard = old })
	g := guardOf(&secrets.Config{Cluster: []netip.Prefix{netip.MustParsePrefix("203.0.113.0/24")}})
	err := g.Check(netip.MustParseAddr("203.0.113.9"), false)
	var r *dialguard.RefusedError
	if err == nil || !dialguard.IsRefused(err) {
		t.Fatalf("a cluster range passed: %v", err)
	}
	if r, _ = err.(*dialguard.RefusedError); r.Reason != "cluster" {
		t.Fatalf("reason %q", r.Reason)
	}
	if err := g.Check(netip.MustParseAddr("203.0.113.9"), true); err != nil {
		t.Fatalf("an exact target was refused: %v", err)
	}
	if err := g.Check(netip.MustParseAddr("198.51.100.9"), false); err != nil {
		t.Fatalf("a public address outside the ranges was refused: %v", err)
	}
}
