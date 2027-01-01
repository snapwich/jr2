package secrets

import (
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
)

// storeRig is a Store over a folder of secrets and one git entry, and what it said of each change.
type storeRig struct {
	t        *testing.T
	dir, git string
	store    *Store
	said     []string
}

func newStoreRig(t *testing.T) *storeRig {
	t.Helper()
	r := &storeRig{t: t, dir: t.TempDir(), git: t.TempDir()}
	r.write(r.dir, "API", "api-value-one")
	r.write(r.git, "push/password", "git-value-one")
	store, err := NewStore(r.dir, r.git, func(held, git map[string]string) *scrub.Scrubber {
		every := maps.Clone(held)
		maps.Copy(every, git)
		return scrub.New(every)
	}, func(names []string, refused map[string]string) {
		r.said = append(r.said, fmt.Sprintf("%v %v", names, slices.Sorted(maps.Keys(refused))))
	})
	if err != nil {
		t.Fatal(err)
	}
	r.store = store
	return r
}

// write swaps a file as the kubelet does: a reader sees the old one or the new one.
func (r *storeRig) write(dir, name, value string) {
	r.t.Helper()
	to := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(to), 0o700); err != nil {
		r.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".next"), []byte(value+"\n"), 0o400); err != nil {
		r.t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, ".next"), to); err != nil {
		r.t.Fatal(err)
	}
}

func (r *storeRig) scrubbed(in, want string) {
	r.t.Helper()
	if got := r.store.Held().Scrubber.String(in); got != want {
		r.t.Fatalf("got %q, want %q", got, want)
	}
}

// ADR-0068: a rotated value is in use with no new start, and the one before it is scrubbed still.
func TestAStoreGivesTheNewValueAndScrubsTheOneBeforeItToo(t *testing.T) {
	r := newStoreRig(t)
	before := r.store.Held()
	if len(r.said) != 0 {
		t.Fatalf("no change, and it said %v", r.said)
	}
	r.write(r.dir, "API", "api-value-two")
	r.write(r.git, "push/password", "git-value-two")
	if got := r.store.Held().Values["API"]; got != "api-value-two" {
		t.Fatalf("got %q", got)
	}
	// An Effect that runs keeps what it took at its start.
	if before.Values["API"] != "api-value-one" {
		t.Fatalf("a taken value changed: %q", before.Values["API"])
	}
	r.scrubbed("api-value-one api-value-two git-value-one git-value-two",
		"[secret:API] [secret:API] [secret:git:push/password] [secret:git:push/password]")
	if want := []string{"[API git:push/password] []"}; !slices.Equal(r.said, want) {
		t.Fatalf("it said %v, want %v", r.said, want)
	}
}

// A value that the Effector refuses is not replaced by the one before it: that one can be revoked.
func TestABadValueIsRefusedByNameAndTheOldOneIsNeverSpent(t *testing.T) {
	r := newStoreRig(t)
	names := []string{"API"}
	for _, c := range []struct{ value, why string }{
		{"", "secret API is empty"},
		{"short", "secret API is shorter than 8 characters"},
	} {
		r.write(r.dir, "API", c.value)
		held := r.store.Held()
		if _, ok := held.Values["API"]; ok {
			t.Fatalf("%q: a value is held", c.value)
		}
		if got := held.Fault(names); !strings.HasPrefix(got, c.why) {
			t.Fatalf("got %q, want %q", got, c.why)
		}
		if got := held.Missing(names); got != "" {
			t.Fatalf("a bad value is no defect of the request: %q", got)
		}
	}
	if err := os.Remove(filepath.Join(r.dir, "API")); err != nil {
		t.Fatal(err)
	}
	if got := r.store.Held().Fault(names); got != "secret API has no file in the Effector's mount" {
		t.Fatalf("got %q", got)
	}
	r.scrubbed("api-value-one", "[secret:API]")
	r.write(r.dir, "API", "api-value-two")
	if held := r.store.Held(); held.Values["API"] != "api-value-two" || held.Fault(names) != "" {
		t.Fatalf("got %+v", held)
	}
	if want := []string{"[] [API]", "[] [API]", "[] [API]", "[API] []"}; !slices.Equal(r.said, want) {
		t.Fatalf("it said %v, want %v", r.said, want)
	}
	// A name that no file ever had is a defect.
	if got := r.store.Held().Missing([]string{"API", "OTHER"}); got != "OTHER" {
		t.Fatalf("got %q", got)
	}
}

func TestTheStoreKeepsABoundedNumberOfEarlierValues(t *testing.T) {
	r := newStoreRig(t)
	value := func(i int) string { return fmt.Sprintf("api-rotation-%02d", i) }
	last := maxPrevious + 3
	for i := range last + 1 {
		r.write(r.dir, "API", value(i))
		r.store.Held()
	}
	r.scrubbed(value(last), "[secret:API]")
	r.scrubbed(value(last-maxPrevious), "[secret:API]")
	r.scrubbed(value(last-maxPrevious-1), value(last-maxPrevious-1))
}

// A git key whose Secret is made after the start is held and scrubbed.
func TestAGitCredentialThatComesLaterIsScrubbed(t *testing.T) {
	r := newStoreRig(t)
	r.write(r.git, "push/sign.identity", "a-signing-key-value")
	r.scrubbed("a-signing-key-value", "[secret:git:push/sign.identity]")
}
