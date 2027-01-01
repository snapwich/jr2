// Package httpkind runs the `http` kind (ADR-0068): one request, built in the Effector from the
// definition's parts and the secrets it holds, to a host the definition fixed.
//
// Every outcome is output (ADR-0067): `response` (a status came back), `unreachable` (nothing
// was sent: the name did not resolve, the connection or TLS failed), `refused` (the Effector
// refused it before anything was sent — a path segment that is empty or has a part `.` or `..`, a
// query parameter that the definition's url has, a file body with another sha256 than the expected
// one, a host no Effect placed here names), and `unknown` (it may have been sent, and no answer came). A defect
// of jr2 or config — a secret this Effector does not hold — is no outcome: the server refuses
// the request before it starts.
package httpkind

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"maps"
	"mime"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/snapwich/jr2/packages/custodian/internal/dialguard"
	"github.com/snapwich/jr2/packages/custodian/internal/guestwire"
	"github.com/snapwich/jr2/packages/custodian/internal/secrets"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// Runner runs http Effects for one Effector.
type Runner struct {
	// Held gives what the Effector holds: a request takes it once.
	Held   secrets.Source
	Config *secrets.Config
	// Roots is the trust: the system roots plus the instance's caBundle (ADR-0020).
	Roots *x509.CertPool
	// Guard judges each address that a call dials (ADR-0059). nil is the zero Guard; a test sets
	// its loopback as exempt.
	Guard *dialguard.Guard
	// Sandbox is the Sandbox's guest agent, in the Effector of a Workspace's Custodian (ADR-0068): a
	// file body is read from it, as data, by the safe stream read. nil in the Instance Effector,
	// which has no Worktree.
	Sandbox func(ctx context.Context) (*guestwire.Conn, error)
	// SandboxRoot is the work root in the Sandbox. Default guestwire.WorkRoot (/work); a test sets
	// its own.
	SandboxRoot string
	// MaxFileBody bounds the bytes of a file body, and the bytes of all file bodies that are held at
	// one time. Default DefaultMaxFileBody.
	MaxFileBody int64
	// Scratch is a folder of the Effector's own on disk, where a file body is held whole before it is
	// sent (ADR-0067). Default the folder for temporary files of the system.
	Scratch string

	held room
}

// FileBodies says whether this Runner can send a file body: it has a Worktree to read.
func (r *Runner) FileBodies() bool { return r.Sandbox != nil }

// Missing names the first secret req names that the Effector does not hold — a defect, refused
// before the Effect starts.
func (r *Runner) Missing(req *wire.StartRequest) string {
	return r.Held().Missing(req.Secrets())
}

// Run sends one request and answers its outcome, scrubbed.
func (r *Runner) Run(ctx context.Context, req *wire.StartRequest) wire.Output {
	built, held := map[string]string{}, r.Held()
	if why := held.Fault(req.Secrets()); why != "" {
		return refused(why)
	}
	out := r.run(ctx, req, held, built)
	s := held.Scrubber.With(built)
	if out.Response != nil {
		// A header's name leaves too. It reached the Effector case-folded, so it is scrubbed with
		// case folded; two names that become one after it keep both values.
		headers := map[string]string{}
		for _, k := range slices.Sorted(maps.Keys(out.Response.Headers)) {
			name, value := s.Folded(k), s.String(out.Response.Headers[k])
			if prev, ok := headers[name]; ok {
				value = prev + ", " + value
			}
			headers[name] = value
		}
		out.Response.Headers = headers
		out.Response.ContentType = s.String(out.Response.ContentType)
	}
	out.Reason = s.String(out.Reason)
	return out
}

func refused(reason string) wire.Output {
	return wire.Output{Outcome: wire.OutcomeRefused, Reason: reason + "; nothing was sent"}
}

