/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package controller

import (
	"reflect"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/utils/ptr"

	corev1alpha1 "github.com/snapwich/jr2/operator/api/v1alpha1"
)

const (
	testAgentName    = "agent"
	testHarnessImage = "h:latest"
)

func sandboxFor(spec corev1alpha1.SandboxSpec) *corev1alpha1.Sandbox {
	return &corev1alpha1.Sandbox{
		ObjectMeta: metav1.ObjectMeta{Name: "sb", Namespace: nsDefault},
		Spec:       spec,
	}
}

// TestBuildPodHardensIsolation verifies the isolation baseline (ADR-0001's north
// star): no API token, the default seccomp profile pod-wide, and every jr2-owned
// container non-root with no privilege escalation and all capabilities dropped.
//
// runAsNonRoot is asserted PER CONTAINER and never at the pod level (ADR-0005):
// a pod-level assertion binds every container in the pod, including the one seat
// jr2 does not own.
func TestBuildPodHardensIsolation(t *testing.T) {
	r := &SandboxReconciler{}
	pod := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image:    "harness:latest",
		Port:     8080,
		Sidecars: []corev1.Container{{Name: testAgentName, Image: "agent:latest"}},
	}), nil)

	if got := pod.Spec.AutomountServiceAccountToken; got == nil || *got {
		t.Fatalf("automountServiceAccountToken: want false, got %v", got)
	}
	sc := pod.Spec.SecurityContext
	if sc == nil || sc.SeccompProfile == nil || sc.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Fatalf("pod seccomp should be RuntimeDefault, got %+v", sc)
	}
	if sc.RunAsNonRoot != nil {
		t.Fatalf("pod-level runAsNonRoot must be unset — it would bind the User Container too, got %v", *sc.RunAsNonRoot)
	}
	// The credential-visibility boundary, pinned OFF rather than left to omission.
	// The Custodian holds the pod's credentials and `local()` tools give the Agent
	// code execution in the harness container (ADR-0013, ADR-0059); a shared process
	// namespace would put /proc/<custodian-pid>/root in the Agent's reach and turn
	// the container split into decoration. Nothing in the CR can ask for it, and nothing here may
	// start setting it as a convenience (exec-into-a-sidecar, a debug shim).
	if pod.Spec.ShareProcessNamespace != nil {
		t.Fatalf("shareProcessNamespace must stay off — it exposes the Custodian's credentials to the Agent, got %v", *pod.Spec.ShareProcessNamespace)
	}

	if len(pod.Spec.Containers) != 2 {
		t.Fatalf("want 2 containers (harness + agent), got %d", len(pod.Spec.Containers))
	}
	for _, c := range pod.Spec.Containers {
		sc := c.SecurityContext
		if sc == nil {
			t.Fatalf("%s: missing securityContext", c.Name)
		}
		if sc.RunAsNonRoot == nil || !*sc.RunAsNonRoot {
			t.Errorf("%s: runAsNonRoot should be true", c.Name)
		}
		if sc.AllowPrivilegeEscalation == nil || *sc.AllowPrivilegeEscalation {
			t.Errorf("%s: allowPrivilegeEscalation should be false", c.Name)
		}
		if sc.Capabilities == nil || len(sc.Capabilities.Drop) == 0 || sc.Capabilities.Drop[0] != "ALL" {
			t.Errorf("%s: should drop ALL capabilities, got %+v", c.Name, sc.Capabilities)
		}
	}
}

// TestBuildPodExemptsTheUserContainer pins ADR-0005's one carve-out: the sidecar
// named "user" is scheduled exactly as written. No hardened default, so root and
// the default capability set are available to it — a root sshd that binds :22
// and setuids sessions down is the standard managed-access shape, and it must run
// unmodified. Every OTHER sidecar in the same pod still gets the default, so this
// is a name-scoped exemption and not a hole.
func TestBuildPodExemptsTheUserContainer(t *testing.T) {
	r := &SandboxReconciler{}
	pod := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image: testHarnessImage,
		Port:  8080,
		Sidecars: []corev1.Container{
			{Name: "custodian", Image: "custodian:latest"},
			{Name: "user", Image: "sshd:latest"},
		},
	}), nil)

	byName := map[string]corev1.Container{}
	for _, c := range pod.Spec.Containers {
		byName[c.Name] = c
	}
	if sc := byName["user"].SecurityContext; sc != nil {
		t.Fatalf(`the "user" container must carry NO operator-supplied securityContext, got %+v`, sc)
	}
	if sc := byName["custodian"].SecurityContext; sc == nil || sc.RunAsNonRoot == nil || !*sc.RunAsNonRoot {
		t.Fatalf("a jr2-owned sidecar still gets the hardened default, got %+v", sc)
	}
	// The exemption is about hardening only — the seat is still a plain
	// container fragment the operator schedules verbatim.
	if byName["user"].Image != "sshd:latest" {
		t.Fatalf(`the "user" container's image should pass through, got %q`, byName["user"].Image)
	}
}

