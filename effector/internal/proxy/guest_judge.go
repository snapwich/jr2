package proxy

// The judge of the body of a request of a guest harness to its model (ADR-0059, ADR-0086). It reads
// the body once, as tokens, and keeps only what it judges: it builds no map and no list of the body,
// so the memory of a judge does not grow with the shape of the body (a body of many keys, or of
// many tools, takes the same small memory as a body of one long string).

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
)

// The keys of a Messages body that the judge and the route name.
const (
	keyModel   = "model"
	keyType    = "type"
	keyContent = "content"
)

// The bounds of the judge.
const (
	// maxGuestKeys bounds the top-level keys of a body. The judge keeps the hash of each top-level
	// key to refuse a key that is there twice, so the set must be bounded. The Messages API has
	// about 25 top-level keys, and claude 2.1.346 sends 10.
	maxGuestKeys = 64
	// maxGuestTools bounds the entries of `tools`: far above what a guest harness sends with all its
	// MCP tools, so that the time of a judge has a bound that does not depend on the body's shape.
	maxGuestTools = 4096
	// maxJSONDepth bounds how deep the values of a body nest: the walk of the content blocks is
	// recursive, and a body of 32 MiB of `[` would otherwise use the stack without a bound. A tool's
	// input schema is the deepest value that a guest harness sends, far below this.
	maxJSONDepth = 1000
	// maxJudgedKey is the longest raw key that can name a judged key, with each of its characters
	// written as `\uXXXX`: a longer key names no key that the judge reads.
	maxJudgedKey = 6 * len(keyContent)
	// maxJudgedValue is the longest raw value of a judged string (a type) that the judge decodes.
	// A longer one is compared as it is written: it names no type of the API.
	maxJudgedValue = 4096
)

// guestRefusal is the refusal of a body: its status, the kind of Anthropic's error, the reason in
// the log, and the text.
type guestRefusal struct {
	status             int
	kind, reason, text string
}

func badBody(text string) *guestRefusal {
	return &guestRefusal{http.StatusBadRequest, errInvalid, reasonBody, text}
}

func refusedBy(reason, text string) *guestRefusal {
	return &guestRefusal{http.StatusForbidden, errPermission, reason, text}
}

// judgeGuestRequest reads the body of a request to the model: its `model` must be one of models,
// its `max_tokens`, if it has one, an integer from 1 to GuestMaxTokens, and it may ask the model's
// servers to reach no network, to read no stored object and to run no model that the Turn does not
// admit. It gives the model and the `max_tokens` (0: none), or the refusal.
func judgeGuestRequest(body []byte, models []string) (
	model string, maxTokens int64, status int, kind, reason, text string,
) {
	j := &guestJudge{s: jsonScan{b: body}}
	if r := j.body(); r != nil {
		return "", 0, r.status, r.kind, r.reason, r.text
	}
	admitted := "this Turn admits " + strings.Join(models, ", ")
	if j.model == nil || !slices.Contains(models, *j.model) {
		what := "the model of the request is not a model of this Turn"
		if j.model != nil && *j.model != "" {
			what = "the model " + strconv.Quote(*j.model) + " is not a model of this Turn"
		}
		return "", 0, http.StatusForbidden, errPermission, keyModel, what + ": " + admitted
	}
	// The count of a call that the withdrawal of its token cuts uses it (guestCall.settle), so it
	// must be a value that `proxy` reads as the upstream does.
	if j.maxTokens != nil {
		n, err := strconv.ParseInt(string(j.maxTokens), 10, 64)
		if err != nil || n < 1 || n > GuestMaxTokens {
			return "", 0, http.StatusBadRequest, errInvalid, reasonBody,
				"max_tokens is not an integer from 1 to " + strconv.Itoa(GuestMaxTokens)
		}
		maxTokens = n
	}
	if j.refused != nil {
		return "", 0, j.refused.status, j.refused.kind, j.refused.reason, j.refused.text
	}
	return *j.model, maxTokens, 0, "", "", ""
}

// guestJudge is one judge of a body. refused is the first refusal by name that it found; the walk
// goes on to the end of the body, so that a body that is not valid JSON gets its 400 in any case.
type guestJudge struct {
	s         jsonScan
	model     *string
	maxTokens []byte
	refused   *guestRefusal
}

