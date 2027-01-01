// Package cmd_test holds the claims on what each program links.
package cmd_test

import (
	"os/exec"
	"slices"
	"strings"
	"testing"
)

// proxy parses the bytes of Workspace code at the network's edge (ADR-0005), and jr2-probe, jr2-install and
// jr2-launch run beside what they serve or before it, so each links the standard library alone. The Effector and the guest agent link the protobuf module
// too, for the guest protocol (ADR-0088), and no other one. The images of the first four build with no module proxy.
func TestEachProgramLinksOnlyTheModulesThatItMay(t *testing.T) {
	const protobuf = "google.golang.org/protobuf"
	for program, want := range map[string][]string{
		"jr2-proxy":   nil,
		"jr2-probe":   nil,
		"jr2-install": nil,
		"jr2-launch":  nil,
		"effector":    {protobuf},
		"jr2-guest":   {protobuf},
	} {
		// The module of each package that is not of the standard library, on the system that the images have.
		cmd := exec.Command("go", "list", "-deps", "-f", "{{if not .Standard}}{{.Module.Path}}{{end}}", "./"+program)
		cmd.Env = append(cmd.Environ(), "GOOS=linux", "CGO_ENABLED=0")
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("go list -deps ./%s: %v", program, err)
		}
		modules := strings.Fields(string(out))
		slices.Sort(modules)
		modules = slices.DeleteFunc(slices.Compact(modules), func(m string) bool {
			return m == "github.com/snapwich/jr2/packages/custodian"
		})
		if !slices.Equal(modules, want) {
			t.Errorf("%s links the modules %q, want %q", program, modules, want)
		}
	}
}