// TestBuildPodCarriesFSGroupRuntimeVolumeAndInitContainers pins the three passthroughs ADR-0037
// and ADR-0005 need from the CR: the pod's work group, the `image` volume that
// carries jr2's runtime, and the init step that proves the primary image on it.
// All are plain pod-spec fields the operator forwards without understanding — the
// operator stays agent-agnostic (ADR-0001), so it never invents an fsGroup of its
// own, never edits a volume, and never edits an init container, not even to
// harden it.
func TestBuildPodCarriesFSGroupRuntimeVolumeAndInitContainers(t *testing.T) {
	r := &SandboxReconciler{}
	runtime := corev1.Volume{
		Name:         "runtime",
		VolumeSource: corev1.VolumeSource{Image: &corev1.ImageVolumeSource{Reference: "jr2-harness:h00"}},
	}
	mount := corev1.VolumeMount{Name: "runtime", MountPath: "/opt/jr2", SubPath: "opt/jr2", ReadOnly: true}
	init := []corev1.Container{
		{Name: "preflight", Image: "user-image:c01", VolumeMounts: []corev1.VolumeMount{mount}},
	}
	pod := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image:          testHarnessImage,
		Port:           8080,
		FSGroup:        ptr.To(int64(2000)),
		InitContainers: init,
		Volumes:        []corev1.Volume{runtime},
		VolumeMounts:   []corev1.VolumeMount{mount},
	}), nil)

	if fg := pod.Spec.SecurityContext.FSGroup; fg == nil || *fg != 2000 {
		t.Fatalf("pod fsGroup should carry the spec's work group, got %v", fg)
	}
	// The runtime is the kit's image, mounted — no init step populates it, so
	// the volume must reach the pod exactly as the composer wrote it.
	if len(pod.Spec.Volumes) != 1 || !reflect.DeepEqual(pod.Spec.Volumes[0], runtime) {
		t.Fatalf("the image volume must pass through verbatim, got %+v", pod.Spec.Volumes)
	}
	if got := pod.Spec.Containers[0].VolumeMounts; len(got) != 1 || got[0] != mount {
		t.Fatalf("the primary container's subPath mount must pass through verbatim, got %+v", got)
	}
	if len(pod.Spec.InitContainers) != 1 || pod.Spec.InitContainers[0].Name != "preflight" {
		t.Fatalf("want the one preflight init container, got %+v", pod.Spec.InitContainers)
	}
	if got := pod.Spec.InitContainers[0].VolumeMounts; len(got) != 1 || got[0] != mount {
		t.Fatalf("the init container's mounts must pass through verbatim, got %+v", got)
	}
	if sc := pod.Spec.InitContainers[0].SecurityContext; sc != nil {
		t.Fatalf("init containers are scheduled verbatim; the operator adds no context, got %+v", sc)
	}

	// Absent fsGroup stays absent: volume ownership is then the images' own.
	bare := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 8080}), nil)
	if bare.Spec.SecurityContext.FSGroup != nil {
		t.Fatalf("fsGroup must not be invented by the operator, got %v", *bare.Spec.SecurityContext.FSGroup)
	}
	if bare.Spec.InitContainers != nil {
		t.Fatalf("no init containers in the spec means none in the pod, got %+v", bare.Spec.InitContainers)
	}
}

// TestBuildPodReadinessProbe checks the default probe, an exec of `effector
// healthcheck` of the Harness's /healthz on the serving port (ADR-0063,
// ADR-0084), and that an explicit spec.readinessProbe is honored verbatim.
func TestBuildPodReadinessProbe(t *testing.T) {
	r := &SandboxReconciler{}

	def := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 9000}), nil)
	probe := def.Spec.Containers[0].ReadinessProbe
	want := []string{"/opt/jr2/bin/effector", "healthcheck", "http://127.0.0.1:9000/healthz"}
	if probe == nil || probe.Exec == nil || !reflect.DeepEqual(probe.Exec.Command, want) {
		t.Fatalf("expected a default exec probe of /healthz on port 9000 (ADR-0063), got %+v", probe)
	}
	// The startup probe gives the 1 s cadence until the Harness first answers
	// (the scaling review's R12); readiness then runs every 10 s.
	if start := def.Spec.Containers[0].StartupProbe; start == nil || start.PeriodSeconds != 1 {
		t.Fatalf("default startup probe: want every second, got %+v", start)
	}

	custom := &corev1.Probe{
		ProbeHandler: corev1.ProbeHandler{
			HTTPGet: &corev1.HTTPGetAction{Path: "/healthz", Port: intstr.FromInt32(8080)},
		},
		InitialDelaySeconds: 3,
	}
	honored := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image:          testHarnessImage,
		Port:           8080,
		ReadinessProbe: custom,
	}), nil)
	got := honored.Spec.Containers[0].ReadinessProbe
	if got == nil || got.HTTPGet == nil || got.HTTPGet.Path != "/healthz" {
		t.Fatalf("expected spec.readinessProbe to be honored, got %+v", got)
	}
}

