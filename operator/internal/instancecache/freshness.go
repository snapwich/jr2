/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

// The headers of an answer for which the cache asked the remote (doc.go).
// The band-2 line of a `fetch` answer tells a person at a terminal; these
// tell a program, and they come on every such answer: an up-to-date `git
// fetch` sends only `ls-refs`, whose answer has no progress channel. A
// Custodian's `proxy` reads them and removes them before it answers its
// Sandbox.
const (
	// HeaderFreshness is `fresh` when the remote fetch of the ask landed
	// in time, else `stale`.
	HeaderFreshness = "Jr2-Freshness"
	// HeaderLastFetched is the time of the Repo's last remote fetch that
	// landed, in RFC 3339, UTC, to the second. Absent when there was none.
	HeaderLastFetched = "Jr2-Last-Fetched"
	// HeaderStaleReason, on a stale answer alone, is git's error (or the
	// cache's, as a budget that ran out), percent-encoded (encodeReason).
	HeaderStaleReason = "Jr2-Stale-Reason"
)

// maxStaleReason bounds the text of HeaderStaleReason before its encoding.
const maxStaleReason = 512

// freshness is what an ask learned of the remote.
type freshness struct {
	// asked is true when the cache asked the remote. The zero freshness
	// is an answer for which it did not, which carries no header.
	asked bool
	stale bool
	// reason is the cause of a stale answer.
	reason string
	// last is the time of the last remote fetch that landed, or nil.
	last *time.Time
	// line is the band-2 line of a stale answer (ADR-0053); "" when fresh.
	line string
}

// setHeaders writes the freshness headers. The caller writes them before
// the first byte of the body.
func (f freshness) setHeaders(h http.Header) {
	if !f.asked {
		return
	}
	if f.stale {
		h.Set(HeaderFreshness, "stale")
		h.Set(HeaderStaleReason, encodeReason(f.reason))
	} else {
		h.Set(HeaderFreshness, "fresh")
	}
	if f.last != nil {
		h.Set(HeaderLastFetched, f.last.UTC().Truncate(time.Second).Format(time.RFC3339))
	}
}

// encodeReason makes a reason one legal header value: its control
// characters are removed as cut removes them, it is cut to maxStaleReason
// bytes (the end stays: git puts the cause there), and each byte outside
// printable ASCII, and each '%', is written as %XX with upper-case hex. A
// percent-decoder (Go's url.PathUnescape) gives the text back.
func encodeReason(reason string) string {
	text := cut(reason)
	if len(text) > maxStaleReason {
		tail := text[len(text)-(maxStaleReason-3):]
		// Not a rune cut in half.
		for len(tail) > 0 && !utf8.RuneStart(tail[0]) {
			tail = tail[1:]
		}
		text = "..." + tail
	}
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(text); i++ {
		c := text[i]
		if c < 0x20 || c >= 0x7f || c == '%' {
			b.WriteByte('%')
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&0xf])
			continue
		}
		b.WriteByte(c)
	}
	return b.String()
}
