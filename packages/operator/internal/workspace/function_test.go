/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
)

const (
	fnName  = "jr2-fn-0123456789abcdef0123456789abcdef"
	fnValue = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	fnKey   = "b29vb29vb29vb29vb29vb29vb29vb29vb29vb29vb28="
)

func function(spec jr2v1alpha1.FunctionSpec) *jr2v1alpha1.Function {
	spec.OrchestratorKey, spec.Value = fnKey, fnValue
	return &jr2v1alpha1.Function{ObjectMeta: metav1.ObjectMeta{Name: fnName, Namespace: "jr2-demo", UID: "fn-uid-1"}, Spec: spec}
}

func queryFunction() *jr2v1alpha1.Function {
	return function(jr2v1alpha1.FunctionSpec{Kind: jr2v1alpha1.FunctionQuery,
		Query: &jr2v1alpha1.FunctionQueryPod{Assembly: "0123456789ab", DeadlineSeconds: 90}})
}

func readyFunction(class string) *jr2v1alpha1.Function {
	return function(jr2v1alpha1.FunctionSpec{Kind: jr2v1alpha1.FunctionScript,
		Selection: &jr2v1alpha1.FunctionSelection{Assembly: "0123456789ab", NodeClass: class}})
}

func queryNodes() *SandboxNodes {
	return &SandboxNodes{RuntimeClass: QueryPodClass, Needs: []Need{{RequirementQuery, []Level{LevelFull}}}, Proven: 1}
}

func scriptNodes() *SandboxNodes {
	return &SandboxNodes{RuntimeClass: onKata, Needs: accept("", "", onKata).ScriptNeeds(false), Proven: 1, Stale: []string{"old"}}
}

