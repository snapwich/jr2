// The Effector (ADR-0068): jr2's own process, which runs for a Machine the Effects that hold an
// Effect secret. It is the `effector` container of a Custodian (custodian.go): the Instance
// Custodian's (JR2_PLACEMENT `instance`), or a Sandbox's. Its wire is mutual TLS with the
// Orchestrator (ADR-0058), and nothing else: a start with no JR2_PLACEMENT ends at once.
//
// Its env names only where its own mount holds things — never a value:
//
//	JR2_EFFECTOR_CONFIG   the targets jr2 up wrote (default /run/jr2/effector/effector.json)
//	JR2_EFFECTOR_SECRETS  the Effect secrets, one file each (default /run/jr2/secrets)
//	JR2_CA_FILE           the instance's caBundle, trusted beside the system roots (optional)
//	JR2_EFFECTOR_GIT      the git credentials a push spends, a directory each (default /run/jr2/git)
//	JR2_EFFECTOR_SCRATCH  this Effector's own writable scratch (default $HOME)
//	JR2_EFFECTOR_DRAIN_SECONDS  how long a stopping replica waits for its Effects (default 30)
//	POD_NAME, POD_IP      the replica's name and address (the downward API)
//
// and the Custodian's env (custodian.go): JR2_PLACEMENT, JR2_ORCHESTRATOR_KEY, JR2_KEY_DIR,
// JR2_GUEST_VALUE.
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
// ADR-0068 rule 1).
package main

import (
	"crypto/x509"
	"errors"
	"fmt"
	"log"
	"os"

	"github.com/snapwich/jr2/effector/internal/confine"
	"github.com/snapwich/jr2/effector/internal/custodian"
	"github.com/snapwich/jr2/effector/internal/dialguard"
	"github.com/snapwich/jr2/effector/internal/pushkind"
	"github.com/snapwich/jr2/effector/internal/reaper"
	"github.com/snapwich/jr2/effector/internal/spawner"
)

// allowLocalRemotes lets a push go to a local path. Only this binary's own tests set it (a local
// remote is the tests' remote): nothing in the built binary can, so git's local transport — which
// runs the remote repository's config and hooks — never runs in a pod.
var allowLocalRemotes bool

// dialGuard holds the tests' exemption of the dial guard (ADR-0059, ADR-0068), which guardOf adds
// to the guard of the config. Only this binary's own tests set it, to let their servers on
// loopback be reached; nil is none.
var dialGuard *dialguard.Guard

// placementKeyName is the name the scrubber puts in place of the Effector's own private key:
// `[secret:effector-key]`.
const placementKeyName = "effector-key"

// cacheCapabilityName is the name the scrubber puts in place of the pair's capability at the
// Instance's Repo cache: `[secret:cache-capability]`.
const cacheCapabilityName = "cache-capability"

func main() {
	if len(os.Args) > 1 && os.Args[1] == "git-credential" {
		os.Exit(pushkind.Helper(os.Args[2:], os.Stdin, os.Stdout))
	}
	if len(os.Args) > 1 && os.Args[1] == pushkind.SSHDialCommand {
		// ssh's ProxyCommand: ssh dials through the dial guard (ADR-0068).
		os.Exit(pushkind.SSHDial(os.Args[2:], os.Stdin, os.Stdout, os.Stderr))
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
	if len(os.Args) > 1 {
		return errors.New("usage: effector (configured by its env; see ADR-0068)")
	}
	// Before any Effect: a descendant whose parent ends is then this process's, never init's.
	if err := reaper.SetSubreaper(); err != nil {
		return fmt.Errorf("the Effector cannot be its children's subreaper: %w", err)
	}
	cust, err := custodian.EnvOf(os.Getenv)
	if err != nil {
		return err
	}
	if cust == nil {
		return errors.New("JR2_PLACEMENT is not set: the Effector runs only as the `effector` container of a " +
			"Custodian, whose wire is mutual TLS with the Orchestrator (ADR-0058, ADR-0068)")
	}
	return runCustodian(logger, cust)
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