// TestBuildPodOnTheFence checks spec.network (ADR-0084): the attachment is the
// Pod's default network, the nameserver its only DNS server, and the default
// readiness probe an exec probe of the Harness's own /healthz, because no HTTP
// or TCP probe of the kubelet reaches a pod on the Fence.
func TestBuildPodOnTheFence(t *testing.T) {
	r := &SandboxReconciler{}
	network := &corev1alpha1.SandboxFence{Attachment: "jr2-fence-3", Nameserver: "198.19.0.1"}
	pod := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 9000, Network: network}), nil)

	if got := pod.Annotations[defaultNetworkAnnotation]; got != nsDefault+"/jr2-fence-3" {
		t.Fatalf("default-network annotation = %q, want %q", got, nsDefault+"/jr2-fence-3")
	}
	if _, ok := pod.Annotations["k8s.v1.cni.cncf.io/networks"]; ok {
		t.Fatalf("a pod on the Fence has no second interface, got %v", pod.Annotations)
	}
	for k, v := range noDisruption {
		if pod.Annotations[k] != v {
			t.Fatalf("annotation %s = %q, want %q beside the network", k, pod.Annotations[k], v)
		}
	}
	if len(noDisruption) != 2 {
		t.Fatalf("the shared default was written through: %v", noDisruption)
	}
	if pod.Spec.DNSPolicy != corev1.DNSNone {
		t.Fatalf("dnsPolicy = %q, want None", pod.Spec.DNSPolicy)
	}
	wantDNS := &corev1.PodDNSConfig{
		Nameservers: []string{"198.19.0.1"},
		Searches:    []string{},
		Options:     []corev1.PodDNSConfigOption{{Name: "ndots", Value: ptr.To("1")}},
	}
	if !reflect.DeepEqual(pod.Spec.DNSConfig, wantDNS) {
		t.Fatalf("dnsConfig = %+v, want %+v", pod.Spec.DNSConfig, wantDNS)
	}

	// The startup probe asks every second until the Harness first answers,
	// so a provision waits at most a second for Ready (R12); after it, the
	// readiness probe asks every 10 s, because each exec probe is a process
	// in the container. A failed startup probe restarts the container, so it
	// allows 10 minutes: not shorter than the Orchestrator's 120 s Ready wait.
	wantCmd := []string{"/opt/jr2/bin/effector", "healthcheck", "http://127.0.0.1:9000/healthz"}
	for _, tc := range []struct {
		name     string
		probe    *corev1.Probe
		period   int32
		failures int32
	}{
		{"startup", pod.Spec.Containers[0].StartupProbe, 1, 600},
		{"readiness", pod.Spec.Containers[0].ReadinessProbe, 10, 0},
	} {
		probe := tc.probe
		if probe == nil || probe.HTTPGet != nil || probe.TCPSocket != nil || probe.Exec == nil {
			t.Fatalf("%s: want an exec probe and no HTTP or TCP probe, got %+v", tc.name, probe)
		}
		if !reflect.DeepEqual(probe.Exec.Command, wantCmd) {
			t.Fatalf("%s: probe command = %q, want %q", tc.name, probe.Exec.Command, wantCmd)
		}
		if probe.PeriodSeconds != tc.period || probe.TimeoutSeconds != 2 || probe.FailureThreshold != tc.failures {
			t.Fatalf("%s: period %d timeout %d failures %d, want %d, 2 and %d", tc.name,
				probe.PeriodSeconds, probe.TimeoutSeconds, probe.FailureThreshold, tc.period, tc.failures)
		}
	}
	if pod.Spec.Containers[0].LivenessProbe != nil {
		t.Fatalf("no liveness probe on the Fence, got %+v", pod.Spec.Containers[0].LivenessProbe)
	}

	// An explicit spec.readinessProbe still wins on the Fence, and the
	// operator then adds no startup probe: the override states its own timing.
	custom := &corev1.Probe{ProbeHandler: corev1.ProbeHandler{Exec: &corev1.ExecAction{Command: []string{"true"}}}}
	honored := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image: testHarnessImage, Port: 9000, Network: network, ReadinessProbe: custom,
	}), nil)
	if got := honored.Spec.Containers[0].ReadinessProbe; got != custom {
		t.Fatalf("expected spec.readinessProbe to be honored on the Fence, got %+v", got)
	}
	if got := honored.Spec.Containers[0].StartupProbe; got != nil {
		t.Fatalf("spec.readinessProbe is set, but a startup probe was added: %+v", got)
	}
}

