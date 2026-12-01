/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

// Package repocache is the cache agent (ADR-0051): the process that runs once
// per node, per Instance, and keeps `<cache-dir>/<key>` — one bare clone per
// Repo the Instance's Sandboxes on this node need — cloned, fetched, gc-pinned
// (ADR-0004), and evicted. It is the one writer of that directory and of this
// node's entry in every Repo's status; the Orchestrator reads the entries to
// place Sandboxes, and the agent holds each pod's Repo readiness gate until the
// cache is present and fetched.
package repocache

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/util/workqueue"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/builder"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	logf "sigs.k8s.io/controller-runtime/pkg/log"
	"sigs.k8s.io/controller-runtime/pkg/manager"
	"sigs.k8s.io/controller-runtime/pkg/predicate"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	corev1alpha1 "github.com/snapwich/jr2/operator/api/v1alpha1"
)

const (
	// defaultRefreshInterval applies when a Repo's spec carries none (the CRD
	// defaults it; a resource that skipped admission may not).
	defaultRefreshInterval = 5 * time.Minute
	// defaultCloneTimeout bounds one `git clone`; defaultFetchTimeout bounds
	// one interval `git fetch` or `git ls-remote`. A git child that hangs — a
	// black-holed network, a remote that never answers — would otherwise hold
	// one of this node's reconcile workers for as long as it hangs, and a few
	// such Repos every other Repo's on-demand fetch. ADR-0051's "freshness
	// degrades, absence does not" assumes a fetch FAILS; the budget is what
	// turns a hang into a failure.
	//
	// The clone budget sits inside the Orchestrator's Repo budget for a
	// provision (sandbox-kube.ts, 25m), which sits inside the Sandbox's first
	// Lease (30m, ADR-0001): a clone that runs out of time is then reported
	// to the waiting provision BY NAME, with git's words, before that
	// provision gives up on its own — and before agent-sandbox deletes the
	// Sandbox at its shutdown time.
	defaultCloneTimeout = 20 * time.Minute
	defaultFetchTimeout = 5 * time.Minute
	// defaultOnDemandFetchTimeout bounds the fetch a Sandbox WAITS on — the
	// one before its attach (ADR-0051). Its Ready is held until this fetch
	// lands or fails, and the cache is already present, so a long fetch buys
	// freshness at the price of the Sandbox's wait: past this bound the fetch
	// fails, the Sandbox goes Ready stale, and the interval fetch — with the
	// full budget, and nobody waiting — lands the objects afterwards. Short
	// because the delta is small: a cache is fetched every interval, so what
	// an on-demand fetch pulls is at most one interval of the remote's
	// history, unless the interval fetches have been failing too.
	defaultOnDemandFetchTimeout = time.Minute
	// evictRetry is how long a deleted Repo whose cache a pod on this node
	// still mounts waits before the agent looks again.
	evictRetry = time.Minute
	// sweepInterval is how often the agent re-walks its directory for caches
	// no Repo names.
	sweepInterval = 10 * time.Minute
	// cloningSuffix marks a clone in progress: `<cache-dir>/<key>.cloning`
	// exists from before `git clone` starts until the cache is pinned and
	// configured. A directory found with its marker is a half clone — never
	// present — and is removed before anything reads it.
	cloningSuffix = ".cloning"
	// concurrentRepos is how many Repos one node's agent works at once
	// (ADR-0051): enough that one Repo's cold clone never holds another's
	// on-demand fetch, few enough that a fetch — network and CPU — stays a
	// small share of the node beside the Sandboxes it serves. A kit value, not
	// a knob. The queue keys by Repo, so the workers always hold different
	// caches.
	concurrentRepos = 4
	// refreshJitter is the spread on every refresh-interval wait (ADR-0051):
	// ±20%, like the Lease, so R Repos on N nodes do not hit a remote on one
	// beat.
	refreshJitter = 0.2
)

// Agent is one node's cache agent. Reconciles are keyed by Repo and driven by
// the Repo itself and by every pod on this node that mounts its cache, so
// controller-runtime's per-object queue is the single writer per key: up to
// concurrentRepos reconciles run at once, never two of one cache. Every field
// is set before the manager starts and only read after, so the workers share
// no mutable state and need no lock; on disk each writes its own key's
// directory and marker, and under Home its own key's ssh files.
type Agent struct {
	client.Client
	// Git runs one git invocation; the real one execs the binary.
	Git Git
	// CacheDir holds one bare clone per key (the DaemonSet's hostPath mount).
	CacheDir string
	// Namespace is the Instance's; every Repo and pod the agent sees is in it.
	Namespace string
	// Node is the node this agent runs on — the entry it owns in every Repo's
	// status, and the `spec.nodeName` a pod must carry to count as demand.
	Node string
	// Home is where ssh material is written ($HOME, an emptyDir).
	Home string
	// CloneTimeout bounds one clone, FetchTimeout one interval fetch or
	// probe, and OnDemandFetchTimeout the fetch a Sandbox waits on; zero
	// means the default.
	CloneTimeout         time.Duration
	FetchTimeout         time.Duration
	OnDemandFetchTimeout time.Duration
	// LFSTimeout is the budget of an LFS ask, from the `at` of the latest
	// ask that one `git lfs fetch` serves (ADR-0053); zero means
	// defaultLFSTimeout.
	LFSTimeout time.Duration
	// Now is the clock; tests fix it.
	Now func() time.Time
}

