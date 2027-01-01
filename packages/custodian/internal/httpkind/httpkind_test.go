package httpkind

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/dialguard"
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/secrets"
	"github.com/snapwich/jr2/packages/custodian/internal/secrets/secretstest"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

const token = "bearer-token/with+chars=="

var held = map[string]string{"jira": token, "pw": "basic-password-value", "tg": "123456:telegram-bot-token"}

func runner(t *testing.T, srv *httptest.Server, names ...string) *Runner {
	t.Helper()
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())
	roots := x509.NewCertPool()
	if srv.Certificate() != nil {
		roots.AddCert(srv.Certificate())
	}
	return &Runner{
		Held:   secretstest.Source(held),
		Config: &secrets.Config{Version: 1, Placement: "instance", Targets: []secrets.Target{{Scheme: u.Scheme, Host: u.Hostname(), Port: port, Secrets: names}}},
		Roots:  roots,
		Guard:  loopbackExempt,
	}
}

// loopbackExempt is the guard of the tests: their servers listen on loopback, which the guard
// always refuses.
var loopbackExempt = &dialguard.Guard{TestExempt: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("::1/128")}}

func text(s string) wire.TextPart   { return wire.TextPart{Text: &s} }
func secret(s string) wire.TextPart { return wire.TextPart{Secret: &s} }

func request(base string) *wire.StartRequest {
	return &wire.StartRequest{Kind: "http", Method: "GET", URL: wire.Text{text(base)}, TimeoutMs: 5000, MaxBody: 65536}
}

// The echo server of the scrubbing proof: it returns every header it got and the url, in each encoding.
func echo() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var b strings.Builder
		for name, values := range r.Header {
			for _, v := range values {
				fmt.Fprintf(&b, "%s: %s\n", name, v)
				fmt.Fprintf(&b, "b64 %s\n", base64.StdEncoding.EncodeToString([]byte(v)))
				fmt.Fprintf(&b, "pct %s\n", url.QueryEscape(v))
			}
		}
		fmt.Fprintf(&b, "url %s\nraw %s\n", r.URL.String(), r.RequestURI)
		fmt.Fprintf(&b, "url-b64 %s\nurl-b64url %s\nurl-pct %s\n", base64.StdEncoding.EncodeToString([]byte(r.RequestURI)),
			base64.RawURLEncoding.EncodeToString([]byte(r.RequestURI)), url.QueryEscape(r.RequestURI))
		body, _ := io.ReadAll(r.Body)
		fmt.Fprintf(&b, "body %s\n", body)
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("X-Echo-Auth", r.Header.Get("Authorization"))
		_, _ = io.WriteString(w, b.String())
	}
}

func TestABearerRequestAndItsEchoComeBackScrubbed(t *testing.T) {
	srv := httptest.NewTLSServer(echo())
	defer srv.Close()
	req := request(srv.URL + "/rest/api")
	req.Method = "POST"
	req.Path = []string{"issue", "PROJ-1", "comment"}
	req.Auth = &wire.Auth{Bearer: &wire.SecretRef{Secret: "jira"}}
	req.Body = &wire.Body{JSON: json.RawMessage(`{"body":"hello"}`)}
	out := runner(t, srv, "jira").Run(context.Background(), req)
	if out.Outcome != wire.OutcomeResponse || out.Response.Status != 200 {
		t.Fatalf("got %+v", out)
	}
	body := *out.Response.Body
	for _, leak := range scrub.Forms(token) {
		if strings.Contains(body, leak) || strings.Contains(out.Response.Headers["x-echo-auth"], leak) {
			t.Fatalf("a form of the secret came back: %q in %q", leak, body)
		}
	}
	// The whole header it built is one form: it is replaced whole.
	if !strings.Contains(body, "Authorization: [secret:jira]") || out.Response.Headers["x-echo-auth"] != "[secret:jira]" {
		t.Fatalf("the Authorization header is not named: %q / %q", body, out.Response.Headers["x-echo-auth"])
	}
	if !strings.Contains(body, "url /rest/api/issue/PROJ-1/comment") || !strings.Contains(body, `body {"body":"hello"}`) {
		t.Fatalf("the request is not what the definition built: %q", body)
	}
}

