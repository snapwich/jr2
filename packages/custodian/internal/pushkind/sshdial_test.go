package pushkind

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/gitclean"
	"github.com/snapwich/jr2/packages/custodian/internal/secrets"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// banners is a listener on loopback that answers each connection as an ssh server starts, and
// keeps the first line that the client sends: ssh's own banner.
type banners struct {
	ln   net.Listener
	mu   sync.Mutex
	seen []string
}

func newBanners(t *testing.T) *banners {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	b := &banners{ln: ln}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = conn.Close() }()
				_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
				_, _ = io.WriteString(conn, "SSH-2.0-jr2test\r\n")
				line, _ := bufio.NewReader(conn).ReadString('\n')
				b.mu.Lock()
				b.seen = append(b.seen, strings.TrimSpace(line))
				b.mu.Unlock()
			}()
		}
	}()
	return b
}

func (b *banners) lines() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.seen...)
}

func (b *banners) port() string {
	_, p, _ := net.SplitHostPort(b.ln.Addr().String())
	return p
}

// sshFixture is a push fixture with an ssh push credential and the host's real ssh.
func sshFixture(t *testing.T) *fixture {
	t.Helper()
	if _, err := gitclean.Look("ssh"); err != nil {
		t.Skip("no ssh in " + gitclean.Path)
	}
	f := newFixture(t, "")
	dir := filepath.Join(f.runner.GitRoot, "push")
	for name, body := range map[string]string{secrets.PushKeyFile: "not a key\n", secrets.KnownHostsFile: ""} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o400); err != nil {
			t.Fatal(err)
		}
	}
	f.runner.Config.Git[0].Push = &secrets.GitAuth{SSHKey: "push"}
	f.pod.Commit("one", map[string]string{"a.txt": "a\n"})
	return f
}

