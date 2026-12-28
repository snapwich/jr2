/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"encoding/base64"
	"maps"
	"strconv"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
)

// The tests of the RuntimeClass and the Proofs of a composed pod, and of Docker access (ADR-0089,
// ADR-0085, ADR-0005, ADR-0060).

// The two clusters of these tests: one whose record names jr2's Kata, and one whose admin accepted
// the Level `node` with no RuntimeClass. Each accepted `open`.
const (
	onKata = "kata-jr2"
	onNode = NoRuntimeClass
)

// nodesOf is the node selection of the Workspace f there, with one proven node.
func nodesOf(f *WorkspaceFacts, class string) *SandboxNodes {
	rec := &ClusterRecord{RuntimeClasses: []string{class}, Accepted: map[ProofKey]Accepted{RequirementNodeReach: {Level: LevelOpen}}}
	if class == onNode {
		rec.Accepted[RequirementKernel] = Accepted{Level: LevelNode}
	}
	return &SandboxNodes{RuntimeClass: class, Needs: rec.Needs(f.Docker != nil, NeedsACL(f, nil)), Proven: 1}
}

func testKeys() SandboxKeys {
	return SandboxKeys{Address: "10.96.0.12", Harness: base64.StdEncoding.EncodeToString(make([]byte, 32)),
		Effector: base64.StdEncoding.EncodeToString([]byte(strings.Repeat("e", 32))), CA: "PEM"}
}

// inputIn is the example's Input for the Workspace id, on the given RuntimeClass.
func inputIn(t *testing.T, id, class string) Input {
	t.Helper()
	in := input(t)
	f := in.C.Workspaces[id]
	in.F = &f
	in.WS.Spec.Workspace = id
	in.Nodes = nodesOf(in.F, class)
	return in
}

func allContainers(s *corev1.PodSpec) []corev1.Container {
	return append(append([]corev1.Container{}, s.InitContainers...), s.Containers...)
}

// noPrivilege fails for each field of a pod spec that gives a container more than the Pod
// Security level `restricted` gives: a privileged container, an added capability, privilege
// escalation, root, a seccomp profile other than RuntimeDefault, a host namespace, a host path, a
// host port, a sysctl, a procMount, the host's user namespace setting, or a `subPath` mount
// (ADR-0005, ADR-0085).
func noPrivilege(t *testing.T, what string, s *corev1.PodSpec) { //nolint:gocyclo // one assertion for each field of the level
	t.Helper()
	if s.HostNetwork || s.HostPID || s.HostIPC || s.HostUsers != nil {
		t.Fatalf("%s: a host namespace or the host's user namespace setting: %+v", what, s)
	}
	psc := s.SecurityContext
	if psc == nil || psc.RunAsNonRoot == nil || !*psc.RunAsNonRoot || psc.SeccompProfile == nil ||
		psc.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault || psc.RunAsUser != nil && *psc.RunAsUser == 0 {
		t.Fatalf("%s: the pod's security context: %+v", what, psc)
	}
	for _, v := range s.Volumes {
		if v.HostPath != nil {
			t.Fatalf("%s: the volume %s is a folder of the node", what, v.Name)
		}
	}
	for _, c := range allContainers(s) {
		sc := c.SecurityContext
		if sc == nil || sc.Privileged != nil && *sc.Privileged || sc.AllowPrivilegeEscalation == nil || *sc.AllowPrivilegeEscalation ||
			sc.RunAsNonRoot != nil && !*sc.RunAsNonRoot || sc.RunAsUser != nil && *sc.RunAsUser == 0 || sc.ProcMount != nil ||
			sc.Capabilities == nil || len(sc.Capabilities.Add) != 0 || len(sc.Capabilities.Drop) != 1 || sc.Capabilities.Drop[0] != "ALL" ||
			sc.SeccompProfile != nil && sc.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
			t.Fatalf("%s: the container %s is not at the level restricted: %+v", what, c.Name, sc)
		}
		for _, p := range c.Ports {
			if p.HostPort != 0 {
				t.Fatalf("%s: %s has a host port", what, c.Name)
			}
		}
		for _, m := range c.VolumeMounts {
			if m.SubPath != "" || m.SubPathExpr != "" {
				t.Fatalf("%s: %s mounts %s with a subPath", what, c.Name, m.Name)
			}
		}
	}
}

