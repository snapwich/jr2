package main

// The Effector as the `effector` container of a Custodian (ADR-0068, ADR-0058, ADR-0084): when
// JR2_PLACEMENT is set. Beside the env of package main's head (the config, the secrets, the git
// credentials, the caBundle, the drain), its env is the Custodian's:
//
//	JR2_PLACEMENT         the Workspace object's name, or `instance`
//	JR2_ORCHESTRATOR_KEY  the Orchestrator's public key for this placement, raw 32 bytes, base64
//	JR2_KEY_DIR           the memory volume of the key pair (`effector.key`, PKCS#8 PEM)
//	JR2_GUEST_VALUE       the value that the Sandbox's guest agent gives to this Effector, which the
//	                      operator derives for the Effector alone (not for `instance`, ADR-0084)
//	POD_IP                the pod's address, which the replica names
//
// It serves:
//
//	:8082  GET /keys, plain HTTP: {"effector":"<base64 raw Ed25519 public key>"}
//	:8444  the Effects' wire (package server), TLS 1.3, the client proves JR2_ORCHESTRATOR_KEY
//	:7444  the guest agents (package guestwire), TLS 1.3 with this key: a Sandbox's Custodian only
//	127.0.0.1:8083  /healthz, plain HTTP, for the exec probe; every other route there is refused
//
// The Effector of a Sandbox's Custodian makes its key at its first start; the Instance Effector is
// given its key by `jr2 up`, at the same file. The Instance Effector runs `http` with no Worktree
// file, `mcp`, `dispatch` and the Hook door's `mac` check. The Effector of a Sandbox's Custodian
// runs `push`, an `http` whose body is a Worktree file, a `command` in a Command pod and the programs of
// a pinned Script in another (ADR-0090), and reads the
// Sandbox only through its guest agent; it mounts nothing of the Sandbox. A command
// runs in its Command pod, whose guest agent connects to the same listener on 7444 with the Command
// object's value, which the start names (commandkind.PodRunner).

import (
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"errors"
	"fmt"
	"log"
	"maps"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/snapwich/jr2/packages/custodian/internal/commandkind"
	"github.com/snapwich/jr2/packages/custodian/internal/dialguard"
	"github.com/snapwich/jr2/packages/custodian/internal/dispatchkind"
	"github.com/snapwich/jr2/packages/custodian/internal/guestwire"
	"github.com/snapwich/jr2/packages/custodian/internal/httpkind"
	"github.com/snapwich/jr2/packages/custodian/internal/identity"
	"github.com/snapwich/jr2/packages/custodian/internal/kinds"
	"github.com/snapwich/jr2/packages/custodian/internal/logline"
	"github.com/snapwich/jr2/packages/custodian/internal/mackind"
	"github.com/snapwich/jr2/packages/custodian/internal/mcpkind"
	"github.com/snapwich/jr2/packages/custodian/internal/pushkind"
	"github.com/snapwich/jr2/packages/custodian/internal/reaper"
	"github.com/snapwich/jr2/packages/custodian/internal/scrub"
	"github.com/snapwich/jr2/packages/custodian/internal/secrets"
	"github.com/snapwich/jr2/packages/custodian/internal/server"
	"github.com/snapwich/jr2/packages/custodian/internal/wire"
)

// sandboxRoot is the Sandbox's work root as the guest agent sees it: "" is /work. Only this
// binary's tests set it, since their guest agent runs on the test's host.
var sandboxRoot string

// repoCache is the Instance's Repo cache, which a push asks (ADR-0067, ADR-0053). Only this
// binary's tests change it: their remotes are local paths, and no cache serves them.
var repoCache = pushkind.DefaultRepoCache

// commandPodRoot is a Command pod's work folder: "" is its default (package commandkind). Only this
// binary's tests set it.
var commandPodRoot string

// commandCloneURL gives the url that a Command pod clones: nil is the Repo's own https url (package
// commandkind). Only this binary's tests set it: no Repo cache serves their remotes.
var commandCloneURL func(repoURL string) (string, error)

