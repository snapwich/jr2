/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"crypto/sha256"
	"net"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
)

// The labels and annotations that the operator writes on each object of a pair (ADR-0001). It
// copies no label and no annotation from the Workspace object.
const (
	// LabelPair is the random id of the pair. The pair's NetworkPolicies and the Custodian's
	// Service select by it, and never by an address (ADR-0084).
	LabelPair = "jr2.dev/pair"
	// LabelRole is `sandbox` or `custodian`. `jr2 up`'s NetworkPolicy that denies all traffic of
	// each pod with the role of a Sandbox selects by it (ADR-0084).
	LabelRole = "jr2.dev/role"
	// LabelTrial marks an object of a Trial of the Fence, which has the label keys of a pair and is
	// none (ADR-0084). The operator writes it on nothing and reads no object that has it. Its value is
	// the name of the Trial.
	LabelTrial = "jr2.dev/trial"
	// LabelRun is the run's id, which the `jr2 workspace` verbs select by (ADR-0009).
	LabelRun = "jr2.dev/run"
	// LabelWorkspace is the selector form of the Workspace's path (ADR-0012).
	LabelWorkspace = "jr2.dev/workspace"
	// LabelManagedBy says who composed the object.
	LabelManagedBy = "app.kubernetes.io/managed-by"
	// ManagedBy is this operator's value of LabelManagedBy.
	ManagedBy = "jr2-operator"
	// AnnotationWorkspacePath is the Workspace's path as it is.
	AnnotationWorkspacePath = "jr2.dev/workspace-path"
	// AnnotationPodUID is the UID of the Sandbox's pod, which the operator records on the Sandbox
	// CR when it first sees the pod (ADR-0021).
	AnnotationPodUID = "jr2.dev/pod-uid"
	// LabelPodCreated is the label that the operator adds to the template's labels in the same
	// patch: jr2's admission policy `jr2-sandbox-created-once` refuses a later pod that carries it
	// (ADR-0021).
	LabelPodCreated = "jr2.dev/pod-created"

	// LabelCommand is the name of the Command object of a Command pod (ADR-0068).
	LabelCommand = "jr2.dev/command"

	// LabelFunction is the name of the Function object of a script pod or a query pod (ADR-0090).
	LabelFunction = "jr2.dev/function"

	// RoleSandbox, RoleCustodian, RoleCommand, RoleScript and RoleQuery are the values of LabelRole. The last two are the
	// kinds of a Function object, and the one policy that closes the pods of a function selects by them (ADR-0084).
	RoleSandbox   = "sandbox"
	RoleCustodian = "custodian"
	RoleCommand   = "command"
	RoleScript    = "script"
	RoleQuery     = "query"
)

// NoDisrupt are the voluntary-disruption opt-outs of each pod of a pair (ADR-0060).
var NoDisrupt = map[string]string{
	"cluster-autoscaler.kubernetes.io/safe-to-evict": "false",
	"karpenter.sh/do-not-disrupt":                    "true",
}

// The ports of a Custodian (ADR-0058, ADR-0084). A Service's port, its target port and the
// container's port are one number.
const (
	PortDNS              = 53
	PortHTTP             = 80
	PortTLS              = 443
	PortGuestHarness     = 7443
	PortGuestEffector    = 7444
	PortOrchHarness      = 8443
	PortOrchEffector     = 8444
	PortHarnessKeys      = 8080
	PortProxyKeys        = 8081
	PortEffectorKeys     = 8082
	PortFunction         = 8445
	DefaultWorkGroup     = 2000
	CustodianUID         = 65532
	FallbackUID          = 1000
	MinSandboxMemory     = "256Mi"
	WorkEphemeralStorage = "10Gi"
)

// CustodianPorts are the ports of a Custodian that no Egress entry, bound host or Repo may name
// (ADR-0084): the resolver, the guest agent's two ports, the Orchestrator's two, the key ports of
// `harness`, `proxy` and `effector`, the health ports of the Harness and the Effector, and the two
// loopback ports of `proxy`. The containers of a pod share its network, so `proxy` could not listen
// on such a port for the Sandbox. `jr2 up` (CUSTODIAN_PORTS of packages/cli/src/converge/converged.ts) and
// `proxy` (ReservedPorts of packages/custodian/internal/proxy) refuse them too.
var CustodianPorts = []int{PortDNS, PortGuestHarness, PortGuestEffector, 8079, PortHarnessKeys, PortProxyKeys, PortEffectorKeys,
	8083, PortOrchHarness, PortOrchEffector, 9080, 9081}