// ssh reaches its server through the Effector's binary as its ProxyCommand: the server gets ssh's
// banner over the dial of ssh-dial. It is not a real ssh server, so the push is rejected.
func TestAnSSHPushConnectsThroughTheEffectorsProxyCommand(t *testing.T) {
	f := sshFixture(t)
	b := newBanners(t)
	req := f.request(false, nil)
	req.Push.URL = "ssh://git@127.0.0.1:" + b.port() + "/app.git"
	out := f.runner.Run(t.Context(), req)
	if out.Outcome != wire.OutcomeRejected {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	seen := b.lines()
	if len(seen) == 0 || !strings.HasPrefix(seen[0], "SSH-2.0-") {
		t.Fatalf("the server got %q; reason %q", seen, out.Reason)
	}
}

// ssh does not dial for itself: a dial of loopback, which the guard always refuses, reaches no
// server, and the push's reason names the guard's reason.
func TestTheGuardJudgesTheDialOfAnSSHPush(t *testing.T) {
	f := sshFixture(t)
	f.runner.Guard = nil
	// ssh-dial runs as the test binary under its own name: no exemption.
	f.runner.Helper = os.Args[0]
	b := newBanners(t)
	req := f.request(false, nil)
	req.Push.URL = "ssh://git@127.0.0.1:" + b.port() + "/app.git"
	out := f.runner.Run(t.Context(), req)
	if out.Outcome != wire.OutcomeRejected || out.Push.Stage != "fetch" {
		t.Fatalf("got %+v %+v", out, out.Push)
	}
	if !strings.Contains(out.Reason, "the dial guard refuses 127.0.0.1 (loopback)") {
		t.Fatalf("the reason does not name the guard: %q", out.Reason)
	}
	time.Sleep(100 * time.Millisecond)
	if seen := b.lines(); len(seen) != 0 {
		t.Fatalf("the server got %q", seen)
	}
}

// ssh-dial judges each dial as the connector does: a private address only for the host that
// --exact names, never loopback without the test's exemption (the seam of sshDial); it carries the
// bytes both ways.
func TestSSHDialCarriesOnlyWhatTheGuardPermits(t *testing.T) {
	lookup := func(_ context.Context, host string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("10.255.255.1")}, nil
	}
	var stderr bytes.Buffer
	if code := sshDial([]string{"--", "inner.example.com", "22"}, strings.NewReader(""), io.Discard, &stderr,
		lookup, nil); code != 1 || !strings.Contains(stderr.String(), "the dial guard refuses 10.255.255.1 (private)") {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	stderr.Reset()
	if code := sshDial([]string{"--exact", "git.example.com", "--", "inner.example.com", "22"},
		strings.NewReader(""), io.Discard, &stderr, lookup, nil); code != 1 ||
		!strings.Contains(stderr.String(), "private") {
		t.Fatalf("a host that --exact does not name: exit %d: %s", code, stderr.String())
	}
	stderr.Reset()
	if code := sshDial([]string{"--cluster", "203.0.113.0/24", "--", "203.0.113.7", "22"},
		strings.NewReader(""), io.Discard, &stderr, lookup, nil); code != 1 ||
		!strings.Contains(stderr.String(), "the dial guard refuses 203.0.113.7 (cluster)") {
		t.Fatalf("a range of the cluster: exit %d: %s", code, stderr.String())
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		_, _ = io.Copy(conn, conn)
		_ = conn.Close()
	}()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	stderr.Reset()
	if code := sshDial([]string{"--", "127.0.0.1", port}, strings.NewReader("x"), io.Discard, &stderr,
		lookup, nil); code != 1 || !strings.Contains(stderr.String(), "(loopback)") {
		t.Fatalf("loopback: exit %d: %s", code, stderr.String())
	}
	var out bytes.Buffer
	stderr.Reset()
	if code := sshDial([]string{"--", "127.0.0.1", port}, strings.NewReader("both ways\n"), &out, &stderr, lookup,
		loopback); code != 0 || out.String() != "both ways\n" {
		t.Fatalf("exit %d, %q: %s", code, out.String(), stderr.String())
	}
}

// The exemption of the guard is a seam of the tests, never an option of the product's binary: a
// caller in the pod that can run `ssh-dial` cannot give one.
func TestSSHDialHasNoExemptOption(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	var stderr bytes.Buffer
	if code := SSHDial([]string{"--exempt", "127.0.0.0/8", "--", "127.0.0.1", port}, strings.NewReader(""),
		io.Discard, &stderr); code != 2 || !strings.Contains(stderr.String(), "flag provided but not defined: -exempt") {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
}

// The host of an ssh push url is checked as git reads it: git percent-decodes an `ssh://` url, and
// ssh puts the host into its ProxyCommand. A host that is not a plain name or an IP address with
// no zone, after the decode, is refused before any ssh starts. A url that Go's parser refuses is
// refused as a scheme that jr2 does not push over, before any ssh too.
func TestAnSSHHostIsCheckedAfterItsPercentDecode(t *testing.T) {
	const notAHost, notAScheme = "not a host name", "scheme is not one jr2 pushes over"
	for i, tc := range []struct{ url, why string }{
		{"ssh://git@[fe80::1%25eth0]/app.git", notAHost},
		{"ssh://git@[::1%25lo]:22/app.git", notAHost},
		{"ssh://git@-oProxyCommand=x/app.git", notAHost},
		{"git@a$(id).example:app.git", notAHost},
		{"git@[fe80::1%eth0]:app.git", notAHost},
		{"ssh://git@evil%27%3Btouch%20pwned%3B%27.example/app.git", notAScheme},
		{"ssh://git@%5Bfe80::1%25eth0%5D/app.git", notAScheme},
		// git decodes the whole url and then cuts the host at the first `/`: ssh gets the host `a';x`.
		{"ssh://a%27%3Bx%2F@lfs-host.test/app.git", notAHost},
		// An encoded `@` or `:` in the user moves the split of git and ssh: it is refused.
		{"ssh://git%40evil@lfs-host.test/app.git", notAHost},
		{"ssh://git%3Aevil@lfs-host.test/app.git", notAHost},
		// git drops the characters after `]`; Go's parser refuses them, and sshHost does too.
		{"ssh://git@[::1]junk:22/app.git", notAScheme},
		{"ssh://git@lfs-host.test/app.git", ""},
		{"ssh://git@[2001:db8::1]:22/app.git", ""},
		{"git@lfs-host.test:app.git", ""},
	} {
		t.Run(strconv.Itoa(i), func(t *testing.T) {
			f := lfsFixture(t, "")
			log := sshServerTools(t, sshServer{})
			f.pod.Commit("one", map[string]string{"a.txt": "a\n"})
			req := sshPush(t, f)
			req.Push.URL = tc.url
			out := f.runner.Run(t.Context(), req)
			raw, _ := os.ReadFile(log)
			if tc.why == "" {
				if strings.Contains(out.Reason, notAHost) || len(raw) == 0 {
					t.Fatalf("%s: a good host was refused, or ssh did not start: %+v; ssh log %q", tc.url, out, raw)
				}
				return
			}
			if out.Outcome != wire.OutcomeRejected || out.Push.Stage != "push" || !strings.Contains(out.Reason, tc.why) {
				t.Fatalf("%s: got %+v %+v", tc.url, out, out.Push)
			}
			if len(raw) != 0 {
				t.Fatalf("%s: ssh started: %s", tc.url, raw)
			}
		})
	}
}

// sshHost itself refuses characters after a bracketed host, and an authority that encodes a
// character at which git or ssh splits the url; it answers the host that ssh gets.
func TestSSHHostSplitsAsGitAndSSHDo(t *testing.T) {
	for _, tc := range []struct{ url, host string }{
		{"ssh://git@[::1]junk:22/app.git", ""},
		{"ssh://git@[::1]junk/app.git", ""},
		{"ssh://git@[::1/app.git", ""},
		{"ssh://a%27%3Bx%2F@lfs-host.test/app.git", ""},
		{"ssh://git%40evil@lfs-host.test/app.git", ""},
		{"ssh://git@lfs-host.test%3A2222/app.git", ""},
		{"ssh://git@%5B::1%5D/app.git", ""},
		{"ssh://git@[::1]:22/app.git", "::1"},
		{"ssh://git@[::1]/app.git", "::1"},
		{"ssh://us%65r@lfs-host.test:22/app.git", "lfs-host.test"},
		{"ssh://git@lfs-h%6Fst.test/app.git", "lfs-host.test"},
		{"git@lfs-host.test:app.git", "lfs-host.test"},
	} {
		got, err := sshHost(tc.url)
		if tc.host == "" && err == nil {
			t.Errorf("%s: got %q, want a refusal", tc.url, got)
		}
		if tc.host != "" && (err != nil || got != tc.host) {
			t.Errorf("%s: got %q %v, want %q", tc.url, got, err, tc.host)
		}
	}
}
