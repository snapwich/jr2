/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"time"

	"k8s.io/utils/ptr"
	ctrl "sigs.k8s.io/controller-runtime"
)

// leaseID is the name of the Lease that the operator's one active process holds.
const leaseID = "2f738fb7.jr2.dev"

// LeaderElection gives the options of the leader election to o. One process of the operator is active at one time, and it
// releases the Lease when it ends, so the next one starts its work immediately and does not wait for the Lease to expire
// (15 seconds). A process must do nothing after the release. Thus the manager first waits, with no limit of its own, for the
// end of each reconcile. The kubelet's kill is the limit (terminationGracePeriodSeconds of the Deployment): a process that it
// kills releases nothing, and its Lease expires.
func LeaderElection(o ctrl.Options, enabled bool) ctrl.Options {
	o.LeaderElection = enabled
	o.LeaderElectionID = leaseID
	o.LeaderElectionReleaseOnCancel = true
	o.GracefulShutdownTimeout = ptr.To(time.Duration(-1))
	return o
}
