package pushkind

// The Effector's own client of the LFS server's batch API (ADR-0067, ADR-0068): no git-lfs process
// runs in a push. It asks three questions: a download batch before the upload, which tells which
// objects the server holds already (those are not uploaded, and need no local copy); the upload
// itself; and a download batch after it, which confirms that the server holds each object that
// went up. The check is a DOWNLOAD batch: the server holds an object when the answer gives it a
// download action and no error, which the batch API requires of a server. An upload batch would
// not do: that a server gives no upload action for an object it holds is only a SHOULD, and a
// server that always gives one would make every good push `rejected`.
//
// The batch goes to the server that `.lfsconfig` names at the Binding's base, else to the one that
// git-lfs derives from the push url. An https server gets the token only through the credential
// helper, after a 401: the helper answers only the push url's own origin. An ssh server is asked
// as git-lfs asks it (lfs.sshtransfer=negotiate): over the pure SSH protocol (`git-lfs-transfer`,
// lfsssh.go) first, and through the header that `git-lfs-authenticate` gives when the server does
// not speak it. Both go through the call's own ssh command.
//
// Each dial goes through the dial guard (dialguard.Guard.DialContext, ADR-0059). The LFS server's
// host is named exactly only when it is the push url's own host, and for an http(s) push url only
// at the push url's own port. The host of an href is the
// server's word: it is named exactly only when it is the push url's own host and port. An href
// with an address that has a zone, or
// at the Instance's Repo cache, is refused before any dial: the cache is never a target of an
// upload. A redirect of an upload keeps its scheme, and one that carries a credential (its
// action's header, or the token) goes to no other host. Each answer that the Effector reads is bounded (lfsAnswerMax,
// lfsErrorMax), and so is each count (the objects of an answer, the objects of a push).

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/dialguard"
	"github.com/snapwich/jr2/packages/custodian/internal/gitclean"
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/secrets"
)

// lfsMediaType is the media type of the batch API.
const lfsMediaType = "application/vnd.git-lfs+json"

// lfsBatchSize is how many objects one batch request names, as git-lfs's default.
const lfsBatchSize = 100

// lfsAnswerMax bounds the bytes of one batch answer that are read. A longer answer is refused,
// not cut: the bytes after the bound would change what it says.
const lfsAnswerMax = 16 << 20

// lfsErrorMax bounds the bytes of the answer of an href (a PUT, a verify) that are read: only its
// status and its message are used.
const lfsErrorMax = 64 << 10

// lfsRedirectsMax bounds the redirects of one request to an href.
const lfsRedirectsMax = 3

// lfsActionHeadersMax bounds the headers of one action. A server gives an action one to a few
// headers (an Authorization, a few signed `x-amz-*` headers); each value is a credential that the
// scrubber holds in each of its forms.
const lfsActionHeadersMax = 32

// lfsHeaderNameMax bounds the bytes of the name of a header of an action: a name is a short token.
const lfsHeaderNameMax = 256

// lfsHeaderValueMax bounds the bytes of the value of a header of an action. Common servers refuse
// a header line above 8 to 16 KiB, so a longer value cannot be a credential that the href takes.
const lfsHeaderValueMax = 16 << 10

// lfsBuiltFormsMax bounds the bytes that the scrubber holds for the action header values that one
// push registers (scrubCost): each distinct value is held in each of its forms (scrub.Forms),
// which take about 8 times the bytes of a token and up to about 150 times the bytes of a value
// // that is not ASCII, and each form costs scrubFormCost more. 32 MiB holds a token for each batch
// of lfsObjectsMax objects, or a `Bearer` token of about 80 bytes for each object. At the bound,
// the scrubber of the push takes about 40 to 55 MiB of the Effector's memory after a collection.
// A test changes it.
var lfsBuiltFormsMax = 32 << 20

// lfsAPI is the batch API of one LFS server: its url, and the headers that git-lfs-authenticate
// gave for it.
type lfsAPI struct {
	href   string
	header map[string]string
	// authenticated: git-lfs-authenticate gave href and header, so the push is ssh and holds no
	// token, and a refusal is of that header.
	authenticated bool
}

// lfsState is what a download batch answer says of one object.
type lfsState struct {
	// held: the answer gives the object a download action and no error, so the server holds it.
	held bool
	// why is the server's error for the object, or "".
	why string
}

// lfsAction is one action of a batch answer: where to send, and the headers that go with it.
type lfsAction struct {
	Href   string            `json:"href"`
	Header map[string]string `json:"header"`
}

