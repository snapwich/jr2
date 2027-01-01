/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/go-logr/logr"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/selection"
	"k8s.io/apimachinery/pkg/util/sets"
	"k8s.io/utils/ptr"
	kjson "sigs.k8s.io/json"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
)

// The Proofs of a node (ADR-0089). `jr2 up` and `jr2 cluster prove` write them; the operator reads
// them and writes nothing on a node. A Proof is a label, which the scheduler can select, and an entry
// of the annotation ProofsAnnotation, which says of which node and of which kernel it is.
// testdata/proofs.cases.json holds the format's cases, and a test of packages/cli reads that file too.
const (
	// ProofsAnnotation holds each Proof of the node, as JSON (proofsJSON).
	ProofsAnnotation = "jr2.dev/proofs"
	// ProofsVersion is the version of the annotation that this operator reads.
	ProofsVersion = 1

	// proofLabelDomain is the end of the prefix of a Proof's label key. The NodeRestriction admission
	// plugin refuses a kubelet that sets, changes or removes a label under
	// `node-restriction.kubernetes.io` on its own node.
	proofLabelDomain = ".proof.jr2.dev.node-restriction.kubernetes.io/"

	// nodeNameField is the one field of a node that a node selector can name.
	nodeNameField = "metadata.name"
)

// ProofLabel is the label key of a Proof:
// `<requirement>.proof.jr2.dev.node-restriction.kubernetes.io/<RuntimeClass>`. Its value is the Level
// that the Trial proved, or the value of a function.
func ProofLabel(req ProofKey, class string) string {
	return string(req) + proofLabelDomain + class
}

// provenLevels are the Levels that a Trial can prove, and the values of a function.
var provenLevels = map[ProofKey][]Level{
	RequirementFence:     {LevelFull},
	RequirementKernel:    {LevelOwn},
	RequirementNodeReach: {LevelIsolated, LevelNoListeners},
	RequirementLimits:    {LevelFull},
	RequirementPrivilege: {LevelFull},
	RequirementQuery:     {LevelFull},
	FunctionWork:         {ValueFull, ValueGroup},
	FunctionDocker:       {ValueFull},
}

// proofsJSON is the value of ProofsAnnotation.
type proofsJSON struct {
	Version int `json:"version"`
	// UID and Kernel are the node's `metadata.uid` and `status.nodeInfo.kernelVersion` at the Trials.
	UID    string `json:"uid"`
	Kernel string `json:"kernel"`
	// Proofs holds the Proofs by RuntimeClass (or NoRuntimeClass, or QueryPodClass), and then by Requirement.
	Proofs map[string]map[ProofKey]proofJSON `json:"proofs"`
}

type proofJSON struct {
	Level Level `json:"level"`
	// At is the time of the Trial, RFC 3339 in UTC.
	At string `json:"at"`
}