func examples(t *testing.T) *Converged {
	t.Helper()
	c, err := ParseConverged(example(t), "0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// testFunctionPod checks each field that the ADRs state of both kinds.
func testFunctionPod(t *testing.T, c *Converged, f *jr2v1alpha1.Function, pod *corev1.Pod) { //nolint:gocyclo // one assertion for each field that an ADR states
	t.Helper()
	noPrivilege(t, "the pod of a function", &pod.Spec)
	if pod.Name != FunctionPodName("fn-uid-1") || pod.Namespace != "jr2-demo" {
		t.Fatalf("name: %s/%s", pod.Namespace, pod.Name)
	}
	// ADR-0084: the policy of the namespace selects the role. No policy of a pair selects the pod.
	want := map[string]string{LabelRole: string(f.Spec.Kind), LabelFunction: fnName, LabelManagedBy: ManagedBy}
	if !maps.Equal(pod.Labels, want) {
		t.Fatalf("labels: %v", pod.Labels)
	}
	s := pod.Spec
	if len(s.Containers) != 1 || len(s.InitContainers) != 0 || len(s.EphemeralContainers) != 0 {
		t.Fatalf("one container: %+v", s)
	}
	k := s.Containers[0]
	// ADR-0089: a query pod starts the program through jr2-launch, and a script pod has a kernel of its own.
	command := functionCommand
	if f.Spec.Kind == jr2v1alpha1.FunctionQuery {
		command = append([]string{"/usr/local/bin/jr2-launch"}, functionCommand...)
	}
	if k.Image != c.Functions.Image || !slices.Equal(k.Command, command) || len(k.Args) != 0 {
		t.Fatalf("the Orchestrator's Kit image (ADR-0069): %+v", k)
	}
	// ADR-0005, ADR-0058: three variables, each from the object, and no other.
	if got := env(k); !maps.Equal(got, map[string]string{"JR2_FUNCTION_KIND": string(f.Spec.Kind), "JR2_ORCHESTRATOR_KEY": fnKey, "JR2_FUNCTION_VALUE": fnValue}) ||
		len(k.EnvFrom) != 0 || len(k.Env) != 3 {
		t.Fatalf("env: %v %v", k.Env, k.EnvFrom)
	}
	// ADR-0005: a read-only root, one private temporary folder, and one user.
	if !*k.SecurityContext.ReadOnlyRootFilesystem || *s.SecurityContext.RunAsUser != 65532 || *s.SecurityContext.RunAsGroup != 65532 ||
		k.SecurityContext.RunAsUser != nil {
		t.Fatalf("security: %+v %+v", s.SecurityContext, k.SecurityContext)
	}
	if len(s.Volumes) != 1 || s.Volumes[0].EmptyDir == nil || s.Volumes[0].EmptyDir.Medium != "" || s.Volumes[0].EmptyDir.SizeLimit.String() != "1Gi" ||
		len(k.VolumeMounts) != 1 || k.VolumeMounts[0].MountPath != "/tmp" || len(k.VolumeDevices) != 0 {
		t.Fatalf("volumes: %+v %+v", s.Volumes, k.VolumeMounts)
	}
	if *s.AutomountServiceAccountToken || *s.EnableServiceLinks || *s.ShareProcessNamespace || s.ServiceAccountName != "" || len(s.ImagePullSecrets) != 0 {
		t.Fatalf("a credential, a service link or a shared process namespace: %+v", s)
	}
	// ADR-0001: made one time, with no restart. ADR-0060: the class that preempts nobody, and the kit's own size.
	if s.RestartPolicy != corev1.RestartPolicyNever || s.PriorityClassName != "jr2-sandbox" {
		t.Fatalf("restart %s, priority %s", s.RestartPolicy, s.PriorityClassName)
	}
	memory := "1280Mi"
	if f.Spec.Kind == jr2v1alpha1.FunctionQuery {
		memory = "512Mi"
	}
	if r := k.Resources; r.Requests.Memory().String() != memory || r.Limits.Memory().String() != memory || r.Requests.Cpu().IsZero() || !r.Limits.Cpu().IsZero() {
		t.Fatalf("resources: %+v", r)
	}
	if len(k.Ports) != 1 || k.Ports[0].ContainerPort != PortFunction || k.LivenessProbe != nil || k.StartupProbe != nil || k.ReadinessProbe != nil {
		t.Fatalf("ports and probes: %+v", k)
	}
}

func TestTheQueryPod(t *testing.T) {
	c, f := examples(t), queryFunction()
	pod, err := FunctionPod(FunctionInput{Function: f, C: c, Nodes: queryNodes()})
	if err != nil {
		t.Fatal(err)
	}
	testFunctionPod(t, c, f, pod)
	// ADR-0052: where an ordinary pod lands, on the node's kernel, and only with the Proof.
	if s := pod.Spec; s.RuntimeClassName != nil || len(s.NodeSelector) != 0 || len(s.Tolerations) != 0 || *s.ActiveDeadlineSeconds != 90 {
		t.Fatalf("spec: %+v", s)
	}
	if got := nodeTerms(pod.Spec.Affinity.NodeAffinity); got != "query.proof.jr2.dev.node-restriction.kubernetes.io/query_pod In [full]\n;" {
		t.Fatalf("affinity: %s", got)
	}
	if len(pod.Annotations) != 0 {
		t.Fatalf("a query pod carries no opt-out of a disruption (ADR-0060): %v", pod.Annotations)
	}
}

func TestTheScriptPod(t *testing.T) {
	c := examples(t)
	w := c.Workspaces["ticket/coder"]
	taken := function(jr2v1alpha1.FunctionSpec{Kind: jr2v1alpha1.FunctionScript, Take: &jr2v1alpha1.FunctionTake{
		Workspace: jr2v1alpha1.FunctionWorkspace{Name: "ws-1", UID: "u"}, Unit: jr2v1alpha1.FunctionUnit{Kind: jr2v1alpha1.FunctionUnitUnpinned}}})
	for name, tc := range map[string]struct {
		f     *jr2v1alpha1.Function
		place *Placement
		serve bool
	}{
		"ready":            {readyFunction("highmem"), &c.Functions.Ready("highmem").Placement, false},
		"for its one unit": {taken, &w.Placement, true},
	} {
		t.Run(name, func(t *testing.T) {
			nodes := scriptNodes()
			pod, err := FunctionPod(FunctionInput{Function: tc.f, C: c, Placement: tc.place, Nodes: nodes})
			if err != nil {
				t.Fatal(err)
			}
			testFunctionPod(t, c, tc.f, pod)
			// ADR-0052, ADR-0085: the selection, and a kernel of its own by the RuntimeClass of the Proofs.
			if s := pod.Spec; *s.RuntimeClassName != onKata || !maps.Equal(s.NodeSelector, tc.place.NodeSelector) ||
				!reflect.DeepEqual(s.Tolerations, tc.place.Tolerations) || s.ActiveDeadlineSeconds != nil {
				t.Fatalf("spec: %+v", s)
			}
			terms := nodeTerms(pod.Spec.Affinity.NodeAffinity)
			for _, r := range []string{"fence", "kernel", "node-reach", "limits"} {
				if !strings.Contains(terms, r+".proof.jr2.dev.node-restriction.kubernetes.io/kata-jr2 In [") {
					t.Fatalf("the Proof of %s: %s", r, terms)
				}
			}
			for _, r := range []string{"privilege.", "work.", "docker."} {
				if strings.Contains(terms, r) {
					t.Fatalf("a script pod needs no Proof of %s: %s", r, terms)
				}
			}
			if !strings.Contains(terms, "metadata.name NotIn [old]") {
				t.Fatalf("a node whose Proofs do not count: %s", terms)
			}
			// ADR-0060: the opt-outs while it serves, and none while it is ready.
			want := map[string]string{AnnotationSelection: tc.place.Digest()}
			if tc.serve {
				maps.Copy(want, NoDisrupt)
			}
			if !maps.Equal(pod.Annotations, want) {
				t.Fatalf("annotations: %v", pod.Annotations)
			}
		})
	}
}

func TestThePodOfAFunctionIsNotComposed(t *testing.T) {
	c := examples(t)
	place := &c.Functions.ReadyScriptPods[0].Placement
	none := *c
	none.Functions = nil
	unproven := scriptNodes()
	unproven.Unproven = "no node"
	noFence := scriptNodes()
	noFence.Needs = noFence.Needs[1:]
	for name, in := range map[string]FunctionInput{
		"an Assembly with no function":            {Function: queryFunction(), C: &none, Nodes: queryNodes()},
		"no node selection":                       {Function: queryFunction(), C: c},
		"a query pod on the nodes of a Sandbox":   {Function: queryFunction(), C: c, Nodes: scriptNodes()},
		"a query pod with a selection":            {Function: queryFunction(), C: c, Nodes: queryNodes(), Placement: place},
		"a script pod on the nodes of a query":    {Function: readyFunction(""), C: c, Nodes: queryNodes(), Placement: place},
		"a script pod with no selection":          {Function: readyFunction(""), C: c, Nodes: scriptNodes()},
		"a script pod where no node is proven":    {Function: readyFunction(""), C: c, Nodes: unproven, Placement: place},
		"a script pod that does not need a Fence": {Function: readyFunction(""), C: c, Nodes: noFence, Placement: place},
	} {
		if pod, err := FunctionPod(in); err == nil {
			t.Errorf("%s: composed %+v", name, pod)
		}
	}
}

// The port and the env names are those that the program of the pod reads: packages/orchestrator owns them
// (src/effects/function-wire.ts), and no table holds them, so this test reads that source.
func TestTheWireOfTheOrchestrator(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "orchestrator", "src", "effects", "function-wire.ts"))
	if err != nil {
		t.Fatal(err)
	}
	find := func(re string) string {
		m := regexp.MustCompile(re).FindSubmatch(raw)
		if m == nil {
			t.Fatalf("function-wire.ts has no %s", re)
		}
		return string(m[1])
	}
	if got := find(`FUNCTION_PORT = (\d+);`); got != "8445" || PortFunction != 8445 {
		t.Errorf("the port: %s, and here %d", got, PortFunction)
	}
	block := find(`(?s)FUNCTION_ENV = \{(.*?)\n\}`)
	names := regexp.MustCompile(`"JR2_[A-Z_]+"`).FindAllString(block, -1)
	if !slices.Equal(names, []string{`"` + EnvFunctionKind + `"`, `"` + EnvOrchestratorKey + `"`, `"` + EnvFunctionValue + `"`}) {
		t.Errorf("the env: %v", names)
	}
}