func (j *guestJudge) refuse(r *guestRefusal) {
	if j.refused == nil {
		j.refused = r
	}
}

// body reads the top-level object: a key that is there twice is refused, so that `proxy` and the
// upstream cannot read two different values of one key.
func (j *guestJudge) body() *guestRefusal {
	const notOne = "the body is not one JSON object with no key twice"
	s := &j.s
	if s.peek() != '{' {
		return badBody(notOne)
	}
	var keys [][32]byte
	err := s.object(0, func(raw []byte) error {
		key, err := unquote(raw)
		if err != nil {
			return err
		}
		h := sha256.Sum256(key)
		if slices.Contains(keys, h) {
			return errKeyTwice
		}
		if len(keys) >= maxGuestKeys {
			return errTooManyKeys
		}
		keys = append(keys, h)
		return j.topValue(string(keyName(key)))
	})
	switch {
	case errors.Is(err, errTooManyKeys):
		return badBody("the body has more than " + strconv.Itoa(maxGuestKeys) + " top-level keys")
	case errors.Is(err, errTooManyTools):
		return badBody("tools has more than " + strconv.Itoa(maxGuestTools) + " entries")
	case errors.Is(err, errToolsNotList):
		return badBody("tools is not a list")
	case errors.Is(err, errToolNotObject):
		return badBody("a tool is not a JSON object with no key twice")
	case errors.Is(err, errTooDeep):
		return badBody("the body nests deeper than " + strconv.Itoa(maxJSONDepth) + " levels")
	case err != nil:
		return badBody(notOne)
	}
	s.ws()
	if s.i != len(s.b) {
		return badBody(notOne)
	}
	return nil
}

// keyName is a key that the judge may compare with its names: a long key is none of them, and its
// bytes are not copied.
func keyName(key []byte) []byte {
	if len(key) > maxJudgedKey {
		return nil
	}
	return key
}

var (
	errKeyTwice      = errors.New("a key twice")
	errTooManyKeys   = errors.New("too many top-level keys")
	errTooManyTools  = errors.New("too many tools")
	errToolsNotList  = errors.New("tools is not a list")
	errToolNotObject = errors.New("a tool is not an object")
	errTooDeep       = errors.New("too deep")
	errJSON          = errors.New("not valid JSON")
)

// topValue reads the value of the top-level key.
func (j *guestJudge) topValue(key string) error {
	s := &j.s
	switch key {
	case keyModel:
		if s.peek() != '"' {
			// Not a string: no model of the Turn.
			j.model = new(string)
			return s.skip(1)
		}
		raw, err := s.str()
		if err != nil {
			return err
		}
		m := ""
		// A longer value is no model id (maxModelID), and it is not copied.
		if len(raw) <= 6*maxModelID {
			b, err := unquote(raw)
			if err != nil {
				return err
			}
			m = string(b)
		}
		j.model = &m
		return nil
	case "max_tokens":
		start := s.i
		if err := s.skip(1); err != nil {
			return err
		}
		j.maxTokens = bytes.TrimSpace(s.b[start:s.i])
		return nil
	case "mcp_servers":
		j.refuse(refusedBy("mcp-servers",
			"mcp_servers is refused: the model's servers would reach the network past the Egress list"))
		return s.skip(1)
	case "fallbacks":
		j.refuse(refusedBy("fallbacks",
			"fallbacks is refused: the model's servers would run a model that this Turn does not admit"))
		return s.skip(1)
	case "container":
		j.refuse(refusedBy("container",
			"container is refused: it runs a container on the model provider's servers, outside the Sandbox and "+
				"the Egress list"))
		return s.skip(1)
	case "speed":
		return j.speed()
	case "tools":
		return j.tools()
	case "messages":
		return j.messages()
	case "system":
		return j.blocks(1)
	}
	return s.skip(1)
}