// The agent's RBAC is `jr2 up`'s to grant (the DaemonSet's Role, not the
// operator's): repos get/list/watch, repos/status get/update/patch, pods
// get/list/watch, pods/status patch (the Repo readiness gate, which jr2's
// admission policy jr2-repo-gate limits, ADR-0051), secrets get — all
// namespaced.

// Reconcile brings `<cache-dir>/<key>` to what the Repo and the pods on this
// node ask for (ADR-0051):
//
//   - the Repo is gone → remove the cache once no pod on this node mounts it;
//   - no cache and a pod here mounts it → clone (a cold node pays once);
//   - no cache and nobody asks → probe the remote once per spec generation, so
//     `jr2 status` sees a private repo's error before any run does (ADR-0048);
//   - a cache → pin gc, then fetch when a pod on this node asks — by having
//     been created, or by carrying an ask marked since the last attempt
//     (ADR-0053) — when the refresh interval elapsed, or when the spec changed;
//   - then, with a pod on this node that mounts the cache, serve the LFS asks
//     of those pods that are due (ADR-0053): get the asked objects into a
//     present cache, or answer that the cache is absent.
//
// A clone, probe, or pin that fails returns an error so the queue retries with
// backoff; a fetch that fails degrades the cache to stale and waits for the
// interval — freshness degrades, absence does not. Every failure is written
// to this node's entry before the error returns: the entry is what `jr2
// status` and a waiting Sandbox's Ready read (ADR-0048, ADR-0051), and a
// backoff with nothing in the entry would hold that Sandbox Pending with the
// cause visible nowhere.
func (a *Agent) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	log := logf.FromContext(ctx)
	key := req.Name
	dir := a.dir(key)

	wanted, asked, err := a.demand(ctx, key)
	if err != nil {
		return ctrl.Result{}, fmt.Errorf("list pods: %w", err)
	}

	var repo corev1alpha1.Repo
	if err := a.Get(ctx, req.NamespacedName, &repo); err != nil {
		if !apierrors.IsNotFound(err) {
			return ctrl.Result{}, err
		}
		if wanted {
			log.Info("Repo deleted but a pod on this node still mounts its cache; evicting later", "key", key)
			return ctrl.Result{RequeueAfter: evictRetry}, nil
		}
		if err := a.remove(key); err != nil {
			return ctrl.Result{}, err
		}
		log.Info("Evicted the cache of a deleted Repo", "key", key)
		return ctrl.Result{}, nil
	}

	if err := a.discardHalfClone(key); err != nil {
		return ctrl.Result{}, err
	}
	// A pod here waits for the key's folder: it mounts the folder from the
	// read-only view with the type `Directory`, and the kubelet cannot make a
	// folder in the view (ADR-0085). So the folder comes first, empty, before
	// the clone that can take minutes: the pod's mount then waits for no backoff
	// of the kubelet, and its Ready waits for the clone (ADR-0051). The clone
	// fills this folder and never makes it again (`clear`).
	if wanted {
		if err := a.makeFolder(key); err != nil {
			return ctrl.Result{}, err
		}
	}
	if !present(dir) {
		// The LFS serve comes after the clone or the probe, because each of
		// them writes this node's entry, and the LFS answer goes into it. A
		// clone that worked serves the asks; a clone that failed answers each
		// due pod that the cache is absent. After a probe no pod mounts the
		// cache, so the serve only removes the items of pods that left.
		var result ctrl.Result
		if wanted {
			result, err = a.clone(ctx, &repo, key, asked)
		} else {
			err = a.probe(ctx, &repo)
		}
		if lfsErr := a.serveLFS(ctx, &repo, key, dir, present(dir)); lfsErr != nil && err == nil {
			err = lfsErr
		}
		return result, err
	}
	result, err := a.refresh(ctx, &repo, dir, asked)
	// After the refresh, also when it returns early: an LFS ask is not a reason
	// to fetch git, and a git fetch that is not due does not hold the LFS ask.
	if lfsErr := a.serveLFS(ctx, &repo, key, dir, true); lfsErr != nil && err == nil {
		err = lfsErr
	}
	return result, err
}

