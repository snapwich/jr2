/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

// Package workspace holds what the operator knows of a Workspace object apart from the API
// server: the converged ConfigMap's content (this file), the composition of the pair's objects
// (compose.go), the check of a repo url (repoidentity.go), the read of the Custodian's public keys
// (keys.go) and the copy of the pods' facts into the status (status.go). It does no I/O but the
// key read, so each part is tested with no cluster.
package workspace

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"regexp"
	"strings"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	"k8s.io/apimachinery/pkg/util/validation"
)

// ConvergedPrefix is the start of the name of a converged ConfigMap: `jr2-converged-<assembly>`
// (ADR-0001, ADR-0069).
const ConvergedPrefix = "jr2-converged-"

// ConvergedKey is the one key of a converged ConfigMap: its content, as JSON.
const ConvergedKey = "converged.json"

// ConvergedVersion is the version of the content that this operator reads.
const ConvergedVersion = 4

// MaxConverged bounds the content that the operator parses. A ConfigMap holds at most 1 MiB.
const MaxConverged = 1 << 20

// MaxHarnessConfig bounds the harness config, because the operator copies it into the env of each
// `harness` container.
const MaxHarnessConfig = 64 << 10

// ConvergedName is the name of the converged ConfigMap of an Assembly.
func ConvergedName(assembly string) string { return ConvergedPrefix + assembly }

// Converged is the content of a converged ConfigMap: the facts of one Assembly that the operator
// composes a pair from (ADR-0001). `jr2 up` writes it, one time, as an immutable ConfigMap, and
// keeps it while the Assembly is current or a live run holds it (ADR-0069). The person who runs
// `jr2 up` wrote each value of it, so the operator takes from it the names of images and Secrets,
// which it never takes from a Workspace object. The JSON form is strict: an unknown field is an
// error, so a writer and this reader cannot drift apart unseen. It states no RuntimeClass and no
// Level: those are facts of the cluster, in its record and in the Proofs of its nodes (ADR-0089), so a
// person who can only publish an Assembly lowers no Level. `testdata/converged.json` is a
// complete example, and `testdata/converged.cli.json` is what `jr2 up`'s own code writes; a test
// parses each `testdata/converged*.json` and composes each pod of it.
//
// Who writes and who reads: `jr2 up` (packages/cli) writes each field, from `jr2.config.ts` and
// what it computed, and the operator reads each field. A field that the operator passes on to a
// program says so in its comment: `proxy`, `harness`, `effector` (the Custodian's containers) and
// the guest agent read only what the operator composes from it, never this ConfigMap.
type Converged struct {
	// Version is ConvergedVersion.
	Version int `json:"version"`
	// Assembly is the Assembly's hash: the suffix of the ConfigMap's name.
	Assembly string `json:"assembly"`
	// Kit holds the Kit images of a pair, the same for each Workspace (ADR-0001, ADR-0005).
	Kit Kit `json:"kit"`
	// Orchestrator is where the Harness dials the Orchestrator, and how the Custodian's
	// NetworkPolicy knows the Orchestrator's pods (ADR-0058, ADR-0084).
	Orchestrator Orchestrator `json:"orchestrator"`
	// PriorityClass is the class of each pod of a pair: `jr2-sandbox`, or the Instance's own
	// `priorityClasses.sandbox` (ADR-0060).
	PriorityClass string `json:"priorityClass"`
	// Trust names the ConfigMap `jr2-ca` (ADR-0020, ADR-0059): `ca.crt` (the user's `caBundle`)
	// and `roots.crt` (the roots and `caBundle`). `proxy` (its `roots`), the `effector` container
	// (`JR2_CA_FILE`), the Sandbox's init container and a Command pod's mount it; the `harness`
	// container does not, as it trusts no CA (ADR-0059). Empty: none is mounted.
	// +optional
	Trust string `json:"trust,omitempty"`
	// GitCredentials holds the `match` of each `git.credentials` entry, names only (ADR-0051). A
	// url in a Workspace object's `repos` must match one.
	// +optional
	GitCredentials []GitCredential `json:"gitCredentials,omitempty"`
	// ClusterCIDRs are the cluster's pod and Service ranges, which `jr2 up` reads from the cluster.
	// The operator writes them into each `proxy`'s config (`clusterCidrs`), whose dial guard
	// refuses them as private addresses (ADR-0059, ADR-0084). At least one.
	ClusterCIDRs []string `json:"clusterCidrs"`
	// HarnessConfig is the Instance's harness config: what its Harnesses can reach (the custom model
	// provider less its key, the catalog's gateways, the remote MCP servers), as
	// packages/harness/src/wire/spec.ts reads it (ADR-0018, ADR-0059). `jr2 up` writes it. The
	// operator never reads it: it gives it, as it is, to each `harness` container as
	// `JR2_HARNESS_JSON`. Absent: the Harness has no provider of its own.
	// +optional
	HarnessConfig json.RawMessage `json:"harnessConfig,omitempty"`
	// HarnessEnv is the Instance's `harness.env` and `harness.envFrom` (ADR-0059, ADR-0076): the
	// operator gives them to the `harness` container of each Custodian, and to no other container
	// of a pair. The Sandbox never gets them. Absent: none.
	// +optional
	HarnessEnv UserEnv `json:"harnessEnv,omitzero"`
	// SandboxEnv is the Instance's `sandbox.env` and `sandbox.envFrom` (ADR-0059, ADR-0076): the
	// operator gives them to the `sandbox` container of each Sandbox, and to no other container of a
	// pair. A Custodian never gets them. Absent: none.
	// +optional
	SandboxEnv UserEnv `json:"sandboxEnv,omitzero"`
	// Functions is what the operator makes the pods of the Assembly's functions from: a script pod and a query pod
	// (ADR-0090). Absent: no Workflow of the Assembly has a Script or a Query, and the operator makes no such pod.
	// +optional
	Functions *FunctionFacts `json:"functions,omitempty"`
	// Workspaces holds the facts of each Workspace of the Assembly, by its id.
	Workspaces map[string]WorkspaceFacts `json:"workspaces"`
}

// HarnessEnvSecret is the Secret where `jr2 up` writes each literal value of `harness.env`: an
// entry with a `value` comes here as a `secretKeyRef` of this Secret, by its own name, so that no
// value is in the converged ConfigMap (ADR-0013, ADR-0059).
const HarnessEnvSecret = "jr2-harness-env"

// SandboxEnvSecret is the Secret where `jr2 up` writes each literal value of `sandbox.env`, as
// HarnessEnvSecret is for `harness.env` (ADR-0013, ADR-0059). Neither tier reads the other's.
const SandboxEnvSecret = "jr2-sandbox-env"

// UserEnv is the env of one trust tier from the user, in the Kubernetes shapes (ADR-0059,
// ADR-0076): `harness.env` and `harness.envFrom`, or `sandbox.env` and `sandbox.envFrom`. Each entry
// has a `valueFrom`. `jr2 up` writes each key of an `envFrom` source as an entry of its own (a
// `secretKeyRef` or a `configMapKeyRef`, after its name checks), and an `env` entry wins over an
// `envFrom` key of the same name. So the operator gives a container no `envFrom`: a key that is
// added to the source after `jr2 up` reaches no container, and the operator checks each name. The
// operator puts the list before jr2's own env in its container, so each name of jr2's wins.
type UserEnv struct {
	// Env is the tier's env: each entry a `valueFrom`.
	// +optional
	Env []corev1.EnvVar `json:"env,omitempty"`
}

