package proxy

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The model route of a guest harness (ADR-0059, ADR-0086): a fake Anthropic upstream behind the
// rig's `proxy`, a client in the Sandbox that calls https://model.jr2.internal, and the Harness on
// the loopback listener.

const guestBase = "https://" + GuestModelName

// sseSample is a stream as Anthropic sends it: its usage is input 10, output 7, cache read 3,
// cache write 2.
const sseSample = "event: message_start\n" +
	`data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"m-main","content":[],"usage":{"input_tokens":10,"cache_creation_input_tokens":2,"cache_read_input_tokens":3,"output_tokens":1}}}` + "\n\n" +
	"event: content_block_start\n" +
	`data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}` + "\n\n" +
	": a comment\n\n" +
	"event: ping\ndata: {\"type\": \"ping\"}\n\n" +
	"event: content_block_delta\n" +
	`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"\"usage\": {\"output_tokens\": 999}"}}` + "\n\n" +
	"event: content_block_stop\n" + `data: {"type":"content_block_stop","index":0}` + "\n\n" +
	"event: message_delta\n" +
	`data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":4}}` + "\n\n" +
	"event: message_delta\n" +
	`data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":7}}` + "\n\n" +
	"event: message_stop\n" + `data: {"type":"message_stop"}` + "\n\n"

// jsonSample is an answer that is not a stream: input 5, output 4, cache read 0, cache write 1.
const jsonSample = `{"id":"msg_2","type":"message","role":"assistant","model":"m-main","content":[{"type":"tool_use","id":"t","name":"x","input":{"usage":{"input_tokens":777}}}],"stop_reason":"end_turn","usage":{"input_tokens":5,"cache_creation_input_tokens":1,"cache_read_input_tokens":0,"output_tokens":4}}`

type fakeReq struct {
	Path, Query, Host string
	Header            http.Header
	Body              string
}

// fakeAnthropic is the upstream of the model targets.
type fakeAnthropic struct {
	mu   sync.Mutex
	reqs []fakeReq
	hook func(w http.ResponseWriter, r *http.Request, body []byte)
}