func TestThePodsOnEachRuntimeClass(t *testing.T) { //nolint:gocyclo // one assertion for each field that ADR-0085 states
	for _, tc := range []struct{ class, runtimeClass string }{
		{onKata, "kata-jr2"}, {onNode, ""},
	} {
		t.Run(tc.class, func(t *testing.T) {
			in := inputIn(t, "ticket/coder", tc.class)
			tm, err := SandboxTemplate(in, testKeys())
			if err != nil {
				t.Fatal(err)
			}
			cf := in.F.Commands["deploy"]
			cp, err := CommandPod(in, command("cmd-deploy", "value-cmd-0123456789abcdef"), &cf, testKeys())
			if err != nil {
				t.Fatal(err)
			}
			cust, err := CustodianPod(in, nil)
			if err != nil {
				t.Fatal(err)
			}
			// The RuntimeClass on each pod that runs Workspace code, and on no other.
			for what, s := range map[string]*corev1.PodSpec{"the Sandbox pod": &tm.Spec, "a Command pod": &cp.Spec} {
				if tc.runtimeClass == "" && s.RuntimeClassName != nil || tc.runtimeClass != "" && (s.RuntimeClassName == nil || *s.RuntimeClassName != tc.runtimeClass) {
					t.Fatalf("%s: RuntimeClass %v, want %q", what, s.RuntimeClassName, tc.runtimeClass)
				}
				if got := nodeTerms(s.Affinity.NodeAffinity); !strings.Contains(got, "fence.proof.jr2.dev.node-restriction.kubernetes.io/"+tc.class+" In [full]") {
					t.Fatalf("%s: the nodes %s", what, got)
				}
				// No pod that runs Workspace code has a sysctl: only the Custodian has one.
				if len(s.SecurityContext.Sysctls) != 0 {
					t.Fatalf("%s: sysctls %v", what, s.SecurityContext.Sysctls)
				}
				// On each RuntimeClass, with no Docker access: no privilege of any kind.
				noPrivilege(t, what, s)
				// A Sandbox mounts no folder of its node, and its emptyDirs are as few as can be:
				// /work, and the fallback HOME (ADR-0085). Each other volume is in memory or of the
				// API server.
				disk := []string{}
				for _, v := range s.Volumes {
					if v.EmptyDir != nil && v.EmptyDir.Medium != corev1.StorageMediumMemory {
						disk = append(disk, v.Name)
					}
				}
				if strings.Join(disk, ",") != "work,home" {
					t.Fatalf("%s: the volumes on disk are %v", what, disk)
				}
			}
			if cust.Spec.RuntimeClassName != nil || cust.Spec.Affinity != nil && cust.Spec.Affinity.NodeAffinity != nil {
				t.Fatal("a Custodian runs on the node's own runtime, never on the Sandboxes' RuntimeClass")
			}
			noPrivilegeButSysctl := cust.Spec.DeepCopy()
			noPrivilegeButSysctl.SecurityContext.Sysctls = nil
			noPrivilege(t, "the Custodian pod", noPrivilegeButSysctl)
			if len(tm.Spec.Containers) != 2 || tm.Spec.Containers[1].Name != "user" {
				t.Fatalf("the example's coder has a User Container and no Docker daemon: %d containers", len(tm.Spec.Containers))
			}
		})
	}
}

