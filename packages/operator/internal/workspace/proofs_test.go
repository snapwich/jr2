/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
)

func readCases(t *testing.T, file string, into any) {
	t.Helper()
	b, err := os.ReadFile("../../testdata/" + file)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, into); err != nil {
		t.Fatal(err)
	}
}

// Each case of testdata/cluster-record.cases.json, which packages/cli reads too.
func TestTheClusterRecordCases(t *testing.T) {
	var file struct {
		Cases []struct {
			Name      string            `json:"name"`
			ConfigMap *corev1.ConfigMap `json:"configMap"`
			Record    *struct {
				RuntimeClasses []string              `json:"runtimeClasses"`
				Accepted       map[ProofKey]Accepted `json:"accepted"`
			} `json:"record"`
			Refused string `json:"refused"`
		} `json:"cases"`
	}
	readCases(t, "cluster-record.cases.json", &file)
	if len(file.Cases) < 10 {
		t.Fatal("the file has too few cases")
	}
	for _, tc := range file.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			rec := &ClusterRecord{}
			var err error
			if tc.ConfigMap != nil {
				rec, err = ParseClusterRecord(tc.ConfigMap)
			}
			if tc.Refused != "" {
				if err == nil || !strings.Contains(err.Error(), tc.Refused) {
					t.Fatalf("want a refusal that names %q, got %v", tc.Refused, err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(rec.RuntimeClasses, tc.Record.RuntimeClasses) || !maps.Equal(rec.Accepted, tc.Record.Accepted) {
				t.Fatalf("got %+v, want %+v", rec, tc.Record)
			}
			if len(tc.Record.RuntimeClasses) == 0 && !slices.Equal(rec.Classes(), []string{NoRuntimeClass}) {
				t.Fatalf("a record that names no RuntimeClass has the default runtime: %v", rec.Classes())
			}
		})
	}
}

type nodeCase struct {
	Name           string                        `json:"name"`
	UID            types.UID                     `json:"uid"`
	KernelVersion  string                        `json:"kernelVersion"`
	Labels         map[string]string             `json:"labels"`
	Annotation     json.RawMessage               `json:"annotation"`
	AnnotationText *string                       `json:"annotationText"`
	Proofs         map[string]map[ProofKey]Level `json:"proofs"`
}

func (c nodeCase) node() *corev1.Node {
	n := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1", UID: c.UID, Labels: c.Labels}}
	n.Status.NodeInfo.KernelVersion = c.KernelVersion
	if c.Annotation != nil {
		n.Annotations = map[string]string{ProofsAnnotation: string(c.Annotation)}
	}
	if c.AnnotationText != nil {
		n.Annotations = map[string]string{ProofsAnnotation: *c.AnnotationText}
	}
	return n
}

