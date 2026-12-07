package pushkind

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"

	"github.com/snapwich/jr2/effector/internal/dialguard"
)

// SSHDialCommand is the subcommand of the Effector's binary that ssh runs as its ProxyCommand
// (ADR-0068): ssh does not dial for itself, and the dial guard judges its dial.
const SSHDialCommand = "ssh-dial"

// sshDialPrefix starts each line that ssh-dial writes to ssh's stderr.
const sshDialPrefix = "jr2 ssh-dial:"

// SSHDial is the ProxyCommand of each ssh that a push starts: it connects stdin and stdout to
// host:port through the dial guard, and ends when either side ends. Its arguments:
//
//	ssh-dial [--exact HOST] [--cluster CIDR]... [--exempt CIDR]... -- HOST PORT
//
// --exact names the host that the config names exactly (the push url's own host, ADR-0059):
// only a dial for it may reach a private address. --cluster is a range of the cluster
// (dialguard.Guard.Cluster), and --exempt a test's seam (dialguard.Guard.TestExempt), which only a
// test's Runner sets. The name is looked up as it is written (dialguard.SystemLookup). A refused
// dial writes the guard's reason to stderr, which ssh copies into its own: the push's reason
// names it.
func SSHDial(args []string, stdin io.Reader, stdout io.Writer, stderr io.Writer) int {
	return sshDial(args, stdin, stdout, stderr, dialguard.SystemLookup)
}

func sshDial(args []string, stdin io.Reader, stdout, stderr io.Writer, lookup dialguard.Lookup) int {
	fs := flag.NewFlagSet(SSHDialCommand, flag.ContinueOnError)
	fs.SetOutput(stderr)
	exact := fs.String("exact", "", "the host that the config names exactly")
	g := &dialguard.Guard{}
	fs.Func("cluster", "a range of the cluster", prefixInto(&g.Cluster))
	fs.Func("exempt", "an exempt range (tests alone)", prefixInto(&g.TestExempt))
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() != 2 {
		_, _ = fmt.Fprintln(stderr, "jr2 ssh-dial: usage: ssh-dial [--exact HOST] [--cluster CIDR]... -- HOST PORT")
		return 2
	}
	host, rawPort := fs.Arg(0), fs.Arg(1)
	port, err := strconv.Atoi(rawPort)
	if err != nil || port < 1 || port > 65535 || host == "" || strings.HasPrefix(host, "-") {
		_, _ = fmt.Fprintf(stderr, "jr2 ssh-dial: %q %q is not a host and a port\n", host, rawPort)
		return 2
	}
	named := *exact != "" && strings.EqualFold(strings.Trim(host, "[]"), *exact)
	conn, err := g.Dial(context.Background(), lookup, strings.Trim(host, "[]"), port, named)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, sshDialPrefix+" connect to host %s port %d: %v\n", host, port, err)
		return 1
	}
	defer func() { _ = conn.Close() }()
	var once sync.Once
	done := make(chan struct{})
	end := func() { once.Do(func() { close(done) }) }
	go func() {
		_, _ = io.Copy(conn, stdin)
		// ssh closed its end: the remote gets the end of the stream, and its answer still comes.
		if tc, ok := conn.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		} else {
			end()
		}
	}()
	go func() {
		_, _ = io.Copy(stdout, conn)
		end()
	}()
	<-done
	return 0
}

func prefixInto(list *[]netip.Prefix) func(string) error {
	return func(s string) error {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return errors.New("not a CIDR")
		}
		*list = append(*list, p.Masked())
		return nil
	}
}

// sshDialArgs are the ProxyCommand's words after the program: the guard's ranges and the push
// url's own host, then ssh's %h and %p. Each word is one that the shell reads as itself: the host
// is a plain name (hostName), a range holds no character of the shell, and %h is quoted (the push
// url holds no quote: configure refuses one).
func (c *call) sshDialArgs() string {
	words := []string{SSHDialCommand}
	if _, host, ok := lfsURLParts(strings.TrimSpace(c.spec.URL)); ok && hostName.MatchString(host) {
		words = append(words, "--exact", host)
	}
	if g := c.r.Guard; g != nil {
		for _, p := range g.Cluster {
			words = append(words, "--cluster", p.String())
		}
		for _, p := range g.TestExempt {
			words = append(words, "--exempt", p.String())
		}
	}
	return strings.Join(append(words, "--", "'%h'", "%p"), " ")
}