// speed refuses a `speed` other than "standard": "fast" bills at a premium rate, and the count of
// the Turn prices each token at the model's standard rate. jr2 has no Dial for it yet.
func (j *guestJudge) speed() error {
	s := &j.s
	v := "a value that is not a string"
	if s.peek() == '"' {
		raw, err := s.str()
		if err != nil {
			return err
		}
		if string(raw) == "standard" {
			return nil
		}
		v = strconv.Quote(string(keyName(raw)))
	} else if err := s.skip(1); err != nil {
		return err
	}
	j.refuse(refusedBy("speed", "speed "+v+" is refused: the provider bills it at a rate that the count of this "+
		"Turn does not price; only \"standard\" is taken"))
	return nil
}

// tools reads `tools`: a list of at most maxGuestTools objects, of which each `type` is judged.
func (j *guestJudge) tools() error {
	s := &j.s
	switch s.peek() {
	case 'n':
		return s.skip(1)
	case '[':
	default:
		return errToolsNotList
	}
	n := 0
	return s.array(1, func() error {
		if n++; n > maxGuestTools {
			return errTooManyTools
		}
		if s.peek() != '{' {
			return errToolNotObject
		}
		var typ []byte
		err := j.judgedObject(2, func(key string, d int) error {
			if key != keyType || s.peek() != '"' {
				return s.skip(d)
			}
			raw, err := s.str()
			if err != nil {
				return err
			}
			typ, err = judgedValue(raw)
			return err
		}, keyType)
		if errors.Is(err, errKeyTwice) {
			return errToolNotObject
		}
		if err != nil {
			return err
		}
		if why := refusedServerTool(string(typ)); why != "" {
			j.refuse(refusedBy("server-tool", "the server tool "+strconv.Quote(string(typ))+" is refused: "+why))
		}
		return nil
	})
}

// messages reads `messages`: the `content` of each message is a list of content blocks.
func (j *guestJudge) messages() error {
	s := &j.s
	if s.peek() != '[' {
		return s.skip(1)
	}
	return s.array(1, func() error {
		if s.peek() != '{' {
			return s.skip(2)
		}
		return j.judgedObject(2, func(key string, depth int) error {
			if key == keyContent {
				return j.blocks(depth)
			}
			return s.skip(depth)
		}, keyContent)
	})
}

// blocks reads a value that holds content blocks: a string, or a list of blocks.
func (j *guestJudge) blocks(depth int) error {
	s := &j.s
	if s.peek() != '[' {
		return s.skip(depth)
	}
	return s.array(depth, func() error {
		if s.peek() != '{' {
			return s.skip(depth + 1)
		}
		return j.block(depth + 1)
	})
}

// block reads one content block. A block whose `source` asks the model's servers to fetch a URL or
// to read a stored file, and a `container_upload` block, are refused. Its `content` holds blocks
// too (`tool_result`, `search_result`), at any depth. A `source` that is a string (`search_result`)
// passes. `input` of a `tool_use` block is the model's own JSON, and is not read as blocks.
func (j *guestJudge) block(depth int) error {
	s := &j.s
	var typ []byte
	return j.judgedObject(depth, func(key string, d int) error {
		switch key {
		case keyType:
			if s.peek() != '"' {
				return s.skip(d)
			}
			raw, err := s.str()
			if err != nil {
				return err
			}
			if typ, err = judgedValue(raw); err != nil {
				return err
			}
			if strings.HasPrefix(string(typ), "container_upload") {
				j.refuse(refusedBy("container-upload", "a container_upload block is refused: it puts a file of the "+
					"model provider's file store in a container on the provider's servers, outside the Sandbox"))
			}
			return nil
		case "source":
			if s.peek() != '{' {
				return s.skip(d)
			}
			return j.source(d)
		case keyContent:
			return j.blocks(d)
		}
		return s.skip(d)
	}, keyType, "source", keyContent)
}

// source reads the `source` object of a block: its `type` `url` or `file` is refused, and its
// `content` (a source of type `content`) holds blocks.
func (j *guestJudge) source(depth int) error {
	s := &j.s
	return j.judgedObject(depth, func(key string, d int) error {
		switch key {
		case keyType:
			if s.peek() != '"' {
				return s.skip(d)
			}
			raw, err := s.str()
			if err != nil {
				return err
			}
			typ, err := judgedValue(raw)
			if err != nil {
				return err
			}
			switch string(typ) {
			case "url":
				j.refuse(refusedBy("source-url", `a content block with a source of type "url" is refused: the model's `+
					"servers would fetch the URL past the Egress list"))
			case "file":
				j.refuse(refusedBy("source-file", `a content block with a source of type "file" is refused: it reads `+
					"a file that the model provider stores for each holder of the key, outside the Sandbox"))
			}
			return nil
		case keyContent:
			return j.blocks(d)
		}
		return s.skip(d)
	}, keyType, keyContent)
}