// Kit is the Kit images of a pair, each by its full ref (ADR-0044).
type Kit struct {
	// Harness is the image of the Custodian's `harness` container.
	Harness KitImage `json:"harness"`
	// Proxy is the image of the Custodian's `proxy` container.
	Proxy KitImage `json:"proxy"`
	// Effector is the image of the Custodian's `effector` container, `jr2-effector` (ADR-0068).
	Effector KitImage `json:"effector"`
	// Guest is the image that the Sandbox's init container runs to fill `/opt/jr2` (ADR-0037).
	Guest GuestImage `json:"guest"`
	// Dockerd is the Kit image `jr2-dockerd` of the Sandbox pod's `dockerd` container, and the
	// command of its exec probe, which asks the daemon on Docker's own socket (ADR-0085). The
	// operator gives the container no command and no env: the image's own start runs the daemon
	// as root in the guest, on `unix:///var/run/docker.sock`, with the group of `/work` (the pod's
	// work group) as the socket's group, and its data in `/var/lib/docker`. Required when a
	// Workspace of the Assembly has Docker access; else it may be absent.
	// +optional
	Dockerd *KitImage `json:"dockerd,omitempty"`
}

// KitImage is one Kit image of the Custodian.
type KitImage struct {
	// Image is the image ref.
	Image string `json:"image"`
	// Probe is the command of the container's exec probe, the Kit image's own (`KIT_COMMANDS` of
	// packages/cli/src/converge/build.ts): a small static program of the image that asks a listener of the
	// container on its loopback (ADR-0063). The kubelet runs it.
	Probe []string `json:"probe"`
}

// GuestImage is the Kit image of the guest agent.
type GuestImage struct {
	// Image is the image ref.
	Image string `json:"image"`
	// Install is the command of the init container. It copies the guest agent and jr2's other
	// files into `/opt/jr2` (the volume's path is its last word, which the operator adds), and it
	// writes the trust files `/opt/jr2/etc/ssl/extra.crt` and `/opt/jr2/etc/ssl/bundle.crt` from
	// `JR2_SANDBOX_CA` and the files of `jr2-ca` at `/etc/jr2/ca` (ADR-0037, ADR-0059).
	Install []string `json:"install"`
	// Probe is the command of the exec probe of the `sandbox` container and of a Command pod's
	// `command` container: it asks the guest agent whether it holds its connections to its
	// Custodian, and believes only pid 1 of the container (ADR-0063).
	Probe []string `json:"probe"`
}

// Orchestrator is what a pair needs of the Instance's Orchestrator.
type Orchestrator struct {
	// Address is host:port of the Orchestrator's listener for Harnesses: port 9443 of its
	// Service (ADR-0058). The Harness gets it as `JR2_ORCHESTRATOR_ADDR`.
	Address string `json:"address"`
	// PodLabels are the labels of the Orchestrator's pods, which the Custodian's NetworkPolicy
	// admits to the ports of the Harness and the Effector (ADR-0084).
	PodLabels map[string]string `json:"podLabels"`
}

// FunctionFacts are the facts of the pods of the Assembly's functions (ADR-0090). A Function object names the Assembly,
// and for a ready script pod the name of a selection.
type FunctionFacts struct {
	// Image is the Orchestrator's Kit image, by its full ref: the image of each script pod and each query pod, so a
	// module resolves in the pod as in the Orchestrator (ADR-0069).
	Image string `json:"image"`
	// ReadyScriptPods holds each selection that a Workspace with a Script has, one time each (ADR-0052). `jr2 up` writes
	// the size from `functions.readyScriptPods` of the config. Empty: no Workflow has a Script.
	// +optional
	ReadyScriptPods []ReadyScriptPods `json:"readyScriptPods,omitempty"`
}

// ReadyScriptPods is one selection of the Instance's ready script pods, and how many the Instance holds for it.
type ReadyScriptPods struct {
	// NodeClass is the name of the selection: the Node class of `sandbox.nodeClasses`. Absent: the Instance's own
	// selection. A Function object names the selection by it.
	// +optional
	NodeClass string `json:"nodeClass,omitempty"`
	// Size is how many ready script pods the Instance holds for the selection, 0 or more. The operator makes no more.
	// With 0, a Script waits for a pod that is made for its Workspace.
	Size *int `json:"size"`
	// Placement is where the ready pods land: the same value as the `placement` of a Workspace of the selection.
	Placement Placement `json:"placement"`
}

// MaxReadyScriptPods is the most ready script pods of one selection.
const MaxReadyScriptPods = 256

// Ready is the selection with this name, or nil.
func (f *FunctionFacts) Ready(nodeClass string) *ReadyScriptPods {
	for i := range f.ReadyScriptPods {
		if f.ReadyScriptPods[i].NodeClass == nodeClass {
			return &f.ReadyScriptPods[i]
		}
	}
	return nil
}

// validNodeClass checks the form of the name of a Node class, which the CRD of the Function object has too.
func validNodeClass(n string) bool {
	return len(n) <= 253 && !strings.ContainsFunc(n, func(r rune) bool { return r < 0x20 || r == 0x7f })
}

func (f *FunctionFacts) check() error {
	if err := checkImage("image", f.Image); err != nil {
		return err
	}
	for i := range f.ReadyScriptPods {
		s := &f.ReadyScriptPods[i]
		if !validNodeClass(s.NodeClass) {
			return fmt.Errorf("readyScriptPods[%d].nodeClass %q is not the name of a Node class", i, Bound(s.NodeClass))
		}
		if f.Ready(s.NodeClass) != s {
			return fmt.Errorf("readyScriptPods[%d]: the selection %q is named two times", i, s.NodeClass)
		}
		if s.Size == nil || *s.Size < 0 || *s.Size > MaxReadyScriptPods {
			return fmt.Errorf("readyScriptPods[%d].size is not 0 to %d", i, MaxReadyScriptPods)
		}
		if err := s.Placement.check(); err != nil {
			return fmt.Errorf("readyScriptPods[%d].%w", i, err)
		}
	}
	return nil
}

// Placement is where a Sandbox may land (ADR-0052), in the pod spec's own shapes.
type Placement struct {
	// NodeSelector is the `nodeSelector` of the Workspace's Node class, or `sandbox.nodeSelector`.
	// +optional
	NodeSelector map[string]string `json:"nodeSelector,omitempty"`
	// Tolerations is the `tolerations` of the Workspace's Node class, or `sandbox.tolerations`.
	// +optional
	Tolerations []corev1.Toleration `json:"tolerations,omitempty"`
	// LeftOut names, for each RuntimeClass, the nodes that `jr2 up` left out for this Instance though
	// they have the Proofs: a `/dev/shm` that holds no VM of its largest Size (ADR-0085). No Proof says
	// it, because it is a fact of the Instance's Sizes. A pod on that RuntimeClass stays off them.
	// +optional
	LeftOut map[string][]string `json:"leftOut,omitempty"`
}

