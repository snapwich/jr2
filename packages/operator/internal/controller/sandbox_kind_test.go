package controller

import (
	"context"
	"errors"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	fakediscovery "k8s.io/client-go/discovery/fake"
	k8stesting "k8s.io/client-go/testing"

	ws "github.com/snapwich/jr2/packages/operator/internal/workspace"
)

func discoveryWith(resources ...*metav1.APIResourceList) *fakediscovery.FakeDiscovery {
	return &fakediscovery.FakeDiscovery{Fake: &k8stesting.Fake{Resources: resources}}
}

var sandboxList = &metav1.APIResourceList{
	GroupVersion: "agents.x-k8s.io/v1beta1",
	APIResources: []metav1.APIResource{{Name: "sandboxes", Kind: "Sandbox", Namespaced: true}},
}

// The operator starts on a cluster with no agent-sandbox: `jr2 up` installs agent-sandbox only for
// an Instance with a Workspace (ADR-0001), and a cache option for a kind that is not served stopped
// the manager with "no matches for kind \"Sandbox\"".
func TestSandboxServedReadsTheKind(t *testing.T) {
	ok, err := SandboxServed(discoveryWith())
	if err != nil || ok {
		t.Fatalf("no agent-sandbox: got %v, %v; want false, nil", ok, err)
	}
	other := &metav1.APIResourceList{GroupVersion: "agents.x-k8s.io/v1beta1", APIResources: []metav1.APIResource{{Name: "sandboxclaims", Kind: "SandboxClaim"}}}
	if ok, err := SandboxServed(discoveryWith(other)); err != nil || ok {
		t.Fatalf("the group version with no Sandbox kind: got %v, %v; want false, nil", ok, err)
	}
	if ok, err := SandboxServed(discoveryWith(sandboxList)); err != nil || !ok {
		t.Fatalf("agent-sandbox: got %v, %v; want true, nil", ok, err)
	}
}

func TestCacheOptionsHoldTheSandboxKindOnlyWhenServed(t *testing.T) {
	if n := len(CacheOptions(false).ByObject); n != 3 {
		t.Fatalf("with no Sandbox kind: %d objects, want 3", n)
	}
	if n := len(CacheOptions(true).ByObject); n != 4 {
		t.Fatalf("with the Sandbox kind: %d objects, want 4", n)
	}
}

func TestSandboxKindWatchStopsWhenTheKindIsServed(t *testing.T) {
	d := discoveryWith()
	w := SandboxKindWatch{Discovery: d, Interval: 5 * time.Millisecond}
	done := make(chan error, 1)
	go func() { done <- w.Start(context.Background()) }()
	select {
	case err := <-done:
		t.Fatalf("stopped with no Sandbox kind: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	d.Lock()
	d.Resources = []*metav1.APIResourceList{sandboxList}
	d.Unlock()
	select {
	case err := <-done:
		if !errors.Is(err, ErrSandboxServed) {
			t.Fatalf("got %v, want ErrSandboxServed", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the watch did not stop after the kind was served")
	}
}

func TestSandboxKindWatchEndsWithItsContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := (SandboxKindWatch{Discovery: discoveryWith(), Interval: time.Hour}).Start(ctx); err != nil {
		t.Fatalf("got %v, want nil", err)
	}
}

// The pod cache holds each pod of a pair and of a function, and no pod of a Trial and no pod of another (ADR-0084, ADR-0090).
func TestThePodSelector(t *testing.T) {
	for _, tc := range []struct {
		labels labels.Set
		want   bool
	}{
		{labels.Set{ws.LabelRole: ws.RoleSandbox, ws.LabelPair: "p"}, true},
		{labels.Set{ws.LabelRole: ws.RoleCustodian, ws.LabelPair: "p"}, true},
		{labels.Set{ws.LabelRole: ws.RoleCommand, ws.LabelPair: "p"}, true},
		{labels.Set{ws.LabelRole: ws.RoleScript}, true},
		{labels.Set{ws.LabelRole: ws.RoleQuery}, true},
		{labels.Set{ws.LabelRole: ws.RoleQuery, ws.LabelTrial: "t"}, false},
		{labels.Set{"app": "x"}, false},
	} {
		if got := PodSelector().Matches(tc.labels); got != tc.want {
			t.Errorf("%v: %v", tc.labels, got)
		}
	}
}
