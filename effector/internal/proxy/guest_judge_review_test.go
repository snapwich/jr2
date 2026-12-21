package proxy

import (
	"strings"
	"testing"
)

// Variations of the refused shapes of H-1: an escaped key or type, a deep nest, a key behind many
// others, a key twice. Each must get the same answer as the plain shape.
func TestTheJudgeReadsARefusedShapeInEachSpelling(t *testing.T) {
	const head = `{"model":"m","max_tokens":10,`
	deep := strings.Repeat(`{"type":"tool_result","content":[`, 60) + `{"type":"image","source":{"type":"url","url":"http://x"}}` +
		strings.Repeat(`]}`, 60)
	many := `{"type":"image",` +
		func() string {
			var b strings.Builder
			for i := 0; i < 3000; i++ {
				b.WriteString(`"k` + strings.Repeat("x", i%7) + `":1,`)
			}
			return b.String()
		}() + `"source":{"pad":[{"type":"file"}],"type":"file","file_id":"f"}}`
	for name, c := range map[string]struct {
		body string
		want int
	}{
		"plain url":                      {head + `"messages":[{"role":"user","content":[{"type":"image","source":{"type":"url","url":"http://x"}}]}]}`, 403},
		"escaped source key":             {head + `"messages":[{"role":"user","content":[{"type":"image","sourc\u0065":{"type":"url"}}]}]}`, 403},
		"escaped type key":               {head + `"messages":[{"role":"user","content":[{"type":"image","source":{"\u0074ype":"url"}}]}]}`, 403},
		"escaped type value":             {head + `"messages":[{"role":"user","content":[{"type":"image","source":{"type":"ur\u006c"}}]}]}`, 403},
		"escaped content key":            {head + `"messages":[{"role":"user","\u0063ontent":[{"type":"document","source":{"type":"file"}}]}]}`, 403},
		"escaped messages key":           {head + `"\u006dessages":[{"role":"user","content":[{"type":"document","source":{"type":"file"}}]}]}`, 403},
		"deep":                           {head + `"messages":[{"role":"user","content":[` + deep + `]}]}`, 403},
		"behind many keys":               {head + `"messages":[{"role":"user","content":[` + many + `]}]}`, 403},
		"in a document's content source": {head + `"messages":[{"role":"user","content":[{"type":"document","source":{"type":"content","content":[{"type":"image","source":{"type":"url"}}]}}]}]}`, 403},
		"in system":                      {head + `"system":[{"type":"image","source":{"type":"file","file_id":"f"}}],"messages":[]}`, 403},
		"container_upload escaped":       {head + `"messages":[{"role":"user","content":[{"type":"container\u005fupload","file_id":"f"}]}]}`, 403},
		"advisor escaped":                {head + `"tools":[{"type":"\u0061dvisor_20260301","name":"advisor","model":"x"}],"messages":[]}`, 403},
		"source twice":                   {head + `"messages":[{"role":"user","content":[{"type":"image","source":{"type":"base64"},"source":{"type":"url"}}]}]}`, 400},
		"source type twice":              {head + `"messages":[{"role":"user","content":[{"type":"image","source":{"type":"base64","type":"url"}}]}]}`, 400},
		"content twice":                  {head + `"messages":[{"role":"user","content":"a","content":[{"type":"image","source":{"type":"url"}}]}]}`, 400},
		"messages twice":                 {head + `"messages":[],"messages":[{"role":"user","content":[{"type":"image","source":{"type":"url"}}]}]}`, 400},
		"messages twice, escaped":        {head + `"messages":[],"\u006dessages":[{"role":"user","content":[{"type":"image","source":{"type":"url"}}]}]}`, 400},
		"a byte-order mark":              {"\ufeff" + head + `"messages":[]}`, 400},
		"bytes after the body":           {head + `"messages":[]}{"messages":[]}`, 400},
		// What must pass.
		"base64 image":            {head + `"messages":[{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AA"}}]}]}`, 0},
		"search_result":           {head + `"messages":[{"role":"user","content":[{"type":"search_result","source":"https://x","title":"t","content":[{"type":"text","text":"url"}]}]}]}`, 0},
		"tool input named source": {head + `"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"n","input":{"source":{"type":"url","url":"http://x"},"content":[{"source":{"type":"file"}}]}}]}]}`, 0},
		"text that names a url":   {head + `"messages":[{"role":"user","content":"{\"source\":{\"type\":\"url\"}}"}]}`, 0},
		"speed standard":          {head + `"speed":"standard","messages":[]}`, 0},
		"an unknown key":          {head + `"new_feature":{"source":{"type":"url"}},"messages":[]}`, 0},
		"an unknown tool type":    {head + `"tools":[{"type":"new_client_tool_20270101","name":"n"}],"messages":[]}`, 0},
	} {
		_, _, status, _, reason, text := judgeGuestRequest([]byte(c.body), []string{"m"})
		if status != c.want {
			t.Errorf("%s: status %d (%s: %s), want %d", name, status, reason, text, c.want)
		}
	}
}
