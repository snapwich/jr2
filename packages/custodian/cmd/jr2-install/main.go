// jr2-install is the command of a Sandbox's init container (ADR-0037, ADR-0005): it fills the pod's
// volume `/opt/jr2` from the Kit image `jr2-guest`, and writes the trust files beside the guest
// agent (ADR-0059). The operator runs it as `jr2-install <volume>`: the converged ConfigMap's
// `kit.guest.install` is `["/jr2-install"]`, and the operator adds the volume's path.
//
// What it copies is each file under /opt/jr2-files of its own image (the guest agent, jr2-probe, a
// static git-lfs and ripgrep, jr2's git config), with the mode that every uid can use: 0755 for a
// file that the build made executable, else 0644, and 0755 for each folder. The Sandbox Image may
// run any uid (ADR-0037).
//
// The trust files, in <volume>/etc/ssl:
//
//	extra.crt   the user's caBundle (/etc/jr2/ca/ca.crt, when present) and the Sandbox's CA
//	bundle.crt  the roots (/etc/jr2/ca/roots.crt, which holds the roots and the caBundle; else the
//	            roots of this image and the caBundle) and the Sandbox's CA
//
// With the env JR2_SYSTEM_CERTS, the absolute path of a folder that the pod mounts as a whole
// volume, it also writes bundle.crt there as `ca-certificates.crt`, the name of a system store's
// bundle on Debian and Alpine, with the RHEL family's name, `ca-bundle.crt`, as a link to it. A
// container that mounts that folder on `/etc/ssl/certs` trusts the Sandbox's CA with no variable
// (ADR-0059).
//
// The Sandbox's CA is the env JR2_SANDBOX_CA: the PEM certificate that the operator read from the
// Custodian's `proxy` (`GET :8081/keys`). Each input is checked: only PEM CERTIFICATE blocks that
// parse, each file bounded in size. A value that fails a check ends the install with exit 1 and one
// log line (package logline), so the pod does not start with a trust that jr2 did not mean.
//
// Each file is written to a temporary name and then renamed, so a restart of the init container
// finds whole files only, and it never writes through a link that is in the volume.
package main

import (
	"bytes"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/snapwich/jr2/packages/custodian/internal/logline"
)

// The paths of the image and of the pod. Variables, so that a test can give its own.
var (
	srcDir    = "/opt/jr2-files"
	trustDir  = "/etc/jr2/ca"
	imageRoot = "/etc/ssl/certs/ca-certificates.crt"
)

// EnvSandboxCA is the env of the Sandbox's CA (packages/operator/internal/workspace: EnvSandboxCA).
const EnvSandboxCA = "JR2_SANDBOX_CA"

// EnvSystemCerts is the env of the folder that gets bundle.crt under a system store's names
// (packages/operator/internal/workspace: EnvSystemCerts). Absent: no such folder.
const EnvSystemCerts = "JR2_SYSTEM_CERTS"

// The names of the system's bundle in its folder: Debian's and Alpine's, which is the file, and
// the RHEL family's, which is a link to it.
const (
	SystemBundleName = "ca-certificates.crt"
	SystemBundleLink = "ca-bundle.crt"
)

// The bounds of what it reads: the Sandbox's CA is one certificate; the user's caBundle is some
// certificates; the roots are about 150 of them (about 220 KiB).
const (
	maxCA     = 64 << 10
	maxBundle = 1 << 20
	maxRoots  = 4 << 20
	maxFile   = 256 << 20
	maxFiles  = 256
)

func main() {
	os.Exit(run(os.Args[1:], os.Getenv, os.Stdout, os.Stderr))
}

func run(args []string, getenv func(string) string, stdout, stderr io.Writer) int {
	if len(args) != 1 || !filepath.IsAbs(args[0]) {
		_, _ = fmt.Fprintln(stderr, "usage: jr2-install <volume>, an absolute path")
		return 2
	}
	system := getenv(EnvSystemCerts)
	if system != "" && !filepath.IsAbs(system) {
		logline.Write(stderr, "install", "action", "exit", "step", "config", "env", EnvSystemCerts, "value", system,
			"msg", "the value must be an absolute path")
		return 2
	}
	if err := install(args[0], system, getenv(EnvSandboxCA), stdout); err != nil {
		logline.Write(stderr, "install", "action", "exit", "step", "install", "error", err)
		return 1
	}
	return 0
}