// maxLeftOut bounds the nodes of one RuntimeClass in Placement.LeftOut: 5000 is the largest cluster
// that Kubernetes supports.
const maxLeftOut = 5000

func (p *Placement) check() error {
	if err := checkLabels("placement.nodeSelector", p.NodeSelector); err != nil {
		return err
	}
	return p.checkLeftOut()
}

func (p *Placement) checkLeftOut() error {
	for class, nodes := range p.LeftOut {
		if err := checkClass(class); err != nil {
			return fmt.Errorf("placement.leftOut: %w", err)
		}
		if len(nodes) > maxLeftOut {
			return fmt.Errorf("placement.leftOut[%q] names %d nodes, above %d", class, len(nodes), maxLeftOut)
		}
		for _, n := range nodes {
			if len(validation.IsDNS1123Subdomain(n)) > 0 {
				return fmt.Errorf("placement.leftOut[%q]: %q is not the name of a node", class, Bound(n))
			}
		}
	}
	return nil
}

// GitCredential is one entry of `git.credentials`, as far as the operator needs it.
type GitCredential struct {
	// Match is a prefix on a Repo's identity, or `*` (ADR-0051).
	Match string `json:"match"`
	// Push is what the entry pushes and signs with (ADR-0051). The operator mounts it into the
	// Effector of each Custodian whose Workspace object binds a url that the entry matches (the
	// longest match). Absent: the entry cannot push, or no Machine of the Assembly pushes.
	// +optional
	Push *PushFolder `json:"push,omitempty"`
	// Token is the key of the user's Secret that holds the clone token. The Repo cache mounts it, and
	// neither tier of the user's env reads it (ADR-0051, ADR-0059). Absent: the entry has no token, or
	// the token is a literal, which is in a Secret of jr2's.
	// +optional
	Token *SecretKey `json:"token,omitempty"`
	// Secrets are the user's Secrets that the entry refers to (`sshKey`, `push.sshKey`,
	// `sign.sshKey`, `sign.gpgKey`): the Repo cache and the Effector use their values, so neither
	// tier of the user's env reads one (ADR-0051, ADR-0059). Empty: the entry names none.
	// +optional
	Secrets []string `json:"secrets,omitempty"`
}

// PushFolder is one folder of the Effector, `<name>/` in the folder that `JR2_EFFECTOR_GIT` names
// (`/run/jr2/git/@git`): what one entry of `git.credentials` pushes and signs with (ADR-0051).
type PushFolder struct {
	// Name is the folder's name, `jr2-git-push-<hash of match>`, and the name of the Secret of jr2's
	// that holds its `entry.json` and a token that is a literal.
	Name string `json:"name"`
	// Files are its files: each one key of one Secret, of jr2's or of the user's.
	Files []SecretFile `json:"files"`
}

// SecretKey is one key of one Secret.
type SecretKey struct {
	// Secret is the name of the Secret.
	Secret string `json:"secret"`
	// Key is the key of that Secret.
	Key string `json:"key"`
}

// WorkspaceFacts are the facts of one Workspace of the Assembly.
type WorkspaceFacts struct {
	// Image is the Sandbox Image, by digest (ADR-0037).
	Image string `json:"image"`
	// Size is the Workspace's Size (ADR-0060).
	Size Size `json:"size"`
	// Placement is where the Workspace's Sandbox pod and its Command pods land (ADR-0052). `jr2 up`
	// resolves the Workspace's Node class to it, or the Instance's own selection when the Machine
	// names none, so no class name is here. A Custodian is an ordinary pod and does not have it.
	// +optional
	Placement Placement `json:"placement"`
	// WorkGroup is the pod's `fsGroup`, the `workGroup` option of `workspace()`. Absent: 2000
	// (ADR-0005).
	// +optional
	WorkGroup *int64 `json:"workGroup,omitempty"`
	// FallbackUser is true for a built Sandbox Image that declares no user: it runs as uid 1000
	// with `HOME=/home/jr2` on an emptyDir (ADR-0037).
	// +optional
	FallbackUser bool `json:"fallbackUser,omitempty"`
	// Env is the env of the `sandbox` container that the Workspace states: the Stand-in of each
	// Held secret that it grants (ADR-0059). A name that starts with `JR2_` or that is a trust or
	// a proxy variable is refused.
	// +optional
	Env []EnvVar `json:"env,omitempty"`
	// User is the User Container, when the `workspace()` names one (ADR-0005).
	// +optional
	User *UserContainer `json:"user,omitempty"`
	// Docker is the Workspace's Docker access, when its `workspace()` asks for it (ADR-0085):
	// `docker: true` is `{}`, and `docker: { enabled: true, resources }` is `{ "split": ... }`.
	// Absent, or `docker: false`: no Docker daemon. Only a Sandbox on a kernel of its own can have it
	// (SelectNodes).
	// +optional
	Docker *DockerAccess `json:"docker,omitempty"`
	// Proxy is what `jr2 up` knows of `proxy`'s config for this Workspace: the Egress list, the
	// Held secrets, the Harness's targets and the bound Repos (ADR-0053, ADR-0059, ADR-0084). The
	// operator reads it and writes `proxy`'s config file into the pair's ConfigMap, with what only
	// it knows: the Custodian Service's address, the cache's address, the file of each Held
	// secret, the listeners and the trust files (ProxyFile).
	Proxy ProxyFacts `json:"proxy"`
	// Harness is what the `harness` container gets of this Workspace, as env (ADR-0059). The
	// Harness holds Stand-ins only: no Secret, no file of a secret and no CA (ADR-0005).
	// +optional
	Harness HarnessFacts `json:"harness"`
	// Secrets names the Secrets of the `effector` container that are not Held secrets. The Harness
	// mounts none (ADR-0005), and `proxy` mounts the Secret of each entry of `proxy.held`.
	// +optional
	Secrets ContainerSecrets `json:"secrets"`
	// Effector is what `jr2 up` knows of the Effector's config for this Workspace (ADR-0068). The
	// operator writes the Effector's config file from it, with the placement, which only it knows
	// (EffectorFile). Absent: no target.
	// +optional
	Effector EffectorFacts `json:"effector"`
	// Commands holds the facts of each Command pod of the Workspace (ADR-0068): of each `command` Effect that runs in
	// one, and of each pinned Script (ADR-0090). The key is the id of the Effect in its Workspace, `cmd-` and 16 hex
	// digits from its route and its slot (`assemblyCommandId` of packages/orchestrator), because two Machines of one
	// Workspace can each have a command at one slot name. A Command object names one of them.
	// +optional
	Commands map[string]CommandFacts `json:"commands,omitempty"`
}