// Each case of testdata/proofs.cases.json, which packages/cli reads too.
func TestTheProofsCases(t *testing.T) {
	var file struct {
		Annotation string `json:"annotation"`
		Keys       []struct {
			Requirement  ProofKey `json:"requirement"`
			RuntimeClass string   `json:"runtimeClass"`
			Key          string   `json:"key"`
		} `json:"keys"`
		Nodes []nodeCase `json:"nodes"`
		Needs []struct {
			Name     string             `json:"name"`
			Accepted map[ProofKey]Level `json:"accepted"`
			Docker   bool               `json:"docker"`
			// What the Workspace has: NeedsACL reads it from the facts and the Workspace object.
			RepoSlot      bool   `json:"repoSlot"`
			UserContainer bool   `json:"userContainer"`
			Needs         []Need `json:"needs"`
		} `json:"needs"`
	}
	readCases(t, "proofs.cases.json", &file)
	if file.Annotation != ProofsAnnotation || len(file.Keys) == 0 || len(file.Nodes) == 0 || len(file.Needs) == 0 {
		t.Fatalf("the file: annotation %q, %d keys, %d nodes, %d needs", file.Annotation, len(file.Keys), len(file.Nodes), len(file.Needs))
	}
	for _, k := range file.Keys {
		if got := ProofLabel(k.Requirement, k.RuntimeClass); got != k.Key {
			t.Errorf("the label key %q, want %q", got, k.Key)
		}
		if errs := validation.IsQualifiedName(k.Key); len(errs) > 0 {
			t.Errorf("%q is no label key: %v", k.Key, errs)
		}
	}
	for _, tc := range file.Nodes {
		t.Run(tc.Name, func(t *testing.T) {
			if got := Proofs(tc.node()); !reflect.DeepEqual(got, tc.Proofs) {
				t.Fatalf("got %v, want %v", got, tc.Proofs)
			}
		})
	}
	for _, tc := range file.Needs {
		t.Run(tc.Name, func(t *testing.T) {
			rec := &ClusterRecord{Accepted: map[ProofKey]Accepted{}}
			for r, l := range tc.Accepted {
				rec.Accepted[r] = Accepted{Level: l}
			}
			f := &WorkspaceFacts{}
			if tc.UserContainer {
				f.User = &UserContainer{}
			}
			perRun := []jr2v1alpha1.RepoSlot{}
			if tc.RepoSlot {
				perRun = append(perRun, jr2v1alpha1.RepoSlot{})
			}
			if got := rec.Needs(tc.Docker, NeedsACL(f, perRun)); !reflect.DeepEqual(got, tc.Needs) {
				t.Fatalf("got %v, want %v", got, tc.Needs)
			}
		})
	}
}

// provenNode is a node with the Proofs of levels for class.
func provenNode(name, class string, levels map[ProofKey]Level) corev1.Node {
	entries := map[ProofKey]proofJSON{}
	n := corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: name, UID: types.UID("uid-" + name), Labels: map[string]string{}}}
	for r, l := range levels {
		entries[r] = proofJSON{Level: l, At: "2026-12-26T10:15:30Z"}
		n.Labels[ProofLabel(r, class)] = string(l)
	}
	n.Status.NodeInfo.KernelVersion = "6.12.0"
	b, _ := json.Marshal(proofsJSON{Version: 1, UID: string(n.UID), Kernel: "6.12.0", Proofs: map[string]map[ProofKey]proofJSON{class: entries}})
	n.Annotations = map[string]string{ProofsAnnotation: string(b)}
	return n
}

func levelsBut(over map[ProofKey]Level) map[ProofKey]Level {
	m := map[ProofKey]Level{RequirementFence: LevelFull, RequirementKernel: LevelOwn, RequirementNodeReach: LevelIsolated,
		RequirementLimits: LevelFull, RequirementPrivilege: LevelFull, FunctionWork: ValueFull, FunctionDocker: ValueFull}
	for r, l := range over {
		if l == "" {
			delete(m, r)
		} else {
			m[r] = l
		}
	}
	return m
}

// lister lists the nodes as the API server does.
func lister(nodes ...corev1.Node) NodeLister {
	return func(sel labels.Selector) ([]corev1.Node, error) {
		return slices.DeleteFunc(slices.Clone(nodes), func(n corev1.Node) bool { return !sel.Matches(labels.Set(n.Labels)) }), nil
	}
}

// nodeTerms is the required node affinity as text.
func nodeTerms(a *corev1.NodeAffinity) string {
	var out []string
	for _, term := range a.RequiredDuringSchedulingIgnoredDuringExecution.NodeSelectorTerms {
		for _, r := range slices.Concat(term.MatchExpressions, term.MatchFields) {
			out = append(out, fmt.Sprintf("%s %s %v", r.Key, r.Operator, r.Values))
		}
		out = append(out, ";")
	}
	return strings.Join(out, "\n")
}