// testdata/function-pods.json holds the labels of these pods and the fields that decide what they reach and what they
// hold. The Trial of a query pod makes its pod from the same file (packages/cli/test/query-trial.test.ts), so the Proof is
// of the pod that the operator makes (ADR-0089).
func TestThePodsOfAFunctionAreThoseOfTheSharedFile(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "function-pods.json"))
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Labels    struct{ Role, Trial string }
		Roles     map[jr2v1alpha1.FunctionKind]string
		Port      int32
		Launch    map[jr2v1alpha1.FunctionKind][]string
		Spec      map[string]any
		Container map[string]any
		Tmp       string
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	if file.Port != PortFunction || len(file.Spec) == 0 || len(file.Container) == 0 {
		t.Fatalf("the file: %+v", file)
	}
	// holds compares each field of the file with the one of the pod, as the API has them.
	holds := func(what string, got any, want map[string]any) {
		t.Helper()
		b, err := json.Marshal(got)
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]any
		if err := json.Unmarshal(b, &fields); err != nil {
			t.Fatal(err)
		}
		for name, value := range want {
			if !reflect.DeepEqual(fields[name], value) {
				t.Errorf("%s: %s is %v, and the file has %v", what, name, fields[name], value)
			}
		}
	}
	c := examples(t)
	for _, in := range []FunctionInput{
		{Function: queryFunction(), C: c, Nodes: queryNodes()},
		{Function: readyFunction("highmem"), C: c, Placement: &c.Functions.Ready("highmem").Placement, Nodes: scriptNodes()},
	} {
		kind := in.Function.Spec.Kind
		pod, err := FunctionPod(in)
		if err != nil {
			t.Fatal(err)
		}
		if pod.Labels[file.Labels.Role] != file.Roles[kind] || file.Roles[kind] == "" || pod.Labels[file.Labels.Trial] != "" {
			t.Errorf("%s: labels %v", kind, pod.Labels)
		}
		k := pod.Spec.Containers[0]
		if k.Ports[0].ContainerPort != file.Port || k.VolumeMounts[0].MountPath != file.Tmp {
			t.Errorf("%s: port %v, mount %v", kind, k.Ports, k.VolumeMounts)
		}
		launch, there := file.Launch[kind]
		if !there || !slices.Equal(k.Command, slices.Concat(launch, functionCommand)) {
			t.Errorf("%s: the command %q, and the file has %q before the program", kind, k.Command, launch)
		}
		holds(string(kind), pod.Spec, file.Spec)
		holds(string(kind), k, file.Container)
	}
}

