package workspace

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
)

// preflightOf is the `preflight` init container of a Sandbox template: the second, after
// jr2-install (ADR-0037).
func preflightOf(t *testing.T, in Input) (corev1.Container, corev1.Container) {
	t.Helper()
	tm, err := SandboxTemplate(in, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	s := tm.Spec
	if len(s.InitContainers) != 2 || s.InitContainers[0].Name != "jr2-install" || s.InitContainers[1].Name != PreflightContainer {
		t.Fatalf("init containers: want jr2-install, then preflight: %+v", s.InitContainers)
	}
	return s.InitContainers[1], s.Containers[0]
}

// ADR-0037: the preflight runs in the user's own image, as the `sandbox` container's user, with
// /opt/jr2 mounted read-only, before the guest agent starts. It proves `docker` only for a
// Workspace with Docker access (ADR-0085).
func TestThePreflightInitContainer(t *testing.T) {
	in := input(t)
	in.F.Docker = nil
	pf, sb := preflightOf(t, in)
	if pf.Image != in.F.Image || len(pf.Command) != 3 || pf.Command[0] != "/bin/sh" || pf.Command[1] != "-c" {
		t.Fatalf("preflight: %+v", pf)
	}
	script := pf.Command[2]
	if !strings.Contains(script, `git config --global safe.directory "*"`) || !strings.Contains(script, "rg --version") ||
		!strings.Contains(script, ":/opt/jr2/bin") {
		t.Fatalf("the preflight's probe: %s", script)
	}
	if strings.Contains(script, "docker") {
		t.Fatal("a Workspace with no Docker access is not asked for docker")
	}
	if *pf.SecurityContext.RunAsUser != *sb.SecurityContext.RunAsUser || !*pf.SecurityContext.RunAsNonRoot ||
		*pf.SecurityContext.AllowPrivilegeEscalation {
		t.Fatalf("the preflight runs as the sandbox container's user, restricted: %+v", pf.SecurityContext)
	}
	if env(pf)["HOME"] != env(sb)["HOME"] || env(pf)["GITHUB_TOKEN"] != env(sb)["GITHUB_TOKEN"] {
		t.Fatalf("the preflight has the sandbox container's HOME and the Workspace's env: %v", env(pf))
	}
	for _, name := range []string{EnvGuestHarnessKey, EnvGuestEffectorKey, EnvGuestValue, EnvGuestHarnessValue, EnvGuestEffectorValue} {
		if _, ok := env(pf)[name]; ok {
			t.Fatalf("the preflight has the guest agent's %s", name)
		}
	}
	m := mountsOf(pf)
	if o := m[volOptJr2]; o.MountPath != OptJr2 || !o.ReadOnly {
		t.Fatalf("/opt/jr2 in the preflight: %+v", o)
	}
	if _, ok := m[volWork]; ok {
		t.Fatal("the preflight mounts no /work")
	}

	vm := inputIn(t, "review", CaseVM)
	if vm.F.Docker == nil {
		t.Fatal("the Workspace review has Docker access in the example")
	}
	pf, _ = preflightOf(t, vm)
	if !strings.Contains(pf.Command[2], "command -v docker") {
		t.Fatalf("a Workspace with Docker access: the preflight proves docker: %s", pf.Command[2])
	}
}

// ADR-0037, ADR-0085: the probe itself, run by a POSIX shell: it passes on the floor, and each
// missing part fails it with a line that names the fix.
func TestThePreflightProbe(t *testing.T) {
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no sh")
	}
	fake := func(t *testing.T, programs ...string) string {
		dir := t.TempDir()
		for _, p := range programs {
			if err := os.WriteFile(filepath.Join(dir, p), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		return dir
	}
	run := func(t *testing.T, script, path string) (int, string) {
		cmd := exec.Command(sh, "-c", script)
		cmd.Env = []string{"PATH=" + path, "HOME=" + t.TempDir()}
		out, err := cmd.CombinedOutput()
		if ee, ok := err.(*exec.ExitError); ok {
			return ee.ExitCode(), string(out)
		} else if err != nil {
			t.Fatal(err)
		}
		return 0, string(out)
	}
	for _, c := range []struct {
		name     string
		docker   bool
		programs []string
		code     int
		word     string
	}{
		{"the floor", false, []string{"git", "rg"}, 0, ""},
		{"the floor and docker", true, []string{"git", "rg", "docker"}, 0, ""},
		{"no git", false, []string{"rg"}, 1, "no git on the PATH"},
		{"no rg", false, []string{"git"}, 1, "jr2's rg"},
		{"no docker", true, []string{"git", "rg"}, 1, "install the docker CLI"},
	} {
		t.Run(c.name, func(t *testing.T) {
			script := preflightScript
			if c.docker {
				script += preflightDocker
			}
			code, out := run(t, script, fake(t, c.programs...))
			if code != c.code || !strings.Contains(out, c.word) {
				t.Fatalf("exit %d, want %d; output %q, want %q", code, c.code, out, c.word)
			}
		})
	}
}