// judgedObject reads an object at depth, and gives the value of each key to value: the key's name
// when it is one of names, else "". One of names that is there twice is refused, so that `proxy`
// and the upstream cannot read two different values of it.
func (j *guestJudge) judgedObject(depth int, value func(key string, depth int) error, names ...string) error {
	var seen uint
	return j.s.object(depth, func(raw []byte) error {
		key := ""
		if k := keyName(raw); k != nil {
			if b, err := unquote(k); err == nil {
				if i := slices.Index(names, string(b)); i >= 0 {
					if seen&(1<<i) != 0 {
						return errKeyTwice
					}
					seen |= 1 << i
					key = names[i]
				}
			}
		}
		return value(key, depth+1)
	})
}

// refusedServers are the prefixes of the tool types that `proxy` refuses, each with its reason
// (ADR-0059). A prefix has no trailing `_`, so a type of a new version, or of no version, is
// refused too. Each is a server tool: the model's servers run it, not the guest harness. A server
// tool that reaches the network takes Workspace code that holds the token past the Fence. Code
// execution runs on the model provider's servers, outside the Sandbox and the Fence, and the
// provider bills its container time, which the token count does not show. The advisor runs a model
// that the Turn does not admit. jr2 refuses these types and not all types that it does not know: a
// new client tool of a guest harness must not stop each Turn. `tool_search_tool_*` is permitted: it
// reaches no network and runs no code of the caller.
var refusedServers = []struct{ prefix, why string }{
	{"web_search", "it reaches the web past the Egress list"},
	{"web_fetch", "it reaches the web past the Egress list"},
	{"mcp_toolset", "it reaches MCP servers past the Egress list"},
	{"code_execution", "it runs code on the model provider's servers, outside the Sandbox and the Egress list, " +
		"and its container time is not in the token count"},
	{"advisor", "it runs a model that this Turn does not admit on the model provider's servers"},
}

// refusedServerTool is the reason that `proxy` refuses a tool of type typ, or "" when it does not.
func refusedServerTool(typ string) string {
	for _, r := range refusedServers {
		if strings.HasPrefix(typ, r.prefix) {
			return r.why
		}
	}
	return ""
}

// judgedValue is the value of a judged string, from its raw bytes: decoded, or as it is written
// when it is longer than maxJudgedValue.
func judgedValue(raw []byte) ([]byte, error) {
	if len(raw) > maxJudgedValue {
		return raw, nil
	}
	return unquote(raw)
}

// unquote decodes the raw bytes of a JSON string, between its quotes. A string with no `\` is
// given as it is, with no copy.
func unquote(raw []byte) ([]byte, error) {
	if bytes.IndexByte(raw, '\\') < 0 {
		return raw, nil
	}
	q := make([]byte, 0, len(raw)+2)
	q = append(append(append(q, '"'), raw...), '"')
	var out string
	if err := json.Unmarshal(q, &out); err != nil {
		return nil, errJSON
	}
	return []byte(out), nil
}

// jsonScan reads JSON from its bytes, in place: it checks the grammar as encoding/json does, and
// copies nothing that it skips.
type jsonScan struct {
	b []byte
	i int
}

func (s *jsonScan) ws() {
	for s.i < len(s.b) {
		switch s.b[s.i] {
		case ' ', '\t', '\n', '\r':
			s.i++
		default:
			return
		}
	}
}

// peek is the next byte that is not white space, or 0 at the end.
func (s *jsonScan) peek() byte {
	s.ws()
	if s.i >= len(s.b) {
		return 0
	}
	return s.b[s.i]
}