// The command of the container is the one that the program of the pod states of itself. It starts that program from the
// packages of the Orchestrator's Kit image, as the command of the image starts the Orchestrator (ADR-0069).
func TestTheCommandIsThatOfTheProgram(t *testing.T) {
	kit := filepath.Join("..", "..", "..", "..")
	const inImage = "node_modules/@jr2/orchestrator/"
	runner, program := functionCommand[0], functionCommand[1]
	source, found := strings.CutPrefix(program, inImage)
	if len(functionCommand) != 2 || !found {
		t.Fatalf("the command: %v", functionCommand)
	}
	main, err := os.ReadFile(filepath.Join(kit, "packages", "orchestrator", filepath.FromSlash(source)))
	if err != nil {
		t.Fatal(err)
	}
	if want := "\n//   " + strings.Join(functionCommand, " ") + "\n"; !strings.Contains(string(main), want) {
		t.Errorf("%s does not state the command %q", source, want)
	}
	image, err := os.ReadFile(filepath.Join(kit, "images", "orchestrator", "Dockerfile"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"\nCOPY --from=go --chmod=0755 /out/jr2-launch " + queryLaunch[0] + "\n",
		"test -f " + program + " ", "\nCMD [\"" + runner + "\", \"" + inImage, "\nWORKDIR /instance\n"} {
		if !strings.Contains(string(image), want) {
			t.Errorf("the Dockerfile has no %q", want)
		}
	}
}

// The config load refuses a size that this operator would refuse, so `jr2 up` writes no ConfigMap that it cannot read.
func TestTheBoundOfTheReadyPodsIsThatOfTheConfig(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "orchestrator", "src", "config", "config.ts"))
	if err != nil {
		t.Fatal(err)
	}
	if want := fmt.Sprintf("const MAX_READY_SCRIPT_PODS = %d;", MaxReadyScriptPods); !strings.Contains(string(raw), want) {
		t.Errorf("config.ts has no %q", want)
	}
}

