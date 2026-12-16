package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func cert(t *testing.T, name string) string {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: name},
		NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

// image makes the image's files and trust folder in a temporary root, and points the program at them.
func image(t *testing.T, trust map[string]string) string {
	t.Helper()
	root := t.TempDir()
	srcDir, trustDir, imageRoot = filepath.Join(root, "files"), filepath.Join(root, "ca"), filepath.Join(root, "roots.crt")
	for path, mode := range map[string]os.FileMode{"bin/jr2-guest": 0o700, "bin/git-lfs": 0o755, "etc/gitconfig": 0o600} {
		p := filepath.Join(srcDir, path)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(path), mode); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(trustDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, body := range trust {
		if err := os.WriteFile(filepath.Join(trustDir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	dest := filepath.Join(root, "opt-jr2")
	if err := os.Mkdir(dest, 0o777); err != nil {
		t.Fatal(err)
	}
	return dest
}

func call(dest, ca string) (int, string) {
	var out, errb bytes.Buffer
	code := run([]string{dest}, func(k string) string {
		if k == EnvSandboxCA {
			return ca
		}
		return ""
	}, &out, &errb)
	return code, errb.String()
}

func mode(t *testing.T, path string) os.FileMode {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode().Perm()
}

func read(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestItCopiesTheFilesReadableByEachUidAndWritesTheTrustFiles(t *testing.T) {
	sandboxCA, user, roots := cert(t, "sandbox"), cert(t, "user"), cert(t, "root")
	dest := image(t, map[string]string{"ca.crt": "# a comment\n" + user, "roots.crt": roots + user})
	if code, msg := call(dest, sandboxCA); code != 0 {
		t.Fatalf("exit %d %s", code, msg)
	}
	if m := mode(t, filepath.Join(dest, "bin", "jr2-guest")); m != 0o755 {
		t.Errorf("an executable is %o, want 755", m)
	}
	if m := mode(t, filepath.Join(dest, "etc", "gitconfig")); m != 0o644 {
		t.Errorf("a file is %o, want 644", m)
	}
	if m := mode(t, filepath.Join(dest, "bin")); m != 0o755 {
		t.Errorf("a folder is %o, want 755", m)
	}
	if got := read(t, filepath.Join(dest, "etc", "ssl", "extra.crt")); got != user+sandboxCA {
		t.Errorf("extra.crt is the caBundle and the Sandbox's CA, got\n%s", got)
	}
	if got := read(t, filepath.Join(dest, "etc", "ssl", "bundle.crt")); got != roots+user+sandboxCA {
		t.Errorf("bundle.crt is roots.crt and the Sandbox's CA, got\n%s", got)
	}
	// A second run (a restart of the init container) gives the same files.
	if code, msg := call(dest, sandboxCA); code != 0 {
		t.Fatalf("again: exit %d %s", code, msg)
	}
}

func TestWithNoTrustConfigMapTheImagesRootsServe(t *testing.T) {
	sandboxCA, root := cert(t, "sandbox"), cert(t, "image-root")
	dest := image(t, nil)
	if err := os.WriteFile(imageRoot, []byte(root), 0o600); err != nil {
		t.Fatal(err)
	}
	if code, msg := call(dest, sandboxCA); code != 0 {
		t.Fatalf("exit %d %s", code, msg)
	}
	if got := read(t, filepath.Join(dest, "etc", "ssl", "bundle.crt")); got != root+sandboxCA {
		t.Errorf("bundle.crt: %s", got)
	}
	if got := read(t, filepath.Join(dest, "etc", "ssl", "extra.crt")); got != sandboxCA {
		t.Errorf("extra.crt: %s", got)
	}
}

func TestItRefusesAWrongInputAndWritesNothing(t *testing.T) {
	good := cert(t, "sandbox")
	key := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: []byte("x")}))
	bad := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("not der")}))
	for name, ca := range map[string]string{
		"no CA":       "",
		"a key":       key,
		"bad DER":     bad,
		"no PEM":      "hello",
		"above bound": strings.Repeat(good, maxCA/len(good)+1),
	} {
		dest := image(t, nil)
		if code, _ := call(dest, ca); code != 1 {
			t.Errorf("%s: exit %d, want 1", name, code)
		}
		if entries, _ := os.ReadDir(dest); len(entries) != 0 {
			t.Errorf("%s: it wrote %d entries", name, len(entries))
		}
	}
	dest := image(t, map[string]string{"ca.crt": key})
	if code, msg := call(dest, good); code != 1 || !strings.HasPrefix(msg, "jr2.install action=exit step=install error=") ||
		!strings.Contains(msg, "ca.crt") {
		t.Errorf("a key in ca.crt: exit %d %q", code, msg)
	}
}

