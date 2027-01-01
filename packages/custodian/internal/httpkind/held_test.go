package httpkind

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"unicode/utf8"
)

// The Effector counts a call in flight with its maxBody (ADR-0068), so a server that sends bytes that are not UTF-8 gets no
// more: each of them is 3 bytes of the text.
func TestABodyThatIsNotUTF8HasNoMoreThanMaxBody(t *testing.T) {
	const maxBody = 1 << 20
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write(bytes.Repeat([]byte{0x80, 'a'}, maxBody/2))
	}))
	defer srv.Close()
	req := request(srv.URL)
	req.MaxBody = maxBody
	out := runner(t, srv).Run(context.Background(), req)
	if out.Response == nil || out.Response.Body == nil {
		t.Fatalf("no body: %+v", out)
	}
	body := *out.Response.Body
	if len(body) > maxBody || len(body) < maxBody-utf8.UTFMax || !out.Response.Truncated || out.Response.Size != maxBody {
		t.Fatalf("%d bytes for a maxBody of %d, truncated=%v, size=%d", len(body), maxBody, out.Response.Truncated,
			out.Response.Size)
	}
}
