package wire

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// The start and the output of a `command` in a Command pod (ADR-0067, ADR-0068). The TypeScript side is
// `CommandPodStartShape` and `CommandPodOutputShape` in effector-wire.ts, and the golden fixtures are
// `command.*.json` in packages/custodian/testdata/wire.
//
// What the start names decides what the pod holds. With Clone it holds a clone of one commit; with Files,
// these files in a folder of their own; with neither, nothing. A command with no Clone starts in an empty
// folder: that is `worktree: false`, and it is `files` with no `pin`.

const (
	// MaxCommandFiles is the most entries of `files`.
	MaxCommandFiles = 64
	// MaxCommandFilesBytes is the most bytes of all files of one command, counted as they are carried.
	MaxCommandFilesBytes = 1 << 30
	// MaxCommandStdout is the most bytes of a whole stdout that an answer has: what an `output` schema reads.
	MaxCommandStdout = 1 << 20
	// MaxFileParts and MaxFileText are the limits of the guest protocol's FillFile: the parts of one `text`
	// file, and the bytes of its literal text.
	MaxFileParts = 1024
	MaxFileText  = 1 << 20
	// NoSHA256 is the word of a `from` file whose definition names no expected sha256. The field is always
	// there, so that an expected value that was lost on the way is refused, and never read as "no check".
	NoSHA256 = "none"
)

// CommandPodSpec is the command's part of a start.
type CommandPodSpec struct {
	// Argv is one argument for each entry. The first one is a program of the image, never a file of Files.
	Argv []PlainOrFile `json:"argv"`
	// Env has plain variables, and Secrets those of an Effect secret. No name is in both.
	Env     map[string]PlainOrFile `json:"env,omitempty"`
	Secrets map[string]EnvRef      `json:"secrets,omitempty"`
	// Stdin is a literal of the definition. Absent, the program has none.
	Stdin *string       `json:"stdin,omitempty"`
	Clone *CommandClone `json:"clone,omitempty"`
	Files []CommandFile `json:"files,omitempty"`
	// Tail is how many characters the output keeps from the end of each of `stdout` and `stderr`. 0 keeps neither, and
	// the command has no stream (stream.go).
	Tail int `json:"tail"`
	// MaxOutput is only for a command with an `output` schema: the answer of exit code 0 has the whole stdout,
	// up to this many bytes, in place of its tail. A command that holds a secret never has it.
	MaxOutput *int `json:"maxOutput,omitempty"`
	// Value is the random value of the Command object, by which the Effector knows the pod.
	Value string `json:"value"`
}

// CommandClone is the commit that the pod holds: the tip of Branch, or Pin.
type CommandClone struct {
	Repo   RepoRef `json:"repo"`
	URL    string  `json:"url"`
	Branch string  `json:"branch"`
	Pin    string  `json:"pin,omitempty"`
}

// CommandFile is one entry of `files`: From with SHA256, or Text.
type CommandFile struct {
	// To is the name in the folder of the files. It is always a literal of the definition.
	To   string       `json:"to"`
	From *CommandFrom `json:"from,omitempty"`
	// SHA256 is the expected one, 64 lowercase hex characters, or NoSHA256.
	SHA256 string `json:"sha256,omitempty"`
	// Text is the author's text, where a secret is a name. The guest agent fills it (FillFile).
	Text *Text `json:"text,omitempty"`
}

// CommandFrom is a file of the Sandbox: the Worktree, relative to the work root (`.` is the work root), and
// the file beneath it.
type CommandFrom struct {
	Worktree string `json:"worktree"`
	Path     string `json:"path"`
}

// CommandPodOutput is the output of a command in a Command pod. Stdout and Stderr are scrubbed, and then cut
// to the tail. Outcome `exited` has OK, and Code or, for a command that jr2 stopped, Signal. `not-started`:
// the program did not run (no commit, a wrong sha256, a hard link, no such program), and Reason is the
// Effector's word. `not-started` and `unknown` have a Reason and no output.
type CommandPodOutput struct {
	Outcome string `json:"outcome"`
	// OK is true for exit code 0 alone. An `unknown` has none.
	OK     *bool  `json:"ok,omitempty"`
	Code   *int   `json:"code,omitempty"`
	Signal string `json:"signal,omitempty"`
	// Cut: the start has MaxOutput, and Stdout is not whole: it is longer, or it has bytes that are not UTF-8.
	Cut    *bool   `json:"cut,omitempty"`
	Stdout *string `json:"stdout,omitempty"`
	Stderr *string `json:"stderr,omitempty"`
	// Files has the sha256 of each `from` file, as the Effector carried it.
	Files []CarriedFile `json:"files,omitempty"`
	// Dirty: the Worktree held edits that the command did not see.
	Dirty  *bool  `json:"dirty,omitempty"`
	Reason string `json:"reason,omitempty"`
}