// TestOnTheFence checks the read of Multus's network-status (ADR-0084): only
// a report that names the attachment as the default network passes, and an
// absent or unreadable report fails closed.
func TestOnTheFence(t *testing.T) {
	onFence := sandboxFor(corev1alpha1.SandboxSpec{
		Image: testHarnessImage, Network: &corev1alpha1.SandboxFence{Attachment: "jr2-fence-3", Nameserver: "198.19.0.1"},
	})
	want := nsDefault + "/jr2-fence-3"
	for _, tc := range []struct {
		name   string
		status *string
		want   bool
	}{
		{"the attachment is the default", ptr.To(`[{"name":"` + want + `","interface":"eth0","default":true}]`), true},
		{"no report", nil, false},
		{"an unreadable report", ptr.To(`{`), false},
		{"the cluster's network is the default", ptr.To(`[{"name":"kindnet","default":true}]`), false},
		{"the attachment is a second network", ptr.To(
			`[{"name":"kindnet","default":true},{"name":"` + want + `","interface":"net1"}]`), false},
		{"another namespace's attachment", ptr.To(`[{"name":"other/jr2-fence-3","default":true}]`), false},
		{"another slot", ptr.To(`[{"name":"` + nsDefault + `/jr2-fence-4","default":true}]`), false},
		{"no network is the default", ptr.To(`[{"name":"` + want + `"}]`), false},
	} {
		pod := &corev1.Pod{}
		if tc.status != nil {
			pod.Annotations = map[string]string{networkStatusAnnotation: *tc.status}
		}
		if got := onTheFence(onFence, pod); got != tc.want {
			t.Fatalf("%s: onTheFence = %v, want %v", tc.name, got, tc.want)
		}
	}
	if !onTheFence(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage}), &corev1.Pod{}) {
		t.Fatalf("a Sandbox without spec.network needs no report")
	}
}

// TestBuildPodOffTheFence checks that a Sandbox without spec.network keeps the
// cluster's DNS and no Multus annotation, and still gets the exec probes: the
// operator makes no Service, so no probe of the kubelet is the default.
func TestBuildPodOffTheFence(t *testing.T) {
	r := &SandboxReconciler{}
	pod := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 8080}), nil)
	if _, ok := pod.Annotations[defaultNetworkAnnotation]; ok {
		t.Fatalf("no spec.network, but a default-network annotation: %v", pod.Annotations)
	}
	if pod.Spec.DNSPolicy != "" || pod.Spec.DNSConfig != nil {
		t.Fatalf("no spec.network, but DNS %q %+v", pod.Spec.DNSPolicy, pod.Spec.DNSConfig)
	}
	probe := pod.Spec.Containers[0].ReadinessProbe
	if probe == nil || probe.Exec == nil || probe.HTTPGet != nil {
		t.Fatalf("no spec.network: want the exec probe, got %+v", probe)
	}
}

// TestBuildPodHonorsPrimarySecurityContext pins the primary container's half of
// the same rule the sidecars follow: a spec that states its own context wins
// verbatim. Only the composer knows whether the primary image declares a USER,
// so only it can supply the uid ADR-0037's fallback needs.
func TestBuildPodHonorsPrimarySecurityContext(t *testing.T) {
	r := &SandboxReconciler{}
	stated := &corev1.SecurityContext{
		RunAsNonRoot:             ptr.To(true),
		RunAsUser:                ptr.To(int64(1000)),
		AllowPrivilegeEscalation: ptr.To(false),
		Capabilities:             &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}},
	}
	pod := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image:           testHarnessImage,
		Port:            8080,
		SecurityContext: stated,
	}), nil)
	sc := pod.Spec.Containers[0].SecurityContext
	if sc == nil || sc.RunAsUser == nil || *sc.RunAsUser != 1000 {
		t.Fatalf("the spec's own primary securityContext should win verbatim, got %+v", sc)
	}

	// Silence still hardens: the default is what a spec saying nothing gets.
	bare := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 8080}), nil)
	if sc := bare.Spec.Containers[0].SecurityContext; sc == nil || sc.RunAsNonRoot == nil || !*sc.RunAsNonRoot {
		t.Fatalf("an unstated primary context should take the hardened default, got %+v", sc)
	}
}

// TestBuildPodKeepsExplicitSidecarSecurityContext ensures a sidecar that sets
// its own securityContext is not clobbered by the hardening default.
func TestBuildPodKeepsExplicitSidecarSecurityContext(t *testing.T) {
	r := &SandboxReconciler{}
	pod := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image: testHarnessImage,
		Port:  8080,
		Sidecars: []corev1.Container{{
			Name:            testAgentName,
			Image:           "agent:latest",
			SecurityContext: &corev1.SecurityContext{RunAsUser: ptr.To(int64(1234))},
		}},
	}), nil)
	sc := pod.Spec.Containers[1].SecurityContext
	if sc == nil || sc.RunAsUser == nil || *sc.RunAsUser != 1234 {
		t.Fatalf("explicit sidecar securityContext should be preserved, got %+v", sc)
	}
}