func TestBasicAuthAndASecretInTheUrlPathComeBackScrubbed(t *testing.T) {
	srv := httptest.NewServer(echo())
	defer srv.Close()
	req := request("")
	req.URL = wire.Text{text(srv.URL + "/bot"), secret("tg"), text("/sendMessage")}
	req.Auth = &wire.Auth{Basic: &wire.Basic{User: wire.Text{text("bot")}, Password: wire.Text{secret("pw")}}}
	out := runner(t, srv, "tg", "pw").Run(context.Background(), req)
	if out.Outcome != wire.OutcomeResponse {
		t.Fatalf("got %+v", out)
	}
	body := *out.Response.Body
	pair := base64.StdEncoding.EncodeToString([]byte("bot:basic-password-value"))
	path := "/bot" + url.PathEscape(held["tg"]) + "/sendMessage"
	leaks := append(append(scrub.Forms(held["tg"]), scrub.Forms(held["pw"])...), pair, url.QueryEscape("Basic "+pair),
		base64.StdEncoding.EncodeToString([]byte("Basic "+pair)), base64.StdEncoding.EncodeToString([]byte(path)),
		base64.RawURLEncoding.EncodeToString([]byte(path)))
	for _, leak := range leaks {
		if strings.Contains(body, leak) {
			t.Fatalf("%q came back in %q", leak, body)
		}
	}
	if !strings.Contains(body, "Authorization: [secret:pw]") || !strings.Contains(body, "url [secret:tg]\nraw [secret:tg]\nurl-b64 [secret:tg]") {
		t.Fatalf("got %q", body)
	}
}

// A definition header filled from a secret is something the Effector built from it: the
// header value, and every encoding of it, come back named. Base64 of "Tok <secret>" holds no
// base64 form of the secret alone, so only the built value catches it.
func TestADefinitionHeaderWithASecretComesBackScrubbed(t *testing.T) {
	srv := httptest.NewServer(echo())
	defer srv.Close()
	req := request(srv.URL)
	req.Headers = map[string]wire.Text{"x-api-key": {text("Tok "), secret("jira")}}
	out := runner(t, srv, "jira").Run(context.Background(), req)
	if out.Outcome != wire.OutcomeResponse {
		t.Fatalf("got %+v", out)
	}
	body := *out.Response.Body
	built := "Tok " + token
	leaks := append(scrub.Forms(token), built, base64.StdEncoding.EncodeToString([]byte(built)), url.QueryEscape(built))
	for _, leak := range leaks {
		if strings.Contains(body, leak) {
			t.Fatalf("%q came back in %q", leak, body)
		}
	}
	if !strings.Contains(body, "X-Api-Key: [secret:jira]\nb64 [secret:jira]\npct [secret:jira]") {
		t.Fatalf("the header it built is not named: %q", body)
	}
}

// A response header's NAME is a string that leaves too. Go writes a name in its canonical case and
// the Effector in lower case, so a secret with mixed case that a server echoes in a header name
// would leave case-folded: the name is matched with case folded, and replaced.
func TestASecretInAResponseHeaderNameComesBackNamed(t *testing.T) {
	const pw = "pw-Secret_Value9"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header()["x-"+pw] = []string{"1"}
		w.Header()["x-"+pw+"-b"] = []string{pw}
		w.Header()["X-Plain"] = []string{"kept"}
	}))
	defer srv.Close()
	r := runner(t, srv)
	r.Held = secretstest.Source(map[string]string{"pw": pw})
	out := r.Run(context.Background(), request(srv.URL))
	if out.Outcome != wire.OutcomeResponse {
		t.Fatalf("got %+v", out)
	}
	for name, value := range out.Response.Headers {
		if strings.Contains(strings.ToLower(name), strings.ToLower(pw)) || strings.Contains(value, pw) {
			t.Fatalf("the secret came back in a header: %q: %q (all: %v)", name, value, out.Response.Headers)
		}
	}
	want := map[string]string{"x-[secret:pw]": "1", "x-[secret:pw]-b": "[secret:pw]", "x-plain": "kept"}
	for name, value := range want {
		if out.Response.Headers[name] != value {
			t.Fatalf("header %q is %q, want %q (all: %v)", name, out.Response.Headers[name], value, out.Response.Headers)
		}
	}
}