// accept is a record with these lower Levels, "" for none, and these RuntimeClasses.
func accept(kernel, reach Level, classes ...string) *ClusterRecord {
	r := &ClusterRecord{RuntimeClasses: classes, Accepted: map[ProofKey]Accepted{}}
	if kernel != "" {
		r.Accepted[RequirementKernel] = Accepted{Level: kernel}
	}
	if reach != "" {
		r.Accepted[RequirementNodeReach] = Accepted{Level: reach}
	}
	return r
}

func leftOut(class string, nodes ...string) *WorkspaceFacts {
	return &WorkspaceFacts{Placement: Placement{LeftOut: map[string][]string{class: nodes}}}
}

// edited is a copy of n with a change.
func edited(n corev1.Node, edit func(*corev1.Node)) corev1.Node {
	n = *n.DeepCopy()
	edit(&n)
	return n
}

func TestSelectNodes(t *testing.T) {
	full, docker := &WorkspaceFacts{}, &WorkspaceFacts{Docker: &DockerAccess{}}
	a, b := provenNode("a", "kata-jr2", levelsBut(nil)), provenNode("b", "kata-jr2", levelsBut(nil))
	oldKernel := edited(b, func(n *corev1.Node) { n.Status.NodeInfo.KernelVersion = "6.13.0" })
	otherUID := edited(b, func(n *corev1.Node) { n.UID = "uid-again" })
	noAnnotation := edited(b, func(n *corev1.Node) { n.Annotations = nil })
	gv := provenNode("g", "acme-vm", levelsBut(nil))
	none := provenNode("n", NoRuntimeClass, levelsBut(map[ProofKey]Level{RequirementPrivilege: ""}))
	for _, tc := range []struct {
		name   string
		rec    *ClusterRecord
		f      *WorkspaceFacts
		class  string
		nodes  []corev1.Node
		want   string // the RuntimeClass
		proven int
		stale  []string
		why    string
	}{
		{"a proven node", accept("", "", "kata-jr2"), full, "", []corev1.Node{a, b}, "kata-jr2", 2, nil, ""},
		{"a stale kernel is left out by name", accept("", "", "kata-jr2"), full, "", []corev1.Node{a, oldKernel}, "kata-jr2", 1, []string{"b"}, ""},
		{"a stale uid is left out by name", accept("", "", "kata-jr2"), full, "", []corev1.Node{a, otherUID}, "kata-jr2", 1, []string{"b"}, ""},
		{"a label with no annotation does not count", accept("", "", "kata-jr2"), full, "", []corev1.Node{noAnnotation}, "kata-jr2", 0, []string{"b"}, ""},
		{"no node: the pod waits for one", accept("", "", "kata-jr2"), full, "", nil, "kata-jr2", 0, nil, ""},
		{"no record: the default runtime, and each full Level", &ClusterRecord{}, full, "", []corev1.Node{a, none}, NoRuntimeClass, 1, nil, ""},
		{"no record, and only Kata is proven", &ClusterRecord{}, full, "", []corev1.Node{a}, NoRuntimeClass, 0, nil, ""},
		{"no-listeners is not isolated", accept("", "", "kata-jr2"), full, "",
			[]corev1.Node{provenNode("a", "kata-jr2", levelsBut(map[ProofKey]Level{RequirementNodeReach: LevelNoListeners}))}, "kata-jr2", 0, nil, ""},
		{"no-listeners, accepted", accept("", LevelNoListeners, "kata-jr2"), full, "",
			[]corev1.Node{provenNode("a", "kata-jr2", levelsBut(map[ProofKey]Level{RequirementNodeReach: LevelNoListeners})), b}, "kata-jr2", 2, nil, ""},
		{"the preferred RuntimeClass", accept("", "", "acme-vm", "kata-jr2"), full, "", []corev1.Node{a, gv}, "acme-vm", 1, nil, ""},
		{"the next one, when the preferred has no node", accept("", "", "acme-vm", "kata-jr2"), full, "", []corev1.Node{a}, "kata-jr2", 1, nil, ""},
		{"the next one, when the preferred has no node in the placement", accept("", "", "acme-vm", "kata-jr2"),
			&WorkspaceFacts{Placement: Placement{NodeSelector: map[string]string{"pool": "x"}}}, "",
			[]corev1.Node{gv, edited(a, func(n *corev1.Node) { n.Labels["pool"] = "x" })}, "kata-jr2", 1, nil, ""},
		{"a taint that the placement does not tolerate", accept("", "", "acme-vm", "kata-jr2"), full, "",
			[]corev1.Node{a, edited(gv, func(n *corev1.Node) { n.Spec.Taints = []corev1.Taint{{Key: "x", Effect: corev1.TaintEffectNoSchedule}} })}, "kata-jr2", 1, nil, ""},
		{"a cordoned node", accept("", "", "acme-vm", "kata-jr2"), full, "",
			[]corev1.Node{a, edited(gv, func(n *corev1.Node) { n.Spec.Unschedulable = true })}, "kata-jr2", 1, nil, ""},
		{"a class that is fixed", accept("", "", "acme-vm", "kata-jr2"), full, "kata-jr2", []corev1.Node{a, gv}, "kata-jr2", 1, nil, ""},
		{"a fixed class that the record does not name", accept("", "", "acme-vm"), full, "kata-jr2", []corev1.Node{a}, "", 0, nil, "does not name it"},
		{"Docker access", accept("", "", "no_runtime_class", "kata-jr2"), docker, "", []corev1.Node{a, none}, "kata-jr2", 1, nil, ""},
		{"Docker access needs the privilege's Proof", accept("", "", "kata-jr2"), docker, "",
			[]corev1.Node{a, provenNode("b", "kata-jr2", levelsBut(map[ProofKey]Level{RequirementPrivilege: ""}))}, "kata-jr2", 1, nil, ""},
		{"Docker access with no record", &ClusterRecord{}, docker, "", []corev1.Node{none}, "", 0, nil, "names no RuntimeClass"},
		{"Docker access with no name", accept("", "", NoRuntimeClass), docker, "", []corev1.Node{none}, "", 0, nil, "names no RuntimeClass"},
		{"Docker access below own", accept(LevelNode, LevelOpen, "kata-jr2"), docker, "",
			[]corev1.Node{provenNode("a", "kata-jr2", levelsBut(map[ProofKey]Level{RequirementKernel: ""}))}, "", 0, nil, "accepted the Level `node`"},
		{"Docker access below own, by a stale Proof", accept(LevelNode, LevelOpen, "kata-jr2"), docker, "", []corev1.Node{oldKernel}, "", 0, nil, "accepted the Level `node`"},
		{"Docker access where one node proves its own kernel", accept(LevelNode, LevelOpen, "kata-jr2"), docker, "", []corev1.Node{a}, "kata-jr2", 1, nil, ""},
		{"the Level node", accept(LevelNode, LevelOpen), full, "",
			[]corev1.Node{provenNode("n", NoRuntimeClass, map[ProofKey]Level{RequirementFence: LevelFull, RequirementLimits: LevelFull, FunctionWork: ValueFull})}, NoRuntimeClass, 1, nil, ""},
		{"the Level node still needs the Fence", accept(LevelNode, LevelOpen), full, "",
			[]corev1.Node{provenNode("n", NoRuntimeClass, map[ProofKey]Level{RequirementLimits: LevelFull, FunctionWork: ValueFull})}, NoRuntimeClass, 0, nil, ""},
		{"a node with no Proof of /work", accept("", "", "kata-jr2"), full, "",
			[]corev1.Node{provenNode("a", "kata-jr2", levelsBut(map[ProofKey]Level{FunctionWork: ""})), b}, "kata-jr2", 1, nil, ""},
		{"a node where Docker does not work serves a Sandbox with no Docker access", accept("", "", "kata-jr2"), full, "",
			[]corev1.Node{provenNode("a", "kata-jr2", levelsBut(map[ProofKey]Level{FunctionDocker: ""}))}, "kata-jr2", 1, nil, ""},
		{"a node where Docker does not work serves none with it", accept("", "", "kata-jr2"), docker, "",
			[]corev1.Node{provenNode("a", "kata-jr2", levelsBut(map[ProofKey]Level{FunctionDocker: ""}))}, "kata-jr2", 0, nil, ""},
		{"a node that jr2 up left out", accept("", "", "kata-jr2"), leftOut("kata-jr2", "a"), "", []corev1.Node{a, b}, "kata-jr2", 1, nil, ""},
		{"the one proven node is left out: the pod waits", accept("", "", "kata-jr2"), leftOut("kata-jr2", "a"), "", []corev1.Node{a}, "kata-jr2", 0, nil, ""},
		{"the next RuntimeClass, when each node of the preferred is left out", accept("", "", "kata-jr2", "acme-vm"), leftOut("kata-jr2", "a"), "",
			[]corev1.Node{a, gv}, "acme-vm", 1, nil, ""},
		{"left out on another RuntimeClass", accept("", "", "kata-jr2"), leftOut("acme-vm", "a"), "", []corev1.Node{a}, "kata-jr2", 1, nil, ""},
		{"Docker access where the one node with its own kernel is left out waits", accept(LevelNode, LevelOpen, "kata-jr2"),
			&WorkspaceFacts{Docker: &DockerAccess{}, Placement: leftOut("kata-jr2", "a").Placement}, "", []corev1.Node{a}, "kata-jr2", 0, nil, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			on, why, err := SelectNodes(tc.rec, tc.f, nil, tc.class, lister(tc.nodes...))
			if err != nil {
				t.Fatal(err)
			}
			if tc.why != "" {
				if on != nil || !strings.Contains(why, tc.why) {
					t.Fatalf("want the refusal %q, got %q and %+v", tc.why, why, on)
				}
				return
			}
			if why != "" || on.RuntimeClass != tc.want || on.Proven != tc.proven || !slices.Equal(on.Stale, tc.stale) {
				t.Fatalf("got %+v (%s), want %s, %d proven, stale %v", on, why, tc.want, tc.proven, tc.stale)
			}
			// The scheduler's own rule on these terms gives the proven nodes and no other.
			landed := 0
			if (on.Unproven != "") != (tc.proven == 0) {
				t.Fatalf("%d proven nodes, and the words %q", tc.proven, on.Unproven)
			}
			for _, n := range tc.nodes {
				if schedulable(on.affinity(), &n) {
					landed++
				}
			}
			if landed != tc.proven {
				t.Fatalf("the affinity admits %d nodes, want %d:\n%s", landed, tc.proven, nodeTerms(on.affinity()))
			}
		})
	}
	away := errors.New("nodes is forbidden")
	for _, f := range []*WorkspaceFacts{full, docker} {
		on, why, err := SelectNodes(accept(LevelNode, LevelOpen, "kata-jr2"), f, nil, "", func(labels.Selector) ([]corev1.Node, error) { return nil, away })
		if !errors.Is(err, away) || on != nil || why != "" {
			t.Fatalf("a node list that fails: %+v, %q, %v", on, why, err)
		}
	}
}

