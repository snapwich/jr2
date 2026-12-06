// The Effector (ADR-0068): jr2's own process, which runs for a Machine the Effects that hold an
// Effect secret. With JR2_PLACEMENT set it is the `effector` container of a Custodian, with mutual
// TLS to the Orchestrator and a connection from the Sandbox's guest agent (custodian.go). Without
// it, it is the old composition below: the Instance Effector in the jr2-harness Kit image, a
// Sandbox Effector in the author's image beside the Agent in its Sandbox pod, with signed requests.
//
// Its env names only where its own mount holds things — never a value:
//
//	JR2_EFFECTOR_PORT     the listen port (default 8082)
//	JR2_EFFECTOR_KEY      the placement's signing key file (default /run/jr2/effector/key)
//	JR2_EFFECTOR_CONFIG   the targets jr2 up wrote (default /run/jr2/effector/effector.json)
//	JR2_EFFECTOR_SECRETS  the Effect secrets, one file each (default /run/jr2/secrets)
//	JR2_CA_FILE           the instance's caBundle, trusted beside the system roots (optional)
//	JR2_EFFECTOR_WORK     a Sandbox Effector's read-only view of the Agent's /work (unset: none)
//	JR2_EFFECTOR_REPOS    the node's Repo caches, read-only (default /repos)
//	JR2_EFFECTOR_GIT      the git credentials a push spends, a directory each (default /run/jr2/git)
//	JR2_EFFECTOR_SCRATCH  this Effector's own writable scratch (default $HOME)
//	JR2_EFFECTOR_DRAIN_SECONDS  how long a stopping replica waits for its Effects (default 30)
//	POD_NAME, POD_IP      the replica's name and address (the downward API)
//	NODE_NAME             the node the pod runs on (the downward API), for the Landlock refusal
//
// `effector git-credential get` is git's credential helper for a token push (package pushkind).
// `effector keep -- <path> <argv...>` is one credentialed command's own subreaper, between the
// Effector and the confiner (package reaper, ADR-0068 rule 1).
// `effector confine <rules> -- <path> <argv...>` is a confiner: it restricts itself with Landlock
// and execs argv (package confine) — a credentialed command's child (ADR-0068), and each process
// the Harness of a Sandbox starts in /work (ADR-0076).
// `effector probe` is the Landlock probe of a process that confines (ADR-0077): it says the ABI and
// exits 0, or says why the kernel offers none and exits 1. The Harness of a Sandbox runs it at start.
// `effector nocore -- <path> <argv...>` starts the Harness with no core file (ADR-0076): a signal
// from a confined child must not dump the Harness's Stand-ins where the child can read them.
// `effector harness-rules --deny <path> [--deny <path>]...` writes the rules of the Harness's domain
// (confine.ForHarness, ADR-0076): every right on every path but the denied ones, each argument ended
// by NUL, in confine's format.
// `effector healthcheck <url>` is the exec readiness probe of a container on the Fence (ADR-0084):
// one GET with a 1 s timeout, exit 0 on a 2xx status. The kubelet's HTTP and TCP probes reach no
// pod there.
// `effector relay <host:port>` is the pod's half of `jr2 workspace forward` (ADR-0009): it joins its
// stdin and stdout to one TCP connection to <host:port>. The CLI runs it by `kubectl exec -i` in the
// Harness container, once for each connection, so the forward reaches a listener in the pod in each
// Isolation case (ADR-0085).
// `effector spawner` is the one process of that domain that the Harness talks to (package spawner,
// ADR-0076): it starts each process that a model drives and does each file tool's I/O, over frames
// on its stdin and stdout, which must be sockets. The Harness starts it confined:
// `effector confine <harness-rules> -- effector spawner`.
//
// The Effector is the child subreaper of its container (PR_SET_CHILD_SUBREAPER): every process an
// Effect starts is ended before the Effect settles, a `setsid` escapee included (package reaper,
// ADR-0068 rule 1). A Sandbox Effector holds one lock over its two classes, so a GPG-signing push and a
// credentialed command are never live together.
//
// A Sandbox Effector probes Landlock when it starts. When the kernel cannot confine a child, it does
// not become ready, whatever its Workspace holds: it ends, and says `landlock: unavailable on node
// <node> (...)` in its termination message, which the operator publishes on the Sandbox's status —
// so the provision fails before any Turn. Landlock is a requirement of jr2 (ADR-0077): no Effector
// serves on a node that cannot confine. The Instance Effector runs no command, and does not probe.
package main

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"log"
	"maps"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/snapwich/jr2/effector/internal/commandkind"
	"github.com/snapwich/jr2/effector/internal/confine"
	"github.com/snapwich/jr2/effector/internal/custodian"
	"github.com/snapwich/jr2/effector/internal/dispatchkind"
	"github.com/snapwich/jr2/effector/internal/httpkind"
	"github.com/snapwich/jr2/effector/internal/kinds"
	"github.com/snapwich/jr2/effector/internal/mackind"
	"github.com/snapwich/jr2/effector/internal/mcpkind"
	"github.com/snapwich/jr2/effector/internal/pushkind"
	"github.com/snapwich/jr2/effector/internal/reaper"
	"github.com/snapwich/jr2/effector/internal/scrub"
	"github.com/snapwich/jr2/effector/internal/secrets"
	"github.com/snapwich/jr2/effector/internal/server"
	"github.com/snapwich/jr2/effector/internal/sign"
	"github.com/snapwich/jr2/effector/internal/spawner"
	"github.com/snapwich/jr2/effector/internal/wire"
)

