package pushkind

// A push of the Effector of a Sandbox's Custodian (ADR-0068): it mounts nothing of the Sandbox,
// and reads the Agent's repository only as data, from the Sandbox's guest agent, on the connection
// that the guest agent opened to it (package guestwire). EACH ANSWER IS THE SANDBOX'S WORD:
//
//   - The pin: the guest agent's git reads `refs/heads/<branch>` of the Agent's git dir. Its answer
//     is one full commit id, or the push has no commit; at most 256 bytes are read.
//   - The objects: the guest agent's git packs the pinned commit and each object that it reaches
//     and that the Effector's repository does not hold (`pack-objects --revs --stdout`, with the
//     published tip and the Binding's base as what the Sandbox need not send, each only when the
//     Sandbox holds it). A pack, not a bundle: a bundle names its tips by refs, and the pinned
//     commit is a commit id, which `git bundle create` refuses. The pack streams into a file of the
//     call's scratch, bounded in bytes (MaxPack) and in time (ImportDeadline). Then
//     `index-pack --strict` hashes and checks each object (fsck), with the same bound on its input,
//     and a connectivity check proves that the commit and all that it reaches are in the
//     Effector's own repository. Whatever more the pack holds (other commits, other refs' objects)
//     stays in the call's scratch, and is removed with it: only `<pin>:refs/heads/<branch>` is
//     pushed.
//   - An LFS object: the safe stream read beneath the Agent's git dir (`lfs/objects/..`), bounded
//     to the pointer's size, and checked against its oid. The sizes that the pointers state are
//     summed first, and a push whose objects are past MaxPack, one or all together, reads none.
//
// The Instance's Repo cache is not asked: the Binding's base is fetched from the remote with the
// push credential into the call's repository, so a new branch's pack holds only the commits that
// the base does not.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/snapwich/jr2/effector/internal/gitclean"
	"github.com/snapwich/jr2/effector/internal/guestwire"
	"github.com/snapwich/jr2/effector/internal/wire"
)

// Sandbox gives the live connection of the Sandbox's guest agent, waiting for one until ctx ends.
type Sandbox func(ctx context.Context) (*guestwire.Conn, error)

// DefaultMaxPack is the bound on the bytes of the pack that a push reads from the Sandbox: the
// bound of a Handoff (ADR-0080), 1 GiB.
const DefaultMaxPack = 1 << 30

// PinTimeout bounds the read of the pin, which the start's answer waits for.
var PinTimeout = 15 * time.Second

// maxPinAnswer bounds the pin's answer: one commit id and a newline.
const maxPinAnswer = 256

// PinFromSandbox reads the commit of refs/heads/<branch> of the Agent's git dir, from the Sandbox's
// guest agent: one full commit id, or an error that says why there is none.
func (r *Runner) PinFromSandbox(ctx context.Context, repo wire.RepoRef, branch string) (string, error) {
	return ReadPin(ctx, r.Sandbox, r.SandboxRoot, repo, branch)
}

// ReadPin reads the commit of refs/heads/<branch> of the Agent's git dir by the guest agent of the
// Sandbox (root is its work root; "" is /work), bounded by PinTimeout: one full commit id, or an
// error that says why there is none. A push and a credentialed command read their commit so
// (ADR-0068).
func ReadPin(ctx context.Context, sandbox Sandbox, root string, repo wire.RepoRef, branch string) (string, error) {
	if !gitclean.ValidBranch(branch) {
		return "", &gitclean.ErrImport{Reason: fmt.Sprintf("%q is not a branch name jr2 reads", branch)}
	}
	ctx, cancel := context.WithTimeout(ctx, PinTimeout)
	defer cancel()
	conn, err := sandbox(ctx)
	if err != nil {
		return "", err
	}
	var out bytes.Buffer
	exit, err := conn.RunGit(ctx, guestwire.Git{GitDir: guestwire.In(root, repo.GitDir),
		Args:   []string{"rev-parse", "--verify", "--quiet", "refs/heads/" + branch + "^{commit}"},
		Stdout: &out, MaxStdout: maxPinAnswer})
	if err != nil {
		return "", &gitclean.ErrImport{Reason: "the Sandbox's guest agent did not read the branch: " +
			guestwire.Words(err.Error(), 300)}
	}
	sha := strings.TrimSpace(out.String())
	if exit.Code != 0 || exit.Signal != "" || !gitclean.IsSha(sha) {
		return "", &gitclean.ErrImport{Reason: fmt.Sprintf("the Agent's repository has no branch %s", branch)}
	}
	return sha, nil
}

var baseName = regexp.MustCompile(`^[A-Za-z0-9._/-]{1,255}$`)