// demand reports whether any pod on this node mounts the key's cache, and the
// latest instant one of them asked for it. Demand is read off pods, not
// Sandbox resources: a Sandbox holds no finalizer, so its resource is gone the
// moment it is deleted while its pod is still terminating, and a cache is
// evicted "once no pod on that node mounts it" (ADR-0051) — a live bind mount,
// not a resource. A pod is created after its Sandbox, so a fetch after the
// pod's creation is a fetch after the Sandbox's, which is what the pod's Repo
// readiness gate compares the cache's lastFetched against; an ask that reaches
// the pod after that (ADR-0053) moves the same bar forward, and the newest bar over the pods
// here wins.
func (a *Agent) demand(ctx context.Context, key string) (wanted bool, asked time.Time, err error) {
	var list corev1.PodList
	if err := a.List(ctx, &list, client.InNamespace(a.Namespace)); err != nil {
		return false, time.Time{}, err
	}
	for i := range list.Items {
		pod := &list.Items[i]
		if !a.mounts(pod, key) {
			continue
		}
		wanted = true
		if at := askOf(ctx, pod, key); at.After(asked) {
			asked = at
		}
	}
	return wanted, asked, nil
}

// askOf is when a pod last asked this node for one key: its creation, because
// a creation is an ask (ADR-0051), or the `jr2.dev/asked-<key>` annotation
// that agent-sandbox copied from the Sandbox's pod template when that is later
// (ADR-0053). A garbage
// value is treated as absent, loudly.
//
// The ask is raised to the next whole second (AskedAt), the granularity this
// agent stamps every attempt at and the granularity a metav1.Time survives a
// round trip at — so the bar an ask raises is a bar `lastFetched` can clear,
// and only a fetch that began at or after the ask clears it. The Orchestrator
// raises the same annotation the same way, so what this node fetches for and
// what the Orchestrator calls answered are one bar.
func askOf(ctx context.Context, pod *corev1.Pod, key string) time.Time {
	created := pod.CreationTimestamp.Time
	raw, ok := pod.Annotations[corev1alpha1.AskedAnnotation(key)]
	if !ok {
		return created
	}
	asked, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		logf.FromContext(ctx).Info("unparseable ask annotation on a pod; treating as absent", "pod", pod.Name, "key", key, "value", raw, "error", err.Error())
		return created
	}
	if asked = corev1alpha1.AskedAt(asked); asked.After(created) {
		return asked
	}
	return created
}

// mounts reports whether a pod on this node has a volume over the key's cache
// directory. A pod that has already terminated (phase Succeeded or Failed)
// holds no mount; one that is terminating (a DeletionTimestamp, any other
// phase) still does, until the kubelet is done with it.
func (a *Agent) mounts(pod *corev1.Pod, key string) bool {
	if pod.Spec.NodeName != a.Node || pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed {
		return false
	}
	return slices.Contains(a.keysOf(pod), key)
}

// keysOf lists the Repo keys a pod's hostPath volumes name under this
// Instance's view — the leaf of `ViewPath(namespace, key)` — or under its
// cache folder, as a pod of an earlier version of jr2 names it.
func (a *Agent) keysOf(pod *corev1.Pod) []string {
	return keysOf(a.Namespace, pod)
}

// keysOf lists the Repo keys that a pod of the namespace mounts, in the order
// of its volumes, which is the order of its Workspace's Repos.
func keysOf(namespace string, pod *corev1.Pod) []string {
	prefixes := []string{ViewDir(namespace) + "/", HostDir(namespace) + "/"}
	var keys []string
	for _, volume := range pod.Spec.Volumes {
		if volume.HostPath == nil {
			continue
		}
		for _, prefix := range prefixes {
			if !strings.HasPrefix(volume.HostPath.Path, prefix) {
				continue
			}
			key := strings.TrimPrefix(volume.HostPath.Path, prefix)
			if key != "" && !strings.Contains(key, "/") {
				keys = append(keys, key)
			}
		}
	}
	return keys
}

// remote bounds one git call that talks to the remote. The reconcile context
// itself has no deadline.
func (a *Agent) remote(ctx context.Context, budget, fallback time.Duration) (context.Context, context.CancelFunc) {
	if budget <= 0 {
		budget = fallback
	}
	return context.WithTimeout(ctx, budget)
}

