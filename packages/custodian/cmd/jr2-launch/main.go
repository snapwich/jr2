// jr2-launch is the first program of a query pod (ADR-0005, ADR-0089): it puts jr2's seccomp filter on itself
// (package syscallfilter), and then becomes the program that runs the function. So each process of the pod has the
// filter, and none can take it off. It needs no right, and nothing from the node but a kernel with seccomp filters.
//
//	jr2-launch <program> [<argument>...]    <program> is a path, or a name that it looks for in PATH
//
// When it cannot put the filter on, it writes one line of the family `jr2.function` that says why (ADR-0087), and
// it never starts the program without it.
//
// Exit codes: that of the program; 1 when the filter is not on, or the program did not start; 2 a wrong call.
package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"syscall"

	"github.com/snapwich/jr2/packages/custodian/internal/logline"
	"github.com/snapwich/jr2/packages/custodian/internal/syscallfilter"
)

func main() {
	os.Exit(launch(os.Args[1:], os.Stderr, syscallfilter.Install, syscall.Exec))
}

// launch returns only when the program did not start.
func launch(args []string, stderr io.Writer, install func() error, become func(string, []string, []string) error) int {
	if len(args) == 0 {
		_, _ = fmt.Fprintln(stderr, "usage: jr2-launch <program> [<argument>...]")
		return 2
	}
	program, err := exec.LookPath(args[0])
	if err != nil {
		logline.Write(stderr, "function", "event", "exit", "step", "launch", "error", err)
		return 1
	}
	if err := install(); err != nil {
		logline.Write(stderr, "function", "event", "exit", "step", "filter",
			"error", fmt.Errorf("this pod is not closed, so %s did not start: %w", args[0], err))
		return 1
	}
	err = become(program, args, os.Environ())
	logline.Write(stderr, "function", "event", "exit", "step", "launch", "error", fmt.Errorf("%s: %w", program, err))
	return 1
}