// CommandFacts are the facts of one `command` Effect with a secret, a `pin` or `files`, or of one pinned Script: what
// its Command pod runs with (ADR-0068, ADR-0090). The pod has its Workspace's Size, Fence (and so its Egress list),
// placement and RuntimeClass.
type CommandFacts struct {
	// Slot is the slot of the Effect in its Machine. A message of this reader names it.
	Slot string `json:"slot"`
	// Script is true for a pinned Script. Its pod has no secret: a Script with one is refused.
	// +optional
	Script bool `json:"script,omitempty"`
	// Image is the image that the Workspace states for its Command pods, or its Sandbox Image, by
	// digest (ADR-0037, ADR-0068). No command states an image. It needs `git` on the PATH, as a Sandbox Image does.
	Image string `json:"image"`
	// FallbackUser is true for a built image that declares no user, as for a Sandbox Image.
	// +optional
	FallbackUser bool `json:"fallbackUser,omitempty"`
	// Env is env of the command's container that the author states with no secret in it. A name
	// that starts with `JR2_` or that is a trust or a proxy variable is refused.
	// +optional
	Env []EnvVar `json:"env,omitempty"`
	// Secrets are the secrets that the command names, and no other (ADR-0068): each one a file
	// `/run/jr2/secrets/<name>` of mode 0400, from one key of one Secret. A command with only a
	// `pin` or `files` has none, and its pod gets no secret.
	// +optional
	Secrets []SecretFile `json:"secrets,omitempty"`
	// DeadlineSeconds is the pod's own deadline, above the command's timeout, so that the pod
	// ends when no Orchestrator lives to delete it (ADR-0068).
	DeadlineSeconds int64 `json:"deadlineSeconds"`
}

// SecretFile is one secret as a file: the key `key` of the Secret `secret`, at the path `name`
// (ADR-0068). `jr2 up` writes a literal into the placement's own Secret (`jr2-effector-<key>`),
// and a `valueFrom` names the user's own Secret by reference.
type SecretFile struct {
	// Name is the secret's name in `jr2.config.ts`: the name of its file.
	Name string `json:"name"`
	// Secret is the name of the Secret that holds it.
	Secret string `json:"secret"`
	// Key is the key of that Secret.
	Key string `json:"key"`
}

// Size is a Workspace's Size: its cpu and memory limits, which jr2 reserves whole (ADR-0060).
type Size struct {
	// CPU is the cpu limit, as a Kubernetes quantity.
	CPU resource.Quantity `json:"cpu"`
	// Memory is the memory limit, as a Kubernetes quantity.
	Memory resource.Quantity `json:"memory"`
}

// Split is a container's share of the Size (ADR-0060). Each field is optional.
type Split struct {
	// CPU is the share of cpu.
	// +optional
	CPU *resource.Quantity `json:"cpu,omitempty"`
	// Memory is the share of memory.
	// +optional
	Memory *resource.Quantity `json:"memory,omitempty"`
}

// UserContainer is the User Container (ADR-0005).
type UserContainer struct {
	// Image is its image.
	Image string `json:"image"`
	// Split is its share of the Size. Absent: it shares the pod's budget, by pod-level
	// resources (ADR-0060).
	// +optional
	Split *Split `json:"split,omitempty"`
}

// DockerAccess is a Workspace's Docker access (ADR-0085): the `dockerd` container in its Sandbox
// pod.
type DockerAccess struct {
	// Split is the daemon's share of the Size, from `docker.resources.limits` (ADR-0060). Each
	// container that the daemon starts runs in its cgroup. Absent: it shares the pod's budget, by
	// pod-level resources.
	// +optional
	Split *Split `json:"split,omitempty"`
}

// EnvVar is one variable of the `sandbox` container.
type EnvVar struct {
	// Name is the variable's name.
	Name string `json:"name"`
	// Value is its value.
	Value string `json:"value"`
}

// ContainerSecrets names the Secrets of the `effector` container (ADR-0068, ADR-0051).
type ContainerSecrets struct {
	// Effector is each Effect secret of this Workspace's Effects, the ones that a command of the
	// Workspace names too, so that the Effector can scrub them (ADR-0068): each one a file
	// `/run/jr2/secrets/<name>` of the `effector` container.
	// +optional
	Effector []SecretFile `json:"effector,omitempty"`
	// Push names the push folder of each `git.credentials` entry that a Repo bound at `jr2 up`
	// (a static Binding or a `customize()`) matches (ADR-0051). The operator adds the entry that
	// each url of the Workspace object matches.
	// +optional
	Push []string `json:"push,omitempty"`
}

// envName is a C identifier, which a shell can read.
var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)

// reservedEnv are the variables that a Workspace's or a Command's env cannot set: the ones that
// jr2 sets in the `sandbox` container, and the ones that would change where its traffic goes,
// whom it trusts or what code it loads (ADR-0059). testdata/reserved-env.json is the one table of
// these names: the roles `trust`, `proxy`, `loader` and `container` (a test compares the two).
// Each trust variable comes from trustEnv too, so a variable that jr2 adds there is reserved at
// once. The map holds the upper-case form of each proxy variable; isReservedEnv is the check.
var reservedEnv = func() map[string]bool {
	m := map[string]bool{
		envHome: true, "PATH": true, "SSL_CERT_DIR": true, "GIT_SSL_CAPATH": true, envTLSReject: true,
		"OMP_NUM_THREADS": true, "PYTHON_CPU_COUNT": true, "GOMAXPROCS": true,
	}
	for n := range loaderEnv {
		m[n] = true
	}
	for n := range proxyEnv {
		m[n] = true
	}
	for _, e := range trustEnv() {
		m[e.Name] = true
	}
	return m
}()

// proxyEnv are the proxy variables, in upper case (the role `proxy` of
// testdata/reserved-env.json). jr2 sets none of them: each connection of a pod goes through the
// Fence to the Custodian (ADR-0084).
var proxyEnv = map[string]bool{
	"HTTP_PROXY": true, "HTTPS_PROXY": true, "NO_PROXY": true, "ALL_PROXY": true, "NODE_USE_ENV_PROXY": true,
}

// isProxyEnv is true for a proxy variable in any ASCII case (`https_proxy`, `Https_Proxy`).
// Programs read these names in more than one case (curl the lower-case form, Python's urllib each
// case), so a check of two cases would let a third through.
func isProxyEnv(name string) bool {
	b := []byte(name)
	for i, c := range b {
		if c >= 'a' && c <= 'z' {
			b[i] = c - 'a' + 'A'
		}
	}
	return proxyEnv[string(b)]
}

// reservedHarnessEnv are the names that `harness.env` and a key of `harness.envFrom` cannot set
// (ADR-0059, ADR-0076): the roles `trust`, `proxy` and `loader` of testdata/reserved-env.json, HOME
// and PATH. They reach the Harness process, which trusts no CA (its calls go to `proxy` on the
// loopback), has no proxy, loads no code from a path, and keeps its own HOME and PATH (the image's
// ENTRYPOINT starts node by its full path, and the Harness starts no program by a search of PATH).
// A test compares the map with the table. The map holds the upper-case form of each proxy variable;
// isReservedHarnessEnv is the check.
var reservedHarnessEnv = func() map[string]bool {
	m := map[string]bool{envHome: true, "PATH": true, "SSL_CERT_DIR": true, "GIT_SSL_CAPATH": true, envTLSReject: true}
	for n := range proxyEnv {
		m[n] = true
	}
	for _, e := range trustEnv() {
		m[e.Name] = true
	}
	for n := range loaderEnv {
		m[n] = true
	}
	return m
}()