func install(dest, system, sandboxCA string, stdout io.Writer) error {
	info, err := os.Lstat(dest)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("%s is not a folder", dest)
	}
	// The trust inputs first: a wrong input stops the install before it writes anything.
	ca, err := certificates(EnvSandboxCA, []byte(sandboxCA), maxCA)
	if err != nil {
		return err
	}
	if len(ca) == 0 {
		return fmt.Errorf("%s is not set: the Sandbox needs its CA (ADR-0059)", EnvSandboxCA)
	}
	user, err := optionalFile(filepath.Join(trustDir, "ca.crt"), maxBundle)
	if err != nil {
		return err
	}
	roots, err := optionalFile(filepath.Join(trustDir, "roots.crt"), maxRoots)
	if err != nil {
		return err
	}
	if roots == nil {
		// No `jr2-ca` with roots: this image's own roots, and the caBundle after them.
		if roots, err = optionalFile(imageRoot, maxRoots); err != nil {
			return err
		}
		roots = append(roots, user...)
	}

	n, err := copyTree(dest)
	if err != nil {
		return err
	}
	ssl := filepath.Join(dest, "etc", "ssl")
	if err := mkdir(ssl); err != nil {
		return err
	}
	if err := writeFile(filepath.Join(ssl, "extra.crt"), join(user, ca), 0o644); err != nil {
		return err
	}
	if err := writeFile(filepath.Join(ssl, "bundle.crt"), join(roots, ca), 0o644); err != nil {
		return err
	}
	if system != "" {
		if err := writeFile(filepath.Join(system, SystemBundleName), join(roots, ca), 0o644); err != nil {
			return err
		}
		// A restart of the init container finds the link of the first run: make it again.
		link := filepath.Join(system, SystemBundleLink)
		if err := os.Remove(link); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		if err := os.Symlink(SystemBundleName, link); err != nil {
			return err
		}
	}
	// The certificates are counted in each file: extra.crt and bundle.crt.
	logline.Write(stdout, "install", "action", "install", "files", n, "folder", dest,
		"extra_crt", len(user)+len(ca), "bundle_crt", len(roots)+len(ca))
	return nil
}

// certificates reads PEM CERTIFICATE blocks, each one that parses, and nothing else: text between
// the blocks is dropped, and a block of another type is an error.
func certificates(what string, data []byte, limit int) ([][]byte, error) {
	if len(data) > limit {
		return nil, fmt.Errorf("%s is %d bytes, above %d", what, len(data), limit)
	}
	var out [][]byte
	rest := data
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		if block.Type != "CERTIFICATE" || len(block.Headers) > 0 {
			return nil, fmt.Errorf("%s holds a PEM block that is not a CERTIFICATE", what)
		}
		if _, err := x509.ParseCertificate(block.Bytes); err != nil {
			return nil, fmt.Errorf("%s holds a certificate that does not parse: %v", what, err)
		}
		out = append(out, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: block.Bytes}))
	}
	if len(out) == 0 && len(bytes.TrimSpace(data)) > 0 {
		return nil, fmt.Errorf("%s holds no PEM certificate", what)
	}
	return out, nil
}

// optionalFile reads the certificates of a file that may be absent. A ConfigMap volume makes each
// key a link, so a link is followed here; the file is jr2's own (`jr2-ca`, or the image's roots).
func optionalFile(path string, limit int) ([][]byte, error) {
	f, err := os.Open(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, int64(limit)+1))
	if err != nil {
		return nil, err
	}
	return certificates(path, data, limit)
}

func join(parts ...[][]byte) []byte {
	var b bytes.Buffer
	for _, p := range parts {
		for _, c := range p {
			b.Write(c)
		}
	}
	return b.Bytes()
}

// copyTree copies each folder and regular file of srcDir into dest. The image is jr2's own, so
// any other kind of entry there is a fault of its build.
func copyTree(dest string) (int, error) {
	n := 0
	err := filepath.WalkDir(srcDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dest, rel)
		switch {
		case d.IsDir():
			if rel == "." {
				return nil
			}
			return mkdir(target)
		case d.Type().IsRegular():
			n++
			if n > maxFiles {
				return fmt.Errorf("%s holds more than %d files", srcDir, maxFiles)
			}
			info, err := d.Info()
			if err != nil {
				return err
			}
			mode := os.FileMode(0o644)
			if info.Mode()&0o111 != 0 {
				mode = 0o755
			}
			f, err := os.Open(path)
			if err != nil {
				return err
			}
			defer func() { _ = f.Close() }()
			data, err := io.ReadAll(io.LimitReader(f, maxFile+1))
			if err != nil {
				return err
			}
			if len(data) > maxFile {
				return fmt.Errorf("%s is above %d bytes", path, maxFile)
			}
			return writeFile(target, data, mode)
		default:
			return fmt.Errorf("%s is not a folder or a regular file", path)
		}
	})
	return n, err
}

// mkdir makes a folder of mode 0755, and refuses a link or a file in its place.
func mkdir(path string) error {
	info, err := os.Lstat(path)
	if err == nil {
		if !info.IsDir() {
			return fmt.Errorf("%s is in the volume and is not a folder", path)
		}
		return os.Chmod(path, 0o755)
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := os.Mkdir(path, 0o755); err != nil {
		return err
	}
	// The umask can take bits away at the make.
	return os.Chmod(path, 0o755)
}

// writeFile writes a new file beside path and renames it over path. A rename replaces a link at
// path, and never writes through it.
func writeFile(path string, data []byte, mode os.FileMode) error {
	dir, base := filepath.Split(path)
	tmp := filepath.Join(dir, ".jr2-install-"+base)
	_ = os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Chmod(mode); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