func (r *Runner) run(ctx context.Context, req *wire.StartRequest, held secrets.Held,
	built map[string]string) wire.Output {
	target, err := r.target(req, held, built)
	if err != nil {
		return refused(err.Error())
	}

	header := http.Header{}
	for _, name := range slices.Sorted(maps.Keys(req.Headers)) {
		value := fill(held, req.Headers[name])
		header.Set(name, value)
		// A header filled from a secret is something the Effector built from it: its value,
		// and every encoding of that value, are scrubbed by the secret's name.
		if carries := firstSecret(req.Headers[name], ""); carries != "" {
			built[value] = carries
		}
	}
	if req.Auth != nil {
		value, carries := authorization(req.Auth, held, built)
		header.Set("Authorization", value)
		built[value] = carries
	}
	// The Effect's timeout bounds the read of a file body from the Sandbox too: a stream that never
	// ends holds the request no longer (ADR-0067).
	ctx, cancel := context.WithTimeout(ctx, time.Duration(req.TimeoutMs)*time.Millisecond)
	defer cancel()
	var body io.Reader
	var file *heldFile
	if req.Body != nil {
		switch {
		case req.Body.JSON != nil:
			body = bytes.NewReader(req.Body.JSON)
			if header.Get("Content-Type") == "" {
				header.Set("Content-Type", "application/json")
			}
		case req.Body.Text != nil:
			body = strings.NewReader(*req.Body.Text)
			if header.Get("Content-Type") == "" {
				header.Set("Content-Type", "text/plain; charset=utf-8")
			}
		case req.Body.File != nil:
			// A Worktree file (a file-body http, ADR-0067): opened beneath the Worktree with no
			// symlink, one link, a regular file, and held whole — anything else is output, with
			// nothing sent.
			if file, err = r.holdFile(ctx, req.Body.File); err != nil {
				return refused(err.Error())
			}
			defer file.drop()
			body = io.NopCloser(file)
			if header.Get("Content-Type") == "" {
				ct := req.Body.File.ContentType
				if ct == "" {
					ct = "application/octet-stream"
				}
				header.Set("Content-Type", ct)
			}
		}
	}

	var connected atomic.Bool
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(httptrace.GotConnInfo) { connected.Store(true) },
	})
	hreq, err := http.NewRequestWithContext(ctx, req.Method, target.String(), body)
	if err != nil {
		return refused(fmt.Sprintf("the request could not be built: %v", err))
	}
	hreq.Header = header
	if file != nil {
		hreq.ContentLength = file.size
	}
	resp, err := r.client().Do(hreq)
	if err != nil {
		if !connected.Load() {
			return wire.Output{Outcome: wire.OutcomeUnreachable, Reason: why(err) + "; nothing was sent"}
		}
		return wire.Output{
			Outcome: wire.OutcomeUnknown,
			Reason:  why(err) + "; the request may have reached the host, and no answer came",
		}
	}
	defer func() { _ = resp.Body.Close() }()
	answer := r.response(resp, req.MaxBody, held, built)
	if file != nil {
		answer.SHA256 = file.sha256
	}
	return wire.Output{Outcome: wire.OutcomeResponse, Response: answer}
}

// target builds the url: the definition's, its secrets filled (percent-encoded), each path
// segment and each query parameter encoded and appended. The host must be one an Effect placed here names.
func (r *Runner) target(req *wire.StartRequest, held secrets.Held, built map[string]string) (*url.URL, error) {
	var raw strings.Builder
	var first string
	for _, part := range req.URL {
		if part.Text != nil {
			raw.WriteString(*part.Text)
			continue
		}
		// A secret sits only in the url's path (ADR-0067): it is encoded as a path segment, which a
		// query or a fragment would read as a different value.
		if strings.ContainsAny(raw.String(), "?#") {
			return nil, errors.New("a secret sits after the url's path, in its query or fragment")
		}
		if first == "" {
			first = *part.Secret
		}
		raw.WriteString(url.PathEscape(held.Values[*part.Secret]))
	}
	base, err := url.Parse(raw.String())
	if err != nil || (base.Scheme != "https" && base.Scheme != "http") || base.Host == "" {
		return nil, errors.New("the url is not an http(s) url with a host")
	}
	if base.User != nil {
		return nil, errors.New("the url carries userinfo")
	}
	// The definition's path is sent as it is written. Only when segments follow is its one
	// trailing "/" the joint, written once.
	var path strings.Builder
	if len(req.Path) > 0 {
		path.WriteString(strings.TrimSuffix(base.EscapedPath(), "/"))
	} else {
		path.WriteString(base.EscapedPath())
	}
	for i, seg := range req.Path {
		if leaves(seg) {
			return nil, fmt.Errorf("path segment %d is %q: a segment is not empty and has no part . or .. between / or \\",
				i, guestwire.Words(seg, 200))
		}
		path.WriteString("/" + url.PathEscape(seg))
	}
	full := base.Scheme + "://" + base.Host + path.String()
	query, err := queryOf(base.RawQuery, req.Query)
	if err != nil {
		return nil, err
	}
	if query != "" {
		full += "?" + query
	}
	u, err := url.Parse(full)
	if err != nil {
		return nil, fmt.Errorf("the url could not be built: %v", err)
	}
	port := 443
	if u.Scheme == "http" {
		port = 80
	}
	if p := u.Port(); p != "" {
		port, err = strconv.Atoi(p)
		if err != nil {
			return nil, errors.New("the url's port is not a number")
		}
	}
	if !r.Config.Allows(u.Scheme, u.Hostname(), port, req.Secrets()) {
		return nil, fmt.Errorf("%s://%s is not a host an Effect placed here names with these secrets", u.Scheme, u.Host)
	}
	if first != "" {
		built[u.String()] = first
		built[full] = first
		// What a server sees of it: the path and query alone — and every encoding of that.
		built[u.RequestURI()] = first
	}
	return u, nil
}

