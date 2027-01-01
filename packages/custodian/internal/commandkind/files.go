package commandkind

// The `files` of a command (ADR-0068): each `from` file goes from the Sandbox's guest agent to the Command pod's, and
// the Command pod's guest agent fills each `text` file. THE BYTES, THE SIZE AND THE COUNT OF LINKS ARE THE SANDBOX'S
// WORD. The Effector parses none of the bytes: it carries them, counts them and makes their sha256.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"path"

	"github.com/snapwich/jr2/packages/custodian/internal/guestwire"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// filesDir is the folder of the files beneath the pod's work folder. It is beside the checkout, never in it, so no
// file of the Agent is one that git or a tool reads by its name in the tree of the commit.
const filesDir = "files"

// fileMode is the mode of each file of `files`, and of each file that a pinned Script writes (script.go): none can be
// run by its mode.
const fileMode = 0o644

// carryChunk is how many bytes of a file the Effector holds at one time, beside the windows of the two connections.
const carryChunk = 64 << 10

// writeFiles puts each file of the command into the pod, and gives the sha256 of each `from` file as it was carried.
// It gives the words of why the command could not start, or "". It starts no program in the pod.
func (r *PodRunner) writeFiles(run context.Context, sandbox, pod *guestwire.Conn, spec *wire.CommandPodSpec) (
	[]wire.CarriedFile, string) {
	if len(spec.Files) == 0 {
		return nil, ""
	}
	podRoot := r.podRoot()
	if err := pod.Mkdir(run, podRoot, filesDir); err != nil {
		return nil, failure(run, "the folder of the command's files could not be made", err)
	}
	root := path.Join(podRoot, filesDir)
	// One bound for the bytes of all files, counted as they are carried: the pod's folder has no limit of its own.
	left := r.MaxFiles
	if left <= 0 {
		left = wire.MaxCommandFilesBytes
	}
	var carried []wire.CarriedFile
	for i := range spec.Files {
		f := &spec.Files[i]
		if dir := path.Dir(f.To); dir != "." {
			if err := pod.Mkdir(run, root, dir); err != nil {
				return nil, failure(run, f.To+": its folder could not be made", err)
			}
		}
		if f.Text != nil {
			// The literal text counts. The size of a secret's value stays in the pod.
			for _, p := range *f.Text {
				if p.Text != nil {
					left -= int64(len(*p.Text))
				}
			}
			if left < 0 {
				return nil, f.To + ": " + r.tooLarge()
			}
			if err := pod.FillFile(run, root, f.To, fillParts(*f.Text)); err != nil {
				return nil, failure(run, f.To+": the Command pod could not write it", err)
			}
			continue
		}
		sum, n, why := r.carryFile(run, sandbox, pod, root, f, left)
		if why != "" {
			return nil, f.To + ": " + why
		}
		left -= n
		carried = append(carried, wire.CarriedFile{To: f.To, SHA256: sum})
	}
	return carried, ""
}

// fillParts are the parts of a `text`, where a secret is its name.
func fillParts(text wire.Text) []guestwire.FillPart {
	parts := make([]guestwire.FillPart, 0, len(text))
	for _, p := range text {
		if p.Secret != nil {
			parts = append(parts, guestwire.FillPart{Secret: *p.Secret})
		} else {
			parts = append(parts, guestwire.FillPart{Text: *p.Text})
		}
	}
	return parts
}

// carryFile carries one `from` file, of at most left bytes, and makes its sha256 from the bytes that it sends to the
// pod: the Agent can change the file during the read, so no other sha256 is of the bytes in the pod. It compares that
// with the expected one before it keeps the file. Only the word NoSHA256 is "no check": each other value that is not
// the sha256 is refused, also "". It gives the sha256 and the count of the bytes, or why the command could not start.
func (r *PodRunner) carryFile(run context.Context, sandbox, pod *guestwire.Conn, root string, f *wire.CommandFile,
	left int64) (sum string, n int64, why string) {
	// The path can come from the input.
	name := guestwire.Words(f.From.Path, 300)
	from, err := sandbox.OpenStream(run, guestwire.In(r.SandboxRoot, f.From.Worktree), f.From.Path, left)
	if guestwire.Is(err, "ETOOLARGE") {
		return "", 0, r.tooLarge()
	}
	if err != nil {
		return "", 0, failure(run, "the Sandbox's file "+name+" could not be read", err)
	}
	defer func() { _ = from.Close() }()
	// A hard link can name a file of another place, and the safe open does not refuse one. The count is the Sandbox's
	// word: this check protects an honest guest agent.
	if from.Links != 1 {
		return "", 0, fmt.Sprintf("the Sandbox's file %s has %d hard links, and a file of a command has one", name,
			from.Links)
	}
	to, err := pod.CreateFile(run, root, f.To, fileMode)
	if err != nil {
		return "", 0, failure(run, "the Command pod could not make it", err)
	}
	kept := false
	defer func() {
		if !kept {
			to.Cancel()
		}
	}()
	hash := sha256.New()
	buf := make([]byte, carryChunk)
	for {
		got, rerr := from.Read(buf)
		if got > 0 {
			n += int64(got)
			hash.Write(buf[:got])
			if _, err := to.Write(buf[:got]); err != nil {
				return "", 0, failure(run, "the Command pod could not write it", err)
			}
		}
		if errors.Is(rerr, io.EOF) {
			break
		}
		if guestwire.Is(rerr, "ETOOLARGE") {
			return "", 0, r.tooLarge()
		}
		if rerr != nil {
			return "", 0, failure(run, "the Sandbox's file "+name+" could not be read", rerr)
		}
	}
	if n != from.Size {
		return "", 0, "the Sandbox's file " + name + " changed while it was read"
	}
	sum = hex.EncodeToString(hash.Sum(nil))
	if f.SHA256 != wire.NoSHA256 && f.SHA256 != sum {
		return "", 0, "its sha256 is not the expected one"
	}
	if err := to.Close(); err != nil {
		return "", 0, failure(run, "the Command pod could not write it", err)
	}
	kept = true
	return sum, n, ""
}

func (r *PodRunner) tooLarge() string {
	most := r.MaxFiles
	if most <= 0 {
		most = wire.MaxCommandFilesBytes
	}
	return fmt.Sprintf("the files of the command hold more than %d bytes, the bound for all of them (ADR-0068)", most)
}