// The second guard: a pod that runs Workspace code is never composed with no node selection, and
// never with Docker access where the selection does not need a kernel of its own (ADR-0085, ADR-0089).
func TestNoPodWithNoNodeSelection(t *testing.T) {
	both := func(in Input, slot string) (error, error) {
		_, sandbox := SandboxTemplate(in, testKeys())
		cf := in.F.Commands[slot]
		_, cmd := CommandPod(in, command("cmd-x", "value-cmd-0123456789abcdef"), &cf, testKeys())
		return sandbox, cmd
	}
	for name, on := range map[string]*SandboxNodes{
		"no selection": nil, "an empty one": {}, "no RuntimeClass said": {Needs: (&ClusterRecord{}).Needs(false, true)},
		"no Proof needed": {RuntimeClass: onKata},
	} {
		in := inputIn(t, "ticket/coder", onKata)
		in.Nodes = on
		if s, c := both(in, "deploy"); s == nil || c == nil {
			t.Fatalf("%s: composed: %v, %v", name, s, c)
		}
	}
	in := inputIn(t, "review", onKata)
	docker := in.F.Docker
	for name, on := range map[string]*SandboxNodes{
		"no RuntimeClass with a name":   {RuntimeClass: NoRuntimeClass, Needs: (&ClusterRecord{}).Needs(true, true)},
		"nodes that prove no kernel":    nodesOf(&WorkspaceFacts{}, onNode),
		"nodes that prove no privilege": {RuntimeClass: onKata, Needs: (&ClusterRecord{}).Needs(false, true)},
	} {
		in.F.Docker, in.Nodes = docker, on
		if s, c := both(in, "lint"); s == nil || c == nil || !strings.Contains(s.Error(), "Docker access") {
			t.Fatalf("%s: composed with Docker access: %v, %v", name, s, c)
		}
		// The same Workspace with no Docker access is composed there.
		in.F.Docker = nil
		if s, c := both(in, "lint"); s != nil || c != nil {
			t.Fatalf("%s: %v, %v", name, s, c)
		}
	}
}

func dockerd(t *testing.T, s *corev1.PodSpec) corev1.Container {
	t.Helper()
	for _, c := range s.Containers {
		if c.Name == DockerdContainer {
			return c
		}
	}
	t.Fatal("no dockerd container")
	return corev1.Container{}
}

func mountsOf(c corev1.Container) map[string]corev1.VolumeMount {
	m := map[string]corev1.VolumeMount{}
	for _, v := range c.VolumeMounts {
		m[v.Name] = v
	}
	return m
}

