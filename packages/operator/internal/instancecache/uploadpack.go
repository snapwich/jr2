/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/snapwich/jr2/packages/operator/internal/logline"
)

// uploadPackConfig is the config of each `git upload-pack` that the cache
// runs. A clone that filters blobs needs the filter, and its later fetch of
// one blob names the blob itself, which may belong to a commit that no ref
// holds any more (ADR-0004): so any object id may be a want. No other
// feature that the client could turn on is offered: no ref in a want, no
// packfile url, no object info, no bundle url.
var uploadPackConfig = []string{
	"-c", "protocol.version=2",
	"-c", "uploadpack.allowFilter=true",
	"-c", "uploadpack.allowAnySHA1InWant=true",
	"-c", "uploadpack.allowRefInWant=false",
	"-c", "uploadpack.allowSidebandAll=false",
	"-c", "uploadpack.advertiseBundleURIs=false",
	"-c", "transfer.advertiseObjectInfo=false",
	"-c", "transfer.advertiseSID=false",
	"-c", "uploadpack.keepAlive=5",
	"-c", "pack.threads=2",
}

// isV2 reports a request that speaks git protocol v2. The cache speaks v2
// alone (ADR-0051), so it parses one request shape.
func isV2(r *http.Request) bool {
	return slices.Contains(strings.Split(r.Header.Get("Git-Protocol"), ":"), "version=2")
}

const v2Only = "jr2: the cache speaks git protocol v2 alone; set protocol.version=2 (git 2.26 and later use it)"