// Names of the objects of a pair. The Sandbox CR, and so its pod, has the Workspace object's name
// (a DNS label of at most 63 characters). Each other object has a name made from the pair's id,
// with the prefix `jr2-`, which no Workspace object's name can have (its CRD refuses it), so that
// no Workspace object can take the name of an object of another pair or of the Instance
// (ADR-0001). Each name is a DNS label.
func CustodianPodName(pair string) string    { return "jr2-custodian-" + pair }
func SandboxPolicyName(pair string) string   { return "jr2-sandbox-" + pair }
func CustodianPolicyName(pair string) string { return "jr2-custodian-" + pair }
func ProxyConfigName(pair string) string     { return "jr2-proxy-" + pair }
func ServiceName(pair string) string         { return "jr2-custodian-" + pair }
func CommandPolicyName(pair string) string   { return "jr2-commands-" + pair }

// CommandPodName is the name of the pod of the Command object whose UID is uid: an id made from
// the UID as a pair's id is, so no Command object can choose the name of a pod (ADR-0001).
func CommandPodName(uid string) string { return "jr2-command-" + PairID(uid) }

// FunctionPodName is the name of the pod of the Function object whose UID is uid, as CommandPodName is.
func FunctionPodName(uid string) string { return "jr2-function-" + PairID(uid) }

const pairAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789"

// PairID is the id of the pair of the Workspace object whose UID is uid: 12 characters of
// [a-z0-9] (62 bits) from the SHA-256 of the UID, a label value. The API server makes each UID at
// random, so the id is a random id (ADR-0001). It is a function of the object, so the operator can
// check the id that the status holds: an id that another object's status holds, or that a writer
// of the status chose, is not this object's id (ADR-0063).
func PairID(uid string) string {
	sum := sha256.Sum256([]byte(uid))
	b := make([]byte, 12)
	for i := range b {
		b[i] = pairAlphabet[int(sum[i])%len(pairAlphabet)]
	}
	return string(b)
}

// pairPattern is the shape of a pair id that the operator wrote.
var pairPattern = regexp.MustCompile(`^[a-z0-9]{12}$`)

// ValidPairID is true for an id of PairID's shape.
func ValidPairID(id string) bool { return pairPattern.MatchString(id) }

var nonLabel = regexp.MustCompile(`[^A-Za-z0-9._-]`)
var edge = regexp.MustCompile(`^[^A-Za-z0-9]+|[^A-Za-z0-9]+$`)
var trailing = regexp.MustCompile(`[^A-Za-z0-9]+$`)

// WorkspaceLabel is the selector form of a Workspace path: a port of `workspaceLabel` in
// packages/orchestrator/src/config/names.ts, so that both sides give one label for one path.
func WorkspaceLabel(path string) string {
	// JavaScript's regex with no `u` flag replaces each UTF-16 unit, so a rune outside the BMP
	// becomes two dashes there; it does here too.
	var b strings.Builder
	for _, r := range path {
		if r < 0x80 && !nonLabel.MatchString(string(r)) {
			b.WriteRune(r)
			continue
		}
		b.WriteString(strings.Repeat("-", len(utf16.Encode([]rune{r}))))
	}
	form := edge.ReplaceAllString(b.String(), "")
	if len(form) <= 63 {
		return form
	}
	var h int32
	for _, r := range path {
		u := utf16.Encode([]rune{r})
		h = h*31 + int32(u[0])
	}
	hash := strconv.FormatUint(uint64(uint32(h)), 36)
	return trailing.ReplaceAllString(form[:62-len(hash)], "") + "-" + hash
}

func splitHostPort(v string) (string, string, bool) {
	host, port, err := net.SplitHostPort(v)
	if err != nil {
		return "", "", false
	}
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
		return "", "", false
	}
	return host, port, !strings.ContainsAny(host, " /")
}
