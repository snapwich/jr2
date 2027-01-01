// Package secretstest gives the tests of the Effect kinds a fixed set of secrets.
package secretstest

import (
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/secrets"
)

// Source gives values, as they are in the map at each call, with a scrubber of them.
func Source(values map[string]string) secrets.Source {
	return func() secrets.Held { return secrets.Held{Values: values, Scrubber: scrub.New(values)} }
}