func (f *fakeAnthropic) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.reqs = append(f.reqs, fakeReq{Path: r.URL.Path, Query: r.URL.RawQuery, Host: r.Host, Header: r.Header.Clone(),
		Body: string(body)})
	hook := f.hook
	f.mu.Unlock()
	if hook != nil {
		hook(w, r, body)
		return
	}
	switch {
	case strings.HasSuffix(r.URL.Path, "/v1/messages/count_tokens"):
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"input_tokens":99}`)
	case strings.Contains(string(body), `"stream":true`):
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		_, _ = io.WriteString(w, sseSample)
	default:
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, jsonSample)
	}
}

func (f *fakeAnthropic) got() []fakeReq {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]fakeReq(nil), f.reqs...)
}

func (f *fakeAnthropic) setHook(h func(w http.ResponseWriter, r *http.Request, body []byte)) {
	f.mu.Lock()
	f.hook = h
	f.mu.Unlock()
}

type guestRig struct {
	*rig
	fake *fakeAnthropic
	c    *http.Client
}

// newGuestRig is the rig with two model targets on the fake upstream: `model-anthropic`, with the
// key ANTHROPIC_API_KEY, and `model-free`, with no key and a base path.
func newGuestRig(t *testing.T, guestModel bool, mutate func(cfg map[string]any)) *guestRig {
	t.Helper()
	var fakePort atomic.Int64
	keyFile := filepath.Join(t.TempDir(), "ANTHROPIC_API_KEY")
	if err := os.WriteFile(keyFile, []byte("sk-ant-real\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := newRig(t, func(cfg map[string]any, o *Options) {
		cfg["guestModel"] = guestModel
		cfg["secrets"] = append(cfg["secrets"].([]map[string]any),
			map[string]any{"name": "ANTHROPIC_API_KEY", "file": keyFile, "hosts": []string{"anthropic.test"}})
		cfg["targets"] = append(cfg["targets"].([]map[string]any),
			map[string]any{"id": "model-anthropic", "url": "https://anthropic.test", "secrets": []string{"ANTHROPIC_API_KEY"}},
			map[string]any{"id": "model-free", "url": "https://anthropic.test/base"})
		prev := o.UpstreamPort
		o.UpstreamPort = func(host string, p int) int {
			if host == "anthropic.test" {
				return int(fakePort.Load())
			}
			return prev(host, p)
		}
		if mutate != nil {
			mutate(cfg)
		}
	})
	fake := &fakeAnthropic{}
	l := serveTLS(t, fake, &tls.Config{Certificates: []tls.Certificate{r.ca.leaf(t, "anthropic.test")},
		NextProtos: []string{"h2", "http/1.1"}})
	fakePort.Store(int64(port(l)))
	return &guestRig{rig: r, fake: fake, c: r.client(true)}
}

func newToken(t *testing.T) string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// harness sends one request of the Harness to its loopback listener.
func (g *guestRig) harness(method, path, body string) (int, string) {
	g.t.Helper()
	req, _ := http.NewRequest(method, "http://"+g.srv.Addr("harness")+path, strings.NewReader(body))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		g.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

func (g *guestRig) register(id, token, target, standIn string, models ...string) int {
	g.t.Helper()
	reg := map[string]any{"id": id, "token": token, "target": target, "models": models}
	if standIn != "" {
		reg["standIn"] = standIn
	}
	b, _ := json.Marshal(reg)
	code, _ := g.harness("POST", RouteGuestTurns, string(b))
	return code
}

// mustRegister registers a Turn of the keyed target that admits m-main and m-small.
func (g *guestRig) mustRegister(id string) string {
	g.t.Helper()
	tok := newToken(g.t)
	if code := g.register(id, tok, "model-anthropic", "jr2-held-ANTHROPIC_API_KEY", "m-main", "m-small"); code != 201 {
		g.t.Fatalf("register %s: %d", id, code)
	}
	return tok
}

// t1 is the live token of the id t1.
func (g *guestRig) t1() *guestTurn {
	g.t.Helper()
	g.srv.guest.mu.Lock()
	defer g.srv.guest.mu.Unlock()
	t := g.srv.guest.byID["t1"]
	if t == nil {
		g.t.Fatal("no live token has the id t1")
	}
	return t
}

func (g *guestRig) withdraw(id string) (int, map[string]ModelUsage) {
	g.t.Helper()
	code, body := g.harness("DELETE", RouteGuestTurns+"/"+id, "")
	var out struct {
		ByModel map[string]ModelUsage `json:"byModel"`
	}
	if code == 200 {
		if err := json.Unmarshal([]byte(body), &out); err != nil {
			g.t.Fatalf("the DELETE's body %q: %v", body, err)
		}
	}
	return code, out.ByModel
}

// call is one request of the Sandbox to the model route.
func (g *guestRig) call(ctx context.Context, method, path string, hdr map[string]string, body string) (*http.Response, error) {
	req, _ := http.NewRequestWithContext(ctx, method, guestBase+path, strings.NewReader(body))
	for k, v := range hdr {
		if strings.EqualFold(k, "host") {
			req.Host = v
			continue
		}
		req.Header.Set(k, v)
	}
	return g.c.Do(req)
}

// do is call, read whole.
func (g *guestRig) do(method, path string, hdr map[string]string, body string) (int, string) {
	g.t.Helper()
	res, err := g.call(context.Background(), method, path, hdr, body)
	if err != nil {
		g.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer func() { _ = res.Body.Close() }()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

// anthropicError reads Anthropic's error JSON, and fails when the body is not one.
func anthropicError(t *testing.T, body string) (kind, message string) {
	t.Helper()
	var e struct {
		Type  string `json:"type"`
		Error struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(body), &e); err != nil || e.Type != "error" || e.Error.Type == "" {
		t.Fatalf("not Anthropic's error JSON: %q", body)
	}
	return e.Error.Type, e.Error.Message
}

func key(tok string) map[string]string { return map[string]string{"x-api-key": tok} }

const msgBody = `{"model":"m-main","max_tokens":30,"messages":[{"role":"user","content":"hi"}]}`

// W1: without `guestModel` the name is not answered, also where `*` permits each other name, and
// the route is not there. With it the resolver answers the name with its address.
func TestGuestModelNameIsServedOnlyWithGuestModel(t *testing.T) {
	off := newGuestRig(t, false, func(cfg map[string]any) {
		cfg["egress"] = append(cfg["egress"].([]map[string]any), map[string]any{"host": "*"})
	})
	if a := udpAsk(t, off.srv.Addr("dns"), query(GuestModelName, typeA)); rcode(a) != rcodeNXDom {
		t.Fatalf("guestModel false: rcode %d", rcode(a))
	}
	if a := udpAsk(t, off.srv.Addr("dns"), query("other.jr2.internal", typeA)); rcode(a) != rcodeNXDom {
		t.Fatalf("a name of jr2's domain under *: rcode %d", rcode(a))
	}
	if _, err := off.call(context.Background(), "POST", guestMessages, nil, msgBody); err == nil {
		t.Fatal("guestModel false: the TLS of the name was ended")
	}
	if code, _ := off.harness("POST", RouteGuestTurns, `{}`); code != 404 {
		t.Fatalf("guestModel false: the registration got %d", code)
	}
	// W2b: the Harness withdraws each live token at each start, also where no Agent has a guest
	// harness. No token is live, and the answer is the same.
	if code, body := off.harness("DELETE", RouteGuestTurns, ""); code != 200 || strings.TrimSpace(body) != `{"turns":{}}` {
		t.Fatalf("guestModel false: the DELETE of all got %d %q", code, body)
	}
	if len(off.fake.got()) != 0 {
		t.Fatal("the upstream got a request")
	}

	on := newGuestRig(t, true, nil)
	a := udpAsk(t, on.srv.Addr("dns"), query(GuestModelName, typeA))
	if rcode(a) != rcodeOK || ancount(a) != 1 || !bytes.HasSuffix(a, []byte{10, 96, 4, 17}) {
		t.Fatalf("guestModel true: rcode %d, %d answers", rcode(a), ancount(a))
	}
	if on.srv.CA().Leaf(GuestModelName) == nil {
		t.Fatal("no leaf for the name")
	}
	// Plain HTTP and another port do not carry the name.
	if code, _, _ := on.rig.do(on.client(false), "POST", "http://"+GuestModelName+guestMessages, nil); code != 403 {
		t.Fatalf("plain HTTP: %d", code)
	}
}

func TestGuestModelConfigRefusals(t *testing.T) {
	cases := map[string]string{
		`{"role":"instance","guestModel":true}`:                                                      "the Instance Custodian has no Sandbox",
		`{"address":"10.0.0.1","egress":[{"host":"model.jr2.internal"}]}`:                            "the domain of jr2's own names",
		`{"address":"10.0.0.1","egress":[{"host":"*.jr2.internal"}]}`:                                "the domain of jr2's own names",
		`{"address":"10.0.0.1","secrets":[{"name":"K","file":"/x","hosts":["model.jr2.internal"]}]}`: "the domain of jr2's own names",
	}
	for cfg, want := range cases {
		if _, err := Parse([]byte(cfg)); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v, want %q", cfg, err, want)
		}
	}
}

func TestGuestTurnRegistration(t *testing.T) {
	g := newGuestRig(t, true, nil)
	tok := newToken(t)
	const standIn = "jr2-held-ANTHROPIC_API_KEY"
	if code := g.register("turn-1", tok, "model-anthropic", standIn, "m-main"); code != 201 {
		t.Fatalf("register: %d", code)
	}
	for name, code := range map[string]int{
		"the same id":           g.register("turn-1", newToken(t), "model-anthropic", standIn, "m-main"),
		"the same token":        g.register("turn-2", tok, "model-anthropic", standIn, "m-main"),
		"an unknown target":     g.register("turn-3", newToken(t), "model-nope", "", "m-main"),
		"a bad id":              g.register("turn/4", newToken(t), "model-anthropic", standIn, "m-main"),
		"a short token":         g.register("turn-5", "abc", "model-anthropic", standIn, "m-main"),
		"no model":              g.register("turn-6", newToken(t), "model-anthropic", standIn),
		"17 models":             g.register("turn-7", newToken(t), "model-anthropic", standIn, strings.Split(strings.Repeat("m,", 16)+"m", ",")...),
		"not a model target":    g.register("turn-8", newToken(t), "local", "", "m-main"),
		"another Stand-in":      g.register("turn-9", newToken(t), "model-anthropic", "jr2-held-MODEL_KEY", "m-main"),
		"a key, no Stand-in":    g.register("turn-10", newToken(t), "model-anthropic", "", "m-main"),
		"a Stand-in and no key": g.register("turn-11", newToken(t), "model-free", standIn, "m-main"),
	} {
		want := 400
		switch name {
		case "the same id", "the same token":
			want = 409
		case "an unknown target":
			want = 404
		}
		if code != want {
			t.Errorf("%s: %d, want %d", name, code, want)
		}
	}
	if code, _ := g.harness("POST", RouteGuestTurns, `{"id":"x","token":"`+newToken(t)+`","target":"model-free","models":["m"],"more":1}`); code != 400 {
		t.Errorf("an unknown field: %d", code)
	}
	if code, _ := g.harness("GET", RouteGuestTurns, ""); code != 405 {
		t.Errorf("GET: %d", code)
	}
	if code, _ := g.withdraw("nope"); code != 404 {
		t.Errorf("an unknown id: %d", code)
	}
	if code, by := g.withdraw("turn-1"); code != 200 || len(by) != 0 {
		t.Errorf("the DELETE: %d %v", code, by)
	}
	if code, _ := g.withdraw("turn-1"); code != 404 {
		t.Errorf("a second DELETE: %d", code)
	}
	// The id and the token are free again.
	if code := g.register("turn-1", tok, "model-free", "", "m-main"); code != 201 {
		t.Errorf("register again: %d", code)
	}
	if strings.Contains(g.log.String(), tok) {
		t.Fatal("the log holds a token")
	}
	g.logHas(t, "action=guest-turn", "turn=turn-1", "upstream=model-anthropic", "models=1")
	g.logHas(t, "action=guest-turn-end", "turn=turn-1", "requests=0")
}

func TestGuestRouteRefusals(t *testing.T) {
	g := newGuestRig(t, true, nil)
	tok := g.mustRegister("t1")
	gone := g.mustRegister("t2")
	if code, _ := g.withdraw("t2"); code != 200 {
		t.Fatal("withdraw")
	}
	type want struct {
		status int
		kind   string
		text   string
	}
	cases := []struct {
		name   string
		method string
		path   string
		hdr    map[string]string
		body   string
		want   want
	}{
		{"no token", "POST", guestMessages, nil, msgBody, want{401, errAuthentication, "not live"}},
		{"a withdrawn token", "POST", guestMessages, key(gone), msgBody, want{401, errAuthentication, "not live"}},
		{"an unknown token", "POST", guestMessages, key(newToken(t)), msgBody, want{401, errAuthentication, "not live"}},
		{"a Bearer of another scheme", "POST", guestMessages, map[string]string{"Authorization": "Basic " + tok}, msgBody, want{401, errAuthentication, ""}},
		{"another path", "POST", "/v1/models", key(tok), msgBody, want{403, errPermission, "/v1/messages"}},
		{"a path with dot segments", "POST", "/v1/messages/../complete", key(tok), msgBody, want{403, errPermission, ""}},
		{"another method", "GET", guestMessages, key(tok), "", want{405, errInvalid, "POST"}},
		{"another method on count", "PUT", guestCount, key(tok), msgBody, want{405, errInvalid, "POST"}},
		{"a model the Turn does not admit", "POST", guestMessages, key(tok),
			`{"model":"m-big","max_tokens":1,"messages":[]}`, want{403, errPermission, "m-main, m-small"}},
		{"no model", "POST", guestCount, key(tok), `{"messages":[]}`, want{403, errPermission, "m-main, m-small"}},
		{"a model key twice", "POST", guestMessages, key(tok),
			`{"model":"m-main","model":"m-big","messages":[]}`, want{400, errInvalid, ""}},
		{"a model in another case", "POST", guestMessages, key(tok),
			`{"MODEL":"m-main","model":"m-big","messages":[]}`, want{403, errPermission, "m-big"}},
		{"web search", "POST", guestMessages, key(tok),
			`{"model":"m-main","tools":[{"name":"x","input_schema":{}},{"type":"web_search_20250305","name":"web_search"}]}`,
			want{403, errPermission, "web_search_20250305"}},
		{"web fetch on count", "POST", guestCount, key(tok),
			`{"model":"m-main","tools":[{"type":"web_fetch_20250910","name":"web_fetch"}]}`, want{403, errPermission, "web_fetch"}},
		{"code execution", "POST", guestMessages, key(tok),
			`{"model":"m-main","tools":[{"type":"code_execution_20250825","name":"code_execution"}]}`,
			want{403, errPermission, "Sandbox"}},
		{"an MCP toolset", "POST", guestMessages, key(tok),
			`{"model":"m-main","tools":[{"type":"mcp_toolset","mcp_server_name":"x"}]}`,
			want{403, errPermission, "mcp_toolset"}},
		{"mcp servers", "POST", guestMessages, key(tok),
			`{"model":"m-main","mcp_servers":[{"type":"url","url":"https://x.test/mcp","name":"x"}]}`,
			want{403, errPermission, "mcp_servers"}},
		{"not JSON", "POST", guestMessages, key(tok), `nope`, want{400, errInvalid, ""}},
		{"no max_tokens", "POST", guestMessages, key(tok), `{"model":"m-main","messages":[]}`,
			want{400, errInvalid, "max_tokens is required"}},
		{"a max_tokens above the bound", "POST", guestMessages, key(tok),
			`{"model":"m-main","max_tokens":9223372036854775807,"messages":[]}`, want{400, errInvalid, "1048576"}},
		{"another Host", "POST", guestMessages, map[string]string{"x-api-key": tok, "Host": "api.anthropic.com"}, msgBody,
			want{421, errInvalid, ""}},
	}
	for _, c := range cases {
		code, body := g.do(c.method, c.path, c.hdr, c.body)
		if code != c.want.status {
			t.Errorf("%s: %d %s, want %d", c.name, code, body, c.want.status)
			continue
		}
		kind, msg := anthropicError(t, body)
		if kind != c.want.kind || !strings.Contains(msg, c.want.text) {
			t.Errorf("%s: %s %q, want %s with %q", c.name, kind, msg, c.want.kind, c.want.text)
		}
	}
	if n := len(g.fake.got()); n != 0 {
		t.Fatalf("the upstream got %d refused requests", n)
	}
	if strings.Contains(g.log.String(), tok) {
		t.Fatal("the log holds a token")
	}
	g.logHas(t, "action=refuse", "target="+GuestModelName, "reason=model", "status=403")
}

// The call goes to the registered target alone, with the Stand-in swapped for the key, and the
// token never reaches the upstream.
func TestGuestRouteForwardsToItsTargetWithTheKey(t *testing.T) {
	g := newGuestRig(t, true, nil)
	tok := g.mustRegister("t1")
	hdr := map[string]string{"x-api-key": tok, "anthropic-version": "2023-06-01", "anthropic-beta": "b1",
		"X-Forwarded-Host": "evil.test", "Api-Key": "other", "Accept-Encoding": "br"}
	if code, body := g.do("POST", guestMessages+"?beta=true", hdr, msgBody); code != 200 || body != jsonSample {
		t.Fatalf("messages: %d %s", code, body)
	}
	// Bearer is accepted too.
	if code, _ := g.do("POST", guestCount, map[string]string{"Authorization": "Bearer " + tok}, msgBody); code != 200 {
		t.Fatalf("count with Bearer: %d", code)
	}
	reqs := g.fake.got()
	if len(reqs) != 2 {
		t.Fatalf("the upstream got %d requests", len(reqs))
	}
	m := reqs[0]
	if m.Host != "anthropic.test" || m.Path != guestMessages || m.Query != "beta=true" || m.Body != msgBody {
		t.Fatalf("the upstream saw %+v", m)
	}
	if m.Header.Get("x-api-key") != "sk-ant-real" || m.Header.Get("Authorization") != "" || m.Header.Get("Api-Key") != "" ||
		m.Header.Get("anthropic-version") != "2023-06-01" || m.Header.Get("anthropic-beta") != "b1" {
		t.Fatalf("the upstream's headers %v", m.Header)
	}
	if reqs[1].Path != guestCount || reqs[1].Header.Get("x-api-key") != "sk-ant-real" || reqs[1].Header.Get("Authorization") != "" {
		t.Fatalf("count: %+v", reqs[1])
	}
	for _, r := range reqs {
		for k, vs := range r.Header {
			for _, v := range vs {
				if strings.Contains(v, tok) {
					t.Fatalf("the token reached the upstream in %s", k)
				}
			}
		}
	}
	// A target with no key: no key header, and the target's base path.
	free := newToken(t)
	if code := g.register("t2", free, "model-free", "", "m-main"); code != 201 {
		t.Fatal("register")
	}
	if code, _ := g.do("POST", guestMessages, key(free), msgBody); code != 200 {
		t.Fatal("free")
	}
	last := g.fake.got()[2]
	if last.Path != "/base"+guestMessages || last.Header.Get("x-api-key") != "" || last.Header.Get("Authorization") != "" {
		t.Fatalf("free: %+v", last)
	}
	if strings.Contains(g.log.String(), tok) || strings.Contains(g.log.String(), free) {
		t.Fatal("the log holds a token")
	}
	g.logHas(t, "action=guest", "target="+GuestModelName, "status=200", "secret=ANTHROPIC_API_KEY", "turn=t1",
		"upstream=model-anthropic", "model=m-main")
}

func TestGuestUsageIsCountedByModel(t *testing.T) {
	g := newGuestRig(t, true, nil)
	tok := g.mustRegister("t1")
	stream := `{"model":"m-main","max_tokens":30,"stream":true,"messages":[]}`
	for range 2 {
		code, body := g.do("POST", guestMessages, key(tok), stream)
		if code != 200 || body != sseSample {
			t.Fatalf("stream: %d, the client got other bytes than the upstream sent", code)
		}
	}
	if code, _ := g.do("POST", guestMessages, key(tok), msgBody); code != 200 {
		t.Fatal("json")
	}
	if code, _ := g.do("POST", guestMessages, key(tok), strings.Replace(msgBody, "m-main", "m-small", 1)); code != 200 {
		t.Fatal("json small")
	}
	if code, body := g.do("POST", guestCount, key(tok), msgBody); code != 200 || body != `{"input_tokens":99}` {
		t.Fatal("count")
	}
	code, by := g.withdraw("t1")
	if code != 200 {
		t.Fatal(code)
	}
	wantMain := ModelUsage{Input: 25, Output: 18, CacheRead: 6, CacheWrite: 5, Requests: 3}
	wantSmall := ModelUsage{Input: 5, Output: 4, CacheRead: 0, CacheWrite: 1, Requests: 1}
	if len(by) != 2 || by["m-main"] != wantMain || by["m-small"] != wantSmall {
		t.Fatalf("byModel %+v", by)
	}
}

// The bytes of a stream reach the client as they come: an event that the upstream flushed is read
// while the upstream still holds the rest.
func TestGuestStreamIsNotHeldBack(t *testing.T) {
	g := newGuestRig(t, true, nil)
	tok := g.mustRegister("t1")
	more := make(chan struct{})
	g.fake.setHook(func(w http.ResponseWriter, r *http.Request, _ []byte) {
		w.Header().Set("Content-Type", "text/event-stream")
		first, rest, _ := strings.Cut(sseSample, "\n\n")
		_, _ = io.WriteString(w, first+"\n\n")
		w.(http.Flusher).Flush()
		select {
		case <-more:
		case <-r.Context().Done():
			return
		}
		_, _ = io.WriteString(w, rest)
	})
	res, err := g.call(context.Background(), "POST", guestMessages, key(tok), msgBody)
	if err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(res.Body)
	line, err := br.ReadString('\n')
	if err != nil || line != "event: message_start\n" {
		t.Fatalf("the first line %q: %v", line, err)
	}
	close(more)
	_, _ = io.ReadAll(br)
	_ = res.Body.Close()
	if _, by := g.withdraw("t1"); by["m-main"].Output != 7 {
		t.Fatalf("byModel %+v", by)
	}
}

// blockHook makes the upstream hold each request until release, or until its call ends. started
// gets the `x-seq` of each request that reached it, and ended each that saw its call end.
func blockHook(started, ended chan string, release chan struct{}) func(http.ResponseWriter, *http.Request, []byte) {
	return func(w http.ResponseWriter, r *http.Request, _ []byte) {
		started <- r.Header.Get("x-seq")
		select {
		case <-release:
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, jsonSample)
		case <-r.Context().Done():
			ended <- r.Header.Get("x-seq")
		}
	}
}

// waitLen waits for an event. The minute only ends a test that hangs.
func waitLen(t *testing.T, n func() int, want int) {
	t.Helper()
	deadline := time.Now().Add(time.Minute)
	for n() != want {
		if time.Now().After(deadline) {
			t.Fatalf("waiting: %d, want %d", n(), want)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

type answer struct {
	seq    string
	status int
	body   string
	err    error
}

// The line of one token: 4 run, 16 wait in order, one more gets 429; a client that goes away
// leaves the line; the DELETE wakes each request that waits with 401 and ends each upstream call.
func TestGuestLineAndWithdrawal(t *testing.T) {
	g := newGuestRig(t, true, nil)
	tok := g.mustRegister("t1")
	other := g.mustRegister("t2")
	started, ended := make(chan string, 64), make(chan string, 64)
	release := make(chan struct{})
	g.fake.setHook(blockHook(started, ended, release))
	turn := g.t1()
	waiting := func() int { turn.mu.Lock(); defer turn.mu.Unlock(); return len(turn.waiting) }
	answers := make(chan answer, 64)
	send := func(ctx context.Context, seq, tok string) {
		go func() {
			res, err := g.call(ctx, "POST", guestMessages, map[string]string{"x-api-key": tok, "x-seq": seq}, msgBody)
			if err != nil {
				answers <- answer{seq: seq, err: err}
				return
			}
			b, err := io.ReadAll(res.Body)
			_ = res.Body.Close()
			answers <- answer{seq: seq, status: res.StatusCode, body: string(b), err: err}
		}()
	}
	for i := range 4 {
		send(context.Background(), fmt.Sprint(i), tok)
	}
	for range 4 {
		<-started
	}
	// The fifth waits.
	cancelled, cancel := context.WithCancel(context.Background())
	send(cancelled, "4", tok)
	waitLen(t, waiting, 1)
	for i := 5; i < 20; i++ {
		send(context.Background(), fmt.Sprint(i), tok)
		waitLen(t, waiting, i-3)
	}
	select {
	case s := <-started:
		t.Fatalf("request %s ran beyond 4", s)
	case <-time.After(100 * time.Millisecond):
	}
	// The twenty-first gets 429.
	code, body := g.do("POST", guestMessages, key(tok), msgBody)
	if kind, _ := anthropicError(t, body); code != 429 || kind != errRateLimit {
		t.Fatalf("the 21st: %d %s", code, body)
	}
	// Another token has a line of its own.
	send(context.Background(), "other", other)
	if s := <-started; s != "other" {
		t.Fatalf("another token waited: %s", s)
	}
	// A client that goes away leaves the line, and its place is free.
	cancel()
	if a := <-answers; a.seq != "4" || a.err == nil {
		t.Fatalf("the cancelled request: %+v", a)
	}
	waitLen(t, waiting, 15)
	send(context.Background(), "20", tok)
	waitLen(t, waiting, 16)
	// One run ends: the first that waits runs next, in order.
	release <- struct{}{}
	if a := <-answers; a.status != 200 {
		t.Fatalf("a released request: %+v", a)
	}
	if s := <-started; s != "5" {
		t.Fatalf("request %s ran first, want 5", s)
	}
	// The DELETE: the 4 that run are cancelled upstream and get 401, and so do the 15 that wait.
	start := time.Now()
	code, _ = g.withdraw("t1")
	if code != 200 || time.Since(start) > GuestDrain {
		t.Fatalf("the DELETE: %d after %s", code, time.Since(start))
	}
	for range 4 {
		select {
		case <-ended:
		case <-time.After(5 * time.Second):
			t.Fatal("an upstream call in flight did not end")
		}
	}
	unauth := 0
	for range 19 {
		a := <-answers
		if a.err != nil {
			t.Fatalf("request %s: %v", a.seq, a.err)
		}
		if a.status == 401 {
			if kind, _ := anthropicError(t, a.body); kind != errAuthentication {
				t.Fatalf("request %s: %s", a.seq, a.body)
			}
			unauth++
		}
	}
	if unauth != 19 {
		t.Fatalf("%d of 19 got 401", unauth)
	}
	// The other token's request still runs.
	close(release)
	if a := <-answers; a.seq != "other" || a.status != 200 {
		t.Fatalf("the other token: %+v", a)
	}
}

// A DELETE in the middle of a stream ends the upstream call. A stream gives its output only in its
// message_delta, so a stream that the DELETE cut before it is counted with its max_tokens (30): the
// output that the model made before the cut, which the upstream bills, is not in the bytes that
// came. A stream whose message_delta came before the cut is counted with that output.
func TestGuestWithdrawalCountsAStreamThatItCut(t *testing.T) {
	head, _, _ := strings.Cut(sseSample, "event: content_block_stop")
	for name, tc := range map[string]struct {
		sent string
		want ModelUsage
	}{
		"before message_delta": {sent: head,
			want: ModelUsage{Input: 10, Output: 30, CacheRead: 3, CacheWrite: 2, Requests: 1}},
		"after message_delta": {sent: strings.TrimSuffix(sseSample, "event: message_stop\n"+`data: {"type":"message_stop"}`+"\n\n"),
			want: ModelUsage{Input: 10, Output: 7, CacheRead: 3, CacheWrite: 2, Requests: 1}},
	} {
		t.Run(name, func(t *testing.T) {
			g := newGuestRig(t, true, nil)
			tok := g.mustRegister("t1")
			ended := make(chan struct{})
			g.fake.setHook(func(w http.ResponseWriter, r *http.Request, _ []byte) {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, tc.sent)
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				close(ended)
			})
			res, err := g.call(context.Background(), "POST", guestMessages, key(tok), msgBody)
			if err != nil {
				t.Fatal(err)
			}
			br := bufio.NewReader(res.Body)
			if _, err := br.ReadString('\n'); err != nil {
				t.Fatal(err)
			}
			// The count has what came, before the DELETE.
			turn := g.t1()
			wantBefore := int(tc.want.Output)
			if wantBefore == 30 {
				wantBefore = 1
			}
			waitLen(t, func() int {
				turn.mu.Lock()
				defer turn.mu.Unlock()
				if m := turn.usage["m-main"]; m != nil {
					return int(m.Output)
				}
				return 0
			}, wantBefore)
			code, by := g.withdraw("t1")
			if code != 200 || by["m-main"] != tc.want {
				t.Fatalf("the DELETE: %d %+v", code, by)
			}
			select {
			case <-ended:
			case <-time.After(5 * time.Second):
				t.Fatal("the upstream call did not end")
			}
			_, _ = io.ReadAll(br)
			_ = res.Body.Close()
		})
	}
}

// A DELETE before the answer of a call comes ends the call. The model may have spent already, so
// the call is counted with its max_tokens (30); a count of tokens is not counted.
func TestGuestWithdrawalCountsACallWithNoAnswer(t *testing.T) {
	g := newGuestRig(t, true, nil)
	tok := g.mustRegister("t1")
	started, ended := make(chan string, 4), make(chan string, 4)
	g.fake.setHook(blockHook(started, ended, make(chan struct{})))
	answers := make(chan answer, 2)
	for _, path := range []string{guestMessages, guestCount} {
		go func() {
			code, body := g.do("POST", path, key(tok), msgBody)
			answers <- answer{seq: path, status: code, body: body}
		}()
		<-started
	}
	code, by := g.withdraw("t1")
	if want := (ModelUsage{Output: 30, Requests: 1}); code != 200 || len(by) != 1 || by["m-main"] != want {
		t.Fatalf("the DELETE: %d %+v", code, by)
	}
	for range 2 {
		if a := <-answers; a.status != 401 {
			t.Fatalf("%s: %+v", a.seq, a)
		}
	}
}

// The count reads the usage from any split of the bytes, with \n or \r\n.
func TestSSEUsageInAnySplit(t *testing.T) {
	want := guestUsage{input: 10, output: 7, cacheRead: 3, cacheWrite: 2}
	for _, text := range []string{sseSample, strings.ReplaceAll(sseSample, "\n", "\r\n"), strings.ReplaceAll(sseSample, "\n", "\r")} {
		for i := 0; i <= len(text); i++ {
			p := &sseUsage{}
			p.write([]byte(text[:i]))
			p.write([]byte(text[i:]))
			if got := p.end(); got != want {
				t.Fatalf("split at %d: %+v", i, got)
			}
		}
		p := &sseUsage{}
		for i := range len(text) {
			p.write([]byte{text[i]})
		}
		if got := p.end(); got != want {
			t.Fatalf("one byte at a time: %+v", got)
		}
	}
	// A line longer than the bound is not read, and the events after it are.
	long := "data: {\"type\":\"content_block_delta\",\"x\":\"" + strings.Repeat("a", maxUsageLine) + "\"}\n\n"
	p := &sseUsage{}
	p.write([]byte(long + sseSample))
	if got := p.end(); got != want {
		t.Fatalf("after a long line: %+v", got)
	}
	if cap(p.line) > 2*maxUsageLine {
		t.Fatalf("the line grew to %d", cap(p.line))
	}
	// A stream cut after message_start counts what came.
	p = &sseUsage{}
	first, _, _ := strings.Cut(sseSample, "\n\n")
	p.write([]byte(first + "\n"))
	if got := p.end(); got != (guestUsage{input: 10, output: 1, cacheRead: 3, cacheWrite: 2}) {
		t.Fatalf("a cut stream: %+v", got)
	}
}

func TestJSONUsage(t *testing.T) {
	j := &jsonUsage{}
	j.write([]byte(jsonSample[:40]))
	j.write([]byte(jsonSample[40:]))
	if got := j.end(); got != (guestUsage{input: 5, output: 4, cacheWrite: 1}) {
		t.Fatalf("%+v", got)
	}
	// An answer longer than the bound: the usage at its end is read from the tail.
	big := `{"content":[{"type":"text","text":"` + strings.Repeat("x", maxUsageJSON) + `"}],"usage":{"input_tokens":3,"output_tokens":9}}`
	j = &jsonUsage{}
	for b := []byte(big); len(b) > 0; {
		n := min(len(b), 32<<10)
		j.write(b[:n])
		b = b[n:]
	}
	if got := j.end(); got != (guestUsage{input: 3, output: 9}) {
		t.Fatalf("a long answer: %+v", got)
	}
	if cap(j.buf) > maxUsageJSON+4*usageTail {
		t.Fatalf("the buffer grew to %d", cap(j.buf))
	}
}

// The guest route's own check of the body: a duplicate key anywhere at the top or in a tool is
// refused, so the upstream cannot read another value than `proxy` judged.
func TestJudgeGuestRequest(t *testing.T) {
	models := []string{"m"}
	for body, status := range map[string]int{
		`{"model":"m"}`: 0,
		`{"model":"m","tools":[{"type":"custom","type":"web_search_20250305"}]}`: 400,
		`{"model":"m","tools":{"type":"web_search_20250305"}}`:                   400,
		`{"model":"m"} {"model":"x"}`:                                            400,
		`{"model":"m","tools":[{"type":"web_fetch_x"}]}`:                         403,
		`{"model":"m","tools":[{"type":"bash_20250124","name":"bash"}]}`:         0,
		`{"model":"m","tools":[{"type":"web_search"}]}`:                          403,
		`{"model":"m","tools":[{"type":"web_fetch20260101"}]}`:                   403,
		`{"model":"m","tools":[{"type":"code_execution_20250522"}]}`:             403,
		`{"model":"m","tools":[{"type":"code_execution"}]}`:                      403,
		`{"model":"m","tools":[{"type":"mcp_toolset"}]}`:                         403,
		`{"model":"m","tools":[{"type":"text_editor_20250728"}]}`:                0,
		`{"model":"m","mcp_servers":null}`:                                       403,
		`["m"]`:                                                                  400,
		`{"model":1}`:                                                            403,
		`{"model":"m","max_tokens":9}`:                                           0,
		`{"model":"m","max_tokens":"9"}`:                                         400,
		`{"model":"m","max_tokens":1.5}`:                                         400,
		`{"model":"m","max_tokens":9e3}`:                                         400,
		`{"model":"m","max_tokens":-1}`:                                          400,
		`{"model":"m","max_tokens":0}`:                                           400,
		`{"model":"m","max_tokens":1048576}`:                                     0,
		`{"model":"m","max_tokens":1048577}`:                                     400,
		`{"model":"m","max_tokens":9223372036854775807}`:                         400,
	} {
		if _, _, got, _, _, _ := judgeGuestRequest([]byte(body), models); got != status {
			t.Errorf("%s: %d, want %d", body, got, status)
		}
	}
	if _, n, _, _, _, _ := judgeGuestRequest([]byte(`{"model":"m","max_tokens":32000}`), models); n != 32000 {
		t.Errorf("max_tokens: %d", n)
	}
}

// pastBuffer is an answer that no buffer holds: more than guestAnswerBuffer and what the sockets and
// the HTTP/2 windows between the upstream and the client hold.
const pastBuffer = guestAnswerBuffer + 24<<20

// pings are about 37 KB of events of a stream that have no usage.
var pings = strings.Repeat("event: ping\ndata: {\"type\": \"ping\"}\n\n", 1000)

// paddedJSON is jsonSample with n bytes more before its usage.
func paddedJSON(n int) string {
	return strings.Replace(jsonSample, `"name":"x"`, `"name":"`+strings.Repeat("x", n)+`"`, 1)
}

// sendAfterRead writes the first part of an answer, and gives true when the client has read of it
// (it closes read): then the test, and not the load of the host, orders the rest of the answer after
// the client's first read. False: the request ended.
func sendAfterRead(w http.ResponseWriter, r *http.Request, first string, read <-chan struct{}) bool {
	_, _ = io.WriteString(w, first)
	w.(http.Flusher).Flush()
	select {
	case <-read:
		return true
	case <-r.Context().Done():
		return false
	}
}

// A client that holds its answer and reads no more holds neither the DELETE nor the count: the
// usage that `proxy` read is counted, and the DELETE ends the request before GuestDrain ends its
// wait. So it is for an answer that fills the buffer and for one that waits whole in it.
func TestGuestWithdrawalOfAClientThatStoppedReading(t *testing.T) {
	for _, h2 := range []bool{true, false} {
		for _, kind := range []string{"stream", "json", "json-in-buffer"} {
			t.Run(fmt.Sprintf("h2=%v,%s", h2, kind), func(t *testing.T) {
				g := newGuestRig(t, true, nil)
				g.c = g.client(h2)
				tok := g.mustRegister("t1")
				stream := kind == "stream"
				read := make(chan struct{})
				var written atomic.Int64
				g.fake.setHook(func(w http.ResponseWriter, r *http.Request, _ []byte) {
					if !stream {
						size := pastBuffer
						if kind == "json-in-buffer" {
							size = guestAnswerBuffer - 1<<20
						}
						w.Header().Set("Content-Type", "application/json")
						body := paddedJSON(size)
						if sendAfterRead(w, r, body[:10], read) {
							_, _ = io.WriteString(w, body[10:])
						}
						return
					}
					w.Header().Set("Content-Type", "text/event-stream")
					first, _, _ := strings.Cut(sseSample, "\n\n")
					if !sendAfterRead(w, r, first+"\n\n", read) {
						return
					}
					for r.Context().Err() == nil {
						n, err := io.WriteString(w, pings)
						written.Add(int64(n))
						if err != nil {
							return
						}
					}
				})
				res, err := g.call(t.Context(), "POST", guestMessages, key(tok), msgBody)
				if err != nil {
					t.Fatal(err)
				}
				defer func() { _ = res.Body.Close() }()
				if _, err := res.Body.Read(make([]byte, 1)); err != nil {
					t.Fatal(err)
				}
				close(read)
				// The client reads no more; `proxy` reads on. Wait until the upstream has written a
				// stream that no buffer holds, or until `proxy` has read the usage of a JSON answer,
				// its last key: a DELETE before that counts the answer's `max_tokens`, as for each
				// cut answer.
				turn := g.t1()
				waitLen(t, func() int {
					if stream {
						return int(min(written.Load(), pastBuffer))
					}
					turn.mu.Lock()
					defer turn.mu.Unlock()
					if m := turn.usage["m-main"]; m != nil && m.Input == 5 {
						return pastBuffer
					}
					return 0
				}, pastBuffer)
				code, by := g.withdraw("t1")
				// The DELETE cut the stream before its message_delta: its max_tokens (30) is its output.
				want := ModelUsage{Input: 10, Output: 30, CacheRead: 3, CacheWrite: 2, Requests: 1}
				if !stream {
					want = ModelUsage{Input: 5, Output: 4, CacheWrite: 1, Requests: 1}
				}
				if code != 200 || by["m-main"] != want {
					t.Fatalf("the DELETE: %d %+v", code, by)
				}
				// The request ended, and not the wait of the DELETE.
				g.logHas(t, "action=guest-turn-end", "turn=t1", "drained=true")
				if kind != "json-in-buffer" {
					g.logHas(t, "action=guest ", "turn=t1", "answer=cut")
				}
				// The client's answer was ended: it does not end whole.
				if _, err := io.ReadAll(res.Body); err == nil {
					t.Fatal("the answer of a client that stopped reading ended whole")
				}
			})
		}
	}
}

// The usage of an answer is counted when `proxy` reads it from the upstream, and not when the
// client reads it: a client that reads one byte and stops, or that goes away, hides no usage. The
// upstream writes an answer far longer than each buffer between it and the client, and then the
// usage of its output.
func TestGuestUsageDoesNotWaitForTheClient(t *testing.T) {
	const output = 4242
	final := "event: message_delta\n" +
		`data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4242}}` + "\n\n" +
		"event: message_stop\n" + `data: {"type":"message_stop"}` + "\n\n"
	for _, h2 := range []bool{true, false} {
		for _, gone := range []bool{false, true} {
			for _, stream := range []bool{true, false} {
				t.Run(fmt.Sprintf("h2=%v,gone=%v,stream=%v", h2, gone, stream), func(t *testing.T) {
					g := newGuestRig(t, true, nil)
					g.c = g.client(h2)
					tok := g.mustRegister("t1")
					read, upstreamEnded := make(chan struct{}), make(chan struct{})
					g.fake.setHook(func(w http.ResponseWriter, r *http.Request, _ []byte) {
						defer close(upstreamEnded)
						if !stream {
							w.Header().Set("Content-Type", "application/json")
							body := strings.Replace(paddedJSON(pastBuffer), `"output_tokens":4}`, `"output_tokens":4242}`, 1)
							if sendAfterRead(w, r, body[:10], read) {
								_, _ = io.WriteString(w, body[10:])
							}
							return
						}
						w.Header().Set("Content-Type", "text/event-stream")
						first, _, _ := strings.Cut(sseSample, "\n\n")
						if !sendAfterRead(w, r, first+"\n\n", read) {
							return
						}
						for written := 0; written < pastBuffer; written += len(pings) {
							if _, err := io.WriteString(w, pings); err != nil {
								return
							}
						}
						_, _ = io.WriteString(w, final)
					})
					ctx, cancel := context.WithCancel(t.Context())
					defer cancel()
					res, err := g.call(ctx, "POST", guestMessages, key(tok), msgBody)
					if err != nil {
						t.Fatal(err)
					}
					defer func() { _ = res.Body.Close() }()
					if _, err := res.Body.Read(make([]byte, 1)); err != nil {
						t.Fatal(err)
					}
					if gone {
						cancel()
					}
					close(read)
					select {
					case <-upstreamEnded:
					case <-time.After(time.Minute):
						t.Fatal("the upstream was held: proxy did not read its answer")
					}
					// Before the DELETE: the count has the output.
					turn := g.t1()
					waitLen(t, func() int {
						turn.mu.Lock()
						defer turn.mu.Unlock()
						if m := turn.usage["m-main"]; m != nil {
							return int(m.Output)
						}
						return 0
					}, output)
					// Through the DELETE.
					code, by := g.withdraw("t1")
					want := ModelUsage{Input: 10, Output: output, CacheRead: 3, CacheWrite: 2, Requests: 1}
					if !stream {
						want = ModelUsage{Input: 5, Output: output, CacheWrite: 1, Requests: 1}
					}
					if code != 200 || by["m-main"] != want {
						t.Fatalf("the DELETE: %d %+v", code, by)
					}
				})
			}
		}
	}
}

// A client gets each byte of a long answer, whole, however slowly it reads: here it reads nothing
// until the upstream has written the whole of it.
func TestGuestLongAnswerReachesAClientThatReads(t *testing.T) {
	sse := strings.Repeat(pings, 256) + sseSample
	for name, a := range map[string]struct {
		mime, body string
		output     int64
	}{
		"stream": {"text/event-stream", sse, 7},
		"json":   {"application/json", paddedJSON(len(sse)), 4},
	} {
		for _, h2 := range []bool{true, false} {
			t.Run(fmt.Sprintf("h2=%v,%s", h2, name), func(t *testing.T) {
				g := newGuestRig(t, true, nil)
				g.c = g.client(h2)
				tok := g.mustRegister("t1")
				upstreamEnded := make(chan struct{})
				g.fake.setHook(func(w http.ResponseWriter, r *http.Request, _ []byte) {
					defer close(upstreamEnded)
					w.Header().Set("Content-Type", a.mime)
					_, _ = io.WriteString(w, a.body)
				})
				res, err := g.call(t.Context(), "POST", guestMessages, key(tok), msgBody)
				if err != nil {
					t.Fatal(err)
				}
				defer func() { _ = res.Body.Close() }()
				<-upstreamEnded
				got, err := io.ReadAll(res.Body)
				if err != nil || res.StatusCode != 200 || string(got) != a.body {
					t.Fatalf("%d: the client got %d bytes of %d: %v", res.StatusCode, len(got), len(a.body), err)
				}
				if _, by := g.withdraw("t1"); by["m-main"].Output != a.output {
					t.Fatalf("byModel %+v", by)
				}
			})
		}
	}
}

// The buffer of an answer: each answer has guestAnswerOwn for itself, and takes more from the
// shared bytes, at most guestAnswerBuffer in all. What the client reads, and what it drops, goes
// back.
func TestGuestAnswerBufferSharesItsBytes(t *testing.T) {
	shared := &byteBudget{free: guestAnswerShared}
	// Each answer is of a token of its own.
	answer := func() *answerBuffer {
		return &answerBuffer{token: &byteBudget{free: guestAnswerToken}, shared: shared}
	}
	fill := func(a *answerBuffer) (n int) {
		block := make([]byte, answerBlock)
		for a.add(block) {
			n += len(block)
			// No answer holds more than its own bytes and each shared byte: a buffer that refuses nothing must fail here.
			if n > guestAnswerOwn+guestAnswerShared {
				t.Fatalf("an answer took %d bytes and no bound refused it", n)
			}
		}
		return n
	}
	const above = guestAnswerBuffer - guestAnswerOwn
	var full []*answerBuffer
	for shared.free >= above {
		a := answer()
		if n := fill(a); n != guestAnswerBuffer {
			t.Fatalf("an answer held %d bytes, want %d", n, guestAnswerBuffer)
		}
		full = append(full, a)
		// Checked at each answer: the loop would take memory with no end if an answer took no shared bytes.
		if want := guestAnswerShared - int64(len(full))*above; shared.free != want {
			t.Fatalf("with %d full answers %d shared bytes are free, want %d", len(full), shared.free, want)
		}
	}
	left := int(shared.free)
	last := answer()
	if n := fill(last); n != guestAnswerOwn+left || shared.free != 0 {
		t.Fatalf("the answer that took the last shared bytes held %d, want %d", n, guestAnswerOwn+left)
	}
	own := answer()
	if n := fill(own); n != guestAnswerOwn {
		t.Fatalf("with no shared bytes an answer held %d, want its own %d", n, guestAnswerOwn)
	}
	own.drop()
	last.drop()
	if int(shared.free) != left {
		t.Fatalf("after the drop %d bytes are free, want %d", shared.free, left)
	}
	b := make([]byte, 1000)
	for _, a := range full {
		n := 0
		for !a.empty() {
			n += a.read(b)
		}
		if n != guestAnswerBuffer {
			t.Fatalf("the client read %d bytes of %d", n, guestAnswerBuffer)
		}
		a.drop()
		if a.token.free != guestAnswerToken {
			t.Fatalf("after the answer %d bytes of its token are free, want %d", a.token.free, guestAnswerToken)
		}
	}
	if shared.free != guestAnswerShared {
		t.Fatalf("after each answer %d shared bytes are free, want %d", shared.free, guestAnswerShared)
	}
}

// The answers of one token hold at most guestAnswerToken of the shared bytes, and a block that the
// shared bytes refuse is not counted on the token.
func TestGuestAnswerBufferBoundsEachToken(t *testing.T) {
	shared := &byteBudget{free: guestAnswerShared}
	token := &byteBudget{free: guestAnswerToken}
	block := make([]byte, answerBlock)
	answers := make([]*answerBuffer, GuestRunning)
	for i := range answers {
		answers[i] = &answerBuffer{token: token, shared: shared}
		for n := 0; n < guestAnswerBuffer && answers[i].add(block); n += answerBlock {
		}
	}
	if held := guestAnswerShared - shared.free; held != guestAnswerToken || token.free != 0 {
		t.Fatalf("the answers of one token hold %d shared bytes, want %d", held, guestAnswerToken)
	}
	for _, a := range answers {
		a.drop()
	}
	shared.free = 0
	a := &answerBuffer{token: token, shared: shared}
	for n := 0; n < guestAnswerBuffer && a.add(block); n += answerBlock {
	}
	if token.free != guestAnswerToken {
		t.Fatalf("%d bytes of the token are free, want %d", token.free, guestAnswerToken)
	}
}

// The answers of one token whose client does not read cut no answer of another token (ADR-0059): its
// client gets each byte, also when it reads nothing until the upstream has written the whole.
func TestGuestAnswersOfOneTokenLeaveRoomForAnother(t *testing.T) {
	g := newGuestRig(t, true, nil)
	g.c = g.client(false)
	hog, other := g.mustRegister("t1"), g.mustRegister("t2")
	free := func() int64 {
		g.srv.guestAnswers.mu.Lock()
		defer g.srv.guestAnswers.mu.Unlock()
		return g.srv.guestAnswers.free
	}
	const size = guestAnswerBuffer - 512<<10
	block := []byte(pings)[:answerBlock]
	ended := make(chan struct{}, GuestRunning+1)
	g.fake.setHook(func(w http.ResponseWriter, r *http.Request, _ []byte) {
		defer func() { ended <- struct{}{} }()
		w.Header().Set("Content-Type", "text/event-stream")
		if r.Header.Get("x-role") != "hog" {
			for n := 0; n < size; n += answerBlock {
				if _, err := w.Write(block); err != nil {
					return
				}
			}
			return
		}
		// Write until the answer holds nearly a whole buffer, or until no buffer holds what came. The
		// pause lets `proxy` read each block before the next one.
		want := free() - (guestAnswerBuffer - guestAnswerOwn) + 8*answerBlock
		for n := 0; n < pastBuffer && free() > want; n += answerBlock {
			if _, err := w.Write(block); err != nil {
				return
			}
			w.(http.Flusher).Flush()
			time.Sleep(200 * time.Microsecond)
		}
	})
	call := func(tok, role string) io.ReadCloser {
		res, err := g.call(t.Context(), "POST", guestMessages, map[string]string{"x-api-key": tok, "x-role": role}, msgBody)
		if err != nil {
			t.Fatal(err)
		}
		select {
		case <-ended:
		case <-time.After(time.Minute):
			t.Fatal("the upstream did not end: proxy did not read its answer")
		}
		return res.Body
	}
	for range GuestRunning {
		body := call(hog, "hog")
		defer func() { _ = body.Close() }()
	}
	// The receive buffer of the other client is small, so that the bytes wait in `proxy`.
	g.c = g.client(false)
	tr := g.c.Transport.(*http.Transport)
	dial := tr.DialContext
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		c, err := dial(ctx, network, addr)
		if tc, ok := c.(*net.TCPConn); ok {
			_ = tc.SetReadBuffer(256 << 10)
		}
		return c, err
	}
	body := call(other, "other")
	defer func() { _ = body.Close() }()
	if n, err := io.Copy(io.Discard, body); err != nil || n != size {
		t.Fatalf("beside the answers of another token, the client got %d bytes of %d: %v", n, size, err)
	}
}

// The buffer gives the bytes in their order, for each size of write and read.
func TestGuestAnswerBufferKeepsTheOrder(t *testing.T) {
	a := &answerBuffer{token: &byteBudget{free: guestAnswerToken}, shared: &byteBudget{free: guestAnswerShared}}
	in := make([]byte, 5<<20)
	_, _ = rand.Read(in)
	var out []byte
	b := make([]byte, 7777)
	for i, rest := 0, in; len(rest) > 0; i++ {
		n := min(len(rest), 1+(i*7919)%answerBlock)
		if !a.add(rest[:n]) {
			t.Fatal("the buffer was full")
		}
		rest = rest[n:]
		// The client reads less than what comes, and catches up at times.
		for k := 0; !a.empty() && (k < 1 || i%50 == 0); k++ {
			out = append(out, b[:a.read(b)]...)
		}
	}
	for !a.empty() {
		out = append(out, b[:a.read(b)]...)
	}
	if !bytes.Equal(in, out) {
		t.Fatalf("%d bytes came out of %d, or in another order", len(out), len(in))
	}
}

// DELETE /_jr2/guest-turns withdraws each live token, as a DELETE of each id would: a request
// that waits gets 401, and a request in flight is cancelled.
func TestGuestWithdrawAll(t *testing.T) {
	g := newGuestRig(t, true, nil)
	toks := []string{g.mustRegister("t1"), g.mustRegister("t2")}
	started, ended := make(chan string, 64), make(chan string, 64)
	release := make(chan struct{})
	defer close(release)
	g.fake.setHook(blockHook(started, ended, release))
	answers := make(chan answer, 64)
	send := func(seq, tok string) {
		go func() {
			res, err := g.call(context.Background(), "POST", guestMessages,
				map[string]string{"x-api-key": tok, "x-seq": seq}, msgBody)
			if err != nil {
				answers <- answer{seq: seq, err: err}
				return
			}
			b, err := io.ReadAll(res.Body)
			_ = res.Body.Close()
			answers <- answer{seq: seq, status: res.StatusCode, body: string(b), err: err}
		}()
	}
	for i := range 4 {
		send(fmt.Sprint(i), toks[0])
	}
	for range 4 {
		<-started
	}
	send("w", toks[0])
	turn := g.t1()
	waitLen(t, func() int { turn.mu.Lock(); defer turn.mu.Unlock(); return len(turn.waiting) }, 1)
	send("t2", toks[1])
	<-started
	start := time.Now()
	code, body := g.harness("DELETE", RouteGuestTurns, "")
	if code != 200 || time.Since(start) > GuestDrain/2 {
		t.Fatalf("the DELETE: %d %q after %s", code, body, time.Since(start))
	}
	// The answer gives the count of each Turn that it withdrew, by its id (A-3, C-2 of the
	// validation of v0.12.0): the Harness that ran them is gone.
	var all struct {
		Turns map[string]GuestSpent `json:"turns"`
	}
	if err := json.Unmarshal([]byte(body), &all); err != nil || len(all.Turns) != 2 {
		t.Fatalf("the DELETE's answer %q: %v", body, err)
	}
	if _, ok := all.Turns["t1"]; !ok {
		t.Fatalf("the DELETE's answer has no t1: %q", body)
	}
	for range 5 {
		select {
		case <-ended:
		case <-time.After(5 * time.Second):
			t.Fatal("an upstream call in flight did not end")
		}
	}
	for range 6 {
		a := <-answers
		if a.err != nil || a.status != 401 {
			t.Fatalf("request %s: %+v", a.seq, a)
		}
	}
	for _, tok := range toks {
		if code, _ := g.do("POST", guestMessages, key(tok), msgBody); code != 401 {
			t.Fatalf("a withdrawn token: %d", code)
		}
	}
	if code, _ := g.withdraw("t1"); code != 404 {
		t.Fatalf("the id after the DELETE of all: %d", code)
	}
	// With no live token it answers the same, and a new token is live.
	if code, _ := g.harness("DELETE", RouteGuestTurns, ""); code != 200 {
		t.Fatal(code)
	}
	tok := g.mustRegister("t1")
	g.fake.setHook(nil)
	if code, _ := g.do("POST", guestMessages, key(tok), msgBody); code != 200 {
		t.Fatalf("a new token: %d", code)
	}
}

// A DELETE while the body of a request still comes ends the request at once with 401, and the
// request does not reach the upstream.
func TestGuestWithdrawalWhileTheBodyComes(t *testing.T) {
	g := newGuestRig(t, true, nil)
	tok := g.mustRegister("t1")
	pr, pw := io.Pipe()
	defer func() { _ = pw.Close() }()
	req, _ := http.NewRequest("POST", guestBase+guestMessages, pr)
	req.Header.Set("x-api-key", tok)
	answers := make(chan answer, 1)
	go func() {
		res, err := g.c.Do(req)
		if err != nil {
			answers <- answer{err: err}
			return
		}
		b, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		answers <- answer{status: res.StatusCode, body: string(b)}
	}()
	if _, err := io.WriteString(pw, `{"model":"m-main",`); err != nil {
		t.Fatal(err)
	}
	turn := g.t1()
	waitLen(t, func() int { turn.mu.Lock(); defer turn.mu.Unlock(); return turn.running }, 1)
	start := time.Now()
	if code, _ := g.withdraw("t1"); code != 200 {
		t.Fatal(code)
	}
	if took := time.Since(start); took > GuestDrain/2 {
		t.Fatalf("the DELETE took %s", took)
	}
	a := <-answers
	if a.err != nil || a.status != 401 {
		t.Fatalf("the request: %+v", a)
	}
	if n := len(g.fake.got()); n != 0 {
		t.Fatalf("%d requests reached the upstream", n)
	}
}

// A sum of counts never wraps: it stops at the largest int64.
func TestGuestUsageSumDoesNotWrap(t *testing.T) {
	turn := &guestTurn{usage: map[string]*ModelUsage{}}
	turn.add("m", guestUsage{output: 7}, true)
	turn.add("m", guestUsage{output: math.MaxInt64 - 3}, false)
	turn.add("m", guestUsage{output: math.MaxInt64 - 3}, false)
	if got := turn.usage["m"].Output; got != math.MaxInt64 {
		t.Fatalf("output %d, want %d", got, int64(math.MaxInt64))
	}
}

// After SIGTERM `proxy` serves on while a token is live: the Turn's model calls and its withdraw,
// so the Settlement has the usage that `proxy` counted (ADR-0086). It registers no token then.
func TestGuestDrainOnStop(t *testing.T) {
	g := newGuestRig(t, true, nil)
	tok := g.mustRegister("t1")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	done := make(chan bool, 1)
	go func() { done <- g.srv.DrainGuestTurns(ctx) }()
	select {
	case <-done:
		t.Fatal("the drain ended while a token is live")
	case <-time.After(200 * time.Millisecond):
	}
	if code := g.register("t2", newToken(t), "model-anthropic", "jr2-held-ANTHROPIC_API_KEY", "m-main"); code != 503 {
		t.Fatalf("a registration in the drain: %d, want 503", code)
	}
	if code, _ := g.do("POST", guestMessages, key(tok), msgBody); code != 200 {
		t.Fatalf("a call of the live token in the drain: %d", code)
	}
	if code, by := g.withdraw("t1"); code != 200 || by["m-main"].Requests != 1 {
		t.Fatalf("the withdraw in the drain: %d %v", code, by)
	}
	select {
	case none := <-done:
		if !none {
			t.Fatal("the drain says a token is live")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the drain did not end after the withdraw")
	}
	// With no live token it ends at once.
	if !g.srv.DrainGuestTurns(ctx) {
		t.Fatal("a second drain")
	}
}

// The drain ends at its bound with a token that is never withdrawn, and logs how many are live.
func TestGuestDrainEndsAtItsBound(t *testing.T) {
	g := newGuestRig(t, true, nil)
	g.mustRegister("t1")
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if g.srv.DrainGuestTurns(ctx) {
		t.Fatal("the drain says no token is live")
	}
	g.logHas(t, "action=guest-drain-ended", "live=1")
}

// withdrawFailed is withdraw of the token "t1", with the `failed` of the answer too (ADR-0087).
func (g *guestRig) withdrawFailed() (map[string]ModelUsage, GuestFailed) {
	g.t.Helper()
	code, body := g.harness("DELETE", RouteGuestTurns+"/t1", "")
	var out struct {
		ByModel map[string]ModelUsage `json:"byModel"`
		Failed  *GuestFailed          `json:"failed"`
	}
	if code != 200 {
		g.t.Fatalf("the DELETE: %d %q", code, body)
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil || out.Failed == nil {
		g.t.Fatalf("the DELETE's body %q: %v", body, err)
	}
	return out.ByModel, *out.Failed
}

// The answer to a withdraw counts the Turn's calls that failed upstream (ADR-0087): 429 and 529
// are a limit, another status of 500 or more is another failure, on either path. A status below
// 500 is not a failure, and the body that the client gets is the upstream's.
func TestGuestFailedCountsTheUpstreamStatus(t *testing.T) {
	g := newGuestRig(t, true, nil)
	g.mustRegister("t1")
	// A Turn with no call fails none, and the answer has `failed` all the same.
	if _, failed := g.withdrawFailed(); failed != (GuestFailed{}) {
		t.Fatalf("no call: %+v", failed)
	}
	tok := g.mustRegister("t1")
	g.fake.setHook(func(w http.ResponseWriter, r *http.Request, _ []byte) {
		status, _ := strconv.Atoi(r.Header.Get("x-status"))
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, `{"type":"error","error":{"type":"x","message":"upstream says `+strconv.Itoa(status)+`"}}`)
	})
	for _, c := range []struct {
		path   string
		status int
	}{
		{guestMessages, 429}, {guestCount, 529}, {guestMessages, 500}, {guestCount, 503}, {guestMessages, 400},
		{guestMessages, 404}, {guestMessages, 200},
	} {
		hdr := key(tok)
		hdr["x-status"] = strconv.Itoa(c.status)
		code, body := g.do("POST", c.path, hdr, msgBody)
		if code != c.status || !strings.Contains(body, "upstream says "+strconv.Itoa(c.status)) {
			t.Fatalf("%s %d: %d %q", c.path, c.status, code, body)
		}
	}
	if _, failed := g.withdrawFailed(); failed != (GuestFailed{Limit: 2, Other: 2}) {
		t.Fatalf("failed %+v", failed)
	}
}

// A call that got no answer, and an answer that ended before its end while the token was live, are
// other failures. A call that `proxy` refused itself, and a call that the withdrawal ended, are
// not failures.
func TestGuestFailedCountsCallsWithNoWholeAnswer(t *testing.T) {
	g := newGuestRig(t, true, nil)
	tok := g.mustRegister("t1")
	g.fake.setHook(func(w http.ResponseWriter, r *http.Request, _ []byte) {
		switch r.Header.Get("x-case") {
		case "reset":
			// The upstream ends the call with no answer.
			panic(http.ErrAbortHandler)
		case "broken":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, sseSample[:200])
			w.(http.Flusher).Flush()
			panic(http.ErrAbortHandler)
		}
	})
	for _, c := range []string{"reset", "broken"} {
		hdr := key(tok)
		hdr["x-case"] = c
		res, err := g.call(context.Background(), "POST", guestMessages, hdr,
			`{"model":"m-main","max_tokens":30,"stream":true,"messages":[]}`)
		if err == nil {
			_, _ = io.ReadAll(res.Body)
			_ = res.Body.Close()
			if c == "reset" && res.StatusCode != 502 {
				t.Fatalf("reset: %d", res.StatusCode)
			}
		}
	}
	// `proxy`'s own refusals: a model that is not the Turn's, and a request with no max_tokens.
	if code, _ := g.do("POST", guestMessages, key(tok), strings.Replace(msgBody, "m-main", "m-other", 1)); code != 403 {
		t.Fatalf("another model: %d", code)
	}
	if code, _ := g.do("POST", guestMessages, key(tok), `{"model":"m-main","messages":[]}`); code != 400 {
		t.Fatalf("no max_tokens: %d", code)
	}
	if _, failed := g.withdrawFailed(); failed != (GuestFailed{Other: 2}) {
		t.Fatalf("failed %+v", failed)
	}

	// A call that the withdrawal ends before its answer came is no failure.
	tok = g.mustRegister("t1")
	started, ended := make(chan string, 1), make(chan string, 1)
	g.fake.setHook(blockHook(started, ended, make(chan struct{})))
	done := make(chan int, 1)
	go func() {
		code, _ := g.do("POST", guestMessages, key(tok), msgBody)
		done <- code
	}()
	<-started
	if by, failed := g.withdrawFailed(); failed != (GuestFailed{}) || by["m-main"].Requests != 1 {
		t.Fatalf("withdrawn: %+v %+v", failed, by)
	}
	if code := <-done; code != 401 {
		t.Fatalf("withdrawn: %d", code)
	}
}

// The dial guard refused the address of the model's target: the call did not reach the provider,
// an other failure, and one dial guard refusal of `proxy`.
func TestGuestFailedCountsADialGuardRefusal(t *testing.T) {
	g := newGuestRig(t, true, func(cfg map[string]any) {
		cfg["targets"] = append(cfg["targets"].([]map[string]any),
			map[string]any{"id": "model-guarded", "url": "https://meta.wild.test"})
	})
	tok := newToken(t)
	if code := g.register("t1", tok, "model-guarded", "", "m-main"); code != 201 {
		t.Fatalf("register: %d", code)
	}
	before := g.refusals(t).DialGuard
	if code, body := g.do("POST", guestMessages, key(tok), msgBody); code != 403 ||
		body != "jr2 custodian: "+GuestModelName+" has an address that the dial guard refuses\n" {
		t.Fatalf("%d %q", code, body)
	}
	if _, failed := g.withdrawFailed(); failed != (GuestFailed{Other: 1}) {
		t.Fatalf("failed %+v", failed)
	}
	if got := g.refusals(t).DialGuard; got != before+1 {
		t.Fatalf("dialGuard %d, want %d", got, before+1)
	}
}