// A Workspace with a Repo Slot needs a default ACL on /work, and each other one takes a node where the group
// alone shares it (ADR-0005, ADR-0089).
func TestTheValueOfWorkThatAWorkspaceNeeds(t *testing.T) {
	group := provenNode("g", onKata, levelsBut(map[ProofKey]Level{FunctionWork: ValueGroup}))
	full := provenNode("f", onKata, levelsBut(nil))
	perRun := []jr2v1alpha1.RepoSlot{{}}
	for _, tc := range []struct {
		name  string
		f     *WorkspaceFacts
		repos []jr2v1alpha1.RepoSlot
		acl   bool
	}{
		{"no Repo Slot", &WorkspaceFacts{}, nil, false},
		{"Docker access", &WorkspaceFacts{Docker: &DockerAccess{}}, nil, false},
		{"a bound Repo", &WorkspaceFacts{Proxy: ProxyFacts{Repos: []BoundRepo{{}}}}, nil, true},
		{"a per-run Repo", &WorkspaceFacts{}, perRun, true},
		{"a User Container", &WorkspaceFacts{User: &UserContainer{}}, nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := accept("", "", onKata)
			levels, proven := []string{"full", "group"}, 2
			if tc.acl {
				levels, proven = []string{"full"}, 1
			}
			on, why, err := SelectNodes(rec, tc.f, tc.repos, "", lister(group, full))
			if err != nil || why != "" || on.Proven != proven {
				t.Fatalf("got %+v, %q, %v, want %d nodes", on, why, err, proven)
			}
			var asked []string
			for _, term := range on.affinity().RequiredDuringSchedulingIgnoredDuringExecution.NodeSelectorTerms {
				for _, e := range term.MatchExpressions {
					if e.Key == ProofLabel(FunctionWork, onKata) {
						asked = append(asked, e.Values...)
					}
				}
			}
			if !reflect.DeepEqual(asked, levels) {
				t.Fatalf("the pod asks for work at %v, want %v", asked, levels)
			}
			// The second guard: the selection of a Workspace with no Repo Slot does not place one that needs an ACL.
			lax := &SandboxNodes{RuntimeClass: onKata, Needs: rec.Needs(tc.f.Docker != nil, false)}
			if refused := lax.check(tc.f, tc.repos) != nil; refused != tc.acl {
				t.Fatalf("a selection that takes `group` is refused: %v, want %v", refused, tc.acl)
			}
			// Where each node has the group alone, the cause says what such a node lacks.
			on, _, err = SelectNodes(rec, tc.f, tc.repos, "", lister(group))
			if err != nil {
				t.Fatal(err)
			}
			pod := &corev1.Pod{Spec: corev1.PodSpec{Affinity: &corev1.Affinity{NodeAffinity: on.affinity()}}}
			for _, got := range []string{on.Unproven, UnprovenWords(pod, []corev1.Node{group})} {
				if says := strings.Contains(got, "`work` is `group` on g: /work there takes no default ACL"); says != tc.acl {
					t.Fatalf("the words: %q, want the cause: %v", got, tc.acl)
				}
			}
		})
	}
}

