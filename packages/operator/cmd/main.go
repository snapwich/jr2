/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package main

import (
	"crypto/ed25519"
	"crypto/tls"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	// Import all Kubernetes client auth plugins (e.g. Azure, GCP, OIDC, etc.)
	// to ensure that exec-entrypoint and run can make use of them.
	_ "k8s.io/client-go/plugin/pkg/client/auth"

	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	"k8s.io/client-go/discovery"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/healthz"
	"sigs.k8s.io/controller-runtime/pkg/log/zap"
	"sigs.k8s.io/controller-runtime/pkg/metrics/filters"
	metricsserver "sigs.k8s.io/controller-runtime/pkg/metrics/server"
	"sigs.k8s.io/controller-runtime/pkg/webhook"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
	"github.com/snapwich/jr2/packages/operator/internal/controller"
	"github.com/snapwich/jr2/packages/operator/internal/instancecache"
	"github.com/snapwich/jr2/packages/operator/internal/nodefacts"
	"github.com/snapwich/jr2/packages/operator/internal/workspace"
	// +kubebuilder:scaffold:imports
)

// The manager's client rate limit, a kit value (ADR-0001): the API server's
// own priority and fairness still governs.
const (
	clientQPS   = 100
	clientBurst = 200
)

var (
	scheme   = runtime.NewScheme()
	setupLog = ctrl.Log.WithName("setup")
)

func init() {
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))

	utilruntime.Must(jr2v1alpha1.AddToScheme(scheme))
	// +kubebuilder:scaffold:scheme
}

// subcommands are the first arguments that run another program of this binary instead of the manager.
var subcommands = []string{"instance-cache", "node-read", "guest-read", "kernel-read", "work-trial", "docker-read",
	"vsock-listen", "vsock-dial", "vsock-control"}