func TestTheFunctionsOfTheConvergedConfigMap(t *testing.T) {
	c := examples(t)
	if s := c.Functions.Ready(""); s == nil || *s.Size != 1 || s.Placement.NodeSelector["kubernetes.io/arch"] != "amd64" {
		t.Fatalf("the Instance's own selection: %+v", s)
	}
	if s := c.Functions.Ready("highmem"); s == nil || *s.Size != 2 || s.Placement.NodeSelector["pool"] != "highmem" {
		t.Fatalf("highmem: %+v", s)
	}
	if c.Functions.Ready("other") != nil {
		t.Fatal("a selection that the file does not hold")
	}
	// The selection of a Workspace is that of its ready pods.
	if w := c.Workspaces["ticket/coder"]; w.Placement.Digest() != c.Functions.Ready("").Placement.Digest() ||
		w.Placement.Digest() == c.Functions.Ready("highmem").Placement.Digest() {
		t.Fatal("the digests of the selections")
	}

	fns := func(m map[string]any) map[string]any { return m["functions"].(map[string]any) }
	first := func(m map[string]any) map[string]any { return fns(m)["readyScriptPods"].([]any)[0].(map[string]any) }
	for name, tc := range map[string]struct {
		edit func(m map[string]any)
		want string // empty: no refusal
	}{
		"no functions":          {func(m map[string]any) { delete(m, "functions") }, ""},
		"a Query and no Script": {func(m map[string]any) { delete(fns(m), "readyScriptPods") }, ""},
		"a Query and no Workspace": {func(m map[string]any) {
			delete(fns(m), "readyScriptPods")
			m["workspaces"] = map[string]any{}
		}, ""},
		"a size of 0":            {func(m map[string]any) { first(m)["size"] = 0 }, ""},
		"no image":               {func(m map[string]any) { delete(fns(m), "image") }, "functions.image"},
		"no size":                {func(m map[string]any) { delete(first(m), "size") }, "functions.readyScriptPods[0].size"},
		"a size below 0":         {func(m map[string]any) { first(m)["size"] = -1 }, "functions.readyScriptPods[0].size"},
		"a size above the bound": {func(m map[string]any) { first(m)["size"] = MaxReadyScriptPods + 1 }, "functions.readyScriptPods[0].size"},
		"a selection two times":  {func(m map[string]any) { first(m)["nodeClass"] = "highmem" }, "is named two times"},
		"a class with a control": {func(m map[string]any) { first(m)["nodeClass"] = "a\nb" }, "is not the name of a Node class"},
		"a selector that is no label": {func(m map[string]any) {
			first(m)["placement"] = map[string]any{"nodeSelector": map[string]any{"a b": "x"}}
		}, "placement.nodeSelector"},
		"a field that the format has not": {func(m map[string]any) { first(m)["command"] = "x" }, `unknown field "command"`},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := ParseConverged(edit(t, tc.edit), "0123456789ab")
			if (err == nil) != (tc.want == "") || err != nil && !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
}

// queryProven is n with the Proof of a query pod too, beside its Proofs for a Sandbox.
func queryProven(n corev1.Node) corev1.Node {
	return edited(n, func(n *corev1.Node) {
		var p proofsJSON
		_ = json.Unmarshal([]byte(n.Annotations[ProofsAnnotation]), &p)
		p.Proofs[QueryPodClass] = map[ProofKey]proofJSON{RequirementQuery: {Level: LevelFull, At: "2026-12-26T10:15:30Z"}}
		b, _ := json.Marshal(p)
		n.Annotations[ProofsAnnotation] = string(b)
		n.Labels[ProofLabel(RequirementQuery, QueryPodClass)] = "full"
	})
}

func TestTheProofOfAQueryPod(t *testing.T) {
	n := queryProven(provenNode("a", onKata, levelsBut(nil)))
	got := Proofs(&n)
	if got[QueryPodClass][RequirementQuery] != LevelFull || got[onKata][RequirementKernel] != LevelOwn {
		t.Fatalf("one node has both: %v", got)
	}
	for name, bad := range map[string]corev1.Node{
		"the Proof of a query pod for a RuntimeClass": provenNode("b", onKata, map[ProofKey]Level{RequirementQuery: LevelFull}),
		"another Proof for a query pod":               provenNode("b", QueryPodClass, map[ProofKey]Level{RequirementFence: LevelFull}),
	} {
		if got := Proofs(&bad); len(got) != 0 {
			t.Errorf("%s: %v", name, got)
		}
	}
	// It is no RuntimeClass, so no record names it.
	if err := checkClass(QueryPodClass); err == nil {
		t.Error("a record can name query_pod")
	}
	if l := Levels(&n, onKata); !maps.Equal(l, map[string]string{"fence": "full", "kernel": "own", "node-reach": "isolated", "limits": "full", "privilege": "full"}) {
		t.Errorf("the Levels in a status hold each Requirement, and no function of a Sandbox: %v", l)
	}
}

func TestSelectQueryNodes(t *testing.T) {
	sandbox := provenNode("s", onKata, levelsBut(nil))
	a := queryProven(provenNode("a", onKata, nil))
	stale := edited(queryProven(provenNode("b", onKata, nil)), func(n *corev1.Node) { n.Status.NodeInfo.KernelVersion = "6.13.0" })
	on, err := SelectQueryNodes(lister(sandbox, a, stale))
	if err != nil || on.Unproven != "" || on.Proven != 1 || !slices.Equal(on.Stale, []string{"b"}) {
		t.Fatalf("got %+v, %v", on, err)
	}
	for _, n := range []struct {
		node corev1.Node
		want bool
	}{{sandbox, false}, {a, true}, {stale, false}} {
		if schedulable(on.affinity(), &n.node) != n.want {
			t.Errorf("the node %s: want %v", n.node.Name, n.want)
		}
	}
	on, err = SelectQueryNodes(lister(sandbox, stale))
	if err != nil || !strings.Contains(on.Unproven, "no query pod is made") || !strings.Contains(on.Unproven, "jr2 cluster prove") {
		t.Fatalf("no proven node: %+v, %v", on, err)
	}
	on, err = SelectQueryNodes(lister(edited(a, func(n *corev1.Node) { n.Spec.Unschedulable = true })))
	if err != nil || on.Unproven != "" {
		t.Fatalf("a cordoned node: the pod waits for the scheduler: %+v, %v", on, err)
	}
}

func TestSelectScriptNodes(t *testing.T) {
	place := &Placement{NodeSelector: map[string]string{"pool": "x"}}
	in := func(n corev1.Node) corev1.Node { return edited(n, func(n *corev1.Node) { n.Labels["pool"] = "x" }) }
	bare := map[ProofKey]Level{RequirementPrivilege: "", FunctionWork: "", FunctionDocker: ""}
	a := in(provenNode("a", onKata, levelsBut(bare)))
	low := in(provenNode("n", NoRuntimeClass, map[ProofKey]Level{RequirementFence: LevelFull, RequirementLimits: LevelFull}))
	for _, tc := range []struct {
		name   string
		rec    *ClusterRecord
		docker bool
		nodes  []corev1.Node
		want   string
		words  string
		why    string
	}{
		{"the four Requirements are enough, also with Docker access", accept("", "", onKata), true, []corev1.Node{a}, onKata, "", ""},
		{"a node out of the selection", accept("", "", onKata), false, []corev1.Node{provenNode("a", onKata, levelsBut(nil))}, onKata, "", ""},
		{"the Level node, accepted", accept(LevelNode, LevelOpen), false, []corev1.Node{low}, NoRuntimeClass, "", ""},
		{"Docker access never on the Level node", accept(LevelNode, LevelOpen), true, []corev1.Node{low}, "", "", "names no RuntimeClass"},
		{"no proven node", accept("", "", onKata), false, []corev1.Node{low}, onKata, "no script pod is made, because no node that it can use has the Proofs that it needs", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			on, why, err := SelectScriptNodes(tc.rec, tc.docker, place, lister(tc.nodes...))
			if err != nil || !strings.Contains(why, tc.why) || (why == "") != (tc.why == "") {
				t.Fatalf("got %+v, %q, %v", on, why, err)
			}
			if tc.why == "" && (on.RuntimeClass != tc.want || !strings.Contains(on.Unproven, tc.words) || (on.Unproven == "") != (tc.words == "")) {
				t.Fatalf("got %+v", on)
			}
		})
	}
}

