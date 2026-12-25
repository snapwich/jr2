package workspace

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
)

// The values of `value-0123456789abcdef`, the Workspace object of input(t), by `openssl dgst
// -sha256 -hmac value-0123456789abcdef` over each message, base64url with no padding.
const (
	harnessGuestValue  = "wBtzk7qFkFAE4XDAeUDDDXZm5BrnG-cKpq_nWqivMwk"
	effectorGuestValue = "Bm-OCkUcNwd2je54HNCBbPIHpUIA8A6Su2lSuKHHcSc"
)

// ADR-0084: each listener of a Custodian accepts its own value, which the operator derives from the
// Workspace object's value. The `harness` container holds only the Harness's value, the `effector`
// container only the Effector's, and the guest agent both. No container of the Custodian holds the
// Workspace object's value, so no container can give the hello that the other's listener accepts.
func TestEachListenerOfTheCustodianHasItsOwnGuestValue(t *testing.T) {
	in := input(t)
	h, e := GuestValues(in.WS.Spec.Value)
	if h != harnessGuestValue || e != effectorGuestValue {
		t.Fatalf("the derived values: %q %q", h, e)
	}
	pod, err := CustodianPod(in, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range append(append([]corev1.Container{}, pod.Spec.InitContainers...), pod.Spec.Containers...) {
		for _, v := range c.Env {
			if v.Value == in.WS.Spec.Value {
				t.Fatalf("the container %s holds the Workspace object's value in %s", c.Name, v.Name)
			}
		}
		ce := env(c)
		switch c.Name {
		case "harness":
			if ce[EnvGuestValue] != harnessGuestValue {
				t.Fatalf("the Harness's value: %q", ce[EnvGuestValue])
			}
		case "effector":
			if ce[EnvGuestValue] != effectorGuestValue {
				t.Fatalf("the Effector's value: %q", ce[EnvGuestValue])
			}
		}
		for _, v := range c.Env {
			if c.Name != "harness" && v.Value == harnessGuestValue {
				t.Fatalf("the container %s holds the Harness's value", c.Name)
			}
			if c.Name != "effector" && v.Value == effectorGuestValue {
				t.Fatalf("the container %s holds the Effector's value", c.Name)
			}
		}
	}
	tm, err := SandboxTemplate(in, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	se := env(tm.Spec.Containers[0])
	if se[EnvGuestHarnessValue] != harnessGuestValue || se[EnvGuestEffectorValue] != effectorGuestValue {
		t.Fatalf("the guest agent's values: %v", se)
	}
	if _, ok := se[EnvGuestValue]; ok {
		t.Fatal("the guest agent has no one value for both listeners")
	}
	for _, c := range allContainers(&tm.Spec) {
		if c.Name == "sandbox" {
			continue
		}
		for _, v := range c.Env {
			if v.Value == in.WS.Spec.Value || v.Value == harnessGuestValue || v.Value == effectorGuestValue {
				t.Fatalf("the container %s of the Sandbox holds a guest value in %s", c.Name, v.Name)
			}
		}
	}
	// A Command pod's guest agent dials the Effector alone, with the Command object's value, which
	// the Orchestrator gives the Effector in the start and no container of the Custodian holds.
	cf := in.F.Commands["deploy"]
	cmd := command("cmd-deploy", "value-cmd-0123456789abcdef")
	cp, err := CommandPod(in, cmd, &cf, testKeys())
	if err != nil {
		t.Fatal(err)
	}
	ce := env(cp.Spec.Containers[0])
	if ce[EnvGuestEffectorValue] != cmd.Spec.Value {
		t.Fatalf("the Command pod's value: %v", ce)
	}
	for _, name := range []string{EnvGuestValue, EnvGuestHarnessValue} {
		if _, ok := ce[name]; ok {
			t.Fatalf("the Command pod's guest agent has %s", name)
		}
	}
}