func TestTheDockerDaemon(t *testing.T) { //nolint:gocyclo // one assertion for each field that ADR-0085 and ADR-0005 state
	in := inputIn(t, "review", onKata)
	tm, err := SandboxTemplate(in, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	s := tm.Spec
	if len(s.Containers) != 2 || s.Containers[0].Name != "sandbox" || s.Containers[1].Name != "dockerd" || *s.RuntimeClassName != "kata-jr2" {
		t.Fatalf("containers: %+v", s.Containers)
	}
	d := dockerd(t, &s)
	// The Kit image, its own start, no env: it holds no credential.
	if d.Image != in.C.Kit.Dockerd.Image || d.Command != nil || d.Args != nil || len(d.Env) != 0 || len(d.EnvFrom) != 0 || len(d.Ports) != 0 {
		t.Fatalf("dockerd: %+v", d)
	}
	// Privileged in the guest, root there, and no seccomp profile, stated as what it is.
	sc := d.SecurityContext
	if sc == nil || !*sc.Privileged || *sc.RunAsUser != 0 || *sc.RunAsNonRoot || sc.SeccompProfile.Type != corev1.SeccompProfileTypeUnconfined ||
		sc.Capabilities != nil || sc.AllowPrivilegeEscalation != nil {
		t.Fatalf("dockerd's security context: %+v", sc)
	}
	// It mounts /work at /work, the folder of Docker's socket, and its own emptyDir for Docker's
	// data, and the system store with the Sandbox's CA (ADR-0059); no /opt/jr2, no Secret.
	dm := mountsOf(d)
	if len(dm) != 4 || dm[volWork].MountPath != WorkDir || dm[volDockerSock].MountPath != "/var/run" || dm[volDockerData].MountPath != "/var/lib/docker" ||
		dm[volKitCerts].MountPath != SystemCerts || !dm[volKitCerts].ReadOnly {
		t.Fatalf("dockerd's mounts: %+v", d.VolumeMounts)
	}
	vols := map[string]corev1.Volume{}
	for _, v := range s.Volumes {
		vols[v.Name] = v
	}
	if v := vols[volDockerData]; v.EmptyDir == nil || v.EmptyDir.Medium != "" || v.EmptyDir.SizeLimit != nil {
		t.Fatalf("Docker's data is on disk, a block device of the guest, with no bound that evicts: %+v", v)
	}
	if v := vols[volDockerSock]; v.EmptyDir == nil || v.EmptyDir.Medium != corev1.StorageMediumMemory {
		t.Fatalf("the socket's folder is in memory: %+v", v)
	}
	// The pod is Ready only when the daemon answers: an exec probe that asks it.
	if d.StartupProbe == nil || d.ReadinessProbe == nil || strings.Join(d.ReadinessProbe.Exec.Command, " ") != strings.Join(in.C.Kit.Dockerd.Probe, " ") {
		t.Fatalf("dockerd's probe: %+v", d.ReadinessProbe)
	}
	if d.TerminationMessagePolicy != corev1.TerminationMessageFallbackToLogsOnError {
		t.Fatal("its last end says why, with its last log lines")
	}
	// The sandbox container mounts the socket's folder too, and has no DOCKER_HOST. The preflight
	// proves `docker` on the image's PATH (ADR-0037).
	sb := s.Containers[0]
	if m := mountsOf(sb)[volDockerSock]; m.MountPath != DockerSocketDir || m.ReadOnly {
		t.Fatalf("the sandbox container finds Docker's socket at /var/run/docker.sock: %+v", m)
	}
	e := env(sb)
	if _, ok := e["DOCKER_HOST"]; ok {
		t.Fatalf("sandbox env: %v", e)
	}
	if pf := s.InitContainers[1]; pf.Name != PreflightContainer || !strings.Contains(pf.Command[2], "command -v docker") {
		t.Fatalf("the preflight of a Sandbox with Docker access does not prove docker: %+v", pf)
	}
	// No share: dockerd has no limit of its own, and pod-level resources hold the whole Size.
	if len(d.Resources.Limits) != 0 || len(d.Resources.Requests) != 0 || s.Resources == nil ||
		s.Resources.Limits.Memory().String() != "2Gi" || s.Resources.Limits.Cpu().String() != "1" ||
		!s.Resources.Requests.Memory().Equal(*s.Resources.Limits.Memory()) || sb.Resources.Limits.Memory().String() != "2Gi" {
		t.Fatalf("resources: pod %+v dockerd %+v sandbox %+v", s.Resources, d.Resources, sb.Resources)
	}
	// Only dockerd is privileged; each other container is restricted, and the pod is as each
	// other pod that runs Workspace code.
	rest := s.DeepCopy()
	rest.Containers = rest.Containers[:1]
	rest.Volumes = nil
	noPrivilege(t, "the Sandbox pod but dockerd", rest)
	for _, c := range s.Containers {
		for _, m := range c.VolumeMounts {
			if m.SubPath != "" {
				t.Fatalf("%s mounts with a subPath", c.Name)
			}
		}
	}
	// The volumes on disk: /work and Docker's data (ADR-0085).
	disk := []string{}
	for _, v := range s.Volumes {
		if v.EmptyDir != nil && v.EmptyDir.Medium != corev1.StorageMediumMemory {
			disk = append(disk, v.Name)
		}
		if v.HostPath != nil {
			t.Fatal("a Sandbox mounts no folder of its node")
		}
	}
	if strings.Join(disk, ",") != "work,docker-data" {
		t.Fatalf("the volumes on disk: %v", disk)
	}

	// A Command pod of the same Workspace has no Docker access: no ADR gives one.
	lint := in.F.Commands["lint"]
	cp, err := CommandPod(in, command("cmd-lint", "value-cmd-fedcba9876543210"), &lint, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	if env(cp.Spec.Containers[0])[EnvGuestEffectorValue] != "value-cmd-fedcba9876543210" {
		t.Fatal("the guest agent of a Command pod has the Command's value")
	}
	if len(cp.Spec.Containers) != 1 || len(cp.Spec.InitContainers) != 1 {
		t.Fatalf("a Command pod with Docker access: %+v", cp.Spec.Containers)
	}
	noPrivilege(t, "a Command pod of a Workspace with Docker access", &cp.Spec)
	for _, v := range cp.Spec.Volumes {
		if v.Name == volDockerSock || v.Name == volDockerData {
			t.Fatalf("a Command pod has Docker's volume %s", v.Name)
		}
	}
}

func TestTheDockerDaemonsShare(t *testing.T) {
	in := inputIn(t, "review", onKata)
	q := func(s string) *resource.Quantity { v := resource.MustParse(s); return &v }
	// A whole share: the daemon's limit, the sandbox container gets the rest, no pod-level
	// resources.
	in.F.Docker = &DockerAccess{Split: &Split{CPU: q("250m"), Memory: q("512Mi")}}
	tm, err := SandboxTemplate(in, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	d, sb := dockerd(t, &tm.Spec), tm.Spec.Containers[0]
	if d.Resources.Limits.Memory().String() != "512Mi" || !d.Resources.Requests.Memory().Equal(*d.Resources.Limits.Memory()) ||
		d.Resources.Limits.Cpu().String() != "250m" || sb.Resources.Limits.Memory().String() != "1536Mi" || sb.Resources.Limits.Cpu().String() != "750m" ||
		tm.Spec.Resources != nil {
		t.Fatalf("dockerd %+v sandbox %+v pod %+v", d.Resources, sb.Resources, tm.Spec.Resources)
	}
	cust, err := CustodianPod(in, nil)
	if err != nil {
		t.Fatal(err)
	}
	if he := env(cust.Spec.Containers[0]); he[EnvSandboxMemory] != strconv.FormatInt(1536<<20, 10) || he[EnvSandboxCPUs] != "1" {
		t.Fatalf("the Harness is told the sandbox container's share: %v", he)
	}
	// A share of memory alone: the cpu is shared, so pod-level resources hold the Size.
	in.F.Docker = &DockerAccess{Split: &Split{Memory: q("512Mi")}}
	tm, _ = SandboxTemplate(in, testKeys())
	if tm.Spec.Resources == nil || len(dockerd(t, &tm.Spec).Resources.Limits) != 1 {
		t.Fatalf("pod %+v", tm.Spec.Resources)
	}
	// The User Container and the daemon together: each split is taken, the User Container mounts
	// no socket, and stays restricted.
	in.F.User = &UserContainer{Image: "registry.local/u@sha256:" + strings.Repeat("5", 64), Split: &Split{Memory: q("512Mi")}}
	tm, err = SandboxTemplate(in, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	if len(tm.Spec.Containers) != 3 || tm.Spec.Containers[1].Name != "user" || tm.Spec.Containers[0].Resources.Limits.Memory().String() != "1Gi" {
		t.Fatalf("containers: %+v", tm.Spec.Containers)
	}
	u := tm.Spec.Containers[1]
	if um := mountsOf(u); len(um) != 3 || um[volWork].MountPath != WorkDir || !um[volOptJr2].ReadOnly ||
		um[volKitCerts].MountPath != SystemCerts || !um[volKitCerts].ReadOnly {
		t.Fatalf("the User Container mounts /work, /opt/jr2 and the system store alone: %+v", u.VolumeMounts)
	}
	if len(u.Env) != 0 || u.Command != nil || u.Args != nil || u.ReadinessProbe != nil || u.StartupProbe != nil || u.LivenessProbe != nil {
		t.Fatal("jr2 puts nothing into the User Container")
	}
	// Splits that leave the sandbox container below its floor are refused, together.
	in.F.Docker = &DockerAccess{Split: &Split{Memory: q("1300Mi")}}
	if _, err := SandboxTemplate(in, testKeys()); err == nil || !strings.Contains(err.Error(), "below its floor") {
		t.Fatalf("the two splits together: %v", err)
	}
}

func TestTheDockerRefusalsOfTheConverged(t *testing.T) {
	cases := map[string]struct {
		edit func(m map[string]any)
		want string
	}{
		"docker with no kit image": {func(m map[string]any) {
			delete(m["kit"].(map[string]any), "dockerd")
		}, "kit.dockerd is absent"},
		"a dockerd image with a space": {func(m map[string]any) {
			m["kit"].(map[string]any)["dockerd"].(map[string]any)["image"] = "a b"
		}, "kit.dockerd.image"},
		"a relative dockerd probe": {func(m map[string]any) {
			m["kit"].(map[string]any)["dockerd"].(map[string]any)["probe"] = []any{"docker", "version"}
		}, "kit.dockerd.probe"},
		"a docker share of 0": {func(m map[string]any) {
			review(m)["docker"] = map[string]any{"split": map[string]any{"memory": "0"}}
		}, "docker.split.memory 0 is not above 0"},
		"a docker share that leaves no room": {func(m map[string]any) {
			review(m)["docker"] = map[string]any{"split": map[string]any{"memory": "1900Mi"}}
		}, "below its floor"},
		"a docker share of all the cpu": {func(m map[string]any) {
			review(m)["docker"] = map[string]any{"split": map[string]any{"cpu": "1"}}
		}, "no cpu"},
		"the splits together": {func(m map[string]any) {
			coder(m)["docker"] = map[string]any{"split": map[string]any{"memory": "2400Mi"}}
		}, "below its floor"},
		// A field that would carry a privilege is no field of the content: refused, not ignored.
		"docker.privileged": {func(m map[string]any) { review(m)["docker"] = map[string]any{"privileged": true} }, `unknown field "privileged"`},
		"docker.split.privileged": {func(m map[string]any) {
			review(m)["docker"] = map[string]any{"split": map[string]any{"privileged": true}}
		}, `unknown field "privileged"`},
		"user.securityContext": {func(m map[string]any) {
			coder(m)["user"].(map[string]any)["securityContext"] = map[string]any{"privileged": true}
		}, `unknown field "securityContext"`},
		"a workspace hostNetwork":   {func(m map[string]any) { coder(m)["hostNetwork"] = true }, `unknown field "hostNetwork"`},
		"a docker value not object": {func(m map[string]any) { review(m)["docker"] = true }, "cannot unmarshal"},
		"an image with a quote": {func(m map[string]any) {
			coder(m)["image"] = `x","securityContext":{"privileged":true},"y":"`
		}, "is not an image ref"},
		"a dockerd image for privilege": {func(m map[string]any) {
			m["kit"].(map[string]any)["dockerd"].(map[string]any)["image"] = "x --privileged"
		}, "is not an image ref"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := ParseConverged(edit(t, tc.edit), "0123456789ab")
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
	// No Workspace with Docker access: kit.dockerd may be absent.
	if _, err := ParseConverged(edit(t, func(m map[string]any) {
		delete(m["kit"].(map[string]any), "dockerd")
		delete(review(m), "docker")
	}), "0123456789ab"); err != nil {
		t.Fatal(err)
	}
}

func review(m map[string]any) map[string]any {
	return m["workspaces"].(map[string]any)["review"].(map[string]any)
}

// A ConfigMap that tries to set a privileged field through a field that carries no such thing
// gains nothing: an env name or value, a toleration, a node selector, a Kit image of a Workspace
// with no Docker access.
func TestTheConvergedGainsNoPrivilege(t *testing.T) {
	data := edit(t, func(m map[string]any) {
		coder(m)["env"] = []any{
			map[string]any{"name": "privileged", "value": "true"},
			map[string]any{"name": "securityContext", "value": `{"privileged":true}`},
			map[string]any{"name": "hostPID", "value": "true"},
		}
		coder(m)["commands"].(map[string]any)["deploy"].(map[string]any)["env"] = []any{map[string]any{"name": "privileged", "value": "true"}}
		coder(m)["placement"] = map[string]any{
			"nodeSelector": map[string]any{"privileged": "true"},
			"tolerations":  []any{map[string]any{"key": "privileged", "operator": "Exists"}, map[string]any{"operator": "Exists"}},
		}
	})
	c, err := ParseConverged(data, "0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	for _, iso := range []string{onKata, onNode} {
		in := inputIn(t, "ticket/coder", iso)
		in.C.Workspaces = c.Workspaces
		f := c.Workspaces["ticket/coder"]
		in.F = &f
		tm, err := SandboxTemplate(in, testKeys())
		if err != nil {
			t.Fatal(err)
		}
		noPrivilege(t, iso+": the Sandbox pod", &tm.Spec)
		for _, ct := range tm.Spec.Containers {
			if ct.Name == DockerdContainer {
				t.Fatalf("%s: a dockerd container for a Workspace with no Docker access", iso)
			}
		}
		cf := f.Commands["deploy"]
		cp, err := CommandPod(in, command("cmd-deploy", "value-cmd-0123456789abcdef"), &cf, testKeys())
		if err != nil {
			t.Fatal(err)
		}
		noPrivilege(t, iso+": a Command pod", &cp.Spec)
		if env(tm.Spec.Containers[0])["privileged"] != "true" {
			t.Fatal("the env is env and nothing more")
		}
	}
}

// The placement is each Workspace's own (ADR-0052): two Workspaces of one Assembly land on the nodes
// of their own Node class, the Sandbox pod and the Command pod alike, and neither has the other's.
func TestEachWorkspaceHasItsOwnPlacement(t *testing.T) {
	coderIn, reviewIn := inputIn(t, "ticket/coder", onKata), inputIn(t, "review", onKata)
	for _, tc := range []struct {
		in       Input
		selector map[string]string
		tolerate int
	}{
		{coderIn, map[string]string{"kubernetes.io/arch": "amd64"}, 1},
		{reviewIn, map[string]string{"pool": "highmem"}, 0},
	} {
		tm, err := SandboxTemplate(tc.in, testKeys())
		if err != nil {
			t.Fatal(err)
		}
		cp, err := CommandPod(tc.in, command("cmd-deploy", "value-cmd-0123456789abcdef"),
			&CommandFacts{Image: tc.in.F.Image, DeadlineSeconds: 60}, testKeys())
		if err != nil {
			t.Fatal(err)
		}
		for what, s := range map[string]*corev1.PodSpec{"the Sandbox pod": &tm.Spec, "a Command pod": &cp.Spec} {
			if !maps.Equal(s.NodeSelector, tc.selector) || len(s.Tolerations) != tc.tolerate {
				t.Fatalf("%s of %s: nodeSelector %v, tolerations %v", what, tc.in.WS.Spec.Workspace, s.NodeSelector, s.Tolerations)
			}
		}
	}
	if _, err := ParseConverged(edit(t, func(m map[string]any) {
		coder(m)["placement"] = map[string]any{"nodeSelector": map[string]any{"not a label": "x"}}
	}), "0123456789ab"); err == nil || !strings.Contains(err.Error(), "placement.nodeSelector") {
		t.Fatalf("a nodeSelector that is no label: %v", err)
	}
	for what, leftOut := range map[string]any{
		"no RuntimeClass": map[string]any{"Not A Name": []any{"a"}},
		"no node":         map[string]any{"kata-jr2": []any{"not a node"}},
	} {
		if _, err := ParseConverged(edit(t, func(m map[string]any) {
			coder(m)["placement"] = map[string]any{"leftOut": leftOut}
		}), "0123456789ab"); err == nil || !strings.Contains(err.Error(), "placement.leftOut") {
			t.Fatalf("leftOut with %s: %v", what, err)
		}
	}
}