// object reads an object, and calls value with the raw bytes of each key, with the scan at its
// value: value must read the value.
func (s *jsonScan) object(depth int, value func(rawKey []byte) error) error {
	if depth > maxJSONDepth {
		return errTooDeep
	}
	if s.peek() != '{' {
		return errJSON
	}
	s.i++
	if s.peek() == '}' {
		s.i++
		return nil
	}
	for {
		if s.peek() != '"' {
			return errJSON
		}
		key, err := s.str()
		if err != nil {
			return err
		}
		if s.peek() != ':' {
			return errJSON
		}
		s.i++
		if err := value(key); err != nil {
			return err
		}
		switch s.peek() {
		case ',':
			s.i++
		case '}':
			s.i++
			return nil
		default:
			return errJSON
		}
	}
}

// array reads an array, and calls value with the scan at each element: value must read it.
func (s *jsonScan) array(depth int, value func() error) error {
	if depth > maxJSONDepth {
		return errTooDeep
	}
	if s.peek() != '[' {
		return errJSON
	}
	s.i++
	if s.peek() == ']' {
		s.i++
		return nil
	}
	for {
		if err := value(); err != nil {
			return err
		}
		switch s.peek() {
		case ',':
			s.i++
		case ']':
			s.i++
			return nil
		default:
			return errJSON
		}
	}
}

// skip reads one value at depth, and keeps nothing of it.
func (s *jsonScan) skip(depth int) error {
	switch c := s.peek(); {
	case c == '{':
		return s.object(depth, func([]byte) error { return s.skip(depth + 1) })
	case c == '[':
		return s.array(depth, func() error { return s.skip(depth + 1) })
	case c == '"':
		_, err := s.str()
		return err
	case c == 't':
		return s.word("true")
	case c == 'f':
		return s.word("false")
	case c == 'n':
		return s.word("null")
	case c == '-' || '0' <= c && c <= '9':
		return s.number()
	}
	return errJSON
}

func (s *jsonScan) word(w string) error {
	if !bytes.HasPrefix(s.b[s.i:], []byte(w)) {
		return errJSON
	}
	s.i += len(w)
	return nil
}

// number reads a number: -?(0|[1-9][0-9]*)(.[0-9]+)?([eE][+-]?[0-9]+)?
func (s *jsonScan) number() error {
	b, i := s.b, s.i
	digits := func() bool {
		start := i
		for i < len(b) && '0' <= b[i] && b[i] <= '9' {
			i++
		}
		return i > start
	}
	if i < len(b) && b[i] == '-' {
		i++
	}
	switch {
	case i < len(b) && b[i] == '0':
		i++
	case !digits():
		return errJSON
	}
	if i < len(b) && b[i] == '.' {
		i++
		if !digits() {
			return errJSON
		}
	}
	if i < len(b) && (b[i] == 'e' || b[i] == 'E') {
		i++
		if i < len(b) && (b[i] == '+' || b[i] == '-') {
			i++
		}
		if !digits() {
			return errJSON
		}
	}
	s.i = i
	return nil
}

// str reads a string, and gives its raw bytes between the quotes, with no copy. Each escape must
// be one of JSON's, and a control byte must be escaped.
func (s *jsonScan) str() ([]byte, error) {
	b := s.b
	if s.i >= len(b) || b[s.i] != '"' {
		return nil, errJSON
	}
	start := s.i + 1
	for i := start; i < len(b); {
		// The bytes up to the next quote or escape need no other check than for a control byte.
		n := bytes.IndexAny(b[i:], "\"\\")
		if n < 0 {
			return nil, errJSON
		}
		for _, c := range b[i : i+n] {
			if c < 0x20 {
				return nil, errJSON
			}
		}
		i += n
		if b[i] == '"' {
			s.i = i + 1
			return b[start:i], nil
		}
		// An escape.
		if i+1 >= len(b) {
			return nil, errJSON
		}
		switch b[i+1] {
		case '"', '\\', '/', 'b', 'f', 'n', 'r', 't':
			i += 2
		case 'u':
			if i+6 > len(b) {
				return nil, errJSON
			}
			for _, h := range b[i+2 : i+6] {
				if (h < '0' || h > '9') && (h < 'a' || h > 'f') && (h < 'A' || h > 'F') {
					return nil, errJSON
				}
			}
			i += 6
		default:
			return nil, errJSON
		}
	}
	return nil, errJSON
}
