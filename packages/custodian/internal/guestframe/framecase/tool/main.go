// The Go side of the test that compares the two languages (packages/harness/test/guest/guest-frame.test.ts). It is in
// no image. `make` writes the cases that Go makes from the definition to stdout, one JSON object on a line. `judge`
// reads cases in that form on stdin, and writes what Go says of each one.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/snapwich/jr2/packages/custodian/internal/guestframe/framecase"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "framecase:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	out := json.NewEncoder(os.Stdout)
	switch {
	case len(args) == 1 && args[0] == "make":
		for _, c := range framecase.FromDefinition() {
			if err := out.Encode(c); err != nil {
				return err
			}
		}
		return nil
	case len(args) == 1 && args[0] == "judge":
		in := json.NewDecoder(os.Stdin)
		for {
			var c framecase.Case
			if err := in.Decode(&c); errors.Is(err, io.EOF) {
				return nil
			} else if err != nil {
				return err
			}
			got, err := c.Judge()
			if err != nil {
				return err
			}
			if err := out.Encode(got); err != nil {
				return err
			}
		}
	}
	return errors.New("usage: tool make | tool judge")
}