// A secret sits only in the url's path (ADR-0067). One after a `?` or a `#` is refused, with
// nothing sent: as a path segment it is encoded for a path, which a query would read differently.
func TestASecretInTheUrlQueryIsRefusedWithNoSend(t *testing.T) {
	var sends atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { sends.Add(1) }))
	defer srv.Close()
	r := runner(t, srv, "jira")
	for _, head := range []string{"/x?key=", "/x#"} {
		req := request("")
		req.URL = wire.Text{text(srv.URL + head), secret("jira")}
		if out := r.Run(context.Background(), req); out.Outcome != wire.OutcomeRefused || !strings.Contains(out.Reason, "query or fragment") {
			t.Fatalf("%s: got %+v", head, out)
		}
	}
	if sends.Load() != 0 {
		t.Fatalf("%d requests were sent", sends.Load())
	}
}

func TestAPathSegmentIsEncodedAndADotSegmentIsRefusedWithNoSend(t *testing.T) {
	var sends atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sends.Add(1)
		_, _ = io.WriteString(w, r.URL.EscapedPath())
	}))
	defer srv.Close()
	r := runner(t, srv)
	req := request(srv.URL + "/base/")
	req.Path = []string{"a/b?c", "d e", "%2e%2e", "...", "a..b/.c"}
	out := r.Run(context.Background(), req)
	if out.Outcome != wire.OutcomeResponse || *out.Response.Body != "/base/a%2Fb%3Fc/d%20e/%252e%252e/.../a..b%2F.c" {
		t.Fatalf("got %+v %q", out, *out.Response.Body)
	}
	// A proxy that decodes `..%2F` would leave the definition's url with the Effect's secret, so a part
	// `.` or `..` between `/` or `\` is refused too.
	for _, bad := range []string{"", ".", "..", "../../admin", "a/../b", "a/..", "./a", `..\admin`, `a\.\b`, `a/..\b`} {
		req := request(srv.URL)
		req.Path = []string{"ok", bad}
		before := sends.Load()
		out := r.Run(context.Background(), req)
		if out.Outcome != wire.OutcomeRefused || !strings.Contains(out.Reason, "nothing was sent") {
			t.Fatalf("segment %q: got %+v", bad, out)
		}
		if sends.Load() != before {
			t.Fatalf("segment %q was sent", bad)
		}
	}
	// The settled row keeps a reason for the life of the run, so the reason does not repeat a long segment.
	req = request(srv.URL)
	req.Path = []string{"../" + strings.Repeat("a", 3<<20)}
	out = r.Run(context.Background(), req)
	if out.Outcome != wire.OutcomeRefused || len(out.Reason) > 1024 || !strings.Contains(out.Reason, `path segment 0 is "../aaa`) {
		t.Fatalf("a long segment: got %s with a reason of %d bytes", out.Outcome, len(out.Reason))
	}
}

// The definition's url is the one sent: a trailing "/" stays when no segment follows, and is the
// one joint when segments do.
func TestTheDefinitionsPathIsSentAsWrittenWhenNoSegmentFollows(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, r.RequestURI)
	}))
	defer srv.Close()
	r := runner(t, srv)
	cases := []struct {
		url  string
		path []string
		want string
	}{
		{"/echo/", nil, "/echo/"},
		{"/echo/", []string{}, "/echo/"},
		{"/echo", nil, "/echo"},
		{"/echo/?q=1", nil, "/echo/?q=1"},
		{"/", nil, "/"},
		{"", nil, "/"},
		{"/echo/", []string{"a"}, "/echo/a"},
		{"/echo", []string{"a"}, "/echo/a"},
	}
	for _, c := range cases {
		req := request(srv.URL + c.url)
		req.Path = c.path
		out := r.Run(context.Background(), req)
		if out.Outcome != wire.OutcomeResponse || *out.Response.Body != c.want {
			t.Errorf("%q with path %q: the server saw %+v, want %q", c.url, c.path, out.Response, c.want)
		}
	}
}

func TestAHostTheDefinitionDidNotFixIsRefusedWithNoSend(t *testing.T) {
	var sends atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { sends.Add(1) }))
	defer srv.Close()
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { sends.Add(1) }))
	defer other.Close()
	r := runner(t, srv, "jira")
	req := request(other.URL)
	req.Auth = &wire.Auth{Bearer: &wire.SecretRef{Secret: "jira"}}
	if out := r.Run(context.Background(), req); out.Outcome != wire.OutcomeRefused {
		t.Fatalf("got %+v", out)
	}
	// The configured host, with a secret no Effect sends there.
	req = request(srv.URL)
	req.Auth = &wire.Auth{Bearer: &wire.SecretRef{Secret: "pw"}}
	if out := r.Run(context.Background(), req); out.Outcome != wire.OutcomeRefused {
		t.Fatalf("got %+v", out)
	}
	if sends.Load() != 0 {
		t.Fatalf("%d requests were sent", sends.Load())
	}
}