// envTLSReject is node's switch of its TLS check: `0` makes node trust each certificate (the role
// `trust` of testdata/reserved-env.json). jr2 sets it nowhere.
const envTLSReject = "NODE_TLS_REJECT_UNAUTHORIZED"

// loaderEnv are the variables that make node, OpenSSL, glibc or ld.so load code from a path, and
// the one that makes node write files to a path (NODE_V8_COVERAGE): the role `loader` of
// testdata/reserved-env.json.
var loaderEnv = map[string]bool{
	"LD_PRELOAD": true, "LD_LIBRARY_PATH": true, "LD_AUDIT": true,
	"NODE_OPTIONS": true, "NODE_PATH": true, "NODE_COMPILE_CACHE": true, "NODE_REPL_EXTERNAL_MODULE": true,
	"NODE_V8_COVERAGE": true,
	"OPENSSL_CONF":     true, "OPENSSL_CONF_INCLUDE": true, "OPENSSL_MODULES": true, "OPENSSL_ENGINES": true,
	"GCONV_PATH": true,
}

// isReservedHarnessEnv is true for a name of reservedHarnessEnv, for a proxy variable in any ASCII
// case, and for a name that starts with `JR2_`.
func isReservedHarnessEnv(name string) bool {
	return strings.HasPrefix(name, "JR2_") || reservedHarnessEnv[name] || isProxyEnv(name)
}

// isReservedEnv is true for a name of reservedEnv, and for a proxy variable in any ASCII case.
func isReservedEnv(name string) bool { return reservedEnv[name] || isProxyEnv(name) }

// isReservedHeld is true for a name of reservedHeld, and for a proxy variable in any ASCII case.
func isReservedHeld(name string) bool { return reservedHeld[name] || isProxyEnv(name) }

// reservedHeld are the names that no Held secret takes: its Stand-in is an env value of that name
// in the Agent's domain (ADR-0059). They are reservedEnv and the names that the Harness sets in
// the domain's env alone (the role `domain` of testdata/reserved-env.json).
var reservedHeld = func() map[string]bool {
	m := maps.Clone(reservedEnv)
	for _, n := range []string{"TMPDIR", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"} {
		m[n] = true
	}
	return m
}()

// ParseConverged reads the content of a converged ConfigMap. It refuses an unknown field, a
// version other than ConvergedVersion, an Assembly other than assembly, and each value that it
// cannot use: the error names the field.
func ParseConverged(data string, assembly string) (*Converged, error) {
	if len(data) > MaxConverged {
		return nil, fmt.Errorf("%s is %d bytes, above %d", ConvergedKey, len(data), MaxConverged)
	}
	dec := json.NewDecoder(strings.NewReader(data))
	dec.DisallowUnknownFields()
	var c Converged
	if err := dec.Decode(&c); err != nil {
		return nil, fmt.Errorf("%s is not valid: %w", ConvergedKey, err)
	}
	if dec.More() {
		return nil, fmt.Errorf("%s holds more than one JSON value", ConvergedKey)
	}
	if err := c.check(assembly); err != nil {
		return nil, fmt.Errorf("%s: %w", ConvergedKey, err)
	}
	return &c, nil
}

func (c *Converged) check(assembly string) error {
	if c.Version != ConvergedVersion {
		return fmt.Errorf("version is %d; this operator reads version %d", c.Version, ConvergedVersion)
	}
	if c.Assembly != assembly {
		return fmt.Errorf("assembly is %q, not %q", c.Assembly, assembly)
	}
	if err := c.Kit.check(); err != nil {
		return err
	}
	if err := checkCIDRs(c.ClusterCIDRs); err != nil {
		return err
	}
	if err := checkObject("harnessConfig", c.HarnessConfig, true); err != nil {
		return err
	}
	if err := c.checkUserEnvs(); err != nil {
		return err
	}
	if err := checkHostPort("orchestrator.address", c.Orchestrator.Address); err != nil {
		return err
	}
	if len(c.Orchestrator.PodLabels) == 0 {
		return errors.New("orchestrator.podLabels is empty: the Custodian's policy would admit each pod of the namespace")
	}
	if err := checkLabels("orchestrator.podLabels", c.Orchestrator.PodLabels); err != nil {
		return err
	}
	if errs := validation.IsDNS1123Subdomain(c.PriorityClass); len(errs) > 0 {
		return fmt.Errorf("priorityClass %q: %s", c.PriorityClass, strings.Join(errs, "; "))
	}
	if c.Trust != "" {
		if errs := validation.IsDNS1123Subdomain(c.Trust); len(errs) > 0 {
			return fmt.Errorf("trust %q: %s", c.Trust, strings.Join(errs, "; "))
		}
	}
	pushFolders, err := c.checkGitCredentials()
	if err != nil {
		return err
	}
	if c.Functions != nil {
		if err := c.Functions.check(); err != nil {
			return fmt.Errorf("functions.%w", err)
		}
	}
	for id, w := range c.Workspaces {
		if err := w.check(); err != nil {
			return fmt.Errorf("workspaces[%q].%w", id, err)
		}
		for _, n := range w.Secrets.Push {
			if !pushFolders[n] {
				return fmt.Errorf("workspaces[%q].secrets.push: %q is the push folder of no entry of gitCredentials", id, n)
			}
		}
		// Whether the cluster can give a Workspace Docker access is no fact of the Assembly: the
		// operator judges it at the Workspace object (ADR-0089). The image is one.
		if w.Docker != nil && c.Kit.Dockerd == nil {
			return fmt.Errorf("workspaces[%q] has Docker access, and kit.dockerd is absent", id)
		}
	}
	return nil
}

// checkGitCredentials checks each entry of gitCredentials, and gives the names of their push folders.
func (c *Converged) checkGitCredentials() (map[string]bool, error) {
	if len(c.GitCredentials) > maxGitCredentials {
		return nil, fmt.Errorf("gitCredentials holds %d entries, above %d", len(c.GitCredentials), maxGitCredentials)
	}
	pushFolders := map[string]bool{}
	for i, g := range c.GitCredentials {
		if g.Match == "" {
			return nil, fmt.Errorf("gitCredentials[%d].match is empty", i)
		}
		if g.Push != nil {
			if err := g.Push.check(); err != nil {
				return nil, fmt.Errorf("gitCredentials[%d].push.%w", i, err)
			}
			pushFolders[g.Push.Name] = true
		}
		if t := g.Token; t != nil {
			if errs := validation.IsDNS1123Subdomain(t.Secret); len(errs) > 0 {
				return nil, fmt.Errorf("gitCredentials[%d].token.secret %q is not a Secret name", i, t.Secret)
			}
			if errs := validation.IsConfigMapKey(t.Key); len(errs) > 0 {
				return nil, fmt.Errorf("gitCredentials[%d].token.key %q is not a key of a Secret", i, t.Key)
			}
		}
		for j, n := range g.Secrets {
			if errs := validation.IsDNS1123Subdomain(n); len(errs) > 0 {
				return nil, fmt.Errorf("gitCredentials[%d].secrets[%d] %q is not a Secret name", i, j, n)
			}
		}
	}
	return pushFolders, nil
}

