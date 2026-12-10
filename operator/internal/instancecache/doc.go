/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

// Package instancecache is the Instance's cache of its Repos: one pod,
// `jr2-repo-cache`, with a volume, that no Sandbox mounts (ADR-0051). It holds
// one bare repository of each Repo, fetches it from its remote with the
// credential of the Repo's entry of git.credentials, and serves git's fetch
// and Git LFS downloads to the Custodians of its Instance over the network
// (ADR-0053). It deletes no object (ADR-0004). It runs as
// `/manager instance-cache serve`.
//
// # The requests that it serves
//
// A Custodian's `proxy` sends a request of its Sandbox here when the request
// is on the path of a Repo of its Workspace, with the Sandbox's path as it is
// (`/<path>` or `/<path>.git`, the path of the Repo's identity), and with these
// headers, each set by `proxy` after it removes each header of these names
// that the Sandbox sent:
//
//   - Jr2-Repo-Url: the Repo's url, as the Workspace's facts or its Workspace
//     object state it. The cache derives the identity and the key from it.
//   - Jr2-Repo-Base: the Binding's base of the Repo's first Repo Slot, which
//     picks the `.lfsconfig` that names the LFS server. Optional.
//   - Jr2-Capability: the Custodian's capability, which the operator signed
//     for the Repos of its Workspace (capability.go). The Effector's fetch
//     from the cache sends it too.
//
// The routes, under the Repo's path:
//
//   - GET  …/info/refs?service=git-upload-pack: git's capabilities (v2). A
//     Repo that the cache does not hold is cloned first.
//   - POST …/git-upload-pack: one v2 command, `ls-refs` or `fetch`. An
//     `ls-refs` is the ask: the cache fetches the remote first, at most
//     AskBudget, then answers. A `fetch` asks only when a want is not held.
//   - POST …/info/lfs/objects/batch: a Git LFS batch request, download only.
//   - GET  …/info/lfs/objects/<oid>: the download of one object; a batch
//     answer names this url on the Repo's own https url.
//
// Refused, with the reason: git's push service (`…/info/refs?service=
// git-receive-pack` and `…/git-receive-pack`) and each other LFS route (an
// upload, the locks) get 403; a request in protocol v0 or v1 gets 400. Each
// other path gets 404.
//
// # The freshness of an answer
//
// Each answer for which the cache asked the remote (an `ls-refs`, a `fetch`
// that asked, a GET of info/refs that waited for a clone), whatever its
// status, carries these headers, written before its first body byte. An
// answer for which the cache did not ask carries none of them. `proxy`
// reads them and removes them before it answers its Sandbox.
//
//   - Jr2-Freshness: `fresh` when the remote fetch of the ask landed within
//     its budget, else `stale`.
//   - Jr2-Last-Fetched: the time of the Repo's last remote fetch that
//     landed, in RFC 3339, UTC, to the second (`2026-12-05T09:30:00Z`).
//     Absent when there was none.
//   - Jr2-Stale-Reason: on a stale answer alone, git's error, or the cache's
//     own (a budget that ran out). Its control characters are removed, it is
//     cut to 512 bytes (a cut text starts with `...` and keeps the end, where
//     git puts the cause), and then each byte outside 0x20-0x7E, and each
//     `%`, is written as `%XX` in upper-case hex. A percent-decoder (Go's
//     url.PathUnescape) gives the UTF-8 text back.
//
// A stale `fetch` answer also carries ADR-0053's line on its progress
// channel (band 2) for a person at the terminal. An up-to-date `git fetch`
// sends `ls-refs` alone, which has no progress channel: there the headers
// are the only word of a failed remote fetch.
//
// # Who may call it
//
// The cache's NetworkPolicy admits the pods labelled `jr2.dev/role=custodian`
// alone, and `jr2 up` refuses a cluster whose CNI does not enforce a
// NetworkPolicy (ADR-0084, pod.go). Each request also carries its Custodian's
// capability: `{"v":1,"namespace":…,"pair":…,"repos":[…]}`, signed with
// Ed25519 by the cluster's jr2 operator when it composes the pair's config,
// for the identities of the Workspace's bound and per-run Repos. The cache
// checks, in this order and before any work: the header exists and reads,
// the signature verifies with the config's capabilityKey, the version is 1,
// the namespace is the cache's own, and the request's Repo is one that the
// capability names. A failure is 403 with a reason that names the step. A
// config with no capabilityKey serves no request. So a Custodian gets only
// the Repos of its own Workspace, whatever its `proxy` sends (ADR-0051).
//
// The cache checks, itself, with no header that a Sandbox could set
// trusted alone: that the caller is not on an address of the cache's own
// pod (git-lfs in the pod follows the href and the headers that an LFS
// server's batch answer names, so a hostile server could aim it at the
// cache's own port); that the request's path is the path of the Repo that
// Jr2-Repo-Url names; and that the Repo is admitted, either as a binding
// that `jr2 up` stated (`probe`) or by a git.credentials entry that matches
// it (ADR-0051: the list is also the match). It bounds each caller by the
// address of its connection, which a Sandbox cannot set.
//
// # What it dials
//
// The cache fetches a Repo by one fixed url: the url that `jr2 up` bound,
// else the first one that it admitted; a caller's url with another scheme
// or user is refused. Each of its dials passes a dial guard (guard.go), as
// the Custodian's do (ADR-0059): never a loopback or link-local address, and
// a private one only for a host that the config names exactly. Its remote
// operations take places of two pools, one for the Repos that the config
// names and one for the per-run urls, and what it downloads for one Repo is
// bounded (bounds.go).
package instancecache