func TestARedirectIsTheResponseAndIsNotFollowed(t *testing.T) {
	var followed atomic.Bool
	away := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { followed.Store(true) }))
	defer away.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, away.URL, http.StatusFound)
	}))
	defer srv.Close()
	out := runner(t, srv).Run(context.Background(), request(srv.URL))
	if out.Outcome != wire.OutcomeResponse || out.Response.Status != 302 || followed.Load() {
		t.Fatalf("got %+v, followed %v", out, followed.Load())
	}
}

func TestANonTextBodyIsItsSizeAndTypeOnly(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write([]byte(token + "\x00\x01\x02"))
	}))
	defer srv.Close()
	out := runner(t, srv).Run(context.Background(), request(srv.URL))
	if out.Response.Body != nil || out.Response.Size != int64(len(token)+3) || out.Response.ContentType != "application/octet-stream" {
		t.Fatalf("got %+v", out.Response)
	}
}

func TestWithNoContentTypeTheFirstBytesSayWhetherTheBodyIsText(t *testing.T) {
	answer := func(body []byte) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			w.Header()["Content-Type"] = nil // no type at all: Go's server would sniff one in
			_, _ = w.Write(body)
		}
	}
	png := append([]byte("\x89PNG\r\n\x1a\n"), []byte(token)...)
	srv := httptest.NewServer(answer(png))
	defer srv.Close()
	out := runner(t, srv).Run(context.Background(), request(srv.URL))
	if out.Response.Body != nil || out.Response.Size != int64(len(png)) || out.Response.ContentType != "" {
		t.Fatalf("a PNG with no type: got %+v", out.Response)
	}

	words := httptest.NewServer(answer([]byte("plain words and " + token)))
	defer words.Close()
	out = runner(t, words).Run(context.Background(), request(words.URL))
	if out.Response.Body == nil || *out.Response.Body != "plain words and [secret:jira]" {
		t.Fatalf("text with no type: got %+v", out.Response)
	}
}

func TestATextBodyIsBoundedAndScrubbedAcrossTheCut(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, strings.Repeat("x", 10)+token+strings.Repeat("y", 100))
	}))
	defer srv.Close()
	req := request(srv.URL)
	req.MaxBody = 14
	out := runner(t, srv).Run(context.Background(), req)
	if *out.Response.Body != "xxxxxxxxxx[sec" || !out.Response.Truncated || out.Response.Size != int64(110+len(token)) {
		t.Fatalf("got %+v %q", out.Response, *out.Response.Body)
	}
}

func TestNothingListeningIsUnreachable(t *testing.T) {
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := l.Addr().String()
	_ = l.Close()
	srv := &httptest.Server{URL: "http://" + addr}
	out := runner(t, srv).Run(context.Background(), request("http://"+addr))
	if out.Outcome != wire.OutcomeUnreachable {
		t.Fatalf("got %+v", out)
	}
}

func TestNoAnswerWithinTheTimeoutIsUnknown(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }))
	defer srv.Close()
	defer close(release)
	req := request(srv.URL)
	req.TimeoutMs = 100
	start := time.Now()
	out := runner(t, srv).Run(context.Background(), req)
	if out.Outcome != wire.OutcomeUnknown || !strings.Contains(out.Reason, "the timeout passed") || time.Since(start) > 3*time.Second {
		t.Fatalf("got %+v", out)
	}
}

func TestAnUntrustedCertificateIsUnreachable(t *testing.T) {
	srv := httptest.NewTLSServer(echo())
	defer srv.Close()
	r := runner(t, srv)
	r.Roots = x509.NewCertPool()
	if out := r.Run(context.Background(), request(srv.URL)); out.Outcome != wire.OutcomeUnreachable {
		t.Fatalf("got %+v", out)
	}
}

func TestMissingNamesASecretTheEffectorDoesNotHold(t *testing.T) {
	r := &Runner{Held: secretstest.Source(held)}
	req := request("https://x.example.com")
	req.Auth = &wire.Auth{Bearer: &wire.SecretRef{Secret: "absent"}}
	if got := r.Missing(req); got != "absent" {
		t.Fatalf("got %q", got)
	}
	req.Auth = &wire.Auth{Bearer: &wire.SecretRef{Secret: "jira"}}
	if got := r.Missing(req); got != "" {
		t.Fatalf("got %q", got)
	}
}