// clone creates the cache for a Repo a Sandbox on this node is waiting on.
// The marker brackets the clone so a crash mid-way leaves a half clone that
// the next reconcile discards, never one that reads as present.
func (a *Agent) clone(ctx context.Context, repo *corev1alpha1.Repo, key string, asked time.Time) (ctrl.Result, error) {
	log := logf.FromContext(ctx)
	dir := a.dir(key)
	started := a.now()
	failed := func(err error) (ctrl.Result, error) {
		if clearErr := a.clear(key); clearErr != nil {
			return ctrl.Result{}, clearErr
		}
		if reportErr := a.report(ctx, repo, corev1alpha1.RepoNodeStatus{
			Present:            false,
			Synced:             false,
			Attempted:          corev1alpha1.RepoAttemptClone,
			ObservedGeneration: repo.Generation,
			LastAttempt:        &started,
			LastError:          err.Error(),
		}); reportErr != nil {
			return ctrl.Result{}, reportErr
		}
		return ctrl.Result{}, fmt.Errorf("clone Repo %s: %w", key, err)
	}

	env, err := a.credentials(ctx, repo)
	if err != nil {
		return failed(err)
	}
	if err := os.MkdirAll(a.CacheDir, 0o755); err != nil {
		return ctrl.Result{}, err
	}
	if err := os.WriteFile(a.marker(key), nil, 0o644); err != nil {
		return ctrl.Result{}, fmt.Errorf("mark clone: %w", err)
	}
	cloneCtx, cancel := a.remote(ctx, a.CloneTimeout, defaultCloneTimeout)
	_, err = a.Git.Run(cloneCtx, "", env, "clone", "--bare", "--", repo.Spec.URL, dir)
	cancel()
	if err != nil {
		return failed(err)
	}
	if err := a.pin(ctx, dir); err != nil {
		return failed(err)
	}
	if err := a.configureRemote(ctx, dir, repo.Spec.URL); err != nil {
		return failed(err)
	}
	if err := a.unmark(key); err != nil {
		return ctrl.Result{}, err
	}
	if err := a.report(ctx, repo, corev1alpha1.RepoNodeStatus{
		Present:            true,
		Synced:             true,
		Attempted:          corev1alpha1.RepoAttemptClone,
		ObservedGeneration: repo.Generation,
		LastAttempt:        &started,
		LastFetched:        &started,
	}); err != nil {
		return ctrl.Result{}, err
	}
	log.Info("Cloned", "key", key, "url", repo.Spec.URL)
	// A clone whose stamp sits below the ask settles nothing for it: the ask came in the clone's own
	// second, or the node's clock is behind the API server's, which stamped the pod's creation. Come
	// back at the ask for one fetch, as `refresh` does, rather than sleep out the interval (ADR-0053).
	if asked.After(started.Time) {
		return ctrl.Result{RequeueAfter: max(asked.Sub(a.clock()), time.Millisecond)}, nil
	}
	return ctrl.Result{RequeueAfter: jittered(refreshInterval(repo))}, nil
}

// probe checks a Repo nobody on this node has asked for yet, once per spec
// generation: the sync signal `jr2 status` shows before any Sandbox exists,
// without paying for a clone (ADR-0048). The entry says it was a Probe, so a
// Sandbox that lands here after a failed one is held Pending for the clone,
// not failed for an error no clone produced.
//
// The probe is skipped only when the entry already says absent and synced at
// this generation. An entry that says present describes a cache this node no
// longer holds — the directory was removed, or the node was re-imaged under
// its name — and it must not stand: the Orchestrator places Sandboxes by it, and
// `jr2 status` reports it. The probe is the write that corrects it.
func (a *Agent) probe(ctx context.Context, repo *corev1alpha1.Repo) error {
	if entry := a.own(repo); entry != nil && !entry.Present && entry.Synced && entry.ObservedGeneration == repo.Generation {
		return nil
	}
	started := a.now()
	entry := corev1alpha1.RepoNodeStatus{
		Present:            false,
		Synced:             true,
		Attempted:          corev1alpha1.RepoAttemptProbe,
		ObservedGeneration: repo.Generation,
		LastAttempt:        &started,
	}
	env, err := a.credentials(ctx, repo)
	if err == nil {
		probeCtx, cancel := a.remote(ctx, a.FetchTimeout, defaultFetchTimeout)
		_, err = a.Git.Run(probeCtx, "", env, "ls-remote", "--heads", "--", repo.Spec.URL)
		cancel()
	}
	if err != nil {
		entry.Synced = false
		entry.LastError = err.Error()
	}
	if reportErr := a.report(ctx, repo, entry); reportErr != nil {
		return reportErr
	}
	if err != nil {
		return fmt.Errorf("probe Repo %s: %w", repo.Name, err)
	}
	logf.FromContext(ctx).V(1).Info("Probed", "key", repo.Name)
	return nil
}