func (k *Kit) check() error {
	images := map[string]KitImage{"kit.harness": k.Harness, "kit.proxy": k.Proxy, "kit.effector": k.Effector}
	if k.Dockerd != nil {
		images["kit.dockerd"] = *k.Dockerd
	}
	for name, img := range images {
		if err := checkImage(name+".image", img.Image); err != nil {
			return err
		}
		if err := checkCommand(name+".probe", img.Probe); err != nil {
			return err
		}
	}
	if err := checkImage("kit.guest.image", k.Guest.Image); err != nil {
		return err
	}
	if err := checkCommand("kit.guest.install", k.Guest.Install); err != nil {
		return err
	}
	return checkCommand("kit.guest.probe", k.Guest.Probe)
}

func (w *WorkspaceFacts) check() error {
	if err := checkImage("image", w.Image); err != nil {
		return err
	}
	if w.Size.CPU.Sign() <= 0 || w.Size.Memory.Sign() <= 0 {
		return errors.New("size: cpu and memory must each be above 0")
	}
	if w.Size.Memory.Cmp(resource.MustParse(MinSandboxMemory)) < 0 {
		return fmt.Errorf("size.memory %s is below the floor of the sandbox container, %s", w.Size.Memory.String(), MinSandboxMemory)
	}
	if err := w.Placement.check(); err != nil {
		return err
	}
	if w.WorkGroup != nil && (*w.WorkGroup < 1 || *w.WorkGroup > 2147483647) {
		return fmt.Errorf("workGroup %d is not a group id above 0", *w.WorkGroup)
	}
	if err := checkEnv("env", w.Env); err != nil {
		return err
	}
	if w.User != nil {
		if err := checkImage("user.image", w.User.Image); err != nil {
			return err
		}
	}
	if _, _, err := SandboxShare(w); err != nil {
		return err
	}
	if err := w.Proxy.check(); err != nil {
		return fmt.Errorf("proxy.%w", err)
	}
	if err := w.Harness.check(&w.Proxy); err != nil {
		return fmt.Errorf("harness.%w", err)
	}
	if len(w.Secrets.Push) > 64 {
		return fmt.Errorf("secrets.push names %d push folders, above 64", len(w.Secrets.Push))
	}
	if err := checkSecretFiles("secrets.effector", w.Secrets.Effector); err != nil {
		return err
	}
	if err := w.Effector.check(); err != nil {
		return fmt.Errorf("effector.%w", err)
	}
	return checkCommands(w.Commands)
}

func checkCommands(commands map[string]CommandFacts) error {
	if len(commands) > maxCommands {
		return fmt.Errorf("commands holds %d commands, above %d", len(commands), maxCommands)
	}
	for id, cf := range commands {
		if !commandID.MatchString(id) {
			return fmt.Errorf("commands: %q is not the id of a command: cmd- and 16 hex digits", Bound(id))
		}
		if err := cf.check(); err != nil {
			return fmt.Errorf("commands[%q] (the slot %q): %w", id, Bound(cf.Slot), err)
		}
	}
	return nil
}

// commandID is the form of the id of a command in its Workspace, which the CRD of the Command object has too.
var commandID = regexp.MustCompile(`^cmd-[0-9a-f]{16}$`)

// The bounds of the parts of a Workspace's facts that grow with the Machine.
const (
	maxCommands        = 64
	maxGitCredentials  = 256
	maxSecretFiles     = 64
	maxCommandDeadline = 7 * 24 * 3600
)

func (c *CommandFacts) check() error {
	if c.Slot == "" || len(c.Slot) > 253 || strings.ContainsFunc(c.Slot, func(r rune) bool { return r < 0x20 || r == 0x7f }) {
		return errors.New("slot is not a slot name")
	}
	if c.Script && len(c.Secrets) > 0 {
		return errors.New("secrets: the Command pod of a pinned Script has none (ADR-0068, ADR-0090)")
	}
	if err := checkImage("image", c.Image); err != nil {
		return err
	}
	if err := checkEnv("env", c.Env); err != nil {
		return err
	}
	if err := checkSecretFiles("secrets", c.Secrets); err != nil {
		return err
	}
	if c.DeadlineSeconds < 1 || c.DeadlineSeconds > maxCommandDeadline {
		return fmt.Errorf("deadlineSeconds %d is not 1 to %d", c.DeadlineSeconds, maxCommandDeadline)
	}
	return nil
}

// maxUserEnv is the bound of each tier's env: its `env` entries and the keys of its `envFrom`
// sources, each an entry of its own (UserEnv). packages/orchestrator (MAX_USER_ENV) refuses above it
// first.
const maxUserEnv = 256

// heldRefs are the Secrets, and their keys, whose values the Custodian holds for a Workspace: a Held
// secret's, an Effect secret's, a push folder's, a Command's secret, a git.credentials Secret. A held
// value reaches neither the Harness nor the Sandbox (ADR-0059, ADR-0068). keys are the keys held one
// by one; whole are the Secrets held whole (a git.credentials Secret), of which each
// key is held, also when another rule holds one key of the same Secret.
type heldRefs struct {
	keys  map[[2]string]bool
	whole map[string]bool
}

// readsHeld is true when the key of secret is held, or when the whole Secret is.
func (h heldRefs) readsHeld(secret, key string) bool {
	return h.whole[secret] || h.keys[[2]string{secret, key}]
}

func (c *Converged) heldRefs() heldRefs {
	h := heldRefs{keys: map[[2]string]bool{}, whole: map[string]bool{}}
	hold := func(secret, key string) { h.keys[[2]string{secret, key}] = true }
	for _, w := range c.Workspaces {
		for _, held := range w.Proxy.Held {
			hold(held.Secret, held.Key)
		}
		for _, f := range w.Secrets.Effector {
			hold(f.Secret, f.Key)
		}
		for _, cf := range w.Commands {
			for _, f := range cf.Secrets {
				hold(f.Secret, f.Key)
			}
		}
	}
	for _, g := range c.GitCredentials {
		if g.Push != nil {
			for _, f := range g.Push.Files {
				hold(f.Secret, f.Key)
			}
		}
		if g.Token != nil {
			hold(g.Token.Secret, g.Token.Key)
		}
		for _, n := range g.Secrets {
			h.whole[n] = true
		}
	}
	return h
}

// kitPrefix and kitSandboxSecretSuffixes name the Secrets and the ConfigMaps of the kit's, which
// neither tier of the user's env reads (ADR-0059, ADR-0068, ADR-0076): each name that starts with
// kitPrefix (a Caller's token, the check pods' Secrets, the digests, a `proxy`'s config with its
// signed capability, and each one that the kit adds later), and a Sandbox's own Secret (`ws-` and a
// suffix of kitSandboxSecretSuffixes). A tier reads its own literal Secret alone, by each entry's
// own name. testdata/kit-secrets.json is the one table of them, which `jr2 up` refuses first; a
// test compares these values with it.
var (
	kitPrefix                = "jr2-"
	kitSandboxSecretSuffixes = []string{"-effector", "-standins", "-token"}
)

