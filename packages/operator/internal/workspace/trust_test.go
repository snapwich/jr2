package workspace

import (
	"encoding/base64"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
)

func trustKeys() SandboxKeys {
	return SandboxKeys{Address: "10.96.0.12", Harness: "harness-key",
		Effector: base64.StdEncoding.EncodeToString([]byte(strings.Repeat("e", 32))), CA: "PEM"}
}

// noSubPath: no container of a pod on jr2's RuntimeClass mounts a part of a volume (ADR-0085): a
// Kata guest resolves a `subPath` on the node, and the container then sees an empty folder where
// the file of the system store must be (measured).
func noSubPath(t *testing.T, spec corev1.PodSpec) {
	t.Helper()
	for _, c := range append(append([]corev1.Container{}, spec.InitContainers...), spec.Containers...) {
		for _, m := range c.VolumeMounts {
			if m.SubPath != "" || m.SubPathExpr != "" {
				t.Errorf("%s mounts %s with a subPath", c.Name, m.Name)
			}
		}
	}
}

func memoryVolume(t *testing.T, spec corev1.PodSpec, name string) {
	t.Helper()
	for _, v := range spec.Volumes {
		if v.Name == name {
			if v.EmptyDir == nil || v.EmptyDir.Medium != corev1.StorageMediumMemory || v.EmptyDir.SizeLimit == nil {
				t.Errorf("the volume %s is an emptyDir in memory with a limit: %+v", name, v.VolumeSource)
			}
			return
		}
	}
	t.Errorf("no volume %s", name)
}

// kitCertsHoldsTwoBundles: jr2-install writes jr2's bundle (at most 4 MiB of roots and the CA) to a
// temporary file and renames it, so a restart of it holds two copies for a time: the volume of
// jr2's bundle is 16Mi, as the Sandbox Image's store is (ADR-0059).
func kitCertsHoldsTwoBundles(t *testing.T, spec corev1.PodSpec) {
	t.Helper()
	for _, v := range spec.Volumes {
		if v.Name == volKitCerts && v.EmptyDir != nil && v.EmptyDir.SizeLimit != nil && v.EmptyDir.SizeLimit.String() == "16Mi" {
			return
		}
	}
	t.Errorf("the volume %s is not 16Mi", volKitCerts)
}

// Each container of a Sandbox pod has the Sandbox's CA in its system store, with no variable
// (ADR-0059): the `sandbox` container mounts the folder that the preflight wrote from the image's
// own store, and the `user` and `dockerd` containers mount jr2's bundle, which jr2-install wrote.
func TestEachContainerOfASandboxHasTheSystemStore(t *testing.T) {
	in := inputIn(t, "ticket/coder", onKata)
	in.F.User = &UserContainer{Image: "registry.local/u@sha256:" + strings.Repeat("5", 64)}
	in.F.Docker = &DockerAccess{}
	in.Nodes = nodesOf(in.F, onKata)
	tm, err := SandboxTemplate(in, trustKeys())
	if err != nil {
		t.Fatal(err)
	}
	s := tm.Spec
	noSubPath(t, s)
	memoryVolume(t, s, volSandboxCerts)
	memoryVolume(t, s, volKitCerts)
	kitCertsHoldsTwoBundles(t, s)
	by := map[string]corev1.Container{}
	for _, c := range append(append([]corev1.Container{}, s.InitContainers...), s.Containers...) {
		by[c.Name] = c
	}
	if m := mountsOf(by["sandbox"])[volSandboxCerts]; m.MountPath != SystemCerts || !m.ReadOnly {
		t.Errorf("the sandbox container mounts its own store, read-only: %+v", m)
	}
	for _, name := range []string{"user", DockerdContainer} {
		if m := mountsOf(by[name])[volKitCerts]; m.MountPath != SystemCerts || !m.ReadOnly {
			t.Errorf("%s mounts jr2's bundle as the system store, read-only: %+v", name, m)
		}
		if _, ok := mountsOf(by[name])[volSandboxCerts]; ok {
			t.Errorf("%s does not run the Sandbox Image, so it does not get that image's store", name)
		}
	}
	if len(by["user"].Env) != 0 {
		t.Error("jr2 puts no env into the User Container (ADR-0005)")
	}
	pf := by[PreflightContainer]
	if m := mountsOf(pf)[volSandboxCerts]; m.MountPath != sandboxCertsDir || m.ReadOnly {
		t.Errorf("the preflight writes the store beside the image's own folder: %+v", m)
	}
	if !strings.HasSuffix(pf.Command[2], preflightTrust) {
		t.Error("the preflight's last part writes the store")
	}
	inst := by["jr2-install"]
	if env(inst)[EnvSystemCerts] != kitCertsDir || mountsOf(inst)[volKitCerts].MountPath != kitCertsDir || mountsOf(inst)[volKitCerts].ReadOnly {
		t.Errorf("jr2-install writes jr2's bundle into its volume: %+v", inst)
	}

	// A Sandbox of one container has no use for jr2's bundle as a store: no volume, no env.
	in.F.User, in.F.Docker = nil, nil
	if tm, err = SandboxTemplate(in, trustKeys()); err != nil {
		t.Fatal(err)
	}
	for _, v := range tm.Spec.Volumes {
		if v.Name == volKitCerts {
			t.Error("a Sandbox with no User Container and no Docker access has no volume of jr2's bundle")
		}
	}
	if _, ok := env(tm.Spec.InitContainers[0])[EnvSystemCerts]; ok {
		t.Error("and jr2-install writes none")
	}
}

