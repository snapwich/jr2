package proxy

import (
	"strings"
	"testing"
)

// A Held secret that the Sandbox may not spend (`sandbox: false`) is carried only from the
// Harness's loopback listener, so `proxy` listens on no port of the Sandbox for its host: its
// host may be on a port of the Custodian's own, as a model's url on 8443 is. A granted host there
// is refused, because `proxy` would have to listen on that port for the Sandbox (ADR-0059, ADR-0084).
func TestAHarnessHostMayBeOnAPortOfTheCustodian(t *testing.T) {
	cfg := `{"address":"10.0.0.1","secrets":[{"name":"K","file":"/x","hosts":["llm.test:8443"]}],` +
		`"targets":[{"id":"model-a","url":"https://llm.test:8443/v1","secrets":["K"]}]}`
	if _, err := Parse([]byte(cfg)); err != nil {
		t.Fatalf("a Harness host on 8443: %v", err)
	}
	granted := `{"address":"10.0.0.1","secrets":[{"name":"K","file":"/x","hosts":["llm.test:8443"],"sandbox":true}]}`
	if _, err := Parse([]byte(granted)); err == nil || !strings.Contains(err.Error(), "a port of the Custodian itself") {
		t.Fatalf("a granted host on 8443: %v", err)
	}
}