// CarriedFile is one `from` file that the Effector carried to the pod.
type CarriedFile struct {
	To     string `json:"to"`
	SHA256 string `json:"sha256"`
}

var fullSHA256 = regexp.MustCompile(`^[0-9a-f]{64}$`)

func validSHA256(sum string) bool { return fullSHA256.MatchString(sum) }

// beneath says whether p is a path with no empty part, `.` or `..`, of at most 4096 bytes.
func beneath(p string) bool {
	if len(p) > MaxScriptPath || strings.ContainsRune(p, 0) {
		return false
	}
	for part := range strings.SplitSeq(p, "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}

// The words of a Validate that more than one outcome has.
var errNotOfOutcome = errors.New("wire: a command's output has a field that its outcome does not have")

// Validate refuses an output that the TypeScript shape refuses.
func (o *CommandPodOutput) Validate() error {
	switch o.Outcome {
	case OutcomeUnknown, OutcomeNotStarted:
		return o.validateNotRun()
	case OutcomeExited:
		if o.Code == nil && o.Signal == "" {
			return errors.New("wire: an exited outcome with neither a code nor a signal")
		}
	case OutcomeTimeout:
		if o.Code != nil || o.Signal != "" {
			return errNotOfOutcome
		}
	case OutcomeKilled:
		if o.Code != nil || o.Signal == "" {
			return errNotOfOutcome
		}
	default:
		return fmt.Errorf("wire: %q is no outcome of a command", o.Outcome)
	}
	if o.Stdout == nil || o.Stderr == nil {
		return errors.New("wire: a command that ran has no stdout or no stderr")
	}
	if o.OK == nil || *o.OK != o.good() {
		return errors.New("wire: ok is not whether the exit code is 0")
	}
	if o.Reason != "" || (o.Cut != nil && !o.good()) {
		return errNotOfOutcome
	}
	for _, f := range o.Files {
		if !validSHA256(f.SHA256) {
			return fmt.Errorf("wire: the sha256 of %q is not 64 lowercase hex characters", f.To)
		}
	}
	return nil
}

// validateNotRun is Validate for an outcome that has a reason and nothing of the program.
func (o *CommandPodOutput) validateNotRun() error {
	if o.Stdout != nil || o.Stderr != nil || len(o.Files) > 0 || o.Dirty != nil || o.Cut != nil || o.Code != nil ||
		o.Signal != "" {
		return errNotOfOutcome
	}
	if (o.Outcome == OutcomeNotStarted) != (o.OK != nil) || (o.OK != nil && *o.OK) {
		return errNotOfOutcome
	}
	return nil
}

// good says whether the command ended by itself with exit code 0.
func (o *CommandPodOutput) good() bool {
	return o.Outcome == OutcomeExited && o.Signal == "" && o.Code != nil && *o.Code == 0
}

// marshalCommand writes the outcome of a command that ran, or whose program did not start. It refuses one that
// its reader would refuse.
func (o Output) marshalCommand() ([]byte, error) {
	var c CommandPodOutput
	if o.Command != nil {
		c = *o.Command
	}
	c.Outcome, c.Reason = o.Outcome, o.Reason
	c.OK = new(c.good())
	if err := c.Validate(); err != nil {
		return nil, err
	}
	return Encode(c)
}

// validate refuses a start that the TypeScript shape refuses.
func (c *CommandPodSpec) validate() error {
	names := map[string]bool{}
	secret := len(c.Secrets) > 0
	if c.Files != nil && (len(c.Files) == 0 || len(c.Files) > MaxCommandFiles) {
		return fmt.Errorf("command.files has not 1 to %d entries", MaxCommandFiles)
	}
	pinned := c.Clone != nil && c.Clone.Pin != ""
	for i := range c.Files {
		f := &c.Files[i]
		if err := f.validate(pinned); err != nil {
			return fmt.Errorf("command.files[%d]: %w", i, err)
		}
		if names[f.To] {
			return fmt.Errorf("command.files: two files have the name %q", f.To)
		}
		names[f.To] = true
		secret = secret || f.holdsSecret()
	}
	if err := c.validateProgram(names); err != nil {
		return err
	}
	if err := c.validatePlace(); err != nil {
		return err
	}
	if c.Tail < 0 || c.Tail > MaxCommandTail {
		return fmt.Errorf("command.tail is not 0 to %d characters", MaxCommandTail)
	}
	if c.MaxOutput != nil {
		if secret {
			return errors.New("command.maxOutput: a command that holds a secret has only a tail")
		}
		if *c.MaxOutput < 1 || *c.MaxOutput > MaxCommandStdout {
			return fmt.Errorf("command.maxOutput is not 1 to %d bytes", MaxCommandStdout)
		}
	}
	if !commandValue.MatchString(c.Value) {
		return errors.New("command.value is not 16 to 200 characters of [A-Za-z0-9._~+/=-]")
	}
	return nil
}

// validateProgram checks argv, env and secrets, against the names of the files.
func (c *CommandPodSpec) validateProgram(files map[string]bool) error {
	check := func(what string, v PlainOrFile) error {
		if v.FileAt != "" && !files[v.FileAt] {
			return fmt.Errorf("%s names %q, which is no file of this command", what, v.FileAt)
		}
		if strings.ContainsRune(v.Plain, 0) {
			return fmt.Errorf("%s holds a NUL", what)
		}
		return nil
	}
	if len(c.Argv) == 0 || c.Argv[0].Plain == "" {
		return errors.New("command.argv does not begin with a program of the image")
	}
	for _, v := range c.Argv {
		if err := check("command.argv", v); err != nil {
			return err
		}
	}
	variable := func(name string) error {
		if !envName.MatchString(name) || name == "PATH" || name == "HOME" || name == "TMPDIR" {
			return fmt.Errorf("%q is not a variable that the author may set", name)
		}
		return nil
	}
	for name, v := range c.Env {
		if err := variable(name); err != nil {
			return err
		}
		if _, both := c.Secrets[name]; both {
			return fmt.Errorf("command.env.%s is in command.secrets too", name)
		}
		if err := check("command.env."+name, v); err != nil {
			return err
		}
	}
	if c.Secrets != nil && len(c.Secrets) == 0 {
		return errors.New("command.secrets is empty: with none, it is omitted")
	}
	for name, ref := range c.Secrets {
		if err := variable(name); err != nil {
			return err
		}
		if !ValidSecretName(ref.Secret) {
			return fmt.Errorf("command.secrets.%s names %q, which is no secret name", name, ref.Secret)
		}
	}
	return nil
}

// validatePlace checks what the pod holds (ADR-0068).
func (c *CommandPodSpec) validatePlace() error {
	if c.Clone == nil {
		if len(c.Secrets) == 0 && len(c.Files) == 0 {
			return errors.New("a command with no secret, no commit and no file runs in the Sandbox")
		}
		return nil
	}
	if err := c.Clone.Repo.validate(); err != nil {
		return err
	}
	switch {
	case c.Clone.URL == "":
		return errors.New("command.clone.url is empty")
	case !ValidBranch(c.Clone.Branch):
		return fmt.Errorf("command.clone.branch %q is not a branch name", c.Clone.Branch)
	case c.Clone.Pin != "" && !fullSha.MatchString(c.Clone.Pin):
		return fmt.Errorf("command.clone.pin %q is not a full commit id", c.Clone.Pin)
	case c.Clone.Pin == "" && len(c.Secrets) == 0:
		return errors.New("only a command with a secret runs on the tip of a branch")
	case c.Clone.Pin == "" && len(c.Files) > 0:
		return errors.New("a command with `files` and no `pin` holds no commit")
	}
	return nil
}

func (f *CommandFile) holdsSecret() bool {
	if f.Text == nil {
		return false
	}
	for _, part := range *f.Text {
		if part.Secret != nil {
			return true
		}
	}
	return false
}

func (f *CommandFile) validate(pinned bool) error {
	if !beneath(f.To) {
		return fmt.Errorf("to %q is not a path beneath the folder of the files", f.To)
	}
	if (f.From == nil) == (f.Text == nil) {
		return errors.New("it has not one of `from` and `text`")
	}
	if f.Text == nil {
		switch {
		case !relative(f.From.Worktree) || !beneath(f.From.Path):
			return errors.New("from is not a Worktree and a path beneath it")
		case f.SHA256 != NoSHA256 && !validSHA256(f.SHA256):
			return fmt.Errorf("sha256 is not 64 lowercase hex characters or %q", NoSHA256)
		case pinned && f.SHA256 == NoSHA256:
			return errors.New("with a `pin`, a `from` file has an expected sha256")
		}
		return nil
	}
	if f.SHA256 != "" {
		return errors.New("a `text` has no sha256")
	}
	if len(*f.Text) > MaxFileParts {
		return fmt.Errorf("text has more than %d parts", MaxFileParts)
	}
	size := 0
	for _, part := range *f.Text {
		switch {
		case (part.Text == nil) == (part.Secret == nil):
			return errors.New("a part is not one of a text and a secret")
		case part.Secret != nil && !ValidSecretName(*part.Secret):
			return fmt.Errorf("a part names %q, which is no secret name", *part.Secret)
		case part.Text != nil:
			size += len(*part.Text)
			if strings.ContainsRune(*part.Text, 0) {
				return errors.New("a text holds a NUL")
			}
		}
	}
	if size > MaxFileText {
		return fmt.Errorf("the literal text is more than %d bytes", MaxFileText)
	}
	return nil
}