var utcTime = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$`)

// parseProofs reads the annotation. It refuses the whole of it for one part that it does not know.
func parseProofs(text string) (*proofsJSON, error) {
	var p proofsJSON
	strict, err := kjson.UnmarshalStrict([]byte(text), &p)
	if err != nil {
		return nil, err
	}
	if len(strict) > 0 {
		return nil, strict[0]
	}
	if p.Version != ProofsVersion {
		return nil, fmt.Errorf("version is %d; this operator reads version %d", p.Version, ProofsVersion)
	}
	for class, reqs := range p.Proofs {
		if class != QueryPodClass {
			if err := checkClass(class); err != nil {
				return nil, err
			}
		}
		for req, e := range reqs {
			if (req == RequirementQuery) != (class == QueryPodClass) {
				return nil, fmt.Errorf("a Proof of %q is not for %q", req, class)
			}
			if !slices.Contains(provenLevels[req], e.Level) {
				return nil, fmt.Errorf("%q is no Level that a Trial of %q proves", e.Level, req)
			}
			if _, err := time.Parse(time.RFC3339, e.At); err != nil || !utcTime.MatchString(e.At) {
				return nil, fmt.Errorf("%q is no time in UTC", e.At)
			}
		}
	}
	return &p, nil
}

// Proofs are the Proofs of a node that count, by RuntimeClass (or QueryPodClass) and Requirement. A label counts only
// when the annotation states the same Level for it and holds the node's own uid and kernel version:
// a node whose kernel changed has none, and neither has a node that another tool gave the labels of a
// node that is gone. An annotation that the operator cannot read is no Proof.
func Proofs(node *corev1.Node) map[string]map[ProofKey]Level {
	out := map[string]map[ProofKey]Level{}
	p, err := parseProofs(node.Annotations[ProofsAnnotation])
	if err != nil || p.UID == "" || p.UID != string(node.UID) || p.Kernel == "" || p.Kernel != node.Status.NodeInfo.KernelVersion {
		return out
	}
	for class, reqs := range p.Proofs {
		for req, e := range reqs {
			if node.Labels[ProofLabel(req, class)] != string(e.Level) {
				continue
			}
			if out[class] == nil {
				out[class] = map[ProofKey]Level{}
			}
			out[class][req] = e.Level
		}
	}
	return out
}

// Need is one Proof that a Sandbox needs, with the Levels that meet it. Requirement can also be a
// function: a case of the shared file has that field name.
type Need struct {
	Requirement ProofKey
	Levels      []Level
}

// Needs are the Proofs that a Sandbox needs on a cluster with this record (ADR-0089): the full Level
// of each Requirement, but where the admin accepted a lower one. `node` and `open` state that nothing
// is proven, so they need no Proof. Each Sandbox also needs the function FunctionWork: with acl (NeedsACL)
// where a default ACL works on /work, and else also where the group alone shares it. Docker access
// needs a kernel of its own whatever the admin accepted, because its daemon is root there, and the
// function FunctionDocker.
func (r *ClusterRecord) Needs(docker, acl bool) []Need {
	needs := []Need{{RequirementFence, []Level{LevelFull}}}
	if docker || r.Accepted[RequirementKernel].Level != LevelNode {
		needs = append(needs, Need{RequirementKernel, []Level{LevelOwn}})
	}
	switch r.Accepted[RequirementNodeReach].Level {
	case LevelOpen:
	case LevelNoListeners:
		needs = append(needs, Need{RequirementNodeReach, []Level{LevelIsolated, LevelNoListeners}})
	default:
		needs = append(needs, Need{RequirementNodeReach, []Level{LevelIsolated}})
	}
	needs = append(needs, Need{RequirementLimits, []Level{LevelFull}})
	if docker {
		needs = append(needs, Need{RequirementPrivilege, []Level{LevelFull}})
	}
	work := Need{FunctionWork, []Level{ValueFull, ValueGroup}}
	if acl {
		work.Levels = []Level{ValueFull}
	}
	needs = append(needs, work)
	if docker {
		needs = append(needs, Need{FunctionDocker, []Level{ValueFull}})
	}
	return needs
}

// NeedsACL says whether the Workspace needs a default ACL on /work (ADR-0005): it has a Repo Slot, on whose
// folder the attach sets one. repos are the per-run Repos of the Workspace object; the facts hold the bound
// ones. No other code sets one, so with no Repo Slot the group alone is sufficient, also for a User
// Container. The CLI has the same rule (workspaceKindOf in packages/cli/src/converge/proofs.ts), and a test
// of each package reads the cases of the two.
func NeedsACL(f *WorkspaceFacts, repos []jr2v1alpha1.RepoSlot) bool {
	return len(f.Proxy.Repos) > 0 || len(repos) > 0
}

// SandboxNodes says where a pod that runs Workspace code can land, and on which RuntimeClass: the
// nodes that have each Proof of Needs for it. Only SelectNodes makes one.
type SandboxNodes struct {
	// RuntimeClass is the RuntimeClass of the pod, or NoRuntimeClass.
	RuntimeClass string
	// Needs are the Proofs that a node must have for RuntimeClass.
	Needs []Need
	// Stale are the nodes, by name, that have each label of Needs and not each Proof: the scheduler
	// sees only the labels, so the pod names these nodes to stay off them.
	Stale []string
	// LeftOut are the nodes, by name, that `jr2 up` left out for the Instance on RuntimeClass
	// (Placement.LeftOut). The pod names each one, also one with no Proof now: it can get one while the
	// pod waits.
	LeftOut []string
	// Proven counts the nodes that have each Proof now, but those of LeftOut.
	Proven int
	// Unproven says why the operator makes no Sandbox now, for each RuntimeClass that the Workspace can
	// use, when the cause is the Proofs. Then the RuntimeClass is not decided: a later answer can give
	// another one (ADR-0089). Always empty for a RuntimeClass that the caller fixed.
	Unproven string
}

// NodeLister lists the nodes that a label selector selects, as the API server has them now.
type NodeLister func(labels.Selector) ([]corev1.Node, error)

// SelectNodes finds the nodes and the RuntimeClass of a pod that runs the code of the Workspace f, whose
// per-run Repos are repos. The RuntimeClass is the first of the record with a proven node in the
// Workspace's placement. With none, it is the first where only the placement is the cause (each proven
// node is cordoned, say): a pod
// waits there, and the scheduler's own words tell why. With none of these, Unproven says why, and no
// Sandbox is made: its RuntimeClass is fixed when it is made, and another one can get a node first.
// It reads no RuntimeClass, so a node that lost the label which a class selects after its Trial still
// counts here: the pod waits, and the next Trial takes the Proofs away. A class that is not empty fixes
// it: a Command pod takes its Sandbox's, and waits for a node of that one. why is the reason to refuse
// the Workspace. An error of list is an error, never "no node" and never "no Proof needed".
func SelectNodes(rec *ClusterRecord, f *WorkspaceFacts, repos []jr2v1alpha1.RepoSlot, class string, list NodeLister) (sn *SandboxNodes, why string, err error) {
	docker := f.Docker != nil
	return selectNodes(rec, docker, rec.Needs(docker, NeedsACL(f, repos)), &f.Placement, class, "Sandbox", list)
}

// ScriptNeeds are the Proofs that a script pod needs, for a Workspace with Docker access or with none (ADR-0052):
// those of the four Requirements of each Sandbox, at the Levels that the Sandbox of that Workspace needs. It needs no
// Proof of the Requirement that Docker access adds, and none of a function of a Sandbox: it has no /work and no daemon.
func (r *ClusterRecord) ScriptNeeds(docker bool) []Need {
	return slices.DeleteFunc(r.Needs(docker, false), func(n Need) bool {
		return n.Requirement == RequirementPrivilege || n.Requirement == FunctionWork || n.Requirement == FunctionDocker
	})
}

// SelectScriptNodes finds the nodes and the RuntimeClass of a script pod with this placement, as SelectNodes does
// for a Sandbox. docker: the pod is made for a Workspace with Docker access. A ready pod is made for no Workspace.
func SelectScriptNodes(rec *ClusterRecord, docker bool, place *Placement, list NodeLister) (*SandboxNodes, string, error) {
	return selectNodes(rec, docker, rec.ScriptNeeds(docker), place, "", "script pod", list)
}

// SelectQueryNodes finds the nodes of a query pod (ADR-0052, ADR-0089): each node where an ordinary pod can land and
// that has the Proof of RequirementQuery. The pod has no RuntimeClass. Unproven says why no pod is made.
func SelectQueryNodes(list NodeLister) (*SandboxNodes, error) {
	needs := []Need{{RequirementQuery, []Level{LevelFull}}}
	tried, found, _, err := landings([]string{QueryPodClass}, needs, &Placement{}, list)
	if err != nil {
		return nil, err
	}
	if found != nil {
		return found, nil
	}
	on := tried[0]
	if on.Proven == 0 {
		on.Unproven = "no query pod is made, because no node has the Proof of the Requirement that a query pod is closed. " +
			"The cluster's admin " + proveHelp + "."
	}
	// A proven node that takes no new pod now, a cordoned one for example: the pod waits, and the scheduler tells why.
	return on, nil
}

// Levels are the Levels of the Requirements that the node proves for class, by the word of each Requirement. The
// value of a function (FunctionWork, FunctionDocker) is no Level, so it is not here.
func Levels(node *corev1.Node, class string) map[string]string {
	out := map[string]string{}
	for req, l := range Proofs(node)[class] {
		if req != FunctionWork && req != FunctionDocker {
			out[string(req)] = string(l)
		}
	}
	return out
}

// ProofClass is the RuntimeClass, or QueryPodClass, of the Proofs that a pod of the operator needs, as its node
// affinity names them. Empty for a pod that needs none.
func ProofClass(pod *corev1.Pod) string {
	class, _, _ := proofNeeds(pod)
	return class
}

// selectNodes is SelectNodes for a pod of the given kind (`Sandbox`, `script pod`), which needs the Proofs needs.
func selectNodes(rec *ClusterRecord, docker bool, needs []Need, place *Placement, class, kind string, list NodeLister) (sn *SandboxNodes, why string, err error) {
	classes := rec.Classes()
	if class != "" {
		if !slices.Contains(classes, class) {
			return nil, fmt.Sprintf("the Sandbox runs on %s, and the cluster's record does not name it for a Sandbox now (ADR-0089)", classWords(class)), nil
		}
		classes = []string{class}
	}
	if docker {
		classes = slices.DeleteFunc(slices.Clone(classes), func(c string) bool { return c == NoRuntimeClass })
		if len(classes) == 0 {
			return nil, "the Workspace has Docker access, and the cluster's record names no RuntimeClass for it: only a Sandbox on a " +
				"RuntimeClass with a name, which gives it a kernel of its own, can have Docker access (ADR-0085, ADR-0089)", nil
		}
	}
	tried, found, proven, err := landings(classes, needs, place, list)
	if err != nil {
		return nil, "", err
	}
	if found != nil {
		return found, "", nil
	}
	// A cluster that gives a Sandbox only the Level `node` never gives one Docker access, so the
	// Workspace does not wait for a node (ADR-0085).
	if docker && !proven && rec.Accepted[RequirementKernel].Level == LevelNode {
		return nil, "the Workspace has Docker access, which needs a kernel of its own, and the cluster's admin accepted the Level `node`: no node " +
			"has the Proofs that Docker access needs, because the daemon's privileged container would be root on the node's kernel (ADR-0085, ADR-0089)", nil
	}
	if class != "" {
		return tried[0], "", nil
	}
	// The words need each node of the cluster, not only those with the labels. The selection is made again
	// from that one read, so the two agree: a node can have got its Proofs since the first one.
	nodes, err := list(labels.Everything())
	if err != nil {
		return nil, "", err
	}
	tried, found, _, _ = landings(classes, needs, place, func(sel labels.Selector) ([]corev1.Node, error) {
		return slices.DeleteFunc(slices.Clone(nodes), func(n corev1.Node) bool { return !sel.Matches(labels.Set(n.Labels)) }), nil
	})
	if found != nil {
		return found, "", nil
	}
	var causes []*unproven
	for _, on := range tried {
		c := unprovenCause(on.RuntimeClass, needs, sets.New(on.LeftOut...), place, nodes)
		if c == nil {
			return on, "", nil
		}
		causes = append(causes, c)
	}
	tried[0].Unproven = notMadeWords(kind, causes, needs)
	return tried[0], "", nil
}

// landings gives for each RuntimeClass of classes its nodes, and found, the first one with a proven node
// that the placement admits: the classes after it are not read. proven says that some node has the
// Proofs, also one that `jr2 up` left out.
func landings(classes []string, needs []Need, place *Placement, list NodeLister) (tried []*SandboxNodes, found *SandboxNodes, proven bool, err error) {
	for _, c := range classes {
		nodes, err := list(proofSelector(needs, c))
		if err != nil {
			return nil, nil, false, err
		}
		on := &SandboxNodes{RuntimeClass: c, Needs: needs, LeftOut: slices.Sorted(slices.Values(place.LeftOut[c]))}
		usable := false
		for i := range nodes {
			n := &nodes[i]
			meets := meets(Proofs(n)[c], needs)
			proven = proven || meets
			if slices.Contains(on.LeftOut, n.Name) {
				continue
			}
			if !meets {
				on.Stale = append(on.Stale, n.Name)
				continue
			}
			on.Proven++
			usable = usable || place.admits(n)
		}
		slices.Sort(on.Stale)
		if usable {
			return nil, on, proven, nil
		}
		tried = append(tried, on)
	}
	return tried, nil, proven, nil
}

func classWords(class string) string {
	if class == QueryPodClass {
		return "a query pod"
	}
	if class == NoRuntimeClass {
		return "the cluster's default runtime"
	}
	return "the RuntimeClass " + class
}

func meets(have map[ProofKey]Level, needs []Need) bool {
	return !slices.ContainsFunc(needs, func(n Need) bool { return !slices.Contains(n.Levels, have[n.Requirement]) })
}

// proofSelector selects the nodes that have the label of each Proof of needs for class.
func proofSelector(needs []Need, class string) labels.Selector {
	sel := labels.NewSelector()
	for _, n := range needs {
		// The key and the values are jr2's own words and a checked class, so no error is possible.
		req, err := labels.NewRequirement(ProofLabel(n.Requirement, class), selection.In, levelNames(n.Levels))
		if err != nil {
			return labels.Nothing()
		}
		sel = sel.Add(*req)
	}
	return sel
}

func levelNames(levels []Level) []string {
	out := make([]string, 0, len(levels))
	for _, l := range levels {
		out = append(out, string(l))
	}
	return out
}

// admits says whether an ordinary pod with this placement can land on the node (ADR-0052).
func (p *Placement) admits(n *corev1.Node) bool {
	if !labels.SelectorFromSet(p.NodeSelector).Matches(labels.Set(n.Labels)) {
		return false
	}
	taints := n.Spec.Taints
	if n.Spec.Unschedulable {
		taints = append(slices.Clone(taints), corev1.Taint{Key: corev1.TaintNodeUnschedulable, Effect: corev1.TaintEffectNoSchedule})
	}
	return !slices.ContainsFunc(taints, func(t corev1.Taint) bool {
		return t.Effect != corev1.TaintEffectPreferNoSchedule && !slices.ContainsFunc(p.Tolerations, func(tol corev1.Toleration) bool {
			return tol.ToleratesTaint(logr.Discard(), &t, true)
		})
	})
}

// runtimeClassName is the `runtimeClassName` of the pod.
func (n *SandboxNodes) runtimeClassName() *string {
	if n.RuntimeClass == NoRuntimeClass || n.RuntimeClass == QueryPodClass {
		return nil
	}
	return ptr.To(n.RuntimeClass)
}

// affinity makes the scheduler keep the pod on the nodes of n: the label of each Proof, and none of
// the stale nodes and of those that `jr2 up` left out. The API takes one name in each expression of `matchFields`.
func (n *SandboxNodes) affinity() *corev1.NodeAffinity {
	term := corev1.NodeSelectorTerm{}
	for _, need := range n.Needs {
		term.MatchExpressions = append(term.MatchExpressions, corev1.NodeSelectorRequirement{
			Key: ProofLabel(need.Requirement, n.RuntimeClass), Operator: corev1.NodeSelectorOpIn, Values: levelNames(need.Levels),
		})
	}
	for _, name := range slices.Concat(n.Stale, n.LeftOut) {
		term.MatchFields = append(term.MatchFields, corev1.NodeSelectorRequirement{
			Key: nodeNameField, Operator: corev1.NodeSelectorOpNotIn, Values: []string{name},
		})
	}
	return &corev1.NodeAffinity{RequiredDuringSchedulingIgnoredDuringExecution: &corev1.NodeSelector{NodeSelectorTerms: []corev1.NodeSelectorTerm{term}}}
}

// proofNeeds reads back what affinity wrote into a pod: the RuntimeClass and the Proofs that the pod
// needs, and the nodes that it stays off. A pod with no Proof in its affinity gives no need.
func proofNeeds(pod *corev1.Pod) (class string, needs []Need, off sets.Set[string]) {
	off = sets.New[string]()
	a := pod.Spec.Affinity
	if a == nil || a.NodeAffinity == nil || a.NodeAffinity.RequiredDuringSchedulingIgnoredDuringExecution == nil {
		return "", nil, off
	}
	for _, term := range a.NodeAffinity.RequiredDuringSchedulingIgnoredDuringExecution.NodeSelectorTerms {
		for _, e := range term.MatchExpressions {
			req, c, ok := strings.Cut(e.Key, proofLabelDomain)
			if !ok || e.Operator != corev1.NodeSelectorOpIn {
				continue
			}
			need := Need{Requirement: ProofKey(req)}
			for _, v := range e.Values {
				need.Levels = append(need.Levels, Level(v))
			}
			class, needs = c, append(needs, need)
		}
		for _, f := range term.MatchFields {
			if f.Key == nodeNameField && f.Operator == corev1.NodeSelectorOpNotIn {
				off.Insert(f.Values...)
			}
		}
	}
	return class, needs, off
}

// UnprovenWords says why a pod that runs Workspace code waits, when the cause is the Proofs: no node
// where the pod can land has each Proof that it needs (ADR-0052). It names each Requirement (or
// function) that none of those nodes proves, and the command that tries them. nodes are the nodes of
// the cluster now. "": a node has the Proofs, so the scheduler's own words tell the cause.
func UnprovenWords(pod *corev1.Pod, nodes []corev1.Node) string {
	class, needs, off := proofNeeds(pod)
	if len(needs) == 0 {
		return ""
	}
	c := unprovenCause(class, needs, off, &Placement{NodeSelector: pod.Spec.NodeSelector, Tolerations: pod.Spec.Tolerations}, nodes)
	if c == nil {
		return ""
	}
	if len(c.off) > 0 {
		return fmt.Sprintf("this pod stays off %s, which has the Proofs now: `jr2 up` left the node out for this Instance, and its output "+
			"names why (ADR-0085), or its Proofs did not count when this pod was made, and then a new Workspace can land there (ADR-0089)",
			strings.Join(c.off, ", "))
	}
	return c.missing("this pod") + ": the cluster's admin " + proveHelp
}

// proveHelp ends each text about a Proof that no node has.
const proveHelp = "runs `jr2 cluster prove`, which tries each node and names the cause (ADR-0089)"

// unproven is why no node gives a pod on RuntimeClass each Proof that it needs.
type unproven struct {
	class string
	// off are the nodes that have each Proof, and that the pod must stay off. Empty: what says which
	// Proof no node has.
	off  []string
	what string
	// some says that the placement of the pod admits only some nodes, and that what is of those.
	some bool
	// group are the nodes that prove FunctionWork at ValueGroup, when what names that function and the
	// pod needs ValueFull of it.
	group []string
}

// unprovenCause judges the nodes where a pod with this placement can land, or with no such node each node
// of the cluster. The pod stays off the nodes of off. nil: a node that the pod can use has each Proof.
func unprovenCause(class string, needs []Need, off sets.Set[string], place *Placement, nodes []corev1.Node) *unproven {
	c := &unproven{class: class}
	can := slices.DeleteFunc(slices.Clone(nodes), func(n corev1.Node) bool { return !place.admits(&n) })
	if len(can) == 0 {
		can = nodes
	}
	c.some = len(can) < len(nodes)
	proves := map[ProofKey]bool{}
	for i := range can {
		have := Proofs(&can[i])[class]
		if meets(have, needs) {
			if !off.Has(can[i].Name) {
				return nil
			}
			c.off = append(c.off, can[i].Name)
		}
		for _, n := range needs {
			proves[n.Requirement] = proves[n.Requirement] || slices.Contains(n.Levels, have[n.Requirement])
		}
	}
	slices.Sort(c.off)
	lacks := slices.DeleteFunc(slices.Clone(needs), func(n Need) bool { return proves[n.Requirement] })
	c.what = "the Proof of " + needNames(lacks)
	if len(lacks) == 0 {
		c.what = "all the Proofs of " + needNames(needs) + " together"
	}
	named := lacks
	if len(named) == 0 {
		named = needs
	}
	if slices.ContainsFunc(named, func(n Need) bool { return n.Requirement == FunctionWork && !slices.Contains(n.Levels, ValueGroup) }) {
		for i := range can {
			if Proofs(&can[i])[class][FunctionWork] == ValueGroup {
				c.group = append(c.group, can[i].Name)
			}
		}
		slices.Sort(c.group)
	}
	return c
}

func needNames(needs []Need) string {
	names := make([]string, 0, len(needs))
	for _, n := range needs {
		names = append(names, string(n.Requirement))
	}
	return strings.Join(names, ", ")
}

// missing says which Proof no node has. who is what cannot land.
func (c *unproven) missing(who string) string {
	where := "no node"
	if c.some {
		where = "no node where " + who + " can land"
	}
	words := fmt.Sprintf("%s has %s for %s", where, c.what, classWords(c.class))
	if len(c.group) > 0 {
		words += fmt.Sprintf(" (`work` is `group` on %s: /work there takes no default ACL, which a Workspace with a Repo Slot "+
			"needs, ADR-0005)", strings.Join(c.group, ", "))
	}
	return words
}

// notMadeWords says why no pod of this kind (`Sandbox`, `script pod`) is made, from the cause of each RuntimeClass that the Workspace can
// use, and what helps. No pod exists, so each cause is of the Proofs now or of the nodes that `jr2 up` left
// out, whose one cause is their `/dev/shm` (Placement.LeftOut).
func notMadeWords(kind string, causes []*unproven, needs []Need) string {
	var parts, help []string
	for _, c := range causes {
		if len(c.off) == 0 {
			parts = append(parts, c.missing("it"))
			continue
		}
		verb := "proves"
		if len(c.off) > 1 {
			verb = "prove"
		}
		parts = append(parts, fmt.Sprintf("for %s, `jr2 up` left out %s, which %s %s, because /dev/shm there is not known to hold the memory of a Sandbox's VM (ADR-0085)",
			classWords(c.class), strings.Join(c.off, ", "), verb, needNames(needs)))
	}
	if slices.ContainsFunc(causes, func(c *unproven) bool { return len(c.off) > 0 }) {
		help = append(help, "Make /dev/shm on such a node larger, or state a smaller Size, then run `jr2 up`.")
	}
	if slices.ContainsFunc(causes, func(c *unproven) bool { return len(c.off) == 0 }) {
		help = append(help, "The cluster's admin "+proveHelp+".")
	}
	needer := "it"
	if kind == "Sandbox" {
		needer = "the Workspace"
	}
	return "no " + kind + " is made, because no node that it can use has the Proofs that " + needer + " needs: " +
		strings.Join(parts, "; ") + ". " + strings.Join(help, " ")
}

// check is the second guard of the composition: a pod that runs Workspace code is never composed with
// no answer of SelectNodes, and never with Docker access where the nodes do not prove a kernel of its
// own, the privilege and the function of Docker there, on a RuntimeClass with a name (ADR-0085). A Workspace
// that needs a default ACL is composed only where the nodes prove one (NeedsACL).
func (n *SandboxNodes) check(f *WorkspaceFacts, repos []jr2v1alpha1.RepoSlot) error {
	if n == nil || n.RuntimeClass == "" {
		return errors.New("no node selection for the pod: a pod that runs Workspace code lands only where the Proofs are (ADR-0089)")
	}
	if n.Unproven != "" {
		return errors.New("the RuntimeClass of the pod is not decided: no node has the Proofs that it needs (ADR-0089)")
	}
	needed := sets.New[ProofKey]()
	for _, need := range n.Needs {
		needed.Insert(need.Requirement)
	}
	if !needed.HasAll(RequirementFence, RequirementLimits, FunctionWork) {
		return errors.New("the node selection of the pod does not need the Fence, the pod's limits and a /work that works (ADR-0089)")
	}
	if NeedsACL(f, repos) && slices.ContainsFunc(n.Needs, func(n Need) bool {
		return n.Requirement == FunctionWork && slices.Contains(n.Levels, ValueGroup)
	}) {
		return errors.New("the Workspace has a Repo Slot, and its node selection takes a node where /work takes no default ACL (ADR-0005, ADR-0089)")
	}
	if f.Docker != nil && (n.RuntimeClass == NoRuntimeClass || !needed.HasAll(RequirementKernel, RequirementPrivilege, FunctionDocker)) {
		return errors.New("the Workspace has Docker access, and its node selection does not need a kernel of its own, and privilege and the function of Docker there (ADR-0085)")
	}
	return nil
}

// PodRuntimeClass is the RuntimeClass of a pod as a Proof names it: its `runtimeClassName`, or
// NoRuntimeClass.
func PodRuntimeClass(p *corev1.Pod) string {
	return ptr.Deref(p.Spec.RuntimeClassName, NoRuntimeClass)
}