// fetchBase fetches the Binding's base (the remote's HEAD when the push names none) into
// refs/jr2/base, and gives its commit, or "" when the remote has none or the fetch failed: the
// pack is then larger, and the push goes on.
func (c *call) fetchBase(ctx context.Context) string {
	name := c.spec.Base
	if name == "" {
		name = "HEAD"
	}
	if !baseName.MatchString(name) || strings.HasPrefix(name, "-") || strings.Contains(name, "..") {
		return ""
	}
	if _, err := c.repo.Git(ctx, nil, "fetch", "-q", "--no-tags", "--", c.spec.URL, "+"+name+":refs/jr2/base"); err != nil {
		return ""
	}
	tip, err := c.repo.Line(ctx, "rev-parse", "-q", "--verify", "refs/jr2/base^{commit}")
	if err != nil || !gitclean.IsSha(tip) {
		return ""
	}
	return tip
}

// importFromSandbox brings the commit sha, and every object it reaches that have does not, into
// the call's repository from the Sandbox's guest agent, as data.
func (c *call) importFromSandbox(ctx context.Context, sha string, have []string, deadline time.Duration) error {
	if !gitclean.IsSha(sha) {
		return &gitclean.ErrImport{Reason: fmt.Sprintf("%q is not a full commit id", sha)}
	}
	if kind, err := c.repo.Line(ctx, "cat-file", "-t", sha); err == nil && kind == "commit" {
		// The remote or the base holds it already: nothing of the Sandbox is read.
		return nil
	}
	read, cancel := context.WithTimeout(ctx, deadline)
	defer cancel()
	conn, err := c.r.Sandbox(read)
	if err != nil {
		return &gitclean.ErrImport{Reason: "the Sandbox's objects could not be read: " + guestwire.Words(err.Error(), 300)}
	}
	gitDir := guestwire.In(c.r.SandboxRoot, c.spec.Repo.GitDir)
	held, err := sandboxHolds(read, conn, gitDir, have)
	if err != nil {
		return c.readFailure(read, err)
	}
	var revs strings.Builder
	revs.WriteString(sha + "\n--not\n")
	for _, h := range held {
		revs.WriteString(h + "\n")
	}
	maxPack := c.r.MaxPack
	if maxPack <= 0 {
		maxPack = DefaultMaxPack
	}
	pack := filepath.Join(c.repo.Work, "in.pack")
	f, err := os.OpenFile(pack, os.O_CREATE|os.O_WRONLY|os.O_TRUNC|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	exit, err := conn.RunGit(read, guestwire.Git{GitDir: gitDir,
		Args:  []string{"pack-objects", "--revs", "--stdout", "-q"},
		Stdin: []byte(revs.String()), Stdout: f, MaxStdout: maxPack})
	if cerr := f.Close(); err == nil && cerr != nil {
		err = cerr
	}
	if err != nil {
		return c.readFailure(read, err)
	}
	if exit.Code != 0 || exit.Signal != "" {
		return &gitclean.ErrImport{Reason: "the Sandbox's git did not pack commit " + sha + ": " +
			guestwire.LastLine(exit.Stderr)}
	}
	in, err := os.Open(pack)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close(); _ = os.Remove(pack) }()
	if _, err := c.repo.Git(ctx, in, "index-pack", "--strict", "--stdin",
		"--max-input-size="+strconv.FormatInt(maxPack, 10)); err != nil {
		return &gitclean.ErrImport{Reason: "the Sandbox's objects were refused by `index-pack --strict`: " +
			guestwire.Words(lastLineOf(err), 300)}
	}
	if kind, err := c.repo.Line(ctx, "cat-file", "-t", sha); err != nil || kind != "commit" {
		return &gitclean.ErrImport{Reason: fmt.Sprintf("the Sandbox's objects do not hold commit %s", sha)}
	}
	args := append([]string{"rev-list", "--objects", sha, "--not"}, have...)
	if _, err := c.repo.Git(ctx, nil, args...); err != nil {
		return &gitclean.ErrImport{Reason: "the Sandbox's objects of " + sha + " are not connected"}
	}
	return nil
}

// readFailure is an import's error of the read from the Sandbox: always output.
func (c *call) readFailure(ctx context.Context, err error) error {
	var big *guestwire.ErrTooLarge
	switch {
	case errors.As(err, &big):
		return &gitclean.ErrImport{Reason: fmt.Sprintf("the Sandbox's objects of the push are more than %d bytes, "+
			"the bound of a push", big.Max)}
	case ctx.Err() != nil:
		return &gitclean.ErrImport{Reason: "reading the Sandbox's objects passed its deadline"}
	}
	return &gitclean.ErrImport{Reason: "the Sandbox's objects could not be read: " + guestwire.Words(err.Error(), 300)}
}