// leaves says whether a segment could change the path that the definition fixed: it is empty, or it
// has a part `.` or `..` when it is split at `/` and `\`. The Effector encodes the segment, but a
// proxy that decodes `..%2F` would leave the definition's url with the Effect's secret (ADR-0067).
func leaves(seg string) bool {
	if seg == "" {
		return true
	}
	parts := strings.FieldsFunc(seg, func(c rune) bool { return c == '/' || c == '\\' })
	return slices.Contains(parts, ".") || slices.Contains(parts, "..")
}

// queryOf is the definition's own query, as it is written, and then each parameter of the run in the
// order of its key, with key and value percent-encoded. A key that the definition's query has is an
// error: a server that reads the last of two would take the run's value for the author's (ADR-0067).
func queryOf(defined string, run map[string]string) (string, error) {
	have := map[string]bool{}
	for _, part := range strings.FieldsFunc(defined, func(c rune) bool { return c == '&' || c == ';' }) {
		key, _, _ := strings.Cut(part, "=")
		if plain, err := url.QueryUnescape(key); err == nil {
			key = plain
		}
		have[key] = true
	}
	var out []string
	if defined != "" {
		out = append(out, defined)
	}
	for _, key := range slices.Sorted(maps.Keys(run)) {
		if have[key] {
			return "", fmt.Errorf("query parameter %q is in the definition's url already", key)
		}
		out = append(out, percent(key)+"="+percent(run[key]))
	}
	return strings.Join(out, "&"), nil
}

// percent encodes a key or a value of a query with a space as %20: a `+` is a space to some servers
// and a plus to others.
func percent(s string) string { return strings.ReplaceAll(url.QueryEscape(s), "+", "%20") }

func fill(held secrets.Held, t wire.Text) string {
	var b strings.Builder
	for _, part := range t {
		if part.Text != nil {
			b.WriteString(*part.Text)
		} else {
			b.WriteString(held.Values[*part.Secret])
		}
	}
	return b.String()
}

// authorization is the header value, and the secret it carries (what a match of it is named).
func authorization(a *wire.Auth, held secrets.Held, built map[string]string) (string, string) {
	switch {
	case a.Bearer != nil:
		return "Bearer " + held.Values[a.Bearer.Secret], a.Bearer.Secret
	case a.Basic != nil:
		name := firstSecret(a.Basic.Password, firstSecret(a.Basic.User, ""))
		pair := []byte(fill(held, a.Basic.User) + ":" + fill(held, a.Basic.Password))
		encodings := []*base64.Encoding{
			base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding,
		}
		for _, enc := range encodings {
			built[enc.EncodeToString(pair)] = name
		}
		return "Basic " + base64.StdEncoding.EncodeToString(pair), name
	default:
		return fill(held, a.Text), firstSecret(a.Text, "")
	}
}

func firstSecret(t wire.Text, fallback string) string {
	for _, part := range t {
		if part.Secret != nil {
			return *part.Secret
		}
	}
	return fallback
}

func (r *Runner) client() *http.Client { return NewClient(r.Roots, r.Guard) }