// allowLocalRemotes lets a push go to a local path. Only this binary's own tests set it (a local
// remote is the tests' remote): nothing in the built binary can, so git's local transport — which
// runs the remote repository's config and hooks — never runs in a pod.
var allowLocalRemotes bool

// placementKeyName is the name the scrubber puts in place of the placement key:
// `[secret:effector-key]`.
const placementKeyName = "effector-key"

func main() {
	if len(os.Args) > 1 && os.Args[1] == "git-credential" {
		os.Exit(pushkind.Helper(os.Args[2:], os.Stdin, os.Stdout))
	}
	if len(os.Args) > 1 && os.Args[1] == "keep" {
		os.Exit(reaper.Keep(os.Args[2:]))
	}
	if len(os.Args) > 1 && os.Args[1] == "confine" {
		os.Exit(confine.Main(os.Args[2:]))
	}
	if len(os.Args) > 1 && os.Args[1] == "probe" {
		os.Exit(confine.ProbeMain(os.Stdout, os.Stderr))
	}
	if len(os.Args) > 1 && os.Args[1] == "nocore" {
		os.Exit(noCore(os.Args[2:]))
	}
	if len(os.Args) > 1 && os.Args[1] == "harness-rules" {
		os.Exit(confine.HarnessRulesMain(os.Args[2:], os.Stdout, os.Stderr))
	}
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		os.Exit(healthcheck(os.Args[2:], os.Stderr))
	}
	if len(os.Args) > 1 && os.Args[1] == "relay" {
		os.Exit(relay(os.Args[2:], os.Stdin, os.Stdout, os.Stderr))
	}
	if len(os.Args) > 1 && os.Args[1] == "spawner" {
		os.Exit(spawner.Main(os.Args[2:], os.Stdin, os.Stdout, os.Stderr))
	}
	logger := log.New(os.Stdout, "", log.LstdFlags|log.LUTC)
	if err := run(logger); err != nil {
		exit(logger, err)
	}
}

// exit ends a start that cannot serve, in its log and in the container's termination message —
// the kubelet's `/dev/termination-log`, which the operator copies onto the Sandbox's status.
func exit(logger *log.Logger, err error) {
	logger.Printf("jr2.effector action=exit reason=%q", err.Error())
	if f, openErr := os.OpenFile(terminationLog, os.O_WRONLY|os.O_TRUNC, 0); openErr == nil {
		_, _ = f.WriteString(err.Error())
		_ = f.Close()
	}
	os.Exit(1)
}