// sandboxHolds is each commit of have that the Sandbox's repository holds: `pack-objects` refuses a
// revision that it does not know. A lie here makes the pack larger or the import fail; it cannot
// put an object into the push that does not hash to its id.
func sandboxHolds(ctx context.Context, conn *guestwire.Conn, gitDir string, have []string) ([]string, error) {
	if len(have) == 0 {
		return nil, nil
	}
	var in strings.Builder
	for _, h := range have {
		in.WriteString(h + "\n")
	}
	var out bytes.Buffer
	exit, err := conn.RunGit(ctx, guestwire.Git{GitDir: gitDir, Args: []string{"cat-file", "--batch-check"},
		Stdin: []byte(in.String()), Stdout: &out, MaxStdout: int64(len(have)) * 128})
	if err != nil {
		return nil, err
	}
	if exit.Code != 0 {
		return nil, nil
	}
	var held []string
	for line := range strings.SplitSeq(out.String(), "\n") {
		f := strings.Fields(line)
		if len(f) == 3 && f[1] == "commit" && gitclean.IsSha(f[0]) {
			for _, h := range have {
				if h == f[0] {
					held = append(held, h)
				}
			}
		}
	}
	return held, nil
}

func lastLineOf(err error) string {
	var ge *gitclean.Error
	if errors.As(err, &ge) {
		lines := strings.Split(strings.TrimSpace(ge.Stderr), "\n")
		return lines[len(lines)-1]
	}
	return err.Error()
}

// lfsPastBound says why the LFS objects that a push must read from the Sandbox are past the bound
// of what one push reads from it (MaxPack, the bound of a Handoff, ADR-0080), or "". It sums the
// sizes that the pointers state, which the Sandbox wrote, so it holds before any read: each read is
// then bounded to its pointer's size.
func (c *call) lfsPastBound(need []lfsObject) string {
	most := c.r.MaxPack
	if most <= 0 {
		most = DefaultMaxPack
	}
	var sum int64
	for _, o := range need {
		if o.size > most-sum {
			if o.size > most {
				return fmt.Sprintf("the LFS object of %s is %d bytes, more than the %d bytes that a push reads "+
					"from the Sandbox (ADR-0080)", o.name(), o.size, most)
			}
			return fmt.Sprintf("the LFS objects that the server lacks are more than the %d bytes that a push reads "+
				"from the Sandbox (ADR-0080), at %s", most, o.name())
		}
		sum += o.size
	}
	return ""
}

// stageLFSFromSandbox copies one object that the server lacks into the call's own store, from the
// Agent's `<git dir>/lfs/objects` by the safe stream read of the Sandbox's guest agent: a regular
// file with one link, beneath the git dir with no link on the way, of the pointer's size, whose
// bytes hash to the oid.
func (c *call) stageLFSFromSandbox(ctx context.Context, o lfsObject) error {
	dst := filepath.Join(c.repo.Dir, lfsRel(o.oid))
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return fmt.Errorf("the LFS object of %s could not be staged: %w", o.name(), err)
	}
	why := c.copyLFSFromSandbox(ctx, o, dst)
	if why == nil {
		return nil
	}
	var mismatch *lfsMismatch
	if errors.As(why, &mismatch) {
		return fmt.Errorf("the LFS object of %s does not match its oid: %s, and the server lacks it", o.name(),
			mismatch.why)
	}
	if guestwire.Is(why, "ENOENT") {
		return fmt.Errorf("the LFS object of %s is not in the Agent's repository, and the server lacks it, so it "+
			"cannot be uploaded", o.name())
	}
	return fmt.Errorf("the LFS object of %s could not be read (the Agent's file: %s), and the server lacks it, so "+
		"it cannot be uploaded", o.name(), guestwire.Words(why.Error(), 300))
}

func (c *call) copyLFSFromSandbox(ctx context.Context, o lfsObject, dst string) error {
	conn, err := c.r.Sandbox(ctx)
	if err != nil {
		return err
	}
	root := guestwire.In(c.r.SandboxRoot, c.spec.Repo.GitDir)
	s, err := conn.OpenStream(ctx, root, path.Join("lfs", "objects", o.oid[0:2], o.oid[2:4], o.oid), o.size)
	if err != nil {
		if guestwire.Is(err, "ETOOLARGE") {
			return &lfsMismatch{why: fmt.Sprintf("its file holds more than the %d bytes the pointer says", o.size)}
		}
		return err
	}
	defer func() { _ = s.Close() }()
	if s.Links != 1 {
		return errors.New("refused: it has more than one link")
	}
	if s.Size != o.size {
		return &lfsMismatch{why: fmt.Sprintf("its file holds %d bytes, and the pointer says %d", s.Size, o.size)}
	}
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".in-")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	sum := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, sum), s)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	if n != o.size {
		return &lfsMismatch{why: fmt.Sprintf("its file holds %d bytes, and the pointer says %d", n, o.size)}
	}
	if got := hex.EncodeToString(sum.Sum(nil)); got != o.oid {
		return &lfsMismatch{why: "its bytes hash to " + short(got)}
	}
	return os.Rename(tmp.Name(), dst)
}