// Each dial of the http kind passes the dial guard (ADR-0059, ADR-0068): a target on loopback is
// refused also when the config names it exactly, and the Effect is `unreachable`, with nothing sent.
func TestTheDialGuardRefusesALoopbackTarget(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer srv.Close()
	r := runner(t, srv)
	r.Guard = nil
	out := r.Run(t.Context(), request(srv.URL+"/x"))
	if out.Outcome != wire.OutcomeUnreachable || !strings.Contains(out.Reason, "dial guard") || hits.Load() != 0 {
		t.Fatalf("got %+v; the server saw %d requests", out, hits.Load())
	}
}

// Query parameters (ADR-0067): each key and each value is percent-encoded and follows the definition's
// own query. A key that the definition's url has is refused, in each spelling of it, with nothing sent.
func TestAQueryParameterIsEncodedAndAKeyOfTheDefinitionIsRefused(t *testing.T) {
	var sends atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sends.Add(1)
		_, _ = io.WriteString(w, r.RequestURI)
	}))
	defer srv.Close()
	r := runner(t, srv)
	cases := []struct {
		url   string
		path  []string
		query map[string]string
		want  string
	}{
		{"/s", nil, map[string]string{"q": "a b&c=d#e+f/é", "k&=": ""}, "/s?k%26%3D=&q=a%20b%26c%3Dd%23e%2Bf%2F%C3%A9"},
		{"/s?v=1", []string{"x"}, map[string]string{"q": "%26"}, "/s/x?v=1&q=%2526"},
		{"/s?v=1", nil, map[string]string{}, "/s?v=1"},
		{"", nil, map[string]string{"V": "\r\nHost: x"}, "/?V=%0D%0AHost%3A%20x"},
	}
	for _, c := range cases {
		req := request(srv.URL + c.url)
		req.Path, req.Query = c.path, c.query
		if out := r.Run(t.Context(), req); out.Outcome != wire.OutcomeResponse || *out.Response.Body != c.want {
			t.Errorf("%q with %q: got %+v, want %q", c.url, c.query, out, c.want)
		}
	}
	before := sends.Load()
	for _, defined := range []string{"?role=user", "?a=1&role", "?a=1;role=user", "?%72ole=user", "?role=%zz"} {
		req := request(srv.URL + "/s" + defined)
		req.Query = map[string]string{"role": "admin"}
		out := r.Run(t.Context(), req)
		if out.Outcome != wire.OutcomeRefused || !strings.Contains(out.Reason, `"role"`) ||
			!strings.Contains(out.Reason, "nothing was sent") {
			t.Errorf("%s: got %+v", defined, out)
		}
	}
	if sends.Load() != before {
		t.Fatal("a refused query parameter was sent")
	}
}

// The caller can raise the bound of the body to 16 MiB (ADR-0067). A body of that size comes back whole.
func TestABodyOfTheLargestBoundComesBackWhole(t *testing.T) {
	line := "a line of text\n"
	whole := strings.Repeat(line, wire.MaxHTTPBody/len(line)+1)[:wire.MaxHTTPBody]
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, whole)
	}))
	defer srv.Close()
	req := request(srv.URL)
	req.MaxBody, req.TimeoutMs = wire.MaxHTTPBody, 60000
	if err := req.Validate(); err != nil {
		t.Fatal(err)
	}
	out := runner(t, srv).Run(t.Context(), req)
	if out.Outcome != wire.OutcomeResponse || out.Response.Truncated || *out.Response.Body != whole {
		t.Fatalf("got %s, %d bytes", out.Outcome, len(*out.Response.Body))
	}
}

// The Orchestrator reads at most 64 MiB of an answer. A body whose JSON is much longer than its bytes is
// cut before that, so the status and the headers of a call that went out always come back.
func TestABodyThatGrowsInJSONIsCutAndKeepsItsStatus(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("Retry-After", "7")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write(make([]byte, wire.MaxHTTPBody))
	}))
	defer srv.Close()
	req := request(srv.URL)
	req.MaxBody, req.TimeoutMs = wire.MaxHTTPBody, 60000
	out := runner(t, srv).Run(t.Context(), req)
	if out.Outcome != wire.OutcomeResponse || out.Response.Status != 429 || out.Response.Headers["retry-after"] != "7" ||
		!out.Response.Truncated || out.Response.Size != wire.MaxHTTPBody {
		t.Fatalf("got %s, %d", out.Outcome, out.Response.Status)
	}
	raw, err := wire.Encode(out)
	if err != nil || len(raw) > 50<<20 || len(raw) < 40<<20 {
		t.Fatalf("the answer is %d bytes of JSON (%v)", len(raw), err)
	}
}