// terminationLog is the kubelet's termination-message file; it exists only in a pod.
const terminationLog = "/dev/termination-log"

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func run(logger *log.Logger) error {
	// Taken first: a request signed before this process started is refused (a replay the process
	// before this one saw), and every request this process can answer is signed after it.
	started := time.Now()
	if len(os.Args) > 1 {
		return errors.New("usage: effector (configured by its env; see ADR-0068)")
	}
	// Before any Effect: a descendant whose parent ends is then this process's, never init's.
	if err := reaper.SetSubreaper(); err != nil {
		return fmt.Errorf("the Effector cannot be its children's subreaper: %w", err)
	}
	// The `effector` container of a Custodian (ADR-0068): mutual TLS, and no signed request.
	cust, err := custodian.EnvOf(os.Getenv)
	if err != nil {
		return err
	}
	if cust != nil {
		return runCustodian(logger, cust)
	}
	port := env("JR2_EFFECTOR_PORT", "8082")
	rawKey, err := os.ReadFile(env("JR2_EFFECTOR_KEY", "/run/jr2/effector/key"))
	if err != nil {
		return fmt.Errorf("no placement key: %w", err)
	}
	key := []byte(strings.TrimSpace(string(rawKey)))
	if len(key) < 32 {
		return errors.New("the placement key is shorter than 32 bytes")
	}
	config, err := secrets.ReadConfig(env("JR2_EFFECTOR_CONFIG", "/run/jr2/effector/effector.json"))
	if err != nil {
		return err
	}
	secretsDir := env("JR2_EFFECTOR_SECRETS", "/run/jr2/secrets")
	held, err := secrets.Read(secretsDir)
	if err != nil {
		return err
	}
	gitDir := env("JR2_EFFECTOR_GIT", "/run/jr2/git")
	gitHeld, err := secrets.ReadGit(gitDir)
	if err != nil {
		return err
	}
	// The git credentials are the entries the Orchestrator named on the Sandbox for the urls its
	// pushes spend, each one's own Secret projected here (ADR-0051): what an entry is rides
	// in it, not in effector.json.
	if config.Git, err = secrets.ReadGitEntries(gitDir); err != nil {
		return err
	}
	roots, err := trust(os.Getenv("JR2_CA_FILE"))
	if err != nil {
		return err
	}
	drain, err := strconv.Atoi(env("JR2_EFFECTOR_DRAIN_SECONDS", "30"))
	if err != nil || drain < 0 {
		return errors.New("JR2_EFFECTOR_DRAIN_SECONDS is not a number of seconds")
	}
	hostname, _ := os.Hostname()
	replica := wire.Replica{
		Name:    env("POD_NAME", hostname),
		Address: net.JoinHostPort(env("POD_IP", "127.0.0.1"), port),
	}

	// Every secret this Effector holds is scrubbed (ADR-0068), a push's key and token included — and its
	// own placement key: a key that reached the Agent would sign any start from bash.
	every := map[string]string{}
	maps.Copy(every, held)
	maps.Copy(every, gitHeld)
	every[placementKeyName] = string(key)
	scrubber := scrub.New(every)
	runner, err := kindsFor(config, held, scrubber, roots, mount{
		key: env("JR2_EFFECTOR_KEY", "/run/jr2/effector/key"), config: env("JR2_EFFECTOR_CONFIG",
			"/run/jr2/effector/effector.json"), secrets: secretsDir, git: gitDir})
	if err != nil {
		return err
	}
	opts := server.Options{
		// Bound to this replica's address and this process: a start signed for another replica,
		// or before this process started, starts nothing here.
		Verifier: sign.NewVerifier(key, replica.Address, started, nil),
		Runner:   runner,
		Scrubber: scrubber,
		Replica:  replica,
		Log:      logger,
	}
	if runner.Mac != nil {
		opts.Mac = runner.Mac
	}
	srv := server.New(opts)
	httpServer := &http.Server{Addr: ":" + port, Handler: srv, ReadHeaderTimeout: 10 * time.Second}

	listener, err := net.Listen("tcp", httpServer.Addr)
	if err != nil {
		return err
	}
	names := make([]string, 0, len(held))
	for name := range held {
		names = append(names, name)
	}
	logger.Printf("jr2.effector ready placement=%s replica=%s secrets=%s targets=%d",
		config.Placement, replica.Name, strings.Join(names, ","), len(config.Targets))

	sweep := time.NewTicker(time.Minute)
	defer sweep.Stop()
	go func() {
		for now := range sweep.C {
			srv.Sweep(now)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	served := make(chan error, 1)
	go func() { served <- httpServer.Serve(listener) }()
	select {
	case err := <-served:
		return err
	case <-stop:
	}
	// SIGTERM: refuse new Effects, finish the ones in flight, and stay until each outcome was read
	// or the drain time is spent — the pod's grace period carries this.
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(drain)*time.Second)
	defer cancel()
	srv.Drain(ctx)
	shutdown, cancelShutdown := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelShutdown()
	return httpServer.Shutdown(shutdown)
}

// mount is where this Effector's own files are: what a credentialed command's child is kept from.
type mount struct{ key, config, secrets, git string }

// kindsFor is this placement's kinds: `http`, `dispatch` (ADR-0071) and `mcp` (ADR-0079) in the
// Instance Effector, which holds a foreign Orchestrator's token and an MCP server's secret as Effect
// secrets, and the Hook door's `mac` check (ADR-0068); in a Sandbox Effector (JR2_EFFECTOR_WORK
// set) `http` with a file body too, push and the credentialed command, whose child is confined with
// Landlock, and no dispatch. A Sandbox
// Effector on a kernel that cannot confine a child stops its start (it never becomes ready),
// whatever its Workspace holds (ADR-0077).
func kindsFor(config *secrets.Config, held map[string]string, scrubber *scrub.Scrubber, roots *x509.CertPool,
	m mount) (*kinds.Runner, error) {
	gitDir := m.git
	work := os.Getenv("JR2_EFFECTOR_WORK")
	r := &kinds.Runner{HTTP: &httpkind.Runner{Secrets: held, Config: config, Scrubber: scrubber, Roots: roots,
		WorkRoot: work}, Reaper: reaper.New()}
	if work == "" {
		r.Dispatch = &dispatchkind.Runner{Secrets: held, Config: config, Scrubber: scrubber, Roots: roots}
		r.Mcp = &mcpkind.Runner{Secrets: held, Config: config, Scrubber: scrubber, Roots: roots}
		// The Hook door's `mac` check (ADR-0068): a Hook's secret is placed here as an Effect's is.
		r.Mac = &mackind.Checker{Secrets: held}
		return r, nil
	}
	r.Lock = &kinds.Lock{}
	home, _ := os.UserHomeDir()
	scratch := env("JR2_EFFECTOR_SCRATCH", home)
	if scratch == "" {
		return nil, errors.New("a Sandbox Effector needs a writable scratch: JR2_EFFECTOR_SCRATCH or HOME")
	}
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	repos := env("JR2_EFFECTOR_REPOS", "/repos")
	r.Push = &pushkind.Runner{Config: config, WorkRoot: work, ReposRoot: repos, GitRoot: gitDir,
		Scratch: filepath.Join(scratch, "push"), Helper: self, CAFile: os.Getenv("JR2_CA_FILE"), Scrubber: scrubber,
		AllowLocal: allowLocalRemotes,
		// jr2's own git-lfs, on the runtime volume, uploads a push's LFS objects (ADR-0067).
		GitLFS: pushkind.DefaultGitLFS}
	if _, err := confine.Probe(); err != nil {
		return nil, fmt.Errorf("landlock: unavailable on node %s (%v): jr2 requires Landlock on every Sandbox node "+
			"(ADR-0077) — keep this node out with sandbox.nodeSelector or a taint, or enable Landlock in its kernel",
			env("NODE_NAME", "unknown"), err)
	}
	r.Command = &commandkind.Runner{Secrets: held, SecretsDir: m.secrets, WorkRoot: work, ReposRoot: repos,
		Scratch: filepath.Join(scratch, "command"), Scrubber: scrubber, Confiner: self,
		// The child's PATH, and where argv[0] is looked up, is the Effector container's own — as
		// its image set it, since the tools are the author's (ADR-0067). A tool an author image
		// keeps on its own PATH (outside the FHS defaults) is found.
		Path: os.Getenv("PATH"),
		Deny: []string{filepath.Dir(m.key), filepath.Dir(m.config), m.secrets, gitDir, work, repos, scratch}}
	return r, nil
}

// trust is the system roots plus the instance's caBundle (ADR-0020), when one is mounted.
func trust(caFile string) (*x509.CertPool, error) {
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if caFile == "" {
		return pool, nil
	}
	pem, err := os.ReadFile(caFile)
	if errors.Is(err, os.ErrNotExist) {
		return pool, nil
	}
	if err != nil {
		return nil, err
	}
	if !pool.AppendCertsFromPEM(pem) {
		return nil, fmt.Errorf("%s holds no PEM certificate", caFile)
	}
	return pool, nil
}