// refresh keeps a present cache pinned and fetched. The fetch is on demand (a
// pod on this node asked since the last attempt — by being created, or by an
// ask marked on it afterwards), on the interval, or on a spec change — which
// also re-points origin, since the url may be what changed. An on-demand fetch
// carries the short budget: something is held on it, and freshness degrades
// where absence does not.
//
// `lastAttempt` and, on success, `lastFetched` are both stamped with the
// instant the attempt STARTED, not the instant it finished. That is what makes
// the ask a coalescer (ADR-0053): however many fetches are in flight before
// one lands, the remote is fetched once, and a fetch that started before the
// ask does not count as answering it.
//
// Every stamp is the attempt's start AT THE SECOND, and an ask is raised to
// the NEXT whole second (AskedAt) so that no fetch which began before it can
// answer it. So an attempt that begins inside the ask's own second would be
// stamped BELOW the bar it was made for, and nothing it reports could settle
// that ask — the node would fetch once more at the top of the next second,
// and every `git fetch` in a pod would cost the remote two round trips. When
// that ask is the only reason to fetch, the agent waits for the top of the
// ask's second instead and fetches ONCE with a stamp that clears it: under a
// second of waiting for a whole remote round trip, and the landing arrives
// sooner, not later. A fetch that is due anyway — the interval, a spec change,
// a first attempt — runs at once and comes back for the ask afterwards.
//
// A pin that fails — a `git config` write refused by a checkout another uid
// owns, a read-only or full disk — is a failed attempt on a present cache:
// the entry says present, unsynced, with git's words, so a Sandbox waiting on
// this node goes Ready stale and `jr2 status` names the cause; the error
// returns for the backoff, since nothing fetches into a cache that cannot be
// pinned (ADR-0004).
func (a *Agent) refresh(ctx context.Context, repo *corev1alpha1.Repo, dir string, asked time.Time) (ctrl.Result, error) {
	log := logf.FromContext(ctx)
	interval := refreshInterval(repo)
	now := a.now()
	entry := a.own(repo)
	if err := a.pin(ctx, dir); err != nil {
		failed := corev1alpha1.RepoNodeStatus{
			Present:            true,
			Synced:             false,
			Attempted:          corev1alpha1.RepoAttemptFetch,
			ObservedGeneration: repo.Generation,
			LastAttempt:        &now,
			LastError:          err.Error(),
		}
		if entry != nil {
			failed.LastFetched = entry.LastFetched
		}
		if reportErr := a.report(ctx, repo, failed); reportErr != nil {
			return ctrl.Result{}, reportErr
		}
		return ctrl.Result{}, fmt.Errorf("pin Repo %s: %w", repo.Name, err)
	}
	var last time.Time
	if entry != nil && entry.LastAttempt != nil {
		last = entry.LastAttempt.Time
	}
	// The interval is due from the earliest instant a jittered wait can end
	// (ADR-0051): a wait drawn short then lands on a fetch, not on one more
	// wait for the rest of the plain interval, which would pull every Repo
	// back onto one beat.
	stale := entry == nil || !entry.Present || entry.ObservedGeneration < repo.Generation
	onDemand := asked.After(last)
	dueAnyway := last.IsZero() || stale || !now.Time.Before(last.Add(earliest(interval)))
	if !dueAnyway && !onDemand {
		return ctrl.Result{RequeueAfter: last.Add(jittered(interval)).Sub(now.Time)}, nil
	}
	// The ask is the only reason to fetch, and the stamp this attempt would
	// leave — `now`, at the second — sits below the bar the ask raised. Fetching
	// now would settle nothing; wait for the top of the ask's second and fetch
	// once (ADR-0053). Measured against the raw clock, so the wait is the
	// remainder of this second and not a whole one. The pin's git calls run
	// between `now` and this read, so the top of the second can pass first: a
	// wait of zero or less is a result controller-runtime drops, and the ask
	// would then wait for the interval. So the wait is at least a moment.
	if !dueAnyway && asked.After(now.Time) {
		return ctrl.Result{RequeueAfter: max(asked.Sub(a.clock()), time.Millisecond)}, nil
	}

	next := corev1alpha1.RepoNodeStatus{
		Present:            true,
		Synced:             true,
		Attempted:          corev1alpha1.RepoAttemptFetch,
		ObservedGeneration: repo.Generation,
		LastAttempt:        &now,
	}
	if entry != nil {
		next.LastFetched = entry.LastFetched
	}
	err := a.configureRemote(ctx, dir, repo.Spec.URL)
	var env []string
	if err == nil {
		env, err = a.credentials(ctx, repo)
	}
	if err == nil {
		budget, fallback := a.FetchTimeout, defaultFetchTimeout
		if onDemand {
			budget, fallback = a.OnDemandFetchTimeout, defaultOnDemandFetchTimeout
		}
		fetchCtx, cancel := a.remote(ctx, budget, fallback)
		_, err = a.Git.Run(fetchCtx, dir, env, "fetch", "origin")
		cancel()
	}
	if err != nil {
		next.Synced = false
		next.LastError = err.Error()
		log.Info("Fetch failed; the cache is stale until the next attempt", "key", repo.Name, "error", err.Error())
	} else {
		next.LastFetched = &now
		log.V(1).Info("Fetched", "key", repo.Name)
	}
	if err := a.report(ctx, repo, next); err != nil {
		return ctrl.Result{}, err
	}
	// After the report, so a Sandbox waiting on this fetch is not held on the
	// repack too. The queue gives this key one worker at a time, so no fetch
	// of this cache runs beside its consolidation (ADR-0004).
	if next.Synced {
		a.consolidate(ctx, repo.Name, dir)
	}
	// A fetch that was due anyway may have begun inside an ask's own second, so
	// its stamp sits below that ask's bar and settles nothing for it (ADR-0053).
	// Come back at the top of that second for one more, rather than sleep out
	// the interval — which is what would make a `git fetch` in the pod wait
	// out its caller's budget for a landing that had already happened.
	if asked.After(now.Time) {
		return ctrl.Result{RequeueAfter: asked.Sub(now.Time)}, nil
	}
	return ctrl.Result{RequeueAfter: jittered(interval)}, nil
}