// fits counts what the encoder writes: for each kind of character, the JSON of what fits is the bound.
func TestFitsCountsTheJSONOfEachCharacter(t *testing.T) {
	for _, c := range []string{"a", "é", "\u20ac", "\U0001f600", `"`, `\`, "\n", "\t", "\b", "\f", "\r", "\x01", "\x7f", "\u2028", "<", "&"} {
		raw, err := wire.Encode(c)
		if err != nil {
			t.Fatal(err)
		}
		cost := len(raw) - 2
		if fits(c+c, 2*cost) != 2*len(c) || fits(c+c, 2*cost-1) != len(c) {
			t.Errorf("%q takes %d bytes of JSON, and fits counts another number", c, cost)
		}
	}
}

// The encoder writes `<`, `>` and `&` of an output as they are, which fits counts: written as \u003c, 16 MiB of them
// are an answer of 96 MiB that the Orchestrator does not read, and the status is lost.
func TestTheLargestBodyOfHTMLIsAnAnswerThatTheOrchestratorReads(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write(bytes.Repeat([]byte("<&>\n"), wire.MaxHTTPBody/4))
	}))
	defer srv.Close()
	req := request(srv.URL)
	req.MaxBody = wire.MaxHTTPBody
	out := runner(t, srv).Run(t.Context(), req)
	if out.Outcome != wire.OutcomeResponse || out.Response.Truncated {
		t.Fatalf("got %s, truncated", out.Outcome)
	}
	raw, err := wire.Encode(wire.EffectState{Output: &out})
	if err != nil || len(raw) > maxEncodedBody {
		t.Fatalf("the answer is %d bytes of JSON (%v)", len(raw), err)
	}
}

// The headers of an answer have a bound too (ADR-0067): with headers near it and the body that takes the most JSON, the
// Orchestrator still reads the answer. Headers above it are `unknown`, which is output: the request went out.
func TestTheHeadersOfAnAnswerAreBoundedSoTheOrchestratorReadsIt(t *testing.T) {
	const orchestratorReads = 64 << 20 // MAX_EFFECTOR_ANSWER_BYTES in effector-wire.ts
	answer := func(headerBytes int) wire.Output {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			// An invalid byte is six characters of JSON, and the content type is in the answer two times.
			w.Header().Set("Content-Type", `text/plain; a="`+strings.Repeat("\xff", headerBytes)+`"`)
			_, _ = w.Write(make([]byte, wire.MaxHTTPBody))
		}))
		defer srv.Close()
		req := request(srv.URL)
		req.MaxBody, req.TimeoutMs = wire.MaxHTTPBody, 60000
		out := runner(t, srv).Run(t.Context(), req)
		raw, err := wire.Encode(wire.EffectState{Output: &out})
		if err != nil || len(raw) >= orchestratorReads {
			t.Errorf("%d bytes of headers: the answer is %d bytes of JSON (%v)", headerBytes, len(raw), err)
		}
		return out
	}
	if out := answer(1<<20 - 1024); out.Outcome != wire.OutcomeResponse || out.Response.Status != 200 || out.Response.Body == nil {
		t.Errorf("headers below the bound: got %s", out.Outcome)
	}
	if out := answer(9 << 20); out.Outcome != wire.OutcomeUnknown {
		t.Errorf("headers above the bound: got %s", out.Outcome)
	}
}

// An answer that stops in its body keeps its status, its headers and what came, marked as cut.
func TestAnAnswerThatStopsInItsBodyKeepsItsStatusAndItsHeaders(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("Content-Length", "100")
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, "the start")
	}))
	defer srv.Close()
	out := runner(t, srv).Run(t.Context(), request(srv.URL))
	if out.Outcome != wire.OutcomeResponse || out.Response.Status != 409 || out.Response.Headers["content-length"] != "100" ||
		!out.Response.Truncated || *out.Response.Body != "the start" {
		t.Fatalf("got %+v", out.Response)
	}
}
