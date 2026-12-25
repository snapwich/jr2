package controller

import (
	"context"
	"errors"
	"fmt"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/discovery"

	ws "github.com/snapwich/jr2/packages/operator/internal/workspace"
)

// The operator is one for the cluster, and `jr2 up` installs agent-sandbox only for an Instance with
// a Workspace (ADR-0001). So the operator starts on a cluster that does not serve the Sandbox kind:
// it then runs with no Workspace controller, and SandboxKindWatch stops it when the kind is served,
// so that the kubelet starts it again with the controller.

// SandboxServed tells whether the cluster serves agent-sandbox's Sandbox kind at the version that
// the operator writes. A group version that the cluster does not have is false; any other failure
// of the read is an error.
func SandboxServed(d discovery.DiscoveryInterface) (bool, error) {
	gv := ws.SandboxGVK.GroupVersion().String()
	list, err := d.ServerResourcesForGroupVersion(gv)
	if err != nil {
		if apierrors.IsNotFound(err) {
			return false, nil
		}
		return false, fmt.Errorf("read the kinds of %s: %w", gv, err)
	}
	for _, r := range list.APIResources {
		if r.Kind == ws.SandboxGVK.Kind {
			return true, nil
		}
	}
	return false, nil
}

// ErrSandboxServed stops the manager of an operator that started with no Workspace controller,
// when the cluster serves the Sandbox kind.
var ErrSandboxServed = errors.New("the cluster now serves agent-sandbox's Sandbox kind: the operator stops, so that it starts again with the Workspace controller")

// SandboxKindWatch is a Runnable of the manager of an operator that started with no Workspace
// controller. It reads the Sandbox kind each Interval, and returns ErrSandboxServed when the
// cluster serves it. A read that fails is read again at the next Interval.
type SandboxKindWatch struct {
	Discovery discovery.DiscoveryInterface
	Interval  time.Duration
}

// Start implements manager.Runnable.
func (w SandboxKindWatch) Start(ctx context.Context) error {
	t := time.NewTicker(w.Interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
			if ok, err := SandboxServed(w.Discovery); err == nil && ok {
				return ErrSandboxServed
			}
		}
	}
}