// While no node serves the Workspace, the words say why for each RuntimeClass, and what helps (ADR-0089).
func TestSelectNodesWhileNoNodeServes(t *testing.T) {
	full := &WorkspaceFacts{}
	a, b, gv := provenNode("a", "kata-jr2", levelsBut(nil)), provenNode("b", "kata-jr2", levelsBut(nil)), provenNode("g", "acme-vm", levelsBut(nil))
	rec := accept("", "", "kata-jr2", "acme-vm")
	const (
		prove  = "The cluster's admin runs `jr2 cluster prove`, which tries each node and names the cause (ADR-0089)."
		repair = "Make /dev/shm on such a node larger, or state a smaller Size, then run `jr2 up`."
		shm    = "because /dev/shm there is not known to hold the memory of a Sandbox's VM (ADR-0085)"
	)
	cordoned := func(n corev1.Node) corev1.Node {
		return edited(n, func(n *corev1.Node) { n.Spec.Unschedulable = true })
	}
	bare := provenNode("bare", "kata-jr2", levelsBut(map[ProofKey]Level{RequirementKernel: ""}))
	for _, tc := range []struct {
		name  string
		f     *WorkspaceFacts
		class string
		nodes []corev1.Node
		want  string
		words string // empty: a Sandbox is made, and waits for the scheduler
	}{
		{"the words name each RuntimeClass", full, "", []corev1.Node{bare}, "kata-jr2",
			"no Sandbox is made, because no node that it can use has the Proofs that the Workspace needs: " +
				"no node has the Proof of kernel for the RuntimeClass kata-jr2; " +
				"no node has the Proof of fence, kernel, node-reach, limits, work for the RuntimeClass acme-vm. " + prove},
		{"only the placement is the cause: the class that has the node, not the first one", full, "", []corev1.Node{cordoned(gv)}, "acme-vm", ""},
		{"the node where the Sandbox can land is not proven", full, "", []corev1.Node{cordoned(gv), bare}, "kata-jr2",
			"no Sandbox is made, because no node that it can use has the Proofs that the Workspace needs: " +
				"no node where it can land has the Proof of kernel for the RuntimeClass kata-jr2; " +
				"no node where it can land has the Proof of fence, kernel, node-reach, limits, work for the RuntimeClass acme-vm. " + prove},
		{"the one proven node is left out", leftOut("kata-jr2", "a"), "", []corev1.Node{a}, "kata-jr2",
			"no Sandbox is made, because no node that it can use has the Proofs that the Workspace needs: " +
				"for the RuntimeClass kata-jr2, `jr2 up` left out a, which proves fence, kernel, node-reach, limits, work, " + shm + "; " +
				"no node has the Proof of fence, kernel, node-reach, limits, work for the RuntimeClass acme-vm. " + repair + " " + prove},
		{"each RuntimeClass has nodes, and each one is left out",
			&WorkspaceFacts{Placement: Placement{LeftOut: map[string][]string{"kata-jr2": {"b", "a"}, "acme-vm": {"g"}}}}, "", []corev1.Node{b, gv, a}, "kata-jr2",
			"no Sandbox is made, because no node that it can use has the Proofs that the Workspace needs: " +
				"for the RuntimeClass kata-jr2, `jr2 up` left out a, b, which prove fence, kernel, node-reach, limits, work, " + shm + "; " +
				"for the RuntimeClass acme-vm, `jr2 up` left out g, which proves fence, kernel, node-reach, limits, work, " + shm + ". " + repair},
		{"a fixed class", full, "kata-jr2", []corev1.Node{gv}, "kata-jr2", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			on, why, err := SelectNodes(rec, tc.f, nil, tc.class, lister(tc.nodes...))
			if err != nil || why != "" || on.RuntimeClass != tc.want {
				t.Fatalf("got %+v, %q, %v", on, why, err)
			}
			if on.Unproven != tc.words {
				t.Fatalf("got  %q\nwant %q", on.Unproven, tc.words)
			}
			if undecided := on.check(tc.f, nil) != nil; undecided != (on.Unproven != "") {
				t.Fatalf("a Sandbox is composed only with a RuntimeClass that is decided: %+v", on)
			}
		})
	}
	t.Run("a node that gets its Proofs between the two reads is used at once", func(t *testing.T) {
		reads := 0
		on, why, err := SelectNodes(accept("", "", "kata-jr2"), full, nil, "", func(sel labels.Selector) ([]corev1.Node, error) {
			if reads++; reads == 1 {
				return lister(edited(b, func(n *corev1.Node) { n.Status.NodeInfo.KernelVersion = "6.13.0" }))(sel)
			}
			return lister(b)(sel)
		})
		if err != nil || why != "" || on.Unproven != "" || on.Proven != 1 || len(on.Stale) != 0 {
			t.Fatalf("got %+v, %q, %v", on, why, err)
		}
	})
}

