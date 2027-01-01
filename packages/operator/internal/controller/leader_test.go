/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"context"
	"time"

	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"

	coordinationv1 "k8s.io/api/coordination/v1"
	"k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/manager"
	metricsserver "sigs.k8s.io/controller-runtime/pkg/metrics/server"
)

var _ = Describe("The leader election of the operator", func() {
	holder := func() string {
		var lease coordinationv1.Lease
		Expect(k8sClient.Get(ctx, client.ObjectKey{Namespace: "default", Name: leaseID}, &lease)).To(Succeed())
		if lease.Spec.HolderIdentity == nil {
			return ""
		}
		return *lease.Spec.HolderIdentity
	}
	// start starts a process of the operator with this work, and gives its manager, its stop and its end.
	start := func(work manager.RunnableFunc) (ctrl.Manager, context.CancelFunc, <-chan error) {
		mgr, err := ctrl.NewManager(cfg, LeaderElection(ctrl.Options{
			Scheme:                  scheme.Scheme,
			Metrics:                 metricsserver.Options{BindAddress: "0"},
			LeaderElectionNamespace: "default",
		}, true))
		Expect(err).NotTo(HaveOccurred())
		Expect(mgr.Add(work)).To(Succeed())
		run, stop := context.WithCancel(ctx)
		DeferCleanup(stop)
		ended := make(chan error, 1)
		go func() { ended <- mgr.Start(run) }()
		return mgr, stop, ended
	}

	It("releases the Lease at the end of the process, after its last work, and the next process leads immediately", func() {
		finish := make(chan struct{})
		heldAtEnd := make(chan string, 1)
		first, stop, ended := start(func(c context.Context) error {
			<-c.Done()
			<-finish
			heldAtEnd <- holder()
			return nil
		})
		Eventually(first.Elected(), 20*time.Second).Should(BeClosed())
		own := holder()
		Expect(own).NotTo(BeEmpty())

		next, stopNext, nextEnded := start(func(c context.Context) error { <-c.Done(); return nil })
		stop()
		Consistently(next.Elected(), 3*time.Second).ShouldNot(BeClosed(), "the work of the first process goes on")
		Expect(holder()).To(Equal(own))

		close(finish)
		Eventually(ended, 5*time.Second).Should(Receive(BeNil()))
		Expect(<-heldAtEnd).To(Equal(own))
		// The next process asks each 2 seconds. Without the release it waits for 15 seconds after the last renewal.
		Eventually(next.Elected(), 6*time.Second).Should(BeClosed())
		stopNext()
		Eventually(nextEnded, 5*time.Second).Should(Receive(BeNil()))
	})
})