// TestBuildPodMountsRepoCaches pins the Sandbox CRD's whole knowledge of git
// (ADR-0051): for every Repo the spec names, one hostPath volume named
// `repo-<key>` at the node's cache directory for this namespace, mounted
// READ-ONLY at `/repos/<key>` in the primary container and nowhere else — a
// sidecar that wants it mounts the name itself. Read-only is load-bearing
// (ADR-0004): nothing in a Sandbox can `gc` the objects its clones borrow. The
// spec's own volumes and mounts stay, untouched and first.
func TestBuildPodMountsRepoCaches(t *testing.T) {
	r := &SandboxReconciler{}
	sandbox := sandboxFor(corev1alpha1.SandboxSpec{
		Image:        testHarnessImage,
		Port:         8080,
		Volumes:      []corev1.Volume{{Name: "work", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}},
		VolumeMounts: []corev1.VolumeMount{{Name: "work", MountPath: "/work"}},
		Sidecars:     []corev1.Container{{Name: "custodian", Image: "custodian:latest"}},
		Repos: []corev1alpha1.SandboxRepo{
			{Key: "app-0a1b2c3d", URL: "https://github.com/acme/app.git"},
			{Key: "docs-4e5f6a7b", URL: "git@github.com:acme/docs.git"},
		},
	})
	sandbox.Namespace = "jr2-acme"
	pod := r.buildPod(sandbox, nil)

	volumes := map[string]corev1.Volume{}
	for _, v := range pod.Spec.Volumes {
		volumes[v.Name] = v
	}
	if _, ok := volumes["work"]; !ok {
		t.Fatalf("the spec's own volumes must survive, got %+v", pod.Spec.Volumes)
	}
	for _, key := range []string{"app-0a1b2c3d", "docs-4e5f6a7b"} {
		v, ok := volumes["repo-"+key]
		if !ok {
			t.Fatalf("want a volume repo-%s, got %+v", key, pod.Spec.Volumes)
		}
		if v.HostPath == nil || v.HostPath.Path != "/var/lib/jr2/jr2-acme/view/"+key {
			t.Fatalf("repo-%s should be the node cache hostPath under the namespace, got %+v", key, v.VolumeSource)
		}
		if v.HostPath.Type == nil || *v.HostPath.Type != corev1.HostPathDirectory {
			t.Fatalf("repo-%s hostPath should be Directory (the view is read-only, ADR-0085), got %v", key, v.HostPath.Type)
		}
	}

	primary := pod.Spec.Containers[0]
	if primary.VolumeMounts[0].Name != "work" {
		t.Fatalf("the spec's mounts come first, got %+v", primary.VolumeMounts)
	}
	mounts := map[string]corev1.VolumeMount{}
	for _, m := range primary.VolumeMounts {
		mounts[m.Name] = m
	}
	for _, key := range []string{"app-0a1b2c3d", "docs-4e5f6a7b"} {
		m, ok := mounts["repo-"+key]
		if !ok {
			t.Fatalf("the primary container should mount repo-%s, got %+v", key, primary.VolumeMounts)
		}
		if m.MountPath != "/repos/"+key {
			t.Fatalf("repo-%s should mount at /repos/<key>, got %q", key, m.MountPath)
		}
		if !m.ReadOnly {
			t.Fatalf("repo-%s must be mounted read-only — a writable cache is a gc-able cache", key)
		}
	}
	if got := pod.Spec.Containers[1].VolumeMounts; len(got) != 0 {
		t.Fatalf("a sidecar gets no cache mount unless it asks by name, got %+v", got)
	}
	// The Repo readiness gate (ADR-0051): one, for all the Repos it mounts.
	if want := []corev1.PodReadinessGate{{ConditionType: "jr2.dev/repos"}}; !reflect.DeepEqual(pod.Spec.ReadinessGates, want) {
		t.Fatalf("a pod that mounts a Repo declares the gate jr2.dev/repos, got %+v", pod.Spec.ReadinessGates)
	}
}