// pin makes object deletion impossible from inside the cache (ADR-0004): no
// automatic gc, no pruning, no maintenance — for the agent's own fetches and
// for any human running git in the directory — and fixes the protocol every
// fetch from it speaks (ADR-0051). Idempotent and cheap, so it runs on every
// reconcile of a present cache, which is how an adopted checkout gets pinned
// too. A key that already has its value is not written (ensureConfig).
func (a *Agent) pin(ctx context.Context, dir string) error {
	for _, kv := range slices.Concat(gcPins, wirePins) {
		if err := a.ensureConfig(ctx, dir, kv[0], []string{kv[1]}, []string{kv[0], kv[1]}); err != nil {
			return err
		}
	}
	return nil
}

// gcPins are the config keys that make object deletion impossible from
// inside a cache (ADR-0004).
var gcPins = [][2]string{
	{"gc.auto", "0"},
	{"gc.pruneExpire", "never"},
	{"maintenance.auto", "false"},
}

// wirePins are the config keys that fix how a cache talks to its remote:
// protocol v2, so a fetch advertises only the refs it asks for, whatever the
// node's git defaults to (ADR-0051).
var wirePins = [][2]string{
	{"protocol.version", "2"},
}

// fetchRefspecKey is the remote's fetch refspec list; the cache mirrors
// branches and tags into its own refs.
const fetchRefspecKey = "remote.origin.fetch"

// configureRemote points origin at the Repo's url and mirrors its branches
// and tags into the bare cache's own refs, so a Sandbox's `clone --shared`
// off the mount sees `origin/HEAD` and every branch (ADR-0004).
//
// Every git call that takes the url puts `--` before it: the url is a Repo
// CR field a per-run url reaches, and git reads a leading `-` as an option
// (`--upload-pack=<command>` runs a shell as this pod). The Orchestrator's
// identity refuses that spelling first; this is the second lock.
//
// Each key is written only when it differs (ensureConfig); the refspec list is
// compared whole, in order.
func (a *Agent) configureRemote(ctx context.Context, dir, url string) error {
	const heads, tags = "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"
	if err := a.ensureConfig(ctx, dir, "remote.origin.url", []string{url},
		[]string{"--", "remote.origin.url", url}); err != nil {
		return err
	}
	return a.ensureConfig(ctx, dir, fetchRefspecKey, []string{heads, tags},
		[]string{"--replace-all", fetchRefspecKey, heads},
		[]string{"--add", fetchRefspecKey, tags})
}

// ensureConfig makes the cache's own config hold exactly `want` for `key`, in
// order: it reads the key first, and runs the `git config` writes only when
// the values differ. A write replaces the whole config file by a lock file
// and a rename, also when the value does not change, and a Sandbox reads that
// file at each fetch (`git upload-pack`, ADR-0053). A Kata guest reads the
// cache over virtio-fs, where a reader that opens the name during the rename
// gets ESTALE, and its git dies with "unknown error occurred while reading the
// configuration files" (ADR-0085). So a reconcile of a cache whose config is
// right replaces no file. A read that fails (the key is absent, or git cannot
// read the folder) leads to the writes, and a write that fails gives git's
// words to the caller.
func (a *Agent) ensureConfig(ctx context.Context, dir, key string, want []string, writes ...[]string) error {
	got, err := a.Git.Run(ctx, dir, nil, "config", "--local", "--get-all", key)
	if err == nil && slices.Equal(strings.Split(got, "\n"), want) {
		return nil
	}
	for _, args := range writes {
		if _, err := a.Git.Run(ctx, dir, nil, append([]string{"config"}, args...)...); err != nil {
			return err
		}
	}
	return nil
}

