/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
	"github.com/snapwich/jr2/packages/operator/internal/instancecache"
)

var update = flag.Bool("update", false, "write the golden files of this package again")

// convergedFiles are the files of testdata/ that hold one converged ConfigMap each: converged.json,
// which this module writes, and converged.cli.json, which `jr2 up`'s own code writes (a test of
// packages/cli compares the writer's output to it).
func convergedFiles(t *testing.T) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join("..", "..", "testdata", "converged*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no testdata/converged*.json: %v", err)
	}
	return files
}

// assemblyOf reads the `assembly` of a converged file, so that ParseConverged checks the rest.
func assemblyOf(t *testing.T, data []byte) string {
	t.Helper()
	var head struct {
		Assembly string `json:"assembly"`
	}
	if err := json.Unmarshal(data, &head); err != nil {
		t.Fatal(err)
	}
	return head.Assembly
}

// contractPair is the fixed facts of a pair that only the operator knows, for the golden file.
var contractPair = PairFacts{
	Address: "10.96.4.17",
	Cache:   "10.96.7.9:8080",
	Repos:   []RepoEntry{{Slot: "lib", URL: "https://github.com/acme/lib.git", Identity: "github.com/acme/lib"}},
}

// inputOf is the Input of one Workspace of a converged file, with a fixed Workspace object.
func inputOf(c *Converged, id string) Input {
	f := c.Workspaces[id]
	w := &jr2v1alpha1.Workspace{
		ObjectMeta: metav1.ObjectMeta{Name: "ws-run1-" + WorkspaceLabel(id), Namespace: "jr2-demo", UID: types.UID("uid-" + WorkspaceLabel(id))},
		Spec: jr2v1alpha1.WorkspaceSpec{
			Assembly: c.Assembly, Workspace: id, Run: "run1", Path: id,
			ShutdownTime: metav1.NewTime(time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)),
			PublicKey:    testKeys().Harness, Value: "value-0123456789abcdef",
		},
	}
	return Input{WS: w, Pair: PairID("uid-" + WorkspaceLabel(id)), C: c, F: &f,
		Operator: Peer{Namespace: "jr2-system", Labels: map[string]string{"control-plane": "controller-manager"}}, Nodes: nodesOf(&f, onKata)}
}

// TestEachConvergedFileComposes: each testdata/converged*.json parses with unknown fields refused,
// and the operator composes each object of each of its Workspaces with no refusal: the policies,
// the Service, the pair's ConfigMap, the Custodian pod, the Sandbox CR a Command pod of each
// command, and with `functions` a query pod and a ready script pod of each selection (ADR-0001, ADR-0068, ADR-0090). So a converged ConfigMap that `jr2 up` writes is one that the operator
// can use.
func TestEachConvergedFileComposes(t *testing.T) {
	for _, file := range convergedFiles(t) {
		t.Run(filepath.Base(file), func(t *testing.T) {
			data, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			c, err := ParseConverged(string(data), assemblyOf(t, data))
			if err != nil {
				t.Fatal(err)
			}
			if len(c.Workspaces) == 0 {
				t.Fatal("the file has no Workspace")
			}
			for id := range c.Workspaces {
				in := inputOf(c, id)
				_, _, _, _ = SandboxPolicy(in), CommandPolicy(in), CustodianPolicy(in), Service(in)
				if _, err := ProxyConfig(in, contractPair); err != nil {
					t.Fatalf("%s: the pair's ConfigMap: %v", id, err)
				}
				if _, err := CustodianPod(in, PushFolders(in.F, c.GitCredentials, contractPair.Repos)); err != nil {
					t.Fatalf("%s: the Custodian pod: %v", id, err)
				}
				if _, err := SandboxCR(in, testKeys()); err != nil {
					t.Fatalf("%s: the Sandbox CR: %v", id, err)
				}
				for cid, cf := range in.F.Commands {
					cmd := command("jr2-"+cid, "value-cmd-0123456789abcdef")
					cmd.Spec.Command = cid
					if _, err := CommandPod(in, cmd, &cf, testKeys()); err != nil {
						t.Fatalf("%s: the Command pod of %s: %v", id, cid, err)
					}
				}
			}
			if c.Functions == nil {
				return
			}
			if _, err := FunctionPod(FunctionInput{Function: queryFunction(), C: c, Nodes: queryNodes()}); err != nil {
				t.Fatalf("the query pod: %v", err)
			}
			for i := range c.Functions.ReadyScriptPods {
				sel := &c.Functions.ReadyScriptPods[i]
				in := FunctionInput{Function: readyFunction(sel.NodeClass), C: c, Placement: &sel.Placement, Nodes: scriptNodes()}
				if _, err := FunctionPod(in); err != nil {
					t.Fatalf("the ready script pod of %q: %v", sel.NodeClass, err)
				}
			}
		})
	}
}

