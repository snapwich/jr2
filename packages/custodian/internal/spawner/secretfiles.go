package spawner

// What the guest agent of a Command pod reads from the pod's secret files (ADR-0068): a variable of a Spawn, and a
// part of the text of a FillFile. The Effector sends the name of a secret, and no answer holds its value.

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/snapwich/jr2/packages/custodian/internal/guestpb"
)

// maxSecretFile is the most bytes of one secret file that `secret_env` or a FillFile reads.
const maxSecretFile = 1 << 20

// secretEnv is the env entries of a Spawn's `secret_env`, read from the files of dir. The definition's limits hold
// each name of a file to one name in dir.
func secretEnv(dir string, refs map[string]*guestpb.SecretRef, plain map[string]string) ([]string, error) {
	if len(refs) == 0 {
		return nil, nil
	}
	if dir == "" {
		// Only a Command pod's guest agent reads secret files.
		const what = "secret_env (this guest agent holds no secret file)"
		return nil, &os.PathError{Op: opSpawn, Path: what, Err: syscall.EINVAL}
	}
	out := make([]string, 0, len(refs))
	for name, ref := range refs {
		if _, both := plain[name]; both {
			return nil, &os.PathError{Op: opSpawn, Path: name, Err: syscall.EINVAL}
		}
		_, asPath := ref.GetGive().(*guestpb.SecretRef_PathOf)
		file := filepath.Join(dir, ref.GetValueOf()+ref.GetPathOf())
		value, err := readSecret(file)
		if err != nil {
			return nil, err
		}
		if asPath {
			value = file
		}
		out = append(out, name+"="+value)
	}
	return out, nil
}

// readSecret reads one secret file, at most maxSecretFile bytes, with one trailing newline off, as
// the Effector and `proxy` read theirs (ADR-0068). A Secret volume's file is a link through
// `..data`, so the last part may be a link.
func readSecret(file string) (string, error) {
	f, err := os.Open(file)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	raw, err := io.ReadAll(io.LimitReader(f, maxSecretFile+1))
	if err != nil {
		return "", err
	}
	if len(raw) > maxSecretFile || bytes.IndexByte(raw, 0) >= 0 {
		return "", &os.PathError{Op: opSpawn, Path: file, Err: syscall.EINVAL}
	}
	v := string(raw)
	if t, ok := strings.CutSuffix(v, "\r\n"); ok {
		v = t
	} else {
		v = strings.TrimSuffix(v, "\n")
	}
	return v, nil
}

// The mode of a file that a FillFile makes, and the most bytes of its literal text (guest.proto).
const (
	fillMode    = 0o644
	maxFillText = 1 << 20
)

// fillFile makes one new file of the parts of f, where a secret is a name whose value comes from the files of dir. A
// refusal says which secret or which path, and holds no value and no size. A fill that fails leaves no file.
func fillFile(dir string, f *guestpb.FillFile) *safeError {
	const op = opFillFile
	root, rel := f.GetRoot(), f.GetPath()
	if dir == "" {
		return refuse(codeInvalid, "%s: this guest agent holds no secret file: only a Command pod's fills a file", op)
	}
	text := 0
	for _, part := range f.GetParts() {
		text += len(part.GetText())
	}
	if text > maxFillText {
		return refuse(codeInvalid, "%s %s/%s: the parts hold more than %d bytes of text", op, root, rel, maxFillText)
	}
	file, serr := createBeneath(op, root, rel, fillMode)
	if serr != nil {
		return serr
	}
	defer file.release()
	// The umask can take bits away at the make.
	if err := syscall.Fchmod(file.fd, fillMode); err != nil {
		return words(op, root, rel, err)
	}
	for _, part := range f.GetParts() {
		value := part.GetText()
		if _, secret := part.GetPart().(*guestpb.FillPart_Secret); secret {
			var err error
			if value, err = readSecret(filepath.Join(dir, part.GetSecret())); err != nil {
				return words(op, root, rel+": the secret "+part.GetSecret(), unwrapErrno(err))
			}
		}
		if _, err := file.write([]byte(value)); err != nil {
			return words(op, root, rel, err)
		}
	}
	if err := file.keep(); err != nil {
		return words(op, root, rel, err)
	}
	return nil
}