// TestBuildPodPrefersNodesHoldingTheCaches pins the placement half of ADR-0051:
// a soft affinity — one preferred term of weight 1 per (Repo, node) — toward
// the nodes whose Repo status reports the cache present, read off the Repo
// resources at pod-build time. Soft, never required: a node without the cache
// clones on first need, so node count never bounds placement. A node that
// reports but does not hold the cache is not preferred. Each term matches the
// node by `metadata.name`, the name the agent reports; never by the hostname
// label, which is not that name on every cluster.
func TestBuildPodPrefersNodesHoldingTheCaches(t *testing.T) {
	r := &SandboxReconciler{}
	sandbox := sandboxFor(corev1alpha1.SandboxSpec{
		Image: testHarnessImage,
		Port:  8080,
		Repos: []corev1alpha1.SandboxRepo{
			{Key: "app-0a1b2c3d", URL: "https://github.com/acme/app.git"},
			{Key: "docs-4e5f6a7b", URL: "https://github.com/acme/docs.git"},
		},
	})
	repos := map[string]*corev1alpha1.Repo{
		"app-0a1b2c3d": {Status: corev1alpha1.RepoStatus{Nodes: []corev1alpha1.RepoNodeStatus{
			{Node: "node-b", Present: true, Synced: true},
			{Node: "node-a", Present: true, Synced: false},
			{Node: "node-c", Present: false, Synced: true},
		}}},
		"docs-4e5f6a7b": {Status: corev1alpha1.RepoStatus{Nodes: []corev1alpha1.RepoNodeStatus{
			{Node: "node-c", Present: true, Synced: true},
		}}},
	}
	pod := r.buildPod(sandbox, repos)

	if pod.Spec.Affinity == nil || pod.Spec.Affinity.NodeAffinity == nil {
		t.Fatalf("want a node affinity toward the caches, got %+v", pod.Spec.Affinity)
	}
	na := pod.Spec.Affinity.NodeAffinity
	if na.RequiredDuringSchedulingIgnoredDuringExecution != nil {
		t.Fatalf("the affinity must be soft — a required term would pin Sandboxes to nodes, got %+v", na.RequiredDuringSchedulingIgnoredDuringExecution)
	}
	terms := na.PreferredDuringSchedulingIgnoredDuringExecution
	// Present only, per Repo in declaration order, nodes sorted within a Repo.
	want := []string{"node-a", "node-b", "node-c"}
	if len(terms) != len(want) {
		t.Fatalf("want one preferred term per (Repo, node) holding the cache, got %+v", terms)
	}
	for i, node := range want {
		term := terms[i]
		if term.Weight != 1 {
			t.Errorf("term %d: weight should be 1, got %d", i, term.Weight)
		}
		if len(term.Preference.MatchExpressions) != 0 {
			t.Fatalf("term %d: a node is matched by its name, never by a label, got %+v", i, term.Preference.MatchExpressions)
		}
		fields := term.Preference.MatchFields
		if len(fields) != 1 || fields[0].Key != metav1.ObjectNameField || fields[0].Operator != corev1.NodeSelectorOpIn {
			t.Fatalf("term %d: want metadata.name In [...], got %+v", i, fields)
		}
		if len(fields[0].Values) != 1 || fields[0].Values[0] != node {
			t.Fatalf("term %d: want node %q (a field requirement takes one value), got %v", i, node, fields[0].Values)
		}
	}
}

// TestBuildPodWithoutCachesAddsNothing pins the two absences: a Sandbox naming
// no Repo gets no cache volume and no affinity — a plain pod, as before
// ADR-0051 — and a Repo resource that does not exist yet, or that no node
// holds, gets its volume (the directory the agent will fill) but no
// scheduling preference, because there is nowhere to prefer.
func TestBuildPodWithoutCachesAddsNothing(t *testing.T) {
	r := &SandboxReconciler{}

	plain := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 8080}), nil)
	if plain.Spec.Affinity != nil {
		t.Fatalf("no Repo means no affinity, got %+v", plain.Spec.Affinity)
	}
	if len(plain.Spec.Volumes) != 0 || len(plain.Spec.Containers[0].VolumeMounts) != 0 {
		t.Fatalf("no Repo means no cache volume or mount, got %+v / %+v", plain.Spec.Volumes, plain.Spec.Containers[0].VolumeMounts)
	}
	if plain.Spec.ReadinessGates != nil {
		t.Fatalf("no Repo means no readiness gate, which nothing would set, got %+v", plain.Spec.ReadinessGates)
	}

	cold := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image: testHarnessImage,
		Port:  8080,
		Repos: []corev1alpha1.SandboxRepo{{Key: "app-0a1b2c3d", URL: "https://github.com/acme/app.git"}},
	}), map[string]*corev1alpha1.Repo{
		"app-0a1b2c3d": {Status: corev1alpha1.RepoStatus{Nodes: []corev1alpha1.RepoNodeStatus{{Node: "node-a", Present: false}}}},
	})
	if cold.Spec.Affinity != nil {
		t.Fatalf("a Repo no node holds gives nowhere to prefer, got %+v", cold.Spec.Affinity)
	}
	if len(cold.Spec.Volumes) != 1 || cold.Spec.Volumes[0].Name != "repo-app-0a1b2c3d" {
		t.Fatalf("the cache volume is defined whether or not any node holds it yet, got %+v", cold.Spec.Volumes)
	}

	missing := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image: testHarnessImage,
		Port:  8080,
		Repos: []corev1alpha1.SandboxRepo{{Key: "app-0a1b2c3d", URL: "https://github.com/acme/app.git"}},
	}), nil)
	if missing.Spec.Affinity != nil {
		t.Fatalf("a Repo resource that does not exist contributes no term, got %+v", missing.Spec.Affinity)
	}
}