// TestTheComposedFilesAreTheGoldenFile: for each Workspace of testdata/converged.json, with the
// fixed facts of contractPair and the capability that testCapabilityKey signs, the files that the operator writes into the pair's ConfigMap
// (`proxy.json`, `repos.json`, `effector.json`) are packages/custodian/testdata/pair-config.composed.json. A test of
// the custodian module reads each one with `proxy`'s and the Effector's own readers, which refuse
// an unknown field, so the operator and the programs that read its files cannot drift apart
// unseen. `-args -update` writes the file again.
func TestTheComposedFilesAreTheGoldenFile(t *testing.T) {
	c, err := ParseConverged(example(t), "0123456789ab")
	if err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, len(c.Workspaces))
	for id := range c.Workspaces {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	out := map[string]map[string]json.RawMessage{}
	for _, id := range ids {
		in := inputOf(c, id)
		pf := contractPair
		if pf.Capability, err = CacheCapability(in, pf, testCapabilityKey); err != nil {
			t.Fatal(err)
		}
		cm, err := ProxyConfig(in, pf)
		if err != nil {
			t.Fatal(err)
		}
		files := map[string]json.RawMessage{}
		for k, v := range cm.Data {
			files[k] = json.RawMessage(v)
		}
		out[id] = files
	}
	got, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	path := filepath.Join("..", "..", "..", "custodian", "testdata", "pair-config.composed.json")
	if *update {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (write it with -args -update)", err)
	}
	if !sameJSON(t, got, want) {
		t.Fatalf("the composed files differ from %s; if the change is meant, write it with -args -update:\n%s", path, got)
	}
}

// TestTheComposedProxyFile: what the operator adds to `proxy`'s config is what only it knows, and
// the Held secrets become files of the Secrets that `proxy` alone mounts (ADR-0059, ADR-0084).
func TestTheComposedProxyFile(t *testing.T) {
	in := input(t)
	p := ComposeProxyFile(in, contractPair)
	if p.Role != "sandbox" || p.Address != "10.96.4.17" || p.Cache != "10.96.7.9:8080" || p.Roots != TrustDir+"/roots.crt" ||
		p.Listen.Harness != "127.0.0.1:9080" || "http://"+p.Listen.Harness != ProxyLoopback || p.Listen.Keys != ":8081" ||
		strings.Join(p.ClusterCIDRs, ",") != "10.244.0.0/16,10.96.0.0/16" {
		t.Fatalf("proxy's file: %+v", p)
	}
	if len(p.Secrets) != 3 || p.Secrets[0].File != SecretsDir+"/jr2-held-ticket-coder/GITHUB_TOKEN" || !p.Secrets[0].Sandbox ||
		p.Secrets[2].File != SecretsDir+"/user-linear/token" {
		t.Fatalf("the Held secrets: %+v", p.Secrets)
	}
	if len(p.Repos) != 1 || p.Repos[0].Slot != "app" {
		t.Fatalf("the bound Repos: %+v", p.Repos)
	}
	in.C.Trust = ""
	if p := ComposeProxyFile(in, PairFacts{Address: "10.96.4.17"}); p.Roots != "" || p.Cache != "" {
		t.Fatalf("no trust ConfigMap: the system's roots; no Repo: no cache: %+v", p)
	}
	e := ComposeEffectorFile(input(t), contractPair)
	if e.Version != 1 || e.Placement != in.WS.Name || len(e.Targets) != 1 || e.Targets[0].Host != "hooks.slack.com" {
		t.Fatalf("the Effector's file: %+v", e)
	}
	if !slices.Equal(e.ClusterCIDRs, input(t).C.ClusterCIDRs) || len(e.ClusterCIDRs) == 0 {
		t.Fatalf("the Effector's file holds the cluster's ranges, for its dial guard: %+v", e)
	}
	if CacheService != instancecache.Name || CachePort != instancecache.Port {
		t.Fatal("the operator gives proxy the address of the cache's own Service")
	}
	f := input(t).F
	if !NeedsCache(f, nil) || NeedsCache(&WorkspaceFacts{}, nil) || !NeedsCache(&WorkspaceFacts{}, contractPair.Repos) {
		t.Fatal("a Workspace with a bound or a per-run Repo needs the cache, and only one")
	}
}

// TestTheProxyFileServesTheGuestModelHost: `guestModel` of the Workspace's facts, which `jr2 up`
// writes when an Agent of the Instance has a guest harness, is `guestModel` of `proxy`'s file; with
// no such Agent, the file has no key, and `proxy` does not know the name (ADR-0086, ADR-0059).
func TestTheProxyFileServesTheGuestModelHost(t *testing.T) {
	in := input(t)
	if !in.F.Proxy.GuestModel || !ComposeProxyFile(in, contractPair).GuestModel {
		t.Fatal("the example's coder Workspace has guestModel, and proxy's file carries it")
	}
	in.F.Proxy.GuestModel = false
	p, err := json.Marshal(ComposeProxyFile(in, contractPair))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(p), "guestModel") {
		t.Fatalf("with no guest harness, proxy's file has no guestModel: %s", p)
	}
}

// sameJSON compares two JSON texts by value, so that the file may be formatted by prettier.
func sameJSON(t *testing.T, a, b []byte) bool {
	t.Helper()
	var x, y any
	if err := json.Unmarshal(a, &x); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &y); err != nil {
		t.Fatalf("the golden file is not JSON: %v", err)
	}
	return reflect.DeepEqual(x, y)
}