// lfsAnswer is one object of a batch answer.
type lfsAnswer struct {
	Oid     string                `json:"oid"`
	Size    int64                 `json:"size"`
	Actions map[string]*lfsAction `json:"actions"`
	Error   *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

// lfsServerOf is the LFS server of the push: endpoint, which `.lfsconfig` names, else the push
// url's, as git-lfs finds it. An http(s) server is its url, and a url that git-lfs derives gets
// `.git/info/lfs`. It answers the scheme and, for an http(s) server, its batch API.
func (c *call) lfsServerOf(endpoint string) (string, string, *lfsAPI, error) {
	raw := endpoint
	if raw == "" {
		raw = strings.TrimSpace(c.spec.URL)
	}
	scheme, _, ok := lfsURLParts(raw)
	if !ok {
		return "", "", nil, errors.New("the LFS server could not be found from the push url")
	}
	switch scheme {
	case gitclean.SchemeHTTPS, gitclean.SchemeHTTP:
		href := strings.TrimSuffix(raw, "/")
		if endpoint == "" {
			if !strings.HasSuffix(href, ".git") {
				href += ".git"
			}
			href += "/info/lfs"
		}
		return scheme, raw, &lfsAPI{href: href}, nil
	case gitclean.SchemeSSH:
		return scheme, raw, nil, nil
	}
	return "", "", nil, fmt.Errorf("the LFS server's scheme %q is not one jr2 uploads over", scheme)
}

// lfsHeld asks the LFS server which of objects it holds: per oid, what a download batch answer
// says of it. An object that an answer leaves out has no entry. Each call opens its own session,
// so a header of git-lfs-authenticate that expires during a long upload is not used again.
func (c *call) lfsHeld(ctx context.Context, endpoint string, objects []lfsObject) (map[string]lfsState, error) {
	scheme, raw, api, err := c.lfsServerOf(endpoint)
	if err != nil {
		return nil, err
	}
	if scheme == gitclean.SchemeSSH {
		return c.lfsHeldSSH(ctx, raw, objects)
	}
	return c.lfsStates(ctx, api, objects)
}

// lfsUpload uploads objects, which the call's repository holds, to the LFS server.
func (c *call) lfsUpload(ctx context.Context, endpoint string, objects []lfsObject) error {
	scheme, raw, api, err := c.lfsServerOf(endpoint)
	if err != nil {
		return err
	}
	if scheme == gitclean.SchemeSSH {
		return c.lfsUploadSSH(ctx, raw, objects)
	}
	return c.lfsUploadHTTP(ctx, api, objects)
}

// lfsHeldSSH asks an ssh LFS server as git-lfs negotiates (lfs.sshtransfer=negotiate): over
// `git-lfs-transfer` when the server speaks it, else over https with the headers that
// `git-lfs-authenticate` gives.
func (c *call) lfsHeldSSH(ctx context.Context, raw string, objects []lfsObject) (map[string]lfsState, error) {
	states := map[string]lfsState{}
	api, err := c.overSSH(ctx, raw, "download", func(session *lfsTransfer) error {
		for chunk := range slices.Chunk(objects, lfsBatchSize) {
			answer, err := session.batch(chunk)
			if err != nil {
				return err
			}
			maps.Copy(states, answer)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if api == nil {
		return states, nil
	}
	return c.lfsStates(ctx, api, objects)
}

// lfsUploadSSH uploads to an ssh LFS server as git-lfs negotiates: put-object and verify-object
// over `git-lfs-transfer` when the server speaks it, else over https with the headers that
// `git-lfs-authenticate` gives.
func (c *call) lfsUploadSSH(ctx context.Context, raw string, objects []lfsObject) error {
	api, err := c.overSSH(ctx, raw, "upload", func(session *lfsTransfer) error {
		for chunk := range slices.Chunk(objects, lfsBatchSize) {
			actions, err := session.batchActions(chunk)
			if err != nil {
				return err
			}
			for _, o := range chunk {
				list, ok := actions[o.oid]
				switch {
				case !ok:
					return fmt.Errorf("the server's batch answer left out %s", o.name())
				case !slices.Contains(list, "upload"):
					// The server holds it: the check after the upload confirms it.
					continue
				}
				if err := session.putObject(o, c.stagedFile(o)); err != nil {
					return fmt.Errorf("%s: %w", o.name(), err)
				}
				if err := session.verifyObject(o); err != nil {
					return fmt.Errorf("%s: %w", o.name(), err)
				}
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if api == nil {
		return nil
	}
	return c.lfsUploadHTTP(ctx, api, objects)
}

// overSSH runs use over a `git-lfs-transfer <path> <operation>` session on the ssh server, and
// answers nil. When the server does not speak the pure SSH protocol, it runs
// `git-lfs-authenticate <path> <operation>` and answers the batch API that it gives: the caller
// asks it over https.
func (c *call) overSSH(ctx context.Context, raw, operation string, use func(*lfsTransfer) error) (*lfsAPI, error) {
	if c.sshCommand == "" {
		return nil, errors.New("the LFS server is ssh, and the push has no ssh credential")
	}
	target, err := parseSSHTarget(raw)
	if err != nil {
		return nil, err
	}
	session, transferErr := c.openTransfer(ctx, target, operation)
	if transferErr == nil {
		defer session.close()
		if err := use(session); err != nil {
			if ctx.Err() != nil {
				return nil, errors.New("git-lfs-transfer on the LFS server did not answer: the timeout passed")
			}
			return nil, errors.New("git-lfs-transfer on the LFS server: " + err.Error())
		}
		return nil, nil
	}
	if ctx.Err() != nil {
		return nil, errors.New("the LFS server did not answer: the timeout passed")
	}
	// ssh's lines of the failed session go into its error, not into the next call's reason.
	if line := c.takeSSHLine(); line != "" {
		transferErr = fmt.Errorf("%w (ssh: %s)", transferErr, line)
	}
	api, err := c.lfsAuthenticate(ctx, target, operation)
	if err != nil {
		return nil, fmt.Errorf("%w; before it, git-lfs-transfer failed: %s", err, transferErr.Error())
	}
	return api, nil
}

// stagedFile is the file of o in the call's own store, where stageLFS copied it.
func (c *call) stagedFile(o lfsObject) string {
	return filepath.Join(c.repo.Dir, lfsRel(o.oid))
}

// sshTarget is the ssh destination, port and path of an ssh LFS server.
type sshTarget struct{ dest, port, path string }

// parseSSHTarget reads an ssh url, `ssh://` or scp-like.
func parseSSHTarget(raw string) (sshTarget, error) {
	var t sshTarget
	if strings.Contains(raw, "://") {
		u, err := url.Parse(raw)
		if err != nil {
			return t, errors.New("the LFS server's ssh url could not be read")
		}
		t = sshTarget{dest: u.Hostname(), port: u.Port(), path: u.Path}
		if u.User != nil && u.User.Username() != "" {
			t.dest = u.User.Username() + "@" + t.dest
		}
	} else {
		t.dest, t.path, _ = strings.Cut(raw, ":")
	}
	// The path goes to the remote shell unquoted, as git-lfs sends it; a path of other characters
	// is refused, so the remote shell reads it as one word.
	if strings.HasPrefix(t.dest, "-") || !sshPath.MatchString(t.path) || (t.port != "" && !isDigits(t.port)) {
		return t, errors.New("the LFS server's ssh url is not one jr2 runs ssh to")
	}
	return t, nil
}

// args are ssh's arguments after its command: the port, the destination, and the remote command.
func (t sshTarget) args(command, operation string) []string {
	var args []string
	if t.port != "" {
		args = append(args, "-p", t.port)
	}
	return append(args, t.dest, command, t.path, operation)
}

// sshArgv runs the call's ssh command with args: git runs core.sshCommand through the shell, and
// so does this, with the args after it.
func (c *call) sshArgv(args []string) []string {
	return append([]string{"sh", "-c", c.sshCommand + ` "$@"`, "ssh"}, args...)
}

// authenticateMax bounds the answer of git-lfs-authenticate that is read: an href and a few
// headers.
const authenticateMax = 64 << 10

// lfsAuthenticate runs `git-lfs-authenticate <path> <operation>` on the ssh server, with the
// call's own ssh command (its key, its known hosts, batch mode), and reads the href and the
// headers that it answers. Each value of a header is a credential: the scrubber gets it.
func (c *call) lfsAuthenticate(ctx context.Context, t sshTarget, operation string) (*lfsAPI, error) {
	out, err := gitclean.Exec(ctx, c.repo, nil, c.sshArgv(t.args("git-lfs-authenticate", operation))...)
	if err != nil {
		reason, _ := c.failure(stderrOf(err), ctx)
		return nil, errors.New("git-lfs-authenticate on the LFS server failed: " + reason)
	}
	if len(out) > authenticateMax {
		return nil, fmt.Errorf("git-lfs-authenticate on the LFS server answered more than %d bytes", authenticateMax)
	}
	var answer struct {
		Href   string            `json:"href"`
		Header map[string]string `json:"header"`
	}
	if err := json.Unmarshal(out, &answer); err != nil || answer.Href == "" {
		return nil, errors.New("git-lfs-authenticate on the LFS server gave no href")
	}
	for _, v := range answer.Header {
		c.addBuilt(v, c.authenticateName())
	}
	if s, _, ok := lfsURLParts(answer.Href); !ok || (s != gitclean.SchemeHTTPS && s != gitclean.SchemeHTTP) {
		return nil, errors.New("git-lfs-authenticate on the LFS server gave an href that is not http(s)")
	}
	return &lfsAPI{href: strings.TrimSuffix(answer.Href, "/"), header: answer.Header, authenticated: true}, nil
}

// authenticateName is the scrubber's name of what git-lfs-authenticate gave:
// `git:<entry's directory>/git-lfs-authenticate`.
func (c *call) authenticateName() string {
	return "git:" + c.pushDir(func(a *secrets.GitAuth) string { return a.SSHKey }) + "/git-lfs-authenticate"
}

// pushDir is the directory of the entry's push credential that dir reads, or "push" when the
// entry names none.
func (c *call) pushDir(dir func(*secrets.GitAuth) string) string {
	if c.entry != nil && c.entry.Push != nil && dir(c.entry.Push) != "" {
		return dir(c.entry.Push)
	}
	return "push"
}

// addBuilt registers a value that a server gave as a credential with the scrubber: the whole
// value, and the part after its scheme (`Basic x`, `RemoteAuth x`). A value shorter than
// scrub.MinLength would match ordinary text, so it is not registered.
func (c *call) addBuilt(value, name string) {
	for _, part := range builtParts(value) {
		c.built[part] = name
	}
}

// builtParts are the parts of a credential value that the scrubber holds: the whole value, and the
// part after its scheme, each when it is at least scrub.MinLength bytes.
func builtParts(value string) []string {
	var parts []string
	if len(value) >= scrub.MinLength {
		parts = append(parts, value)
	}
	if _, rest, ok := strings.Cut(value, " "); ok && len(rest) >= scrub.MinLength {
		parts = append(parts, rest)
	}
	return parts
}

// addActionHeaders registers the header values of an action with the scrubber, as addBuilt does,
// after it checks them against the bounds: at most lfsActionHeadersMax headers, each name at most
// lfsHeaderNameMax bytes and each value at most lfsHeaderValueMax bytes, and at most
// lfsBuiltFormsMax bytes in the scrubber for the distinct values of the whole push. A header above a
// bound is refused and not cut: a cut value is a credential that the scrubber does not hold. The
// text of a refusal names no header, since a name or a value can carry the credential.
func (c *call) addActionHeaders(header map[string]string) error {
	if len(header) > lfsActionHeadersMax {
		return fmt.Errorf("it gives %d headers, more than the %d that jr2 sends with one action",
			len(header), lfsActionHeadersMax)
	}
	for k, v := range header {
		switch {
		case len(k) > lfsHeaderNameMax:
			return fmt.Errorf("it gives a header name of more than %d bytes", lfsHeaderNameMax)
		case len(v) > lfsHeaderValueMax:
			return fmt.Errorf("it gives a header value of more than %d bytes", lfsHeaderValueMax)
		}
	}
	for _, v := range header {
		for _, part := range builtParts(v) {
			if _, ok := c.built[part]; ok {
				continue
			}
			c.builtForms += scrubCost(part)
			if c.builtForms > lfsBuiltFormsMax {
				return fmt.Errorf("the batch answers of this push give more header values than the scrubber "+
					"holds for one push (%d bytes)", lfsBuiltFormsMax)
			}
			c.built[part] = "lfs:action-header"
		}
	}
	return nil
}

// scrubCost is the bytes that the scrubber holds for value: the bytes of each of its forms and
// scrubFormCost for each form.
func scrubCost(value string) int {
	n := 0
	for _, f := range scrub.Forms(value) {
		n += len(f) + scrubFormCost
	}
	return n
}

// scrubFormCost is the bytes that the scrubber holds for one form in addition to the form's own
// bytes: its struct in the sorted slice (32 bytes) and the free half of that slice as it grows, the
// entry of the map that With fills, and the share of the value's entry in the call's built map.
// A short value has many short forms, so without this cost a push of short values held about 7
// times the bound.
const scrubFormCost = 128

func isDigits(s string) bool {
	return s != "" && strings.Trim(s, "0123456789") == ""
}

// sshPath is a repository path that the remote shell reads as one word.
var sshPath = regexp.MustCompile(`^[A-Za-z0-9._~/@+][A-Za-z0-9._~/@+-]*$`)

// lfsStates asks the server about each object, in batches, and answers what the answer says of
// each oid. An object that an answer leaves out has no entry.
func (c *call) lfsStates(ctx context.Context, api *lfsAPI, objects []lfsObject) (map[string]lfsState, error) {
	client := c.lfsClient(c.apiExact)
	states := map[string]lfsState{}
	auth := ""
	for chunk := range slices.Chunk(objects, lfsBatchSize) {
		answer, err := c.lfsBatch(ctx, client, api, "download", chunk, &auth)
		if err != nil {
			return nil, err
		}
		maps.Copy(states, lfsParse(answer))
	}
	return states, nil
}

// lfsUploadHTTP uploads objects through the batch API, in batches: for each object that an upload
// batch answer gives an `upload` action, a PUT of its bytes, then a POST to its `verify` action
// when it has one. An object with no upload action is one that the server holds: the check after
// the upload confirms it.
func (c *call) lfsUploadHTTP(ctx context.Context, api *lfsAPI, objects []lfsObject) error {
	batches := c.lfsClient(c.apiExact)
	hrefs := c.lfsClient(c.hrefExact)
	hrefs.CheckRedirect = c.checkRedirect
	auth := ""
	// The hrefs of a batch answer get the push token only when the batch API is under the push url's
	// own path: the hrefs of another server, which an `.lfsconfig` of the Agent's commit can name,
	// could send it to any path of the origin (ADR-0051).
	own := c.underPushPath(api.href + "/objects/batch")
	for chunk := range slices.Chunk(objects, lfsBatchSize) {
		answer, err := c.lfsBatch(ctx, batches, api, "upload", chunk, &auth)
		if err != nil {
			return err
		}
		byOid := map[string]lfsAnswer{}
		for _, a := range answer {
			byOid[a.Oid] = a
		}
		for _, o := range chunk {
			a, ok := byOid[o.oid]
			switch {
			case !ok:
				return fmt.Errorf("the server's batch answer left out %s", o.name())
			case a.Error != nil:
				why := fmt.Sprintf("the server answered %d for %s", a.Error.Code, o.name())
				if m := oneLine(a.Error.Message); m != "" {
					why += " (" + m + ")"
				}
				return errors.New(why)
			case a.Actions["upload"] == nil:
				continue
			}
			if err := c.lfsPut(ctx, hrefs, o, a.Actions["upload"], own, &auth); err != nil {
				return err
			}
			if v := a.Actions["verify"]; v != nil {
				if err := c.lfsVerify(ctx, hrefs, o, v, own, &auth); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// lfsPut sends the bytes of o to the href of its upload action.
func (c *call) lfsPut(ctx context.Context, client *http.Client, o lfsObject, up *lfsAction, own bool,
	auth *string) error {
	file := c.stagedFile(o)
	body := func() (io.ReadCloser, error) { return os.Open(file) }
	return c.lfsSend(ctx, client, http.MethodPut, up, body, o.size, "application/octet-stream", own, auth)
}

// lfsVerify posts the oid and the size of o to its verify action, as the batch API states.
func (c *call) lfsVerify(ctx context.Context, client *http.Client, o lfsObject, v *lfsAction, own bool,
	auth *string) error {
	raw, err := json.Marshal(struct {
		Oid  string `json:"oid"`
		Size int64  `json:"size"`
	}{o.oid, o.size})
	if err != nil {
		return err
	}
	body := func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(raw)), nil }
	return c.lfsSend(ctx, client, http.MethodPost, v, body, int64(len(raw)), lfsMediaType, own, auth)
}

// lfsSend sends one request to an action's href with the action's own headers, and reads at most
// lfsErrorMax bytes of its answer. A 401 of an href on the push url's own origin asks the
// credential helper once, and sends again with the pair that it gives; an href on another origin
// gets no token, and nor does an href of a batch API outside the push url's own path (own false).
func (c *call) lfsSend(ctx context.Context, client *http.Client, method string, a *lfsAction,
	body func() (io.ReadCloser, error), size int64, contentType string, own bool, auth *string) error {
	u, err := url.Parse(a.Href)
	if err != nil {
		return errors.New("the server's batch answer names an href that is not a url")
	}
	if err := c.hrefRefusal(u); err != nil {
		return fmt.Errorf("an href of the server's batch answer is refused: %w", err)
	}
	if err := c.addActionHeaders(a.Header); err != nil {
		return fmt.Errorf("an action of the server's batch answer is refused: %w", err)
	}
	target := withoutQueries(a.Href)
	onOrigin := own && c.onPushOrigin(a.Href)
	for attempt := 0; ; attempt++ {
		r, err := body()
		if err != nil {
			return fmt.Errorf("the staged object could not be read: %w", err)
		}
		req, err := http.NewRequestWithContext(ctx, method, a.Href, r)
		if err != nil {
			_ = r.Close()
			return errors.New("the server's batch answer names an href that is not a url")
		}
		req.ContentLength, req.GetBody = size, body
		req.Header.Set("Content-Type", contentType)
		if method == http.MethodPost {
			req.Header.Set("Accept", lfsMediaType)
		}
		for k, v := range a.Header {
			req.Header.Set(k, v)
		}
		sentToken := false
		if *auth != "" && req.Header.Get("Authorization") == "" && onOrigin {
			req.Header.Set("Authorization", *auth)
			sentToken = true
		}
		res, err := client.Do(req)
		if err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return fmt.Errorf("the %s to %s did not finish: the timeout passed", method, target)
			}
			return fmt.Errorf("the %s to %s failed: %s", method, target, withoutQueries(unwrapURLError(err).Error()))
		}
		answer, _ := io.ReadAll(io.LimitReader(res.Body, lfsErrorMax))
		_ = res.Body.Close()
		if res.StatusCode >= 200 && res.StatusCode < 300 {
			return nil
		}
		if res.StatusCode == http.StatusUnauthorized && attempt == 0 && !sentToken && c.holdsToken() &&
			onOrigin && req.Header.Get("Authorization") == "" {
			if *auth == "" {
				*auth = c.lfsCredential(ctx, a.Href)
			}
			if *auth != "" {
				continue
			}
		}
		why := fmt.Sprintf("the %s to %s answered %d", method, target, res.StatusCode) +
			c.hrefRule(res.StatusCode, a.Href, own)
		if m := lfsMessage(answer); m != "" {
			why += " (" + m + ")"
		}
		return errors.New(why)
	}
}

// hrefRule is the rule that an href's refusal names after its status, or "".
func (c *call) hrefRule(status int, href string, own bool) string {
	switch {
	case status == http.StatusUnauthorized && c.holdsToken() && !c.onPushOrigin(href):
		return ": a url on another origin asked for a credential, and " + originRule
	case status == http.StatusUnauthorized && c.holdsToken() && !own:
		return ": a url of an LFS server outside the push url's path asked for a credential, and " + pathRule
	case status == http.StatusUnauthorized, status == http.StatusForbidden:
		return ": the server refused the credential"
	}
	return ""
}

// unwrapURLError is the cause of a *url.Error: its own text repeats the method and the url.
func unwrapURLError(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		return ue.Err
	}
	return err
}

// hrefRefusal says why the Effector sends nothing to u, or nil: a scheme that is not http(s), no
// host, an address with a zone (the dial guard reads the ranges of an address with no zone), or
// the Instance's Repo cache, which is never a target of an upload.
func (c *call) hrefRefusal(u *url.URL) error {
	host := u.Hostname()
	switch {
	case u.Scheme != gitclean.SchemeHTTPS && u.Scheme != gitclean.SchemeHTTP:
		return fmt.Errorf("its scheme %q is not http(s)", u.Scheme)
	case host == "":
		return errors.New("it names no host")
	case zoned(host):
		return fmt.Errorf("it names %s, an address with a zone, which jr2 never dials", host)
	case c.isCacheHost(host):
		return fmt.Errorf("it names %s, the Instance's Repo cache, which is never a target of an upload", host)
	}
	return nil
}

// zoned says whether host is an IP address with a zone (`fe80::1%eth0`).
func zoned(host string) bool {
	a, err := netip.ParseAddr(strings.Trim(host, "[]"))
	return strings.Contains(host, "%") || (err == nil && a.Zone() != "")
}

// checkRedirect is the redirect rule of an upload: at most lfsRedirectsMax, the same method, the
// same scheme, an href that hrefRefusal permits, and no other host and port when the first request
// carried a credential (an action's header, or the token). A redirect from https to http on the
// same host and port would send that credential in clear text, so a redirect to another scheme is
// never followed.
func (c *call) checkRedirect(req *http.Request, via []*http.Request) error {
	first := via[0]
	switch {
	case len(via) > lfsRedirectsMax:
		return fmt.Errorf("the server redirected the upload more than %d times", lfsRedirectsMax)
	case req.Method != first.Method:
		return fmt.Errorf("the server redirected the %s to a %s", first.Method, req.Method)
	case !strings.EqualFold(req.URL.Scheme, first.URL.Scheme):
		return fmt.Errorf("the server redirected the upload from scheme %s to scheme %s: jr2 follows a redirect "+
			"of an upload only on its own scheme", first.URL.Scheme, req.URL.Scheme)
	}
	if err := c.hrefRefusal(req.URL); err != nil {
		return fmt.Errorf("a redirect of the upload is refused: %w", err)
	}
	if !strings.EqualFold(hostPort(req.URL), hostPort(first.URL)) && carriesCredential(first) {
		return fmt.Errorf("the server redirected the upload to another host, %s: jr2 sends the credential of an "+
			"upload to no other host", req.URL.Host)
	}
	return nil
}

// carriesCredential says whether a request carries a header other than the ones that the
// Effector sets for every request: an action's header or the token, each of which can be a
// credential.
func carriesCredential(req *http.Request) bool {
	for k := range req.Header {
		if k != "Content-Type" && k != "Accept" {
			return true
		}
	}
	return false
}

// hostPort is the host and the port of u, with the port of its scheme when u names none.
func hostPort(u *url.URL) string {
	port := u.Port()
	if port == "" {
		port = defaultPort(u.Scheme)
	}
	return net.JoinHostPort(u.Hostname(), port)
}

func defaultPort(scheme string) string {
	switch scheme {
	case gitclean.SchemeHTTPS:
		return "443"
	case gitclean.SchemeHTTP:
		return "80"
	case gitclean.SchemeSSH:
		return "22"
	}
	return ""
}

// lfsClient is an HTTP client of the LFS server: the instance's CA beside the system's, no proxy,
// no redirect (an upload's client sets its own rule), and each dial through the dial guard, with
// exact saying, for a host and a port, whether the config names it exactly (ADR-0059). An
// address with a zone, and the Instance's Repo cache, are refused before any lookup.
func (c *call) lfsClient(exact func(host, port string) bool) *http.Client {
	pool, err := x509.SystemCertPool()
	if err != nil {
		pool = x509.NewCertPool()
	}
	if c.r.CAFile != "" {
		if pem, err := os.ReadFile(c.r.CAFile); err == nil {
			pool.AppendCertsFromPEM(pem)
		}
	}
	guard := c.r.Guard
	dial := func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		switch {
		case zoned(host):
			return nil, fmt.Errorf("the dial guard refuses %s (an address with a zone)", host)
		case c.isCacheHost(host):
			return nil, fmt.Errorf("%s is the Instance's Repo cache, which is never a target of an upload", host)
		}
		named := exact(host, port)
		return guard.DialContext(c.remoteLookup, func(string) bool { return named })(ctx, network, addr)
	}
	transport := &http.Transport{
		Proxy:               nil,
		DialContext:         dial,
		TLSClientConfig:     &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
		TLSHandshakeTimeout: 30 * time.Second,
	}
	return &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
}

// apiExact says whether the batch API's host and port are named exactly. For an http(s) push url,
// only the push url's own host and port: a batch API that `.lfsconfig` names at another port of
// that host is the repository's word, and the dial guard judges its address. For an ssh push url,
// the push url's own host at any port: the batch API that git-lfs derives from an ssh url, or that
// git-lfs-authenticate names, is not on ssh's port. Any other host that `.lfsconfig` or a
// git-lfs-authenticate answer names is the repository's word, so it reaches no private address.
func (c *call) apiExact(host, port string) bool {
	switch scheme, _, _ := lfsURLParts(strings.TrimSpace(c.spec.URL)); scheme {
	case gitclean.SchemeHTTPS, gitclean.SchemeHTTP:
		return c.hrefExact(host, port)
	}
	return c.namedHost(host)
}

// hrefExact says whether the host and the port of an href are named exactly: only the push url's
// own host and port. Any other href, also one at the port of a batch API that `.lfsconfig` or a
// git-lfs-authenticate answer names on the push url's host, is the server's word, so the dial
// guard judges its address (ADR-0059).
func (c *call) hrefExact(host, port string) bool {
	push := c.pushHostPort()
	return push != "" && strings.EqualFold(net.JoinHostPort(host, port), push)
}

// pushHostPort is the push url's host and port, with the port of its scheme when it names none,
// or "".
func (c *call) pushHostPort() string {
	raw := strings.TrimSpace(c.spec.URL)
	scheme, host, ok := lfsURLParts(raw)
	switch {
	case !ok:
		return ""
	case !strings.Contains(raw, "://"):
		// scp-like: ssh, on its port.
		return net.JoinHostPort(host, defaultPort(scheme))
	}
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	if u.Port() == "" {
		return net.JoinHostPort(u.Hostname(), defaultPort(scheme))
	}
	return net.JoinHostPort(u.Hostname(), u.Port())
}

// isCacheHost says whether host is the Instance's Repo cache's.
func (c *call) isCacheHost(host string) bool {
	if c.r.RepoCache == "" {
		return false
	}
	cache, _, err := net.SplitHostPort(c.r.RepoCache)
	return err == nil && strings.EqualFold(strings.TrimSuffix(strings.Trim(host, "[]"), "."), cache)
}

// cacheLookup gives the addresses of a name for a dial of the fetch from the Repo cache: the
// Runner's Lookup when a test sets one; else the Repo cache's name under the pod's search list,
// since it is the name of jr2's own Service in the pod's namespace (DefaultRepoCache), and every
// other name as it is written (dialguard.SystemLookup).
func (c *call) cacheLookup(ctx context.Context, host string) ([]netip.Addr, error) {
	if c.r.Lookup != nil {
		return c.r.Lookup(ctx, host)
	}
	if c.isCacheHost(host) {
		return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	}
	return dialguard.SystemLookup(ctx, host)
}

// remoteLookup gives the addresses of a name for a dial toward the remote: the Runner's Lookup
// when a test sets one, else the name as it is written (dialguard.SystemLookup). The Repo cache's
// name gets no address, and an answer with an address that has a zone is refused.
func (c *call) remoteLookup(ctx context.Context, host string) ([]netip.Addr, error) {
	if c.isCacheHost(host) {
		return nil, errors.New("it is the Instance's Repo cache, which a dial toward the remote never reaches")
	}
	lookup := dialguard.SystemLookup
	if c.r.Lookup != nil {
		lookup = c.r.Lookup
	}
	addrs, err := lookup(ctx, host)
	if err != nil {
		return nil, err
	}
	for _, a := range addrs {
		if a.Zone() != "" {
			return nil, fmt.Errorf("it gave %s, an address with a zone, which jr2 never dials", a)
		}
	}
	return addrs, nil
}

// namedHost says whether host is the push url's own host, which the config names exactly
// (ADR-0059): the Repo Slot's url, under the `git.credentials` entry that it matched.
func (c *call) namedHost(host string) bool {
	_, pushHost, ok := lfsURLParts(strings.TrimSpace(c.spec.URL))
	return ok && strings.EqualFold(strings.Trim(host, "[]"), pushHost)
}

// lfsBatch sends one batch request of an operation (`download` or `upload`, the `basic`
// transfer) and reads its answer, at most lfsAnswerMax bytes and at most one object for each
// object that it asked about. A 401 of a batch url on the push url's own origin asks the credential
// helper, once, and sends again with the pair it gives: auth keeps it for the next batch. auth goes
// only to a batch url on the push url's origin, since an href on that origin can also fill it, and
// a batch API on another origin gets no token (ADR-0051).
func (c *call) lfsBatch(ctx context.Context, client *http.Client, api *lfsAPI, operation string, objects []lfsObject,
	auth *string) ([]lfsAnswer, error) {
	type object struct {
		Oid  string `json:"oid"`
		Size int64  `json:"size"`
	}
	type ref struct {
		Name string `json:"name"`
	}
	body := struct {
		Operation string   `json:"operation"`
		Transfers []string `json:"transfers"`
		Ref       *ref     `json:"ref,omitempty"`
		Objects   []object `json:"objects"`
		HashAlgo  string   `json:"hash_algo"`
	}{Operation: operation, Transfers: []string{"basic"}, HashAlgo: "sha256"}
	if operation == "upload" && c.spec.Branch != "" {
		body.Ref = &ref{Name: "refs/heads/" + c.spec.Branch}
	}
	for _, o := range objects {
		body.Objects = append(body.Objects, object{Oid: o.oid, Size: o.size})
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	target := api.href + "/objects/batch"
	if u, err := url.Parse(target); err != nil {
		return nil, errors.New("the LFS server's batch url could not be read")
	} else if err := c.hrefRefusal(u); err != nil {
		return nil, fmt.Errorf("the LFS server's batch url is refused: %w", err)
	}
	// The batch API gets the token only under the push url's own path: an `.lfsconfig` that names
	// another repository of the same origin gets none (ADR-0051).
	onOrigin := c.underPushPath(target)
	for attempt := 0; ; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(raw))
		if err != nil {
			return nil, errors.New("the LFS server's batch url could not be read")
		}
		req.Header.Set("Accept", lfsMediaType)
		req.Header.Set("Content-Type", lfsMediaType)
		for k, v := range api.header {
			req.Header.Set(k, v)
		}
		sentToken := false
		if *auth != "" && onOrigin {
			req.Header.Set("Authorization", *auth)
			sentToken = true
		}
		res, err := client.Do(req)
		if err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return nil, errors.New("the LFS server's batch answer did not come: the timeout passed")
			}
			return nil, errors.New("the LFS server's batch request failed: " + withoutQueries(err.Error()))
		}
		answer, readErr := io.ReadAll(io.LimitReader(res.Body, lfsAnswerMax+1))
		_ = res.Body.Close()
		if res.StatusCode == http.StatusUnauthorized && attempt == 0 && !sentToken && onOrigin {
			if *auth == "" {
				*auth = c.lfsCredential(ctx, target)
			}
			if *auth != "" {
				continue
			}
		}
		if res.StatusCode != http.StatusOK {
			why := fmt.Sprintf("the LFS server answered the batch request %d", res.StatusCode)
			switch {
			// The origin rule is why only when the push holds a token that the rule withheld.
			case res.StatusCode == http.StatusUnauthorized && !sentToken && !api.authenticated && c.holdsToken() &&
				!onOrigin:
				why += ": " + pathRule + ", and the LFS server is not under it"
			case res.StatusCode == http.StatusUnauthorized, res.StatusCode == http.StatusForbidden:
				why += ": the server refused the credential"
			}
			if m := lfsMessage(answer); m != "" {
				why += " (" + m + ")"
			}
			return nil, errors.New(why)
		}
		if readErr != nil {
			return nil, errors.New("the LFS server's batch answer could not be read: " + readErr.Error())
		}
		if len(answer) > lfsAnswerMax {
			return nil, fmt.Errorf("the LFS server's batch answer is more than %d bytes", lfsAnswerMax)
		}
		return lfsRead(answer, len(objects))
	}
}

// lfsRead reads a batch answer: its objects, at most asked of them, of the `basic` transfer.
func lfsRead(raw []byte, asked int) ([]lfsAnswer, error) {
	var answer struct {
		Transfer string      `json:"transfer"`
		Objects  []lfsAnswer `json:"objects"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil {
		return nil, errors.New("the LFS server's batch answer is not the batch API's JSON")
	}
	if answer.Transfer != "" && answer.Transfer != "basic" {
		return nil, fmt.Errorf("the LFS server's batch answer names the transfer %q, not basic", oneLine(answer.Transfer))
	}
	if n := len(answer.Objects); n > asked {
		return nil, fmt.Errorf("the LFS server's batch answer names %d objects, more than the %d that the request "+
			"named", n, asked)
	}
	return answer.Objects, nil
}

// lfsCredential asks the call's credential helper for url through `git credential fill`, after a
// 401: the helper answers only the push url's own origin (ADR-0051), so any other url gets "". It
// answers a Basic Authorization, or "".
func (c *call) lfsCredential(ctx context.Context, target string) string {
	out, err := c.repo.Git(ctx, strings.NewReader("url="+target+"\n\n"), "credential", "fill")
	if err != nil {
		return ""
	}
	attrs := map[string]string{}
	for line := range strings.SplitSeq(string(out), "\n") {
		if k, v, ok := strings.Cut(line, "="); ok {
			attrs[k] = v
		}
	}
	if attrs["password"] == "" {
		return ""
	}
	pair := attrs["username"] + ":" + attrs["password"]
	encoded := base64.StdEncoding.EncodeToString([]byte(pair))
	// The scrubber reads built as what was built → the secret it carries, by the name that
	// secrets.ReadGit gives the token's file.
	c.built[encoded] = c.tokenName()
	return "Basic " + encoded
}

// tokenName is the scrubber's name of the push token: `git:<entry's directory>/password`.
func (c *call) tokenName() string {
	return "git:" + c.pushDir(func(a *secrets.GitAuth) string { return a.Token }) + "/" + secrets.TokenFile
}

// lfsParse reads the objects of a download batch answer: per oid, held (a download action and no
// error), or not, with the server's error for that object.
func lfsParse(objects []lfsAnswer) map[string]lfsState {
	states := map[string]lfsState{}
	for _, o := range objects {
		switch {
		case o.Error != nil:
			why := fmt.Sprintf("the server answered %d", o.Error.Code)
			if m := oneLine(o.Error.Message); m != "" {
				why += " (" + m + ")"
			}
			states[o.Oid] = lfsState{why: why}
		case o.Actions["download"] != nil:
			states[o.Oid] = lfsState{held: true}
		default:
			states[o.Oid] = lfsState{}
		}
	}
	return states
}

// originRule is why jr2 gave no token for a url on another origin (ADR-0051).
const originRule = "jr2 sends the push token only to the push url's origin (scheme, host, port)"

// pathRule is why jr2 gave no token to a batch API outside the push url's own path (ADR-0051).
const pathRule = "jr2 sends the push token to an LFS server only under the push url's own path (scheme, host, port, " +
	"and the path with or without .git)"

// underPushPath reports that raw is under the push url's own path: its origin, and its path, with or
// without `.git`, or a path below it at a `/`. A url with a query is not, and nor is a path that a
// server could read as another path (plainPath).
func (c *call) underPushPath(raw string) bool {
	a, errA := url.Parse(raw)
	b, errB := url.Parse(strings.TrimSpace(c.spec.URL))
	if errA != nil || errB != nil || a.RawQuery != "" || !c.onPushOrigin(raw) || !plainPath(a) {
		return false
	}
	own := strings.TrimSuffix(strings.TrimRight(b.Path, "/"), ".git")
	if own == "" {
		return false
	}
	path := strings.TrimRight(a.Path, "/")
	for _, p := range []string{own, own + ".git"} {
		if path == p || strings.HasPrefix(path, p+"/") {
			return true
		}
	}
	return false
}

// plainPath reports a url whose path a server reads as it is written: no `.` or `..` segment (also
// spelled with `%2e`), no escaped form that differs from the plain one (an escaped `/`), and no `\`.
// A server resolves such a path before it routes it, so a prefix of the push url's path could lead
// to another repository of the origin (ADR-0051).
func plainPath(u *url.URL) bool {
	if u.RawPath != "" || strings.Contains(u.Path, "\\") {
		return false
	}
	for seg := range strings.SplitSeq(u.Path, "/") {
		if seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// holdsToken reports that the push holds a token: its url is https (ADR-0051).
func (c *call) holdsToken() bool {
	scheme, _, _ := lfsURLParts(strings.TrimSpace(c.spec.URL))
	return scheme == gitclean.SchemeHTTPS
}

// onPushOrigin reports that raw has the push url's origin: its scheme and its host with its port,
// as the credential helper matches them.
func (c *call) onPushOrigin(raw string) bool {
	a, errA := url.Parse(raw)
	b, errB := url.Parse(strings.TrimSpace(c.spec.URL))
	return errA == nil && errB == nil && strings.EqualFold(a.Scheme, b.Scheme) && strings.EqualFold(a.Host, b.Host)
}

// lfsMessage is the `message` of an error answer, on one line.
func lfsMessage(raw []byte) string {
	var answer struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &answer) != nil {
		return ""
	}
	return oneLine(answer.Message)
}

// oneLine is s on one line, at most 200 bytes, with no query of a url.
func oneLine(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > 200 {
		s = s[:200] + "…"
	}
	return withoutQueries(s)
}