// Which ready pod serves which Workspace (ADR-0052): one selection, and the Levels that its Sandbox needs.
func TestServesWorkspace(t *testing.T) {
	c := examples(t)
	place := Placement{NodeSelector: map[string]string{"pool": "x"}}
	plain, docker := &WorkspaceFacts{Placement: place}, &WorkspaceFacts{Placement: place, Docker: &DockerAccess{}}
	own, low := provenNode("a", onKata, levelsBut(nil)), provenNode("a", onKata, levelsBut(map[ProofKey]Level{RequirementKernel: ""}))
	rec := accept(LevelNode, LevelOpen, onKata)
	ready := func(p *Placement, on *SandboxNodes) *corev1.Pod {
		pod, err := FunctionPod(FunctionInput{Function: readyFunction(""), C: c, Placement: p, Nodes: on})
		if err != nil {
			t.Fatal(err)
		}
		return pod
	}
	onLow := &SandboxNodes{RuntimeClass: onKata, Needs: rec.ScriptNeeds(false), Proven: 1}
	onDefault := &SandboxNodes{RuntimeClass: NoRuntimeClass, Needs: rec.ScriptNeeds(false), Proven: 1}
	for _, tc := range []struct {
		name string
		pod  *corev1.Pod
		node corev1.Node
		w    *WorkspaceFacts
		want string
	}{
		{"its selection and its Levels", ready(&place, onLow), own, plain, ""},
		{"an accepted lower Level", ready(&place, onLow), low, plain, ""},
		{"Docker access on a kernel of its own", ready(&place, onLow), own, docker, ""},
		{"Docker access on a lower Level", ready(&place, onLow), low, docker, "does not have"},
		{"Docker access on the default runtime", ready(&place, onDefault), provenNode("a", NoRuntimeClass, levelsBut(nil)), docker, "default runtime"},
		{"another selection", ready(&Placement{}, onLow), own, plain, "another selection"},
		{"a node with no Proof now", ready(&place, onLow), corev1.Node{}, plain, "does not have"},
	} {
		if got := ServesWorkspace(rec, tc.pod, &tc.node, tc.w); !strings.Contains(got, tc.want) || (got == "") != (tc.want == "") {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}