// Sweep walks the cache directory for clones no Repo names: one a pod on
// this node still mounts is adopted — pinned, never refreshed, evicted once
// nothing mounts it (ADR-0004); one nothing mounts is removed. A mounted
// directory with no clone in it is the folder the agent made for a pod that
// names the key (`makeFolder`, ADR-0085), for a Sandbox whose Repo is already
// gone: nothing to adopt, and not the sweep's to remove while the pod's bind
// mount follows its inode. It runs at startup
// and then on an interval; Repos that exist are the reconciler's.
func (a *Agent) Sweep(ctx context.Context) error {
	log := logf.FromContext(ctx)
	entries, err := os.ReadDir(a.CacheDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read %s: %w", a.CacheDir, err)
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		key := entry.Name()
		err := a.Get(ctx, client.ObjectKey{Namespace: a.Namespace, Name: key}, &corev1alpha1.Repo{})
		if err == nil {
			continue
		}
		if !apierrors.IsNotFound(err) {
			return fmt.Errorf("read Repo %s: %w", key, err)
		}
		wanted, _, err := a.demand(ctx, key)
		if err != nil {
			return fmt.Errorf("list pods: %w", err)
		}
		if wanted {
			if !present(a.dir(key)) {
				continue
			}
			if err := a.pin(ctx, a.dir(key)); err != nil {
				log.Error(err, "Could not pin an adopted cache", "key", key)
			}
			continue
		}
		if err := a.remove(key); err != nil {
			return err
		}
		log.Info("Removed a cache no Repo names and no pod mounts", "key", key)
	}
	return nil
}

// discardHalfClone empties a directory whose clone marker survived — a clone
// the agent did not finish — so it is never read as present.
func (a *Agent) discardHalfClone(key string) error {
	if _, err := os.Stat(a.marker(key)); err != nil {
		return nil
	}
	return a.clear(key)
}

// clear empties the cache directory and drops its marker, keeping the
// directory itself: the agent makes it for a pod that names the key, before
// the pod mounts it (`makeFolder`, ADR-0085), and a bind mount follows the
// inode, so a directory deleted and recreated under a running pod would show
// that pod an empty cache forever. The retry clones into the same, now empty,
// directory.
func (a *Agent) clear(key string) error {
	entries, err := os.ReadDir(a.dir(key))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read cache %s: %w", key, err)
	}
	for _, entry := range entries {
		if err := os.RemoveAll(filepath.Join(a.dir(key), entry.Name())); err != nil {
			return fmt.Errorf("clear cache %s: %w", key, err)
		}
	}
	return a.unmark(key)
}

// makeFolder makes the key's cache folder, empty, when it is not there.
func (a *Agent) makeFolder(key string) error {
	if err := os.MkdirAll(a.dir(key), 0o755); err != nil {
		return fmt.Errorf("make the folder of cache %s: %w", key, err)
	}
	return nil
}

// remove deletes the cache and its marker, whether or not either exists —
// eviction, once nothing on this node mounts it.
func (a *Agent) remove(key string) error {
	if err := os.RemoveAll(a.dir(key)); err != nil {
		return fmt.Errorf("remove cache %s: %w", key, err)
	}
	return a.unmark(key)
}

func (a *Agent) unmark(key string) error {
	if err := os.Remove(a.marker(key)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove clone marker %s: %w", key, err)
	}
	return nil
}

func (a *Agent) dir(key string) string    { return filepath.Join(a.CacheDir, key) }
func (a *Agent) marker(key string) string { return filepath.Join(a.CacheDir, key+cloningSuffix) }

// hostRoot is the node directory the cache agent's DaemonSet owns; `jr2 up`
// mounts `HostDir(namespace)` into the agent as its `--cache-dir`.
const hostRoot = "/var/lib/jr2"

// HostDir is the node directory holding one Instance's caches: what the
// DaemonSet mounts, and the prefix a Sandbox pod's cache volumes share.
func HostDir(namespace string) string {
	return hostRoot + "/" + namespace + "/repos"
}

// HostPath is where a node keeps one Repo's bare clone for one Instance: the
// folder that the agent writes.
func HostPath(namespace, key string) string {
	return HostDir(namespace) + "/" + key
}

// ViewDir is the read-only view of HostDir on the node (ADR-0085): a read-only
// bind mount that the init container `view` of the agent's DaemonSet makes
// (`/manager repo-view`). A Sandbox mounts its Repo's folder from here, so that
// a privileged container in a Kata guest cannot write the node's cache.
func ViewDir(namespace string) string {
	return hostRoot + "/" + namespace + "/view"
}