// nolint:gocyclo
func main() {
	// The Instance's cache, one pod that serves git's fetch and Git LFS to the Custodians (ADR-0051, ADR-0053):
	// `/manager instance-cache serve|probe|status|gc`.
	if len(os.Args) > 1 && os.Args[1] == "instance-cache" {
		os.Exit(instancecache.Main(os.Args[2:], os.Stdout, os.Stderr))
	}
	// The CLI reads each node's KVM, vsock listeners and PID namespace with a short pod (ADR-0085).
	if len(os.Args) > 1 && os.Args[1] == "node-read" {
		os.Exit(nodefacts.Main(os.Args[2:]))
	}
	// The Trial pod on the RuntimeClass of a Sandbox reads its own kernel, seccomp and emptyDir (ADR-0089).
	if len(os.Args) > 1 && os.Args[1] == "guest-read" {
		os.Exit(nodefacts.GuestMain(os.Args[2:]))
	}
	// The control of that Trial, a pod on the node's own runtime, reads the node's kernel at the same moment.
	if len(os.Args) > 1 && os.Args[1] == "kernel-read" {
		os.Exit(nodefacts.KernelMain(os.Args[2:]))
	}
	// The Trials of the functions `work` and `docker` (ADR-0089).
	if len(os.Args) > 1 && os.Args[1] == "work-trial" {
		os.Exit(nodefacts.WorkMain(os.Args[2:]))
	}
	if len(os.Args) > 1 && os.Args[1] == "docker-read" {
		os.Exit(nodefacts.DockerMain(os.Args[2:]))
	}
	// The vsock Trial's listener on the node and its dialer in the guest (ADR-0085).
	if len(os.Args) > 1 && os.Args[1] == "vsock-listen" {
		os.Exit(nodefacts.VsockListenMain(os.Args[2:]))
	}
	if len(os.Args) > 1 && os.Args[1] == "vsock-dial" {
		os.Exit(nodefacts.VsockDialMain(os.Args[2:]))
	}
	// The Trial's control, on the node's network, after the guest's dial: the listener was alive (ADR-0085).
	if len(os.Args) > 1 && os.Args[1] == "vsock-control" {
		os.Exit(nodefacts.VsockControlMain(os.Args[2:]))
	}

	var metricsAddr string
	var metricsCertPath, metricsCertName, metricsCertKey string
	var webhookCertPath, webhookCertName, webhookCertKey string
	var enableLeaderElection bool
	var probeAddr string
	var secureMetrics bool
	var enableHTTP2 bool
	var tlsOpts []func(*tls.Config)
	var operatorNamespace, operatorLabels, capabilityKey string
	flag.StringVar(&operatorNamespace, "operator-namespace", envOr("POD_NAMESPACE", "jr2-system"),
		"The namespace of the operator's own pods, which each Custodian's NetworkPolicy admits to its key ports (ADR-0084).")
	flag.StringVar(&operatorLabels, "operator-pod-labels", "control-plane=controller-manager",
		"The labels of the operator's own pods, as k=v,k=v (ADR-0084).")
	flag.StringVar(&capabilityKey, "capability-key", "/var/run/jr2/capability-key/private.pem",
		"The PEM file of the operator's Ed25519 key, which signs each pair's capability at the Repo cache: "+
			"the Secret jr2-capability-key, mounted read-only (ADR-0051).")
	flag.StringVar(&metricsAddr, "metrics-bind-address", "0", "The address the metrics endpoint binds to. "+
		"Use :8443 for HTTPS or :8080 for HTTP, or leave as 0 to disable the metrics service.")
	flag.StringVar(&probeAddr, "health-probe-bind-address", ":8081", "The address the probe endpoint binds to.")
	flag.BoolVar(&enableLeaderElection, "leader-elect", false,
		"Enable leader election for controller manager. "+
			"Enabling this will ensure there is only one active controller manager.")
	flag.BoolVar(&secureMetrics, "metrics-secure", true,
		"If set, the metrics endpoint is served securely via HTTPS. Use --metrics-secure=false to use HTTP instead.")
	flag.StringVar(&webhookCertPath, "webhook-cert-path", "", "The directory that contains the webhook certificate.")
	flag.StringVar(&webhookCertName, "webhook-cert-name", "tls.crt", "The name of the webhook certificate file.")
	flag.StringVar(&webhookCertKey, "webhook-cert-key", "tls.key", "The name of the webhook key file.")
	flag.StringVar(&metricsCertPath, "metrics-cert-path", "",
		"The directory that contains the metrics server certificate.")
	flag.StringVar(&metricsCertName, "metrics-cert-name", "tls.crt", "The name of the metrics server certificate file.")
	flag.StringVar(&metricsCertKey, "metrics-cert-key", "tls.key", "The name of the metrics server key file.")
	flag.BoolVar(&enableHTTP2, "enable-http2", false,
		"If set, HTTP/2 will be enabled for the metrics and webhook servers")
	opts := zap.Options{
		Development: true,
	}
	opts.BindFlags(flag.CommandLine)
	flag.Parse()
	// flag.Parse stops at the first argument that is not a flag. A subcommand that this binary does not
	// know (a stale one, or a typo) must never start the manager with the caller's ServiceAccount: it is
	// a usage error.
	if flag.NArg() > 0 {
		fmt.Fprintf(os.Stderr, "usage: manager [flags] | manager %s ...: unknown argument %q\n",
			strings.Join(subcommands, "|"), flag.Arg(0))
		os.Exit(2)
	}

	ctrl.SetLogger(zap.New(zap.UseFlagOptions(&opts)))

	// if the enable-http2 flag is false (the default), http/2 should be disabled
	// due to its vulnerabilities. More specifically, disabling http/2 will
	// prevent from being vulnerable to the HTTP/2 Stream Cancellation and
	// Rapid Reset CVEs. For more information see:
	// - https://github.com/advisories/GHSA-qppj-fm5r-hxr3
	// - https://github.com/advisories/GHSA-4374-p667-p6c8
	disableHTTP2 := func(c *tls.Config) {
		setupLog.Info("Disabling HTTP/2")
		c.NextProtos = []string{"http/1.1"}
	}

	if !enableHTTP2 {
		tlsOpts = append(tlsOpts, disableHTTP2)
	}

	// Initial webhook TLS options
	webhookTLSOpts := tlsOpts
	webhookServerOptions := webhook.Options{
		TLSOpts: webhookTLSOpts,
	}

	if len(webhookCertPath) > 0 {
		setupLog.Info("Initializing webhook certificate watcher using provided certificates",
			"webhook-cert-path", webhookCertPath, "webhook-cert-name", webhookCertName, "webhook-cert-key", webhookCertKey)

		webhookServerOptions.CertDir = webhookCertPath
		webhookServerOptions.CertName = webhookCertName
		webhookServerOptions.KeyName = webhookCertKey
	}

	webhookServer := webhook.NewServer(webhookServerOptions)

	// Metrics endpoint is enabled in 'config/default/kustomization.yaml'. The Metrics options configure the server.
	// More info:
	// - https://pkg.go.dev/sigs.k8s.io/controller-runtime@v0.24.1/pkg/metrics/server
	// - https://book.kubebuilder.io/reference/metrics.html
	metricsServerOptions := metricsserver.Options{
		BindAddress:   metricsAddr,
		SecureServing: secureMetrics,
		TLSOpts:       tlsOpts,
	}

	if secureMetrics {
		// FilterProvider is used to protect the metrics endpoint with authn/authz.
		// These configurations ensure that only authorized users and service accounts
		// can access the metrics endpoint. The RBAC are configured in 'config/rbac/kustomization.yaml'. More info:
		// https://pkg.go.dev/sigs.k8s.io/controller-runtime@v0.24.1/pkg/metrics/filters#WithAuthenticationAndAuthorization
		metricsServerOptions.FilterProvider = filters.WithAuthenticationAndAuthorization
	}

	// If the certificate is not specified, controller-runtime will automatically
	// generate self-signed certificates for the metrics server. While convenient for development and testing,
	// this setup is not recommended for production.
	//
	// TODO(user): If you enable certManager, uncomment the following lines:
	// - [METRICS-WITH-CERTS] at config/default/kustomization.yaml to generate and use certificates
	// managed by cert-manager for the metrics server.
	// - [PROMETHEUS-WITH-CERTS] at config/prometheus/kustomization.yaml for TLS certification.
	if len(metricsCertPath) > 0 {
		setupLog.Info("Initializing metrics certificate watcher using provided certificates",
			"metrics-cert-path", metricsCertPath, "metrics-cert-name", metricsCertName, "metrics-cert-key", metricsCertKey)

		metricsServerOptions.CertDir = metricsCertPath
		metricsServerOptions.CertName = metricsCertName
		metricsServerOptions.KeyName = metricsCertKey
	}

	// A burst of Repo changes is folded in a fraction of a second instead of one
	// API round trip at a time (ADR-0001).
	restConfig := ctrl.GetConfigOrDie()
	restConfig.QPS = clientQPS
	restConfig.Burst = clientBurst

	// The Sandbox kind of agent-sandbox, which `jr2 up` installs only for an Instance with a
	// Workspace (ADR-0001): with no such kind the operator runs with no Workspace controller.
	disco, err := discovery.NewDiscoveryClientForConfig(restConfig)
	if err != nil {
		setupLog.Error(err, "Failed to make a discovery client")
		os.Exit(1)
	}
	sandboxServed, err := controller.SandboxServed(disco)
	if err != nil {
		setupLog.Error(err, "Failed to read whether the cluster serves agent-sandbox's Sandbox kind")
		os.Exit(1)
	}

	mgr, err := ctrl.NewManager(restConfig, ctrl.Options{
		Scheme:                 scheme,
		Metrics:                metricsServerOptions,
		WebhookServer:          webhookServer,
		HealthProbeBindAddress: probeAddr,
		LeaderElection:         enableLeaderElection,
		LeaderElectionID:       "2f738fb7.jr2.dev",
		// The cache holds the Workspace objects whole, and only the pods, Services,
		// NetworkPolicies, ConfigMaps and Sandbox CRs of a pair (ADR-0001).
		Cache: controller.CacheOptions(sandboxServed),
		// LeaderElectionReleaseOnCancel defines if the leader should step down voluntarily
		// when the Manager ends. This requires the binary to immediately end when the
		// Manager is stopped, otherwise, this setting is unsafe. Setting this significantly
		// speeds up voluntary leader transitions as the new leader don't have to wait
		// LeaseDuration time first.
		//
		// In the default scaffold provided, the program ends immediately after
		// the manager stops, so would be fine to enable this option. However,
		// if you are doing or is intended to do any operation such as perform cleanups
		// after the manager stops then its usage might be unsafe.
		// LeaderElectionReleaseOnCancel: true,
	})
	if err != nil {
		setupLog.Error(err, "Failed to start manager")
		os.Exit(1)
	}

	peerLabels, err := labels.ConvertSelectorToLabelsMap(operatorLabels)
	if err != nil || len(peerLabels) == 0 {
		setupLog.Error(err, "--operator-pod-labels is not k=v,k=v", "value", operatorLabels)
		os.Exit(1)
	}
	if sandboxServed {
		if err := (&controller.WorkspaceReconciler{
			Client:    mgr.GetClient(),
			APIReader: mgr.GetAPIReader(),
			Scheme:    mgr.GetScheme(),
			Keys:      workspace.NewHTTPKeyReader(),
			Operator:  workspace.Peer{Namespace: operatorNamespace, Labels: peerLabels},
			CapabilityKey: func() (ed25519.PrivateKey, error) {
				return instancecache.ReadCapabilityKey(capabilityKey)
			},
		}).SetupWithManager(mgr); err != nil {
			setupLog.Error(err, "Failed to create controller", "controller", "workspace")
			os.Exit(1)
		}
	} else {
		setupLog.Info("the cluster does not serve agent-sandbox's Sandbox kind: no Workspace controller until it does")
		if err := mgr.Add(controller.SandboxKindWatch{Discovery: disco, Interval: 5 * time.Second}); err != nil {
			setupLog.Error(err, "Failed to add the watch of the Sandbox kind")
			os.Exit(1)
		}
	}
	if err := (&controller.CommandReconciler{
		Client:    mgr.GetClient(),
		APIReader: mgr.GetAPIReader(),
		Scheme:    mgr.GetScheme(),
		Keys:      workspace.NewHTTPKeyReader(),
	}).SetupWithManager(mgr); err != nil {
		setupLog.Error(err, "Failed to create controller", "controller", "command")
		os.Exit(1)
	}
	// +kubebuilder:scaffold:builder

	if err := mgr.AddHealthzCheck("healthz", healthz.Ping); err != nil {
		setupLog.Error(err, "Failed to set up health check")
		os.Exit(1)
	}
	if err := mgr.AddReadyzCheck("readyz", healthz.Ping); err != nil {
		setupLog.Error(err, "Failed to set up ready check")
		os.Exit(1)
	}

	setupLog.Info("Starting manager")
	if err := mgr.Start(ctrl.SetupSignalHandler()); err != nil {
		setupLog.Error(err, "Failed to run manager")
		os.Exit(1)
	}
}

// envOr is the value of an env variable, or def when it is not set.
func envOr(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}