// TestBuildPodCarriesPlacementVerbatim: the CR's nodeSelector and tolerations
// are the Pod's, untouched (ADR-0052) — and the operator's own soft Repo
// affinity sits beside them, a preference next to requirements.
func TestBuildPodCarriesPlacementVerbatim(t *testing.T) {
	r := &SandboxReconciler{}
	tolerations := []corev1.Toleration{{Key: "gpu", Operator: corev1.TolerationOpExists, Effect: corev1.TaintEffectNoSchedule}}
	sandbox := sandboxFor(corev1alpha1.SandboxSpec{
		Image:        testHarnessImage,
		Port:         8080,
		NodeSelector: map[string]string{"pool": "agents"},
		Tolerations:  tolerations,
		Repos:        []corev1alpha1.SandboxRepo{{Key: "app-0a1b2c3d", URL: "https://example.test/app.git"}},
	})
	repos := map[string]*corev1alpha1.Repo{
		"app-0a1b2c3d": {Status: corev1alpha1.RepoStatus{Nodes: []corev1alpha1.RepoNodeStatus{{Node: "node-a", Present: true}}}},
	}
	pod := r.buildPod(sandbox, repos)
	if got := pod.Spec.NodeSelector; len(got) != 1 || got["pool"] != "agents" {
		t.Fatalf("nodeSelector = %v, want the CR's verbatim", got)
	}
	if got := pod.Spec.Tolerations; len(got) != 1 || got[0] != tolerations[0] {
		t.Fatalf("tolerations = %v, want the CR's verbatim (no tolerationSeconds added)", got)
	}
	if pod.Spec.Affinity == nil || pod.Spec.Affinity.NodeAffinity == nil {
		t.Fatalf("the Repo affinity is gone — placement must sit beside it, not replace it")
	}

	bare := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 8080}), nil)
	if bare.Spec.NodeSelector != nil || bare.Spec.Tolerations != nil {
		t.Fatalf("a CR that says nothing places nothing: selector=%v tolerations=%v", bare.Spec.NodeSelector, bare.Spec.Tolerations)
	}
}

// TestBuildPodCarriesTheSize: the Orchestrator splits the Workspace's Size and
// the CR carries every share (ADR-0060) — the Harness's on spec.resources (with
// the `/work` disk request), each other container's in its own fragment, and
// the whole Size at pod level. The operator copies each one verbatim and
// computes none: it is config-blind (ADR-0001, ADR-0052).
func TestBuildPodCarriesTheSize(t *testing.T) {
	r := &SandboxReconciler{}
	q := resource.MustParse
	harness := corev1.ResourceRequirements{
		Requests: corev1.ResourceList{
			corev1.ResourceCPU:              q("950m"),
			corev1.ResourceMemory:           q("1984Mi"),
			corev1.ResourceEphemeralStorage: q("10Gi"),
		},
		Limits: corev1.ResourceList{corev1.ResourceCPU: q("950m"), corev1.ResourceMemory: q("1984Mi")},
	}
	custodian := corev1.ResourceRequirements{
		Requests: corev1.ResourceList{corev1.ResourceCPU: q("50m"), corev1.ResourceMemory: q("64Mi")},
		Limits:   corev1.ResourceList{corev1.ResourceCPU: q("50m"), corev1.ResourceMemory: q("64Mi")},
	}
	user := corev1.ResourceRequirements{Limits: corev1.ResourceList{corev1.ResourceMemory: q("512Mi")}}
	preflight := corev1.ResourceRequirements{
		Requests: corev1.ResourceList{corev1.ResourceCPU: q("50m"), corev1.ResourceMemory: q("64Mi")},
		Limits:   corev1.ResourceList{corev1.ResourceCPU: q("50m"), corev1.ResourceMemory: q("64Mi")},
	}
	whole := corev1.ResourceRequirements{
		Requests: corev1.ResourceList{corev1.ResourceCPU: q("1"), corev1.ResourceMemory: q("2Gi")},
		Limits:   corev1.ResourceList{corev1.ResourceCPU: q("1"), corev1.ResourceMemory: q("2Gi")},
	}
	pod := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image:          testHarnessImage,
		Port:           8080,
		Resources:      harness,
		PodResources:   &whole,
		Sidecars:       []corev1.Container{{Name: "custodian", Image: "envoy", Resources: custodian}, {Name: "user", Image: "sshd", Resources: user}},
		InitContainers: []corev1.Container{{Name: "preflight", Image: "user-image", Resources: preflight}},
	}), nil)

	byName := map[string]corev1.Container{}
	for _, c := range append(append([]corev1.Container{}, pod.Spec.InitContainers...), pod.Spec.Containers...) {
		byName[c.Name] = c
	}
	for name, want := range map[string]corev1.ResourceRequirements{"harness": harness, "custodian": custodian, "user": user, "preflight": preflight} {
		if got := byName[name].Resources; !reflect.DeepEqual(got, want) {
			t.Errorf("%s resources = %+v, want the CR's verbatim %+v", name, got, want)
		}
	}
	if got := pod.Spec.Resources; got == nil || !reflect.DeepEqual(*got, whole) {
		t.Fatalf("pod-level resources = %+v, want the whole Size %+v", got, whole)
	}

	bare := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 8080}), nil)
	if bare.Spec.Resources != nil {
		t.Fatalf("a CR with no pod-level resources sets none, got %+v", bare.Spec.Resources)
	}
}