// isKitConfigMap is true for a ConfigMap of the kit's.
func isKitConfigMap(name string) bool { return strings.HasPrefix(name, kitPrefix) }

// isKitSecret is true for a Secret of the kit's.
func isKitSecret(name string) bool {
	if strings.HasPrefix(name, kitPrefix) {
		return true
	}
	if strings.HasPrefix(name, "ws-") {
		for _, s := range kitSandboxSecretSuffixes {
			if strings.HasSuffix(name, s) {
				return true
			}
		}
	}
	return false
}

// modelKeys are the known model keys (ADR-0059): each env var that pi's catalog reads a provider's
// credential from. Neither tier of the user's env sets one: the Harness holds Stand-ins only, and the
// Agent reads each value of the Sandbox, so a model key is held instead. packages/orchestrator/testdata/model-keys.json is
// the table of them, which `jr2 up` refuses first (packages/orchestrator MODEL_KEYS); a test compares
// this map with it.
var modelKeys = map[string]bool{
	"AWS_BEARER_TOKEN_BEDROCK": true, "ANT_LING_API_KEY": true, "ANTHROPIC_AUTH_TOKEN": true,
	"ANTHROPIC_OAUTH_TOKEN": true, "ANTHROPIC_API_KEY": true, "AZURE_OPENAI_API_KEY": true,
	"BASETEN_API_KEY": true, "CEREBRAS_API_KEY": true, "CLOUDFLARE_API_KEY": true, "DEEPSEEK_API_KEY": true,
	"FIREWORKS_API_KEY": true, "COPILOT_GITHUB_TOKEN": true, "GEMINI_API_KEY": true,
	"GOOGLE_CLOUD_API_KEY": true, "GROQ_API_KEY": true, "HF_TOKEN": true, "KIMI_API_KEY": true,
	"META_API_KEY": true, "MINIMAX_API_KEY": true, "MINIMAX_CN_API_KEY": true, "MISTRAL_API_KEY": true,
	"MOONSHOT_API_KEY": true, "NVIDIA_API_KEY": true, "OPENAI_API_KEY": true, "OPENCODE_API_KEY": true,
	"OPENROUTER_API_KEY": true, "QWEN_TOKEN_PLAN_API_KEY": true, "QWEN_TOKEN_PLAN_CN_API_KEY": true,
	"RADIUS_API_KEY": true, "TOGETHER_API_KEY": true, "AI_GATEWAY_API_KEY": true, "XAI_API_KEY": true,
	"XIAOMI_API_KEY": true, "XIAOMI_TOKEN_PLAN_AMS_API_KEY": true, "XIAOMI_TOKEN_PLAN_CN_API_KEY": true,
	"XIAOMI_TOKEN_PLAN_SGP_API_KEY": true, "ZAI_API_KEY": true, "ZAI_CODING_CN_API_KEY": true,
}

// checkUserEnvs checks the two tiers of the user's env (ADR-0059, ADR-0076). `harness.env` refuses
// the names of isReservedHarnessEnv; `sandbox.env` refuses the names that a Workspace's env refuses
// (isReservedEnv, and each `JR2_` name). Each tier refuses the name of each Held secret: one Held
// secret, one name, and its Stand-in is an env value of that name. `jr2 up` refuses each of these
// first; the operator checks again, as it trusts no value that it can check.
func (c *Converged) checkUserEnvs() error {
	held := c.heldRefs()
	heldNames := map[string]bool{}
	for _, w := range c.Workspaces {
		for _, h := range w.Proxy.Held {
			heldNames[h.Name] = true
		}
		for _, e := range w.Env {
			heldNames[e.Name] = true
		}
	}
	if err := checkUserEnv("harnessEnv", c.HarnessEnv, isReservedHarnessEnv, heldNames, HarnessEnvSecret, SandboxEnvSecret, held); err != nil {
		return err
	}
	sandboxReserved := func(name string) bool { return strings.HasPrefix(name, "JR2_") || isReservedEnv(name) }
	return checkUserEnv("sandboxEnv", c.SandboxEnv, sandboxReserved, heldNames, SandboxEnvSecret, HarnessEnvSecret, held)
}

// valueFromKinds are the kinds of `valueFrom` that an entry of the user's env takes (ADR-0059): a
// Secret's key, a ConfigMap's key, a field of the pod, a resource of the container. A `fileKeyRef`
// reads a file of a volume of the pod, and each volume of the pod is jr2's, so it is refused, as each
// kind that Kubernetes adds later is. packages/orchestrator (VALUE_FROM_KINDS) refuses first.
var valueFromKinds = []string{"secretKeyRef", "configMapKeyRef", "fieldRef", "resourceFieldRef"}

// oneValueFromKind is true when src sets exactly one kind of valueFromKinds and no other kind.
func oneValueFromKind(src *corev1.EnvVarSource) bool {
	set := 0
	for _, on := range []bool{src.SecretKeyRef != nil, src.ConfigMapKeyRef != nil, src.FieldRef != nil, src.ResourceFieldRef != nil} {
		if on {
			set++
		}
	}
	// Each other kind: a copy with the four kinds cleared must be empty.
	rest := *src
	rest.SecretKeyRef, rest.ConfigMapKeyRef, rest.FieldRef, rest.ResourceFieldRef = nil, nil, nil, nil
	return set == 1 && rest == (corev1.EnvVarSource{})
}