// NewClient is the client every Effect that calls a host uses (the http kind, and the mcp kind,
// ADR-0079): the system roots plus the instance's caBundle, no proxy from the environment, each
// dial through the dial guard, a new connection for each request, and no redirect followed. The
// host is one that the config names exactly (Config.Allows, or an mcp server's url), so the guard
// reads it as exact: a private address passes, and loopback, link-local and the other fixed ranges
// do not (ADR-0059).
func NewClient(roots *x509.CertPool, guard *dialguard.Guard) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			// No proxy from the environment: the Effector calls the host the definition fixed.
			Proxy:               nil,
			DialContext:         guard.DialContext(nil, dialguard.Exact),
			TLSClientConfig:     &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
			TLSHandshakeTimeout: 30 * time.Second,
			DisableKeepAlives:   true,
			// An answer with longer headers is `unknown`: the request went out. See maxEncodedBody.
			MaxResponseHeaderBytes: MaxHeaderBytes,
		},
		// A redirect is returned as the response, never followed: following it would send the
		// request — and its Authorization — to a host the definition did not fix.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// response reads the answer: every header, and the body when it is text — scrubbed as it streams
// and bounded to maxBody bytes. A body that is not text is never returned: its size and its
// content type are.
func (r *Runner) response(resp *http.Response, maxBody int, held secrets.Held,
	built map[string]string) *wire.Response {
	headers := map[string]string{}
	for name, values := range resp.Header {
		headers[strings.ToLower(name)] = strings.Join(values, ", ")
	}
	out := &wire.Response{Status: resp.StatusCode, Headers: headers, ContentType: resp.Header.Get("Content-Type")}
	reader := bufio.NewReaderSize(resp.Body, 512)
	peek, _ := reader.Peek(512)
	if !isText(out.ContentType, peek) {
		n, _ := io.Copy(io.Discard, reader)
		out.Size = n
		return out
	}
	stream := held.Scrubber.With(built).Stream()
	var body blocks
	chunk := make([]byte, 32*1024)
	var err error
	for {
		var n int
		n, err = reader.Read(chunk)
		out.Size += int64(n)
		if n > 0 && body.size <= maxBody {
			body.add(stream.Write(chunk[:n]))
		}
		if err != nil {
			break
		}
	}
	if body.size <= maxBody {
		body.add(stream.Flush())
	}
	out.Truncated = body.size > maxBody
	if err != nil && !errors.Is(err, io.EOF) {
		// The body stopped before its end (the timeout, a reset): what came is returned, marked.
		out.Truncated = true
	}
	text, whole := body.text(maxBody)
	out.Truncated = out.Truncated || !whole
	out.Body = &text
	return out
}

// maxEncodedBody is the most bytes that a body takes in the JSON of the answer. The Orchestrator
// reads at most 64 MiB of an answer (its MAX_EFFECTOR_ANSWER_BYTES), and one control character of a
// body is six characters of JSON: without this bound a server could make an answer of 16 MiB that the
// Orchestrator does not read, and the status would be lost. The rest is for the headers.
const maxEncodedBody = 48 << 20

// MaxHeaderBytes is the most bytes of headers in an answer, as in the `proxy`. An invalid byte of a
// header is six characters of JSON, and the content type is in the answer two times, so the headers
// take at most 12 MiB beside the body. The Effector counts them for each call in flight (ADR-0068).
const MaxHeaderBytes = 1 << 20

// fits is how many bytes of text, up to a whole character, take at most most bytes of JSON.
func fits(text string, most int) int {
	cost := 0
	for i, c := range text {
		switch {
		case c == '"', c == '\\', c == '\n', c == '\r', c == '\t', c == '\b', c == '\f':
			cost += 2
		case c < 0x20, c == '\u2028', c == '\u2029':
			cost += 6
		default:
			cost += utf8.RuneLen(c)
		}
		if cost > most {
			return i
		}
	}
	return len(text)
}

// isText says whether a body is text: a text/* type, JSON, XML, a form, JavaScript; with no
// Content-Type, what the first bytes sniff as.
func isText(contentType string, peek []byte) bool {
	if contentType == "" {
		if len(peek) == 0 {
			return true
		}
		contentType = http.DetectContentType(peek)
	}
	media, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return false
	}
	switch {
	case strings.HasPrefix(media, "text/"),
		media == "application/json", strings.HasSuffix(media, "+json"),
		media == "application/xml", strings.HasSuffix(media, "+xml"),
		media == "application/x-www-form-urlencoded",
		media == "application/javascript", media == "application/x-ndjson":
		return true
	}
	return false
}

// why is an error in words, without Go's request line (the url is scrubbed anyway).
func why(err error) string {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		err = urlErr.Err
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "the timeout passed"
	}
	return err.Error()
}
