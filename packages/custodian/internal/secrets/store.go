package secrets

import (
	"maps"
	"slices"
	"sync"

	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
)

// Held is what the Effector holds at one moment. An Effect takes one at its start and spends its
// values alone, so a value that changes while the Effect runs does not mix with the one before it.
type Held struct {
	// Values are the Effect secrets, by name.
	Values map[string]string
	// Bad says, by name, why a secret has no value now: its file changed to one that the Effector
	// refuses. The value before it is never spent.
	Bad map[string]string
	// Scrubber matches each value here, each git credential, and the values before them (maxPrevious).
	Scrubber *scrub.Scrubber
}

// Source gives what the Effector holds now: (*Store).Held.
type Source func() Held

// Scrubber gives the scrubber of what the Effector holds now.
func (s Source) Scrubber() *scrub.Scrubber { return s().Scrubber }

// Missing is the first of names that the Effector was given no file for, or "": a defect of jr2 or of
// the config, since `jr2 up` places a secret where something names it.
func (h Held) Missing(names []string) string {
	for _, name := range names {
		if _, ok := h.Values[name]; !ok && h.Bad[name] == "" {
			return name
		}
	}
	return ""
}

// Fault says why the first of names with no value now has none, or "". It never holds a value.
func (h Held) Fault(names []string) string {
	for _, name := range names {
		if _, ok := h.Values[name]; ok {
			continue
		}
		if why := h.Bad[name]; why != "" {
			return "secret " + name + " " + why
		}
		return "this Effector does not hold secret " + name
	}
	return ""
}

// maxPrevious is how many earlier values of each secret the scrubber keeps. An earlier value can come
// back after a change: from an Effect that started before it, or from a server that logged it.
const maxPrevious = 4

// Store reads the files of one Effector's secrets again each time that something asks for them
// (ADR-0068). The kubelet changes the file of a Secret's volume while the pod runs, so a rotated value
// is in use with no `jr2 up`.
type Store struct {
	dir, gitDir string
	// scrubber builds the scrubber of the Effect secrets and the git credentials, with what else the
	// Effector holds.
	scrubber func(held, git map[string]string) *scrub.Scrubber
	// changed hears each change after the start: the names with a new value, and the names whose new
	// value is refused, with the reason. Never a value.
	changed func(names []string, refused map[string]string)

	mu       sync.Mutex
	held     Held
	git      map[string]string
	previous map[string][]string
}

// NewStore reads the files for the first time. A value that Read refuses stops the start.
func NewStore(dir, gitDir string, scrubber func(held, git map[string]string) *scrub.Scrubber,
	changed func(names []string, refused map[string]string)) (*Store, error) {
	values, err := Read(dir)
	if err != nil {
		return nil, err
	}
	git, err := ReadGit(gitDir)
	if err != nil {
		return nil, err
	}
	s := &Store{dir: dir, gitDir: gitDir, scrubber: scrubber, changed: changed, git: git, previous: map[string][]string{}}
	s.held = Held{Values: values, Bad: map[string]string{}, Scrubber: scrubber(values, git)}
	return s, nil
}

// Held reads the files and gives what the Effector holds now. A mount that cannot be read gives no
// value: each Effect that names one is refused.
func (s *Store) Held() Held {
	s.mu.Lock()
	defer s.mu.Unlock()
	values, bad, err := read(s.dir)
	if err != nil {
		values, bad = map[string]string{}, map[string]string{}
	}
	// A secret whose file is gone keeps its name here: that it has no value is a fact of its Secret, and no defect
	// of the Effect that names it.
	for name := range s.known() {
		if _, ok := values[name]; !ok && bad[name] == "" {
			bad[name] = "has no file in the Effector's mount"
		}
	}
	git, err := ReadGit(s.gitDir)
	if err != nil {
		git = s.git
	}
	if maps.Equal(values, s.held.Values) && maps.Equal(bad, s.held.Bad) && maps.Equal(git, s.git) {
		return s.held
	}
	names := append(s.keep(s.held.Values, values), s.keep(s.git, git)...)
	refused := maps.Clone(bad)
	maps.DeleteFunc(refused, func(name, why string) bool { return s.held.Bad[name] == why })

	earlier := map[string]string{}
	for name, old := range s.previous {
		for _, value := range old {
			earlier[value] = name
		}
	}
	s.git = git
	s.held = Held{Values: values, Bad: bad, Scrubber: s.scrubber(values, git).With(earlier)}
	slices.Sort(names)
	s.changed(names, refused)
	return s.held
}

// known are the names of the Effect secrets that the Effector had a file for.
func (s *Store) known() map[string]bool {
	out := map[string]bool{}
	for name := range s.held.Values {
		out[name] = true
	}
	for name := range s.held.Bad {
		out[name] = true
	}
	return out
}

// keep puts each value of before that after does not have into previous, and gives the names of after
// that have a new value.
func (s *Store) keep(before, after map[string]string) []string {
	for name, value := range before {
		if after[name] != value {
			old := append(slices.DeleteFunc(s.previous[name], func(v string) bool { return v == value }), value)
			s.previous[name] = old[max(0, len(old)-maxPrevious):]
		}
	}
	var names []string
	for name, value := range after {
		if before[name] != value {
			names = append(names, name)
		}
	}
	return names
}