// checkUserEnv refuses, in one tier: a name of jr2's (reserved), a Held secret's name (heldNames), a
// known model key, a literal value (`jr2 up` writes each one into own), a ref of a Secret whose value
// the Custodian holds, a ref of a Secret or a ConfigMap of the kit's (the other tier's literals
// included; own by the entry's own name alone).
func checkUserEnv(field string, ue UserEnv, reserved func(string) bool, heldNames map[string]bool, own, other string, held heldRefs) error {
	if len(ue.Env) > maxUserEnv {
		return fmt.Errorf("%s.env holds %d variables, above %d", field, len(ue.Env), maxUserEnv)
	}
	seen := map[string]bool{}
	for i, e := range ue.Env {
		at := fmt.Sprintf("%s.env[%d]", field, i)
		if !envName.MatchString(e.Name) {
			return fmt.Errorf("%s.name %q is not a variable name", at, e.Name)
		}
		if reserved(e.Name) {
			return fmt.Errorf("%s.name %s is jr2's own (ADR-0059, ADR-0076)", at, e.Name)
		}
		if modelKeys[e.Name] {
			return fmt.Errorf("%s.name %s is a model key: hold it in `secrets` instead (ADR-0059)", at, e.Name)
		}
		if heldNames[e.Name] {
			return fmt.Errorf("%s.name %s is a Held secret's, whose Stand-in has that name (ADR-0059)", at, e.Name)
		}
		if seen[e.Name] {
			return fmt.Errorf("%s.name %s is set two times", at, e.Name)
		}
		seen[e.Name] = true
		if e.Value != "" {
			return fmt.Errorf("%s has a value: jr2 up writes each value into the Secret %s", at, own)
		}
		if e.ValueFrom == nil {
			return fmt.Errorf("%s has no valueFrom", at)
		}
		if !oneValueFromKind(e.ValueFrom) {
			return fmt.Errorf("%s.valueFrom is not exactly one of %s: the pod's volumes are jr2's (ADR-0059)", at, strings.Join(valueFromKinds, ", "))
		}
		if r := e.ValueFrom.SecretKeyRef; r != nil {
			if held.readsHeld(r.Name, r.Key) {
				return fmt.Errorf("%s reads Secret %q, whose value the Custodian holds (ADR-0059)", at, r.Name)
			}
			if r.Name == other {
				return fmt.Errorf("%s reads Secret %q, the literals of the other tier (ADR-0059, ADR-0076)", at, r.Name)
			}
			if r.Name == own && r.Key != e.Name {
				return fmt.Errorf("%s reads key %q of Secret %q, which holds the value of another entry (ADR-0059)", at, r.Key, r.Name)
			}
			if r.Name != own && isKitSecret(r.Name) {
				return fmt.Errorf("%s reads Secret %q, which is the kit's (ADR-0059, ADR-0076)", at, r.Name)
			}
		}
		if r := e.ValueFrom.ConfigMapKeyRef; r != nil && isKitConfigMap(r.Name) {
			return fmt.Errorf("%s reads ConfigMap %q, which is the kit's (ADR-0059, ADR-0076)", at, r.Name)
		}
	}
	return nil
}

func checkEnv(field string, env []EnvVar) error {
	if len(env) > 128 {
		return fmt.Errorf("%s holds %d variables, above 128", field, len(env))
	}
	seen := map[string]bool{}
	for i, e := range env {
		if !envName.MatchString(e.Name) {
			return fmt.Errorf("%s[%d].name %q is not a variable name", field, i, e.Name)
		}
		if strings.HasPrefix(e.Name, "JR2_") || isReservedEnv(e.Name) {
			return fmt.Errorf("%s[%d].name %s is jr2's own", field, i, e.Name)
		}
		if seen[e.Name] {
			return fmt.Errorf("%s[%d].name %s is set two times", field, i, e.Name)
		}
		seen[e.Name] = true
		if strings.ContainsRune(e.Value, 0) {
			return fmt.Errorf("%s[%d].value holds a NUL byte", field, i)
		}
	}
	return nil
}

// secretFileName is the name of a secret in `jr2.config.ts`, as a file name: no `/`, not `.` or
// `..`, and no `@`, so no secret's file can take the folder `@git` (ADR-0068).
var secretFileName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$`)

// pushFile is a file of a push folder that the Effector reads
// (packages/custodian/internal/secrets/git.go).
var pushFile = map[string]bool{
	"entry.json": true, "password": true, "identity": true, "known_hosts": true, "sign.identity": true, "sign.private.asc": true,
}

func (p *PushFolder) check() error {
	if errs := validation.IsDNS1123Subdomain(p.Name); len(errs) > 0 {
		return fmt.Errorf("name %q is not a Secret name", p.Name)
	}
	if err := checkSecretFiles("files", p.Files); err != nil {
		return err
	}
	entry := false
	for i, f := range p.Files {
		if !pushFile[f.Name] {
			return fmt.Errorf("files[%d].name %q is no file of a push folder", i, f.Name)
		}
		entry = entry || (f.Name == "entry.json" && f.Secret == p.Name)
	}
	if !entry {
		return fmt.Errorf("files has no entry.json of the Secret %q", p.Name)
	}
	return nil
}

func checkSecretFiles(field string, files []SecretFile) error {
	if len(files) > maxSecretFiles {
		return fmt.Errorf("%s holds %d secrets, above %d", field, len(files), maxSecretFiles)
	}
	seen := map[string]bool{}
	for i, f := range files {
		if !secretFileName.MatchString(f.Name) {
			return fmt.Errorf("%s[%d].name %q is not a secret's name", field, i, f.Name)
		}
		if seen[f.Name] {
			return fmt.Errorf("%s[%d].name %s is named two times", field, i, f.Name)
		}
		seen[f.Name] = true
		if errs := validation.IsDNS1123Subdomain(f.Secret); len(errs) > 0 {
			return fmt.Errorf("%s[%d].secret %q is not a Secret name", field, i, f.Secret)
		}
		if errs := validation.IsConfigMapKey(f.Key); len(errs) > 0 {
			return fmt.Errorf("%s[%d].key %q is not a key of a Secret", field, i, f.Key)
		}
	}
	return nil
}

// imageRef is what an image ref may hold. A ref has no space and no control character.
var imageRef = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/:@+-]{0,511}$`)

func checkImage(field, ref string) error {
	if !imageRef.MatchString(ref) {
		return fmt.Errorf("%s %q is not an image ref", field, ref)
	}
	return nil
}

func checkCommand(field string, argv []string) error {
	if len(argv) == 0 || len(argv) > 16 || !strings.HasPrefix(argv[0], "/") {
		return fmt.Errorf("%s must be 1 to 16 words whose first is an absolute path", field)
	}
	for _, a := range argv {
		if a == "" || strings.ContainsAny(a, "\x00\n") {
			return fmt.Errorf("%s holds an empty word or a control character", field)
		}
	}
	return nil
}

func checkHostPort(field, v string) error {
	host, port, ok := splitHostPort(v)
	if !ok || host == "" || port == "" {
		return fmt.Errorf("%s %q is not host:port", field, v)
	}
	return nil
}

func checkLabels(field string, m map[string]string) error {
	for k, v := range m {
		if errs := validation.IsQualifiedName(k); len(errs) > 0 {
			return fmt.Errorf("%s: key %q: %s", field, k, strings.Join(errs, "; "))
		}
		if errs := validation.IsValidLabelValue(v); len(errs) > 0 {
			return fmt.Errorf("%s: value %q: %s", field, v, strings.Join(errs, "; "))
		}
	}
	return nil
}

func checkCIDRs(cidrs []string) error {
	if len(cidrs) == 0 || len(cidrs) > 16 {
		return errors.New("clusterCidrs must hold 1 to 16 ranges: the dial guard of each proxy refuses them (ADR-0059)")
	}
	for i, c := range cidrs {
		if _, err := netip.ParsePrefix(c); err != nil {
			return fmt.Errorf("clusterCidrs[%d] %q is not a CIDR", i, c)
		}
	}
	return nil
}

// checkObject refuses a value that is not a JSON object, or that is above MaxHarnessConfig.
func checkObject(field string, v json.RawMessage, optional bool) error {
	if len(v) == 0 && optional {
		return nil
	}
	if len(v) > MaxHarnessConfig {
		return fmt.Errorf("%s is %d bytes, above %d", field, len(v), MaxHarnessConfig)
	}
	if t := bytes.TrimSpace(v); len(t) == 0 || t[0] != '{' {
		return fmt.Errorf("%s is not a JSON object", field)
	}
	return nil
}