// TestBuildPodMountsShmInTheHarnessOnly: /dev/shm is a memory-backed emptyDir
// bounded by the CR's shmSize, in the Harness container and no other
// (ADR-0060) — charged inside the Harness's own limit, so a full shm is a tool
// error there and never touches the Custodian. A CR with no shmSize gets
// nothing: an unbounded memory emptyDir is never a default.
func TestBuildPodMountsShmInTheHarnessOnly(t *testing.T) {
	r := &SandboxReconciler{}
	size := resource.MustParse("496Mi")
	pod := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image:    testHarnessImage,
		Port:     8080,
		ShmSize:  &size,
		Sidecars: []corev1.Container{{Name: "custodian", Image: "envoy"}},
	}), nil)

	var shm *corev1.Volume
	for i := range pod.Spec.Volumes {
		if pod.Spec.Volumes[i].Name == shmVolumeName {
			shm = &pod.Spec.Volumes[i]
		}
	}
	if shm == nil || shm.EmptyDir == nil {
		t.Fatalf("want an emptyDir volume %q, got %+v", shmVolumeName, pod.Spec.Volumes)
	}
	if shm.EmptyDir.Medium != corev1.StorageMediumMemory {
		t.Fatalf("shm medium = %q, want Memory", shm.EmptyDir.Medium)
	}
	if shm.EmptyDir.SizeLimit == nil || shm.EmptyDir.SizeLimit.Cmp(size) != 0 {
		t.Fatalf("shm sizeLimit = %v, want the CR's %v", shm.EmptyDir.SizeLimit, size)
	}
	mounted := func(c corev1.Container) bool {
		for _, m := range c.VolumeMounts {
			if m.Name == shmVolumeName {
				return m.MountPath == "/dev/shm"
			}
		}
		return false
	}
	if !mounted(pod.Spec.Containers[0]) {
		t.Fatalf("the Harness container must mount %q at /dev/shm, got %+v", shmVolumeName, pod.Spec.Containers[0].VolumeMounts)
	}
	if mounted(pod.Spec.Containers[1]) {
		t.Fatalf("shm is the Harness container's alone, but the Custodian mounts it")
	}

	bare := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 8080}), nil)
	for _, v := range bare.Spec.Volumes {
		if v.Name == shmVolumeName {
			t.Fatalf("a CR with no shmSize mounts no shm, got %+v", v)
		}
	}
}

// TestBuildPodHarnessSaysWhyItDied: the Harness container's termination
// message falls back to its last log lines (ADR-0063), so a Harness that dies
// before Ready is named in its own words. The Harness alone: a sidecar is a
// fragment scheduled as written.
func TestBuildPodHarnessSaysWhyItDied(t *testing.T) {
	r := &SandboxReconciler{}
	pod := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image:    testHarnessImage,
		Port:     8080,
		Sidecars: []corev1.Container{{Name: "custodian", Image: "envoy"}},
	}), nil)
	if got := pod.Spec.Containers[0].TerminationMessagePolicy; got != corev1.TerminationMessageFallbackToLogsOnError {
		t.Fatalf("harness terminationMessagePolicy = %q, want FallbackToLogsOnError", got)
	}
	if got := pod.Spec.Containers[1].TerminationMessagePolicy; got != "" {
		t.Fatalf("a sidecar is scheduled as written, but its terminationMessagePolicy = %q", got)
	}
}

// TestBuildPodPriorityAndDisruption: the priority class is the CR's, copied
// verbatim, and every Sandbox pod tells both autoscalers not to move it — a
// move loses `/work` (ADR-0060).
func TestBuildPodPriorityAndDisruption(t *testing.T) {
	r := &SandboxReconciler{}
	pod := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{
		Image:             testHarnessImage,
		Port:              8080,
		PriorityClassName: "jr2-sandbox",
	}), nil)
	if pod.Spec.PriorityClassName != "jr2-sandbox" {
		t.Fatalf("priorityClassName = %q, want the CR's", pod.Spec.PriorityClassName)
	}
	for _, p := range []*corev1.Pod{pod, r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 8080}), nil)} {
		if got := p.Annotations["cluster-autoscaler.kubernetes.io/safe-to-evict"]; got != "false" {
			t.Errorf("safe-to-evict = %q, want \"false\"", got)
		}
		if got := p.Annotations["karpenter.sh/do-not-disrupt"]; got != "true" {
			t.Errorf("do-not-disrupt = %q, want \"true\"", got)
		}
	}
}

// TestBuildPodCopiesTheRuntimeClass pins ADR-0085: the CR's RuntimeClass is the
// Pod's, verbatim (jr2's `kata-jr2` in the Kata case), and a CR that names none
// gives a Pod with none (the node's-kernel case).
func TestBuildPodCopiesTheRuntimeClass(t *testing.T) {
	r := &SandboxReconciler{}
	sandbox := sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 8080, RuntimeClassName: "kata-jr2"})
	pod := r.buildPod(sandbox, nil)
	if pod.Spec.RuntimeClassName == nil || *pod.Spec.RuntimeClassName != "kata-jr2" {
		t.Fatalf("the Pod must have the CR's RuntimeClass, got %v", pod.Spec.RuntimeClassName)
	}
	none := r.buildPod(sandboxFor(corev1alpha1.SandboxSpec{Image: testHarnessImage, Port: 8080}), nil)
	if none.Spec.RuntimeClassName != nil {
		t.Fatalf("a CR with no RuntimeClass gives a Pod with none, got %v", *none.Spec.RuntimeClassName)
	}
}