// guardOf is the dial guard of each kind of this Effector (ADR-0059, ADR-0068): the cluster's
// ranges of its config, and the tests' exemption of loopback (dialGuard) when they set one.
func guardOf(config *secrets.Config) *dialguard.Guard {
	g := &dialguard.Guard{Cluster: config.Cluster}
	if dialGuard != nil {
		g.TestExempt = dialGuard.TestExempt
	}
	return g
}

// memoryLimit is where the garbage collector of Go works harder: below the limit of the container, 1 GiB
// (ADR-0060), and above the answers that the Effector holds (server.MaxHeld).
const memoryLimit = 800 << 20

// runCustodian serves the Effector of a Custodian until SIGTERM, then drains.
func runCustodian(logger *log.Logger, c *identity.Env) error {
	debug.SetMemoryLimit(memoryLimit)
	instance := c.Placement == identity.InstancePlacement
	priv, err := identity.Kept(c.KeyDir, !instance)
	if err != nil {
		return err
	}
	cert, err := identity.Certificate(priv)
	if err != nil {
		return err
	}
	config, err := secrets.ReadConfig(env("JR2_EFFECTOR_CONFIG", "/run/jr2/effector/effector.json"))
	if err != nil {
		return err
	}
	gitDir := env("JR2_EFFECTOR_GIT", "/run/jr2/git")
	store, err := secrets.NewStore(env("JR2_EFFECTOR_SECRETS", "/run/jr2/secrets"), gitDir,
		func(held, git map[string]string) *scrub.Scrubber { return scrubberOf(held, git, config, priv) },
		func(names []string, refused map[string]string) { logReload(logger, names, refused) })
	if err != nil {
		return err
	}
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
		Address: net.JoinHostPort(env("POD_IP", "127.0.0.1"), strconv.Itoa(c.Ports.Orchestrator)),
	}

	held := secrets.Source(store.Held)

	var guests *guestwire.Listener
	guard := guardOf(config)
	runner := &kinds.Runner{HTTP: &httpkind.Runner{Held: held, Config: config, Roots: roots, Guard: guard},
		Reaper: reaper.New()}
	if instance {
		runner.Dispatch = &dispatchkind.Runner{Held: held, Config: config, Roots: roots, Guard: guard}
		runner.Mcp = &mcpkind.Runner{Held: held, Config: config, Roots: roots, Guard: guard}
		runner.Mac = &mackind.Checker{Held: held}
	} else {
		guests = guestwire.NewListener(identity.GuestTLS(cert), func(line string) { logger.Print(line) })
		if err := guests.Expect(c.GuestValue); err != nil {
			return err
		}
		sandbox := func(ctx context.Context) (*guestwire.Conn, error) { return guests.Peer(ctx, c.GuestValue) }
		runner.HTTP.Sandbox = sandbox
		runner.HTTP.SandboxRoot = sandboxRoot
		home, _ := os.UserHomeDir()
		scratch := env("JR2_EFFECTOR_SCRATCH", home)
		if scratch == "" {
			return errors.New("the Effector of a Sandbox's Custodian needs a writable scratch: JR2_EFFECTOR_SCRATCH or HOME")
		}
		self, err := os.Executable()
		if err != nil {
			return err
		}
		runner.HTTP.Scratch = filepath.Join(scratch, "http")
		runner.Push = &pushkind.Runner{Config: config, GitRoot: gitDir, Scratch: filepath.Join(scratch, "push"),
			Helper: self, CAFile: os.Getenv("JR2_CA_FILE"), Scrubber: held.Scrubber, AllowLocal: allowLocalRemotes, Guard: guard,
			Sandbox: sandbox, SandboxRoot: sandboxRoot, RepoCache: repoCache}
		runner.CommandPod = &commandkind.PodRunner{Guests: guests, Sandbox: sandbox, SandboxRoot: sandboxRoot,
			PodRoot: commandPodRoot, CloneURL: commandCloneURL, Held: held}
	}
	opts := server.Options{Runner: runner, Scripts: runner.CommandPod, Scrubber: held.Scrubber, Replica: replica,
		Log: logger}
	if runner.Mac != nil {
		opts.Mac = runner.Mac
	}
	srv := server.New(opts)

	listen := func(addr string) (net.Listener, error) {
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			return nil, fmt.Errorf("listen %s: %w", addr, err)
		}
		return ln, nil
	}
	keysLn, err := listen(":" + strconv.Itoa(c.Ports.Keys))
	if err != nil {
		return err
	}
	orchLn, err := listen(":" + strconv.Itoa(c.Ports.Orchestrator))
	if err != nil {
		return err
	}
	healthLn, err := listen(net.JoinHostPort("127.0.0.1", strconv.Itoa(c.Ports.Health)))
	if err != nil {
		return err
	}
	served := make(chan error, 4)
	if guests != nil {
		guestLn, err := listen(":" + strconv.Itoa(c.Ports.Guest))
		if err != nil {
			return err
		}
		go func() { served <- guests.Serve(guestLn) }()
		defer guests.Close()
	}
	go func() { served <- identity.ServeKeys(keysLn, priv.Public().(ed25519.PublicKey)) }()
	wireServer := &http.Server{Handler: srv, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 5 * time.Minute,
		MaxHeaderBytes: 64 << 10, TLSConfig: identity.OrchestratorTLS(cert, c.OrchestratorKey),
		// A connection whose handshake fails says nothing in the log of the Effector: the refusal is
		// the end of the handshake (ADR-0058).
		ErrorLog: log.New(discard{}, "", 0)}
	go func() { served <- wireServer.Serve(tls.NewListener(orchLn, wireServer.TLSConfig)) }()
	healthServer := &http.Server{Handler: srv, ReadHeaderTimeout: 5 * time.Second}
	go func() { served <- healthServer.Serve(healthLn) }()

	names := slices.Sorted(maps.Keys(held().Values))
	// The names in parts: a long list keeps each name.
	ready := append([]any{"action", "ready", "placement", c.Placement, "replica", replica.Name},
		logline.Parts("secrets", strings.Join(names, ","))...)
	logger.Print(logline.Line("effector", append(ready, "targets", len(config.Targets))...))

	sweep := time.NewTicker(time.Minute)
	defer sweep.Stop()
	go func() {
		for now := range sweep.C {
			srv.Sweep(now)
			// A change is read and logged within a minute, also when no Effect asks.
			_ = held()
		}
	}()
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	select {
	case err := <-served:
		return err
	case <-stop:
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(drain)*time.Second)
	defer cancel()
	srv.Drain(ctx)
	shutdown, cancelShutdown := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelShutdown()
	_ = healthServer.Shutdown(shutdown)
	return wireServer.Shutdown(shutdown)
}