// serveInfoRefs is the first request of a fetch: in v2 it gives git's
// capabilities, not the refs. A Repo that the cache does not hold yet is
// cloned first, and the request waits for the clone.
func (s *Server) serveInfoRefs(w http.ResponseWriter, r *http.Request, repo Repo) {
	if r.Method != http.MethodGet {
		http.Error(w, "jr2: GET only", http.StatusMethodNotAllowed)
		return
	}
	switch r.URL.Query().Get("service") {
	case "git-upload-pack":
	case "git-receive-pack":
		http.Error(w, "jr2: a push from a Sandbox is refused; a Machine's push() publishes a branch (ADR-0067)",
			http.StatusForbidden)
		return
	default:
		http.Error(w, "jr2: the cache serves git's smart HTTP fetch alone", http.StatusForbidden)
		return
	}
	if !isV2(r) {
		http.Error(w, v2Only, http.StatusBadRequest)
		return
	}
	if !s.present(repo.Key) {
		f, err := s.askAndRemember(repo, s.opts.Limits.CloneTimeout)
		f.setHeaders(w.Header())
		if err != nil {
			http.Error(w, "jr2: "+err.Error(), http.StatusBadGateway)
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	cmd := s.command(ctx, "", []string{"GIT_PROTOCOL=version=2"},
		append(uploadPackConfig, "upload-pack", "--strict", "--stateless-rpc", "--advertise-refs", s.repoDir(repo.Key))...)
	var out, errs limitedBuffer
	out.limit, errs.limit = 1<<20, errorTextLimit
	cmd.Stdout, cmd.Stderr = &out, &errs
	if err := cmd.Run(); err != nil {
		s.log(append([]any{keyAction, "advertise-refs", keyRepo, repo.Key, "error", err}, logline.Parts("stderr", errs.String())...)...)
		http.Error(w, "jr2: the cache could not read the Repo", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/x-git-upload-pack-advertisement")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(out.Bytes())
}

// serveUploadPack is one command of a v2 fetch: `ls-refs` or `fetch`. The
// request is read whole, within its bounds, and checked line by line before
// git reads it.
func (s *Server) serveUploadPack(w http.ResponseWriter, r *http.Request, repo Repo) {
	if r.Method != http.MethodPost {
		http.Error(w, "jr2: POST only", http.StatusMethodNotAllowed)
		return
	}
	if !isV2(r) {
		http.Error(w, v2Only, http.StatusBadRequest)
		return
	}
	if r.Header.Get("Content-Type") != "application/x-git-upload-pack-request" {
		http.Error(w, "jr2: the body is not a git upload-pack request", http.StatusUnsupportedMediaType)
		return
	}
	body, err := s.readBody(w, r)
	if err != nil {
		http.Error(w, "jr2: "+err.Error(), http.StatusRequestEntityTooLarge)
		return
	}
	req, err := parseRequest(body, s.opts.Limits)
	if err != nil {
		http.Error(w, "jr2: the request is refused: "+err.Error(), http.StatusBadRequest)
		return
	}
	stale := ""
	switch req.command {
	case v2LsRefs:
		// The fetch is the ask (ADR-0053): the refs that a Sandbox reads are
		// the remote's now, or the cache's with the reason.
		f, err := s.askAndRemember(repo, s.opts.Limits.AskBudget)
		f.setHeaders(w.Header())
		stale = f.line
		if err != nil {
			http.Error(w, "jr2: "+err.Error(), http.StatusBadGateway)
			return
		}
		s.served(repo)
	case v2Fetch:
		// A fetch after ls-refs reads the line of the ask that ls-refs made.
		// A fetch of an object that the cache does not hold, as a lazy
		// fetch of a blob that a newer remote commit added, asks first.
		stale = s.lastStale(repo.Key)
		if !s.present(repo.Key) || !s.holdsAll(r.Context(), repo.Key, req.wants) {
			f, err := s.askAndRemember(repo, s.opts.Limits.AskBudget)
			f.setHeaders(w.Header())
			stale = f.line
			if err != nil {
				http.Error(w, "jr2: "+err.Error(), http.StatusBadGateway)
				return
			}
		}
	}
	s.runUploadPack(w, r, repo, body, stale)
}

// runUploadPack runs `git upload-pack` on one checked request, bounded in
// time, and streams its answer. A stale line goes on the progress channel at
// the start of the packfile section.
func (s *Server) runUploadPack(w http.ResponseWriter, r *http.Request, repo Repo, body []byte, stale string) {
	ctx, cancel := context.WithTimeout(r.Context(), s.opts.Limits.UploadPack)
	defer cancel()
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Now().Add(s.opts.Limits.UploadPack))
	cmd := s.command(ctx, "", []string{"GIT_PROTOCOL=version=2"},
		append(uploadPackConfig, "upload-pack", "--strict", "--stateless-rpc", s.repoDir(repo.Key))...)
	cmd.Stdin = bytes.NewReader(body)
	var errs limitedBuffer
	errs.limit = errorTextLimit
	cmd.Stderr = &errs
	out, err := cmd.StdoutPipe()
	if err != nil {
		http.Error(w, "jr2: the cache could not start git", http.StatusInternalServerError)
		return
	}
	if err := cmd.Start(); err != nil {
		http.Error(w, "jr2: the cache could not start git", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/x-git-upload-pack-result")
	w.Header().Set("Cache-Control", "no-cache")
	fw := flushWriter{w: w, rc: rc}
	copyErr := copyAnswer(fw, out, stale)
	if copyErr != nil {
		// The caller stopped reading, or its time ran out: stop git.
		cancel()
	}
	if err := cmd.Wait(); err != nil && copyErr == nil {
		s.log(append([]any{keyAction, "upload-pack", keyRepo, repo.Key, "error", err}, logline.Parts("stderr", cut(errs.String()))...)...)
	}
}

// flushWriter sends each write at once, so git's progress and keep-alive
// reach the caller as git writes them.
type flushWriter struct {
	w  io.Writer
	rc *http.ResponseController
}

func (f flushWriter) Write(p []byte) (int, error) {
	n, err := f.w.Write(p)
	if err == nil {
		err = f.rc.Flush()
	}
	return n, err
}

// copyAnswer copies upload-pack's answer. With a stale line, it reads the
// answer's pkt-lines to the `packfile` section header, writes the line on
// the progress channel (band 2), and copies the rest as it is.
func copyAnswer(dst io.Writer, src io.Reader, stale string) error {
	if stale == "" {
		_, err := io.Copy(dst, src)
		return err
	}
	br := bufio.NewReaderSize(src, 65536)
	for {
		head, err := br.Peek(4)
		if err != nil {
			_, cerr := io.Copy(dst, br)
			return cerr
		}
		n, perr := strconv.ParseUint(string(head), 16, 16)
		if perr != nil {
			_, cerr := io.Copy(dst, br)
			return cerr
		}
		size := max(int(n), 4)
		pkt := make([]byte, size)
		if _, err := io.ReadFull(br, pkt); err != nil {
			_, _ = dst.Write(pkt)
			return err
		}
		if _, err := dst.Write(pkt); err != nil {
			return err
		}
		if string(pkt[4:]) == "packfile\n" {
			if _, err := dst.Write(pktLine("\x02" + stale + "\n")); err != nil {
				return err
			}
			_, err := io.Copy(dst, br)
			return err
		}
	}
}

// pktLine frames one line of git's protocol.
func pktLine(payload string) []byte {
	if len(payload) > 65516 {
		payload = payload[:65515] + "\n"
	}
	return []byte(fmt.Sprintf("%04x%s", len(payload)+4, payload))
}

// readBody reads a request body whole, at most MaxBody bytes before and
// after a gzip, within BodyRead.
func (s *Server) readBody(w http.ResponseWriter, r *http.Request) ([]byte, error) {
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(s.opts.Limits.BodyRead))
	limit := s.opts.Limits.MaxBody
	var src io.Reader = http.MaxBytesReader(w, r.Body, limit)
	switch r.Header.Get("Content-Encoding") {
	case "", "identity":
	case "gzip", "x-gzip":
		zr, err := gzip.NewReader(src)
		if err != nil {
			return nil, fmt.Errorf("the gzip body does not read: %v", err)
		}
		defer func() { _ = zr.Close() }()
		src = zr
	default:
		return nil, errors.New("the body's encoding is not gzip")
	}
	body, err := io.ReadAll(io.LimitReader(src, limit+1))
	if err != nil {
		return nil, fmt.Errorf("the body does not read within %d bytes and %s: %v", limit, s.opts.Limits.BodyRead, err)
	}
	if int64(len(body)) > limit {
		return nil, fmt.Errorf("the body is larger than %d bytes", limit)
	}
	// The answer may take long; the read deadline was for the body.
	_ = http.NewResponseController(w).SetReadDeadline(time.Time{})
	return body, nil
}

// request is a checked v2 request.
type request struct {
	command string
	wants   []string
}

var (
	filterSpec  = regexp.MustCompile(`^(blob:none|blob:limit=[0-9]{1,15}[kmg]?)$`)
	decimal     = regexp.MustCompile(`^[0-9]{1,10}$`)
	objectFmt   = map[string]int{"sha1": 40, hashSHA256: 64}
	fetchFlags  = map[string]bool{"done": true, "thin-pack": true, "no-progress": true, "include-tag": true, "ofs-delta": true, "deepen-relative": true, "wait-for-done": true}
	lsRefsFlags = map[string]bool{"peel": true, "symrefs": true, "unborn": true}
)

// maxRefPrefixes bounds the `ref-prefix` lines of one ls-refs.
const maxRefPrefixes = 1024

// parseRequest checks a v2 request whole: its framing, its command, each
// capability and each argument, by shape and by count. What git would do
// with a line that this check does not know is never asked: such a line is
// refused.
//
//nolint:gocyclo // one check for each line that a v2 request may hold
func parseRequest(body []byte, lim Limits) (request, error) {
	var req request
	lines, err := pktLines(body, lim.MaxLines)
	if err != nil {
		return req, err
	}
	if len(lines) == 0 || lines[len(lines)-1].kind != pktFlush {
		return req, errors.New("the request does not end with a flush")
	}
	if lines[0].kind != pktData {
		return req, errors.New("the request does not start with a command")
	}
	cmd, ok := strings.CutPrefix(lines[0].text, "command=")
	if !ok || (cmd != v2LsRefs && cmd != v2Fetch) {
		return req, fmt.Errorf("the command %q is not ls-refs or fetch", lines[0].text)
	}
	req.command = cmd
	idLen := 40
	i := 1
	for ; i < len(lines) && lines[i].kind == pktData; i++ {
		k, v, _ := strings.Cut(lines[i].text, "=")
		switch k {
		case "agent", "session-id":
			if len(v) > 256 {
				return req, fmt.Errorf("the capability %s is longer than 256 bytes", k)
			}
		case "object-format":
			n, ok := objectFmt[v]
			if !ok {
				return req, fmt.Errorf("the object format %q is not sha1 or sha256", v)
			}
			idLen = n
		default:
			return req, fmt.Errorf("the capability %q is not one that the cache takes", k)
		}
	}
	// The arguments follow a delimiter; a request with none ends here.
	if lines[i].kind == pktDelim {
		i++
	}
	wants, haves, prefixes := 0, 0, 0
	for ; i < len(lines)-1; i++ {
		if lines[i].kind != pktData {
			return req, errors.New("the request has a second section")
		}
		k, v, hasValue := strings.Cut(lines[i].text, " ")
		if !hasValue {
			if (cmd == v2Fetch && fetchFlags[k]) || (cmd == v2LsRefs && lsRefsFlags[k]) {
				continue
			}
			return req, fmt.Errorf("the argument %q is not one that the cache takes", k)
		}
		if cmd == v2LsRefs {
			if k != "ref-prefix" {
				return req, fmt.Errorf("the argument %q is not one that the cache takes", k)
			}
			if prefixes++; prefixes > maxRefPrefixes || len(v) > 1024 || !printable(v) {
				return req, errors.New("a ref-prefix is too long, not printable, or one too many")
			}
			continue
		}
		switch k {
		case "want":
			if wants++; wants > lim.MaxWants {
				return req, fmt.Errorf("more than %d wants", lim.MaxWants)
			}
			if !isID(v, idLen) {
				return req, fmt.Errorf("the want %q is not an object id", v)
			}
			req.wants = append(req.wants, v)
		case "have":
			if haves++; haves > lim.MaxHaves {
				return req, fmt.Errorf("more than %d haves", lim.MaxHaves)
			}
			if !isID(v, idLen) {
				return req, fmt.Errorf("the have %q is not an object id", v)
			}
		case "shallow":
			if !isID(v, idLen) {
				return req, fmt.Errorf("the shallow %q is not an object id", v)
			}
		case "deepen", "deepen-since":
			if !decimal.MatchString(v) {
				return req, fmt.Errorf("the %s %q is not a number", k, v)
			}
		case "deepen-not":
			if !validRefName(v) {
				return req, fmt.Errorf("the deepen-not %q is not a ref name", v)
			}
		case "filter":
			if !filterSpec.MatchString(v) {
				return req, fmt.Errorf("the filter %q is not blob:none or blob:limit=<n>", v)
			}
		default:
			return req, fmt.Errorf("the argument %q is not one that the cache takes", k)
		}
	}
	if cmd == v2Fetch && wants == 0 {
		return req, errors.New("a fetch with no want")
	}
	return req, nil
}

func isID(v string, n int) bool {
	if len(v) != n {
		return false
	}
	_, err := hex.DecodeString(v)
	return err == nil && strings.ToLower(v) == v
}

func printable(v string) bool {
	for i := 0; i < len(v); i++ {
		if v[i] < 0x21 || v[i] > 0x7e {
			return false
		}
	}
	return true
}

// validRefName is git's check-ref-format for a full name, plus a bound on
// its length and a set of characters with no glob and no escape.
func validRefName(ref string) bool {
	if len(ref) > 255 || !strings.HasPrefix(ref, "refs/") || !printable(ref) {
		return false
	}
	if strings.ContainsAny(ref, "\\~^:?*[ ") || strings.Contains(ref, "..") || strings.Contains(ref, "@{") ||
		strings.Contains(ref, "//") || strings.HasSuffix(ref, "/") || strings.HasSuffix(ref, ".") {
		return false
	}
	for c := range strings.SplitSeq(ref, "/") {
		if c == "" || strings.HasPrefix(c, ".") || strings.HasSuffix(c, ".lock") {
			return false
		}
	}
	return true
}

type pktKind int

const (
	pktData pktKind = iota
	pktFlush
	pktDelim
)

type pkt struct {
	kind pktKind
	text string
}

// pktLines splits a body into pkt-lines, at most max lines. A data line
// loses one trailing newline. A line with a control character, a length
// that is not 4 hex digits, a response-end, or bytes after the last flush
// is refused.
func pktLines(body []byte, maxLines int) ([]pkt, error) {
	var out []pkt
	for len(body) > 0 {
		if len(out) >= maxLines {
			return nil, fmt.Errorf("more than %d lines", maxLines)
		}
		if len(body) < 4 {
			return nil, errors.New("a pkt-line is cut short")
		}
		n, err := strconv.ParseUint(string(body[:4]), 16, 16)
		if err != nil || strings.ToLower(string(body[:4])) != string(body[:4]) {
			return nil, errors.New("a pkt-line length is not 4 hex digits")
		}
		switch {
		case n == 0:
			out = append(out, pkt{kind: pktFlush})
			body = body[4:]
			if len(body) > 0 {
				return nil, errors.New("bytes follow the flush")
			}
			continue
		case n == 1:
			out = append(out, pkt{kind: pktDelim})
			body = body[4:]
			continue
		case n < 5 || int(n) > len(body):
			return nil, errors.New("a pkt-line length is out of range")
		}
		text := strings.TrimSuffix(string(body[4:n]), "\n")
		for i := 0; i < len(text); i++ {
			if text[i] < 0x20 || text[i] == 0x7f {
				return nil, errors.New("a pkt-line holds a control character")
			}
		}
		out = append(out, pkt{kind: pktData, text: text})
		body = body[n:]
	}
	return out, nil
}

// holdsAll reports that the Repo's bare repository holds each object.
func (s *Server) holdsAll(ctx context.Context, key string, ids []string) bool {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	cmd := s.command(ctx, s.repoDir(key), nil, "cat-file", "--batch-check=%(objectname)", "--buffer")
	cmd.Stdin = strings.NewReader(strings.Join(ids, "\n") + "\n")
	var out limitedBuffer
	out.limit = outputLimit
	cmd.Stdout = &out
	if cmd.Run() != nil {
		return false
	}
	return !strings.Contains(out.String(), " missing")
}

// askAndRemember asks and keeps the stale line for the fetch that follows
// the ls-refs of the same `git fetch`.
func (s *Server) askAndRemember(repo Repo, budget time.Duration) (freshness, error) {
	f, err := s.ask(repo, budget)
	if err == nil {
		s.staleMu.Lock()
		if f.line == "" {
			delete(s.stale, repo.Key)
		} else {
			s.stale[repo.Key] = f.line
		}
		s.staleMu.Unlock()
	}
	return f, err
}

func (s *Server) lastStale(key string) string {
	s.staleMu.Lock()
	defer s.staleMu.Unlock()
	return s.stale[key]
}