// A Command pod has no preflight, so its container mounts jr2's bundle as the system store.
func TestACommandPodHasTheSystemStore(t *testing.T) {
	in := input(t)
	cf := in.F.Commands["deploy"]
	pod, err := CommandPod(in, command("cmd-deploy", "value-cmd-0123456789abcdef"), &cf, trustKeys())
	if err != nil {
		t.Fatal(err)
	}
	noSubPath(t, pod.Spec)
	memoryVolume(t, pod.Spec, volKitCerts)
	kitCertsHoldsTwoBundles(t, pod.Spec)
	if m := mountsOf(pod.Spec.Containers[0])[volKitCerts]; m.MountPath != SystemCerts || !m.ReadOnly {
		t.Errorf("the command container mounts jr2's bundle as the system store: %+v", m)
	}
	if env(pod.Spec.InitContainers[0])[EnvSystemCerts] != kitCertsDir {
		t.Error("jr2-install writes jr2's bundle into its volume")
	}
}

// The variables are for the clients that do not read the system store (ADR-0059).
func TestTheTrustVariables(t *testing.T) {
	got := map[string]string{}
	for _, e := range trustEnv() {
		got[e.Name] = e.Value
	}
	want := map[string]string{
		"NODE_EXTRA_CA_CERTS": ExtraCerts,
		"SSL_CERT_FILE":       SystemBundle, "REQUESTS_CA_BUNDLE": SystemBundle, "CURL_CA_BUNDLE": SystemBundle,
		"GIT_SSL_CAINFO": SystemBundle, "CARGO_HTTP_CAINFO": SystemBundle, "PIP_CERT": SystemBundle,
		"DENO_CERT": SystemBundle, "AWS_CA_BUNDLE": SystemBundle, "UV_NATIVE_TLS": "true",
	}
	if len(got) != len(want) {
		t.Fatalf("the trust variables: %v", got)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s is %q, want %q", k, got[k], v)
		}
	}
}

// ADR-0059: each trust variable is jr2's own, so a Workspace's env, a Command's env and the name of
// a Held secret (its Stand-in's env name) cannot take one, and the set of reserved names holds
// each name that trustEnv sets.
func TestEachTrustVariableIsJr2sOwn(t *testing.T) {
	for _, v := range trustEnv() {
		cases := map[string]func(m map[string]any){
			"a Workspace's env": func(m map[string]any) {
				coder(m)["env"] = []any{map[string]any{"name": v.Name, "value": "x"}}
			},
			"a Command's env": func(m map[string]any) {
				coder(m)["commands"].(map[string]any)["deploy"].(map[string]any)["env"] =
					[]any{map[string]any{"name": v.Name, "value": "x"}}
			},
			"a Held secret's name": func(m map[string]any) {
				p := coder(m)["proxy"].(map[string]any)
				p["held"] = append(p["held"].([]any), map[string]any{"name": v.Name, "secret": "s", "key": "k"})
			},
		}
		for where, f := range cases {
			_, err := ParseConverged(edit(t, f), "0123456789ab")
			if err == nil || !strings.Contains(err.Error(), "jr2's own") || !strings.Contains(err.Error(), v.Name) {
				t.Errorf("%s in %s: %v", v.Name, where, err)
			}
		}
	}
}