// logReload says which secrets have a new value, and why the Effector refuses one: names, never a value.
func logReload(logger *log.Logger, names []string, refused map[string]string) {
	if len(names) > 0 {
		logger.Print(logline.Line("effector", append([]any{"action", "reload"},
			logline.Parts("secrets", strings.Join(names, ","))...)...))
	}
	for _, name := range slices.Sorted(maps.Keys(refused)) {
		logger.Print(logline.Line("effector", "action", "reload-refused", "secret", name, "reason", refused[name]))
	}
}

type discard struct{}

func (discard) Write(p []byte) (int, error) { return len(p), nil }

// scrubberOf is the scrubber of a Custodian's Effector. Every secret this Effector holds is
// scrubbed (ADR-0068), a push's key and token included; the pair's capability at the Instance's
// Repo cache, as `[secret:cache-capability]` (ADR-0051); and its own private key, in each form
// that it has here, as `[secret:effector-key]`.
func scrubberOf(held, gitHeld map[string]string, config *secrets.Config, priv ed25519.PrivateKey) *scrub.Scrubber {
	every := map[string]string{}
	maps.Copy(every, held)
	maps.Copy(every, gitHeld)
	if len(config.CacheCapability) >= scrub.MinLength {
		every[cacheCapabilityName] = config.CacheCapability
	}
	forms := identity.PrivateForms(priv)
	every[placementKeyName] = forms[0]
	own := map[string]string{}
	for _, f := range forms[1:] {
		own[f] = placementKeyName
	}
	return scrub.New(every).With(own)
}