func TestItNeverWritesThroughALinkInTheVolume(t *testing.T) {
	dest := image(t, nil)
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(outside, []byte("kept"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dest, "etc"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dest, "etc", "gitconfig")); err != nil {
		t.Fatal(err)
	}
	if code, msg := call(dest, cert(t, "sandbox")); code != 0 {
		t.Fatalf("exit %d %s", code, msg)
	}
	if read(t, outside) != "kept" {
		t.Error("the file behind the link changed")
	}
	if info, _ := os.Lstat(filepath.Join(dest, "etc", "gitconfig")); info.Mode()&os.ModeSymlink != 0 {
		t.Error("the link is still there")
	}
	// A link in place of a folder is refused.
	dest = image(t, nil)
	if err := os.Symlink(t.TempDir(), filepath.Join(dest, "bin")); err != nil {
		t.Fatal(err)
	}
	if code, _ := call(dest, cert(t, "sandbox")); code != 1 {
		t.Errorf("a link for a folder: exit %d, want 1", code)
	}
}

func TestAWrongCall(t *testing.T) {
	var out, errb bytes.Buffer
	for _, args := range [][]string{nil, {"rel"}, {"/a", "/b"}} {
		if code := run(args, func(string) string { return "" }, &out, &errb); code != 2 {
			t.Errorf("%v: exit %d, want 2", args, code)
		}
	}
}

// With JR2_SYSTEM_CERTS, the folder gets bundle.crt under the two names of a system store (the
// RHEL family's name is a link, and a second run makes it again), so a
// container that mounts it on /etc/ssl/certs trusts the Sandbox's CA with no variable (ADR-0059).
func TestItWritesTheSystemStoreFolder(t *testing.T) {
	sandboxCA, user, roots := cert(t, "sandbox"), cert(t, "user"), cert(t, "root")
	dest := image(t, map[string]string{"ca.crt": user, "roots.crt": roots + user})
	system := t.TempDir()
	env := func(k string) string {
		return map[string]string{EnvSandboxCA: sandboxCA, EnvSystemCerts: system}[k]
	}
	var out, errb bytes.Buffer
	if code := run([]string{dest}, env, &out, &errb); code != 0 {
		t.Fatalf("exit %d %s", code, errb.String())
	}
	if !strings.HasPrefix(out.String(), "jr2.install action=install files=") {
		t.Errorf("stdout: %q", out.String())
	}
	if code := run([]string{dest}, env, &out, &errb); code != 0 {
		t.Fatalf("a second run: exit %d %s", code, errb.String())
	}
	want := read(t, filepath.Join(dest, "etc", "ssl", "bundle.crt"))
	for _, name := range []string{SystemBundleName, SystemBundleLink} {
		if got := read(t, filepath.Join(system, name)); got != want || got != roots+user+sandboxCA {
			t.Errorf("%s is bundle.crt, got\n%s", name, got)
		}
	}
	if to, err := os.Readlink(filepath.Join(system, SystemBundleLink)); err != nil || to != SystemBundleName {
		t.Errorf("%s is a link to %s: %q %v", SystemBundleLink, SystemBundleName, to, err)
	}
	env = func(k string) string { return map[string]string{EnvSandboxCA: sandboxCA, EnvSystemCerts: "certs"}[k] }
	errb.Reset()
	if code := run([]string{dest}, env, &out, &errb); code != 2 ||
		errb.String() != "jr2.install action=exit step=config env=JR2_SYSTEM_CERTS value=certs msg=\"the value must be an absolute path\"\n" {
		t.Errorf("a path that is not absolute: exit %d %q", code, errb.String())
	}
}