// The preflight's trust part, run by a real shell on folders of the test: an image's own bundle
// stays, with jr2's certificates after it; an image with no bundle gets jr2's; and the RHEL
// family's name is written where the image has it.
func TestThePreflightWritesTheStore(t *testing.T) { //nolint:gocyclo // one assertion for each layout of an image that ADR-0059 states
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	write := func(path, text string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	read := func(path string) string {
		t.Helper()
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	// world makes the folders of one image and returns the script on them and the store's folder.
	world := func() (root, script, store string) {
		root = t.TempDir()
		store = filepath.Join(root, "store")
		if err := os.MkdirAll(store, 0o755); err != nil {
			t.Fatal(err)
		}
		write(filepath.Join(root, "opt", "extra.crt"), "EXTRA\n")
		write(filepath.Join(root, "opt", "bundle.crt"), "ROOTS\nEXTRA\n")
		script = strings.NewReplacer(
			"/etc/pki/tls/certs/ca-bundle.crt", filepath.Join(root, "pki", "ca-bundle.crt"),
			SystemCerts, filepath.Join(root, "certs"),
			sandboxCertsDir, store,
			ExtraCerts, filepath.Join(root, "opt", "extra.crt"),
			BundleCerts, filepath.Join(root, "opt", "bundle.crt"),
		).Replace(preflightTrust)
		return root, script, store
	}
	run := func(script string) {
		t.Helper()
		if out, err := exec.Command("sh", "-c", script).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
	}

	// Debian's layout: the image's own bundle, with a CA of its owner, and a hash link.
	root, script, store := world()
	write(filepath.Join(root, "certs", "ca-certificates.crt"), "IMAGE-ROOTS\nOWNER-CA") // no last newline
	if err := os.Symlink("/usr/share/ca-certificates/x.crt", filepath.Join(root, "certs", "0a1b2c3d.0")); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(root, "certs", "java", "cacerts"), "JKS")
	run(script)
	if got := read(filepath.Join(store, "java", "cacerts")); got != "JKS" {
		t.Errorf("a folder of the image's store stays, as Debian's Java store: %q", got)
	}
	if got := read(filepath.Join(store, "ca-certificates.crt")); got != "IMAGE-ROOTS\nOWNER-CA\nEXTRA\n" {
		t.Errorf("the image's bundle, then jr2's certificates: %q", got)
	}
	if to, err := os.Readlink(filepath.Join(store, "0a1b2c3d.0")); err != nil || to != "/usr/share/ca-certificates/x.crt" {
		t.Errorf("the image's hash link stays: %q %v", to, err)
	}
	if _, err := os.Lstat(filepath.Join(store, "ca-bundle.crt")); err == nil {
		t.Error("no ca-bundle.crt where the image has none")
	}
	run(script) // a restart of the init container
	if got := read(filepath.Join(store, "ca-certificates.crt")); got != "IMAGE-ROOTS\nOWNER-CA\nEXTRA\n" {
		t.Errorf("after a second run: %q", got)
	}

	// An image with no bundle: jr2's roots.
	_, script, store = world()
	run(script)
	if got := read(filepath.Join(store, "ca-certificates.crt")); got != "ROOTS\nEXTRA\n" {
		t.Errorf("an image with no bundle gets bundle.crt: %q", got)
	}

	// The RHEL family: the bundle's name is ca-bundle.crt, a link in the folder.
	root, script, store = world()
	write(filepath.Join(root, "pki", "extracted.pem"), "RHEL-ROOTS\n")
	if err := os.MkdirAll(filepath.Join(root, "certs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "pki", "extracted.pem"), filepath.Join(root, "pki", "ca-bundle.crt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "pki", "extracted.pem"), filepath.Join(root, "certs", "ca-bundle.crt")); err != nil {
		t.Fatal(err)
	}
	run(script)
	if info, err := os.Lstat(filepath.Join(store, "ca-certificates.crt")); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("ca-certificates.crt is a file of the store: %v", err)
	}
	if to, err := os.Readlink(filepath.Join(store, "ca-bundle.crt")); err != nil || to != "ca-certificates.crt" {
		t.Fatalf("ca-bundle.crt is a link to the bundle in the store, not to the image's file: %q %v", to, err)
	}
	for _, name := range []string{"ca-certificates.crt", "ca-bundle.crt"} {
		if got := read(filepath.Join(store, name)); got != "RHEL-ROOTS\n\nEXTRA\n" {
			t.Errorf("%s: %q", name, got)
		}
	}
	run(script) // a restart of the init container: the link of the first run is not an image's bundle
	if got := read(filepath.Join(store, "ca-bundle.crt")); got != "RHEL-ROOTS\n\nEXTRA\n" {
		t.Errorf("after a second run: %q", got)
	}
	if got := read(filepath.Join(root, "pki", "extracted.pem")); got != "RHEL-ROOTS\n" {
		t.Errorf("the image's own file is not written through the link: %q", got)
	}

	// The RHEL family, where the copy of the image's folder fails (the script hides its errors):
	// the link is made from the image's own path, not from what the copy wrote. A `cp` first on
	// the PATH fails and copies nothing.
	root, script, store = world()
	write(filepath.Join(root, "pki", "extracted.pem"), "RHEL-ROOTS\n")
	if err := os.MkdirAll(filepath.Join(root, "certs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "pki", "extracted.pem"), filepath.Join(root, "pki", "ca-bundle.crt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "pki", "extracted.pem"), filepath.Join(root, "certs", "ca-bundle.crt")); err != nil {
		t.Fatal(err)
	}
	stub := filepath.Join(root, "bin")
	if err := os.MkdirAll(stub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stub, "cp"), []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", stub+string(os.PathListSeparator)+os.Getenv("PATH"))
	run(script)
	if to, err := os.Readlink(filepath.Join(store, "ca-bundle.crt")); err != nil || to != "ca-certificates.crt" {
		t.Fatalf("after a copy that failed, ca-bundle.crt is a link to the bundle in the store: %q %v", to, err)
	}
	if got := read(filepath.Join(store, "ca-bundle.crt")); got != "RHEL-ROOTS\n\nEXTRA\n" {
		t.Errorf("after a copy that failed: %q", got)
	}
}
