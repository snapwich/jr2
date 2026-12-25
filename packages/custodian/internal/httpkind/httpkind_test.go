package httpkind

import (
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
		Secrets:  held,
		Config:   &secrets.Config{Version: 1, Placement: "instance", Targets: []secrets.Target{{Scheme: u.Scheme, Host: u.Hostname(), Port: port, Secrets: names}}},
		Scrubber: scrub.New(held),
		Roots:    roots,
		Guard:    loopbackExempt,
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
	r.Secrets = map[string]string{"pw": pw}
	r.Scrubber = scrub.New(r.Secrets)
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
	req.Path = []string{"a/b?c", "d e", "%2e%2e"}
	out := r.Run(context.Background(), req)
	if out.Outcome != wire.OutcomeResponse || *out.Response.Body != "/base/a%2Fb%3Fc/d%20e/%252e%252e" {
		t.Fatalf("got %+v %q", out, *out.Response.Body)
	}
	for _, bad := range []string{"", ".", ".."} {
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
	r := &Runner{Secrets: held}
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