// schedulable is the scheduler's rule for a required node affinity of In and NotIn.
func schedulable(a *corev1.NodeAffinity, n *corev1.Node) bool {
	return slices.ContainsFunc(a.RequiredDuringSchedulingIgnoredDuringExecution.NodeSelectorTerms, func(term corev1.NodeSelectorTerm) bool {
		for _, r := range term.MatchExpressions {
			if v, ok := n.Labels[r.Key]; r.Operator != corev1.NodeSelectorOpIn || !ok || !slices.Contains(r.Values, v) {
				return false
			}
		}
		for _, r := range term.MatchFields {
			if r.Key != "metadata.name" || r.Operator != corev1.NodeSelectorOpNotIn || len(r.Values) != 1 || r.Values[0] == n.Name {
				return false
			}
		}
		return true
	})
}

// The words of a pod that waits because no node has the Proofs (ADR-0052): they name what no node
// proves, and the command. Where a node has the Proofs, there are none, and the scheduler's words tell.
func TestUnprovenWords(t *testing.T) {
	pool := func(n corev1.Node, v string) corev1.Node { n = *n.DeepCopy(); n.Labels["pool"] = v; return n }
	without := func(name string, keys ...ProofKey) corev1.Node {
		over := map[ProofKey]Level{}
		for _, k := range keys {
			over[k] = ""
		}
		return provenNode(name, onKata, levelsBut(over))
	}
	good := without("good")
	podOn := func(docker bool, stale ...string) *corev1.Pod {
		on := &SandboxNodes{RuntimeClass: onKata, Needs: (&ClusterRecord{}).Needs(docker, true), Stale: stale}
		return &corev1.Pod{Spec: corev1.PodSpec{NodeSelector: map[string]string{"pool": "x"}, Affinity: &corev1.Affinity{NodeAffinity: on.affinity()}}}
	}
	for _, tc := range []struct {
		name   string
		pod    *corev1.Pod
		nodes  []corev1.Node
		want   []string // empty: no words
		absent string
	}{
		{"a node has each Proof", podOn(false), []corev1.Node{pool(good, "x")}, nil, ""},
		{"no node at all", podOn(false), nil, []string{"no node has the Proof of fence, kernel, node-reach, limits, work for the RuntimeClass kata-jr2", "`jr2 cluster prove`"}, ""},
		{"one Requirement that no node proves", podOn(false), []corev1.Node{pool(without("a", RequirementFence), "x")},
			[]string{"the Proof of fence for", "`jr2 cluster prove`"}, "kernel"},
		{"only the node where the pod can land counts", podOn(false), []corev1.Node{pool(good, "y"), pool(without("a", RequirementKernel), "x")},
			[]string{"no node where this pod can land has the Proof of kernel for"}, "fence"},
		{"the placement is the cause", podOn(false), []corev1.Node{pool(good, "y")}, nil, ""},
		{"no node of the placement, and none proven", podOn(false), []corev1.Node{pool(without("a", FunctionWork), "y")}, []string{"no node has the Proof of work for"}, ""},
		{"two nodes that prove one part each", podOn(false), []corev1.Node{pool(without("a", RequirementFence), "x"), pool(without("b", RequirementKernel), "x")},
			[]string{"all the Proofs of fence, kernel", "together"}, ""},
		{"Docker access", podOn(true), []corev1.Node{pool(without("a", FunctionDocker), "x")}, []string{"the Proof of docker for"}, "privilege"},
		{"the same node, with no Docker access", podOn(false), []corev1.Node{pool(without("a", FunctionDocker), "x")}, nil, ""},
		{"a node that was proven again after the pod was made", podOn(false, "good"), []corev1.Node{pool(good, "x")}, []string{"stays off good", "a new Workspace", "left the node out"}, "prove"},
		{"a pod with no Proof in its affinity", &corev1.Pod{}, nil, nil, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := UnprovenWords(tc.pod, tc.nodes)
			if len(tc.want) == 0 && got != "" {
				t.Fatalf("got %q, want no words", got)
			}
			for _, w := range tc.want {
				if !strings.Contains(got, w) {
					t.Fatalf("got %q, want %q", got, w)
				}
			}
			if tc.absent != "" && strings.Contains(got, tc.absent) {
				t.Fatalf("got %q, which names %q", got, tc.absent)
			}
		})
	}
	stale := pool(good, "x")
	stale.Status.NodeInfo.KernelVersion = "6.13.0"
	if got := UnprovenWords(podOn(false), []corev1.Node{stale}); !strings.Contains(got, "fence, kernel") {
		t.Fatalf("a node whose kernel changed has no Proof: %q", got)
	}
}