// ViewPath is one Repo's folder in the view: the path the Orchestrator mounts
// read-only into a Sandbox pod, with the hostPath type `Directory`, and the
// path by which the agent recognizes a pod that mounts the cache.
func ViewPath(namespace, key string) string {
	return ViewDir(namespace) + "/" + key
}

// now is the current instant at the API's own granularity, so what the agent
// writes compares exactly with what it reads back.
func (a *Agent) now() metav1.Time {
	return metav1.NewTime(a.clock().Truncate(time.Second))
}

// clock is the raw instant — what a wait is measured from, where a stamp is
// `now`. Tests fix it.
func (a *Agent) clock() time.Time {
	if a.Now == nil {
		return time.Now()
	}
	return a.Now()
}

// present reports a bare clone at dir. The agent makes the directory for a
// pod that waits on it (`makeFolder`) before it has cloned anything, so the
// directory's existence says nothing; its HEAD does.
func present(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, "HEAD"))
	return err == nil
}

func refreshInterval(repo *corev1alpha1.Repo) time.Duration {
	if repo.Spec.RefreshInterval != nil && repo.Spec.RefreshInterval.Duration > 0 {
		return repo.Spec.RefreshInterval.Duration
	}
	return defaultRefreshInterval
}

// jittered draws one refresh wait from interval ±refreshJitter (ADR-0051).
// Unseeded: the point is that nodes and Repos disagree.
func jittered(interval time.Duration) time.Duration {
	spread := 2 * refreshJitter * float64(interval)
	return earliest(interval) + time.Duration(rand.Float64()*spread)
}

// earliest is the shortest wait jittered can draw for interval.
func earliest(interval time.Duration) time.Duration {
	return time.Duration((1 - refreshJitter) * float64(interval))
}

// reposOfPod maps a pod event on this node to the Repos whose caches it
// mounts, so a pod landing here (or leaving) reconciles exactly those caches —
// and so does an ask that reaches a pod already here (ADR-0053),
// which is an update like any other. No predicate filters these: the annotation
// the ask rides on changes nothing else about the pod.
func (a *Agent) reposOfPod(_ context.Context, obj client.Object) []reconcile.Request {
	pod, ok := obj.(*corev1.Pod)
	if !ok || pod.Spec.NodeName != a.Node {
		return nil
	}
	keys := a.keysOf(pod)
	requests := make([]reconcile.Request, 0, len(keys))
	for _, key := range keys {
		requests = append(requests, reconcile.Request{NamespacedName: client.ObjectKey{Namespace: pod.Namespace, Name: key}})
	}
	return requests
}

// repoEvents is what wakes the agent about a Repo: its creation, its
// deletion, and a spec change (a new generation) — never a status write. The
// agent is the one writer of its own status entry, and a failed clone or
// probe writes that entry and then returns an error for the backoff; the
// write's own event would otherwise re-queue the key at once, ahead of the
// backoff, and a bad credential would be retried once per second from every
// node.
func repoEvents() predicate.Predicate {
	return predicate.GenerationChangedPredicate{}
}

// SetupWithManager registers the reconciler — keyed by Repo, woken by the
// pods on this node, concurrentRepos at once — with a failure backoff between minBackoff and
// maxBackoff, and the sweep as a runnable that starts once the cache is synced.
func (a *Agent) SetupWithManager(mgr ctrl.Manager, minBackoff, maxBackoff time.Duration) error {
	if err := mgr.Add(manager.RunnableFunc(func(ctx context.Context) error {
		if !mgr.GetCache().WaitForCacheSync(ctx) {
			return errors.New("cache never synced")
		}
		log := logf.FromContext(ctx).WithName("sweep")
		ticker := time.NewTicker(sweepInterval)
		defer ticker.Stop()
		for {
			if err := a.Sweep(logf.IntoContext(ctx, log)); err != nil {
				log.Error(err, "Sweep failed")
			}
			select {
			case <-ctx.Done():
				return nil
			case <-ticker.C:
			}
		}
	})); err != nil {
		return err
	}
	return ctrl.NewControllerManagedBy(mgr).
		For(&corev1alpha1.Repo{}, builder.WithPredicates(repoEvents())).
		Watches(&corev1.Pod{}, handler.EnqueueRequestsFromMapFunc(a.reposOfPod)).
		WithOptions(controller.Options{
			MaxConcurrentReconciles: concurrentRepos,
			RateLimiter:             workqueue.NewTypedItemExponentialFailureRateLimiter[reconcile.Request](minBackoff, maxBackoff),
		}).
		Named("repo-cache").
		Complete(a)
}
