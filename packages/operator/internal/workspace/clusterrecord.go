/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/util/validation"
)

// The cluster's record (ADR-0089): the ConfigMap ClusterRecordName of the namespace SystemNamespace,
// which a command of jr2's writes or the cluster's admin applies. The operator reads it and never
// writes it. testdata/cluster-record.cases.json holds the format's cases, and a test of packages/cli
// reads that file too.
const (
	// SystemNamespace is the namespace of the kit's own objects of a cluster.
	SystemNamespace = "jr2-system"
	// ClusterRecordName is the name of the ConfigMap.
	ClusterRecordName = "jr2-cluster"
	// ClusterRecordVersion is the value of the key `version` that this operator reads.
	ClusterRecordVersion = "1"

	// recordVersion is ClusterRecordVersion.
	recordVersion = "version"
	// recordRuntimeClasses is one name for each line, the preferred one first.
	recordRuntimeClasses = "runtimeClasses"
	// recordAccepted is the start of `accepted.<requirement>`: `<level> <YYYY-MM-DD>`.
	recordAccepted = "accepted."
)

// NoRuntimeClass is the entry of a record, and the RuntimeClass of a Proof, for a pod that names no
// RuntimeClass. It is a legal name of a label and no legal name of a RuntimeClass.
const NoRuntimeClass = "no_runtime_class"

// QueryPodClass stands in the place of a RuntimeClass in the Proof of RequirementQuery: a query pod runs on the node's
// own runtime, whatever the record names (ADR-0089). It is no RuntimeClass, no legal name of one, and no entry of a
// record, so a change of the record takes no such Proof away.
const QueryPodClass = "query_pod"

// ProofKey is what one Proof of a node is of (ADR-0089): a Requirement, or a function that a Sandbox
// needs and that is no Requirement.
type ProofKey string

// The Requirements that a node proves. (The operator's bound is proven for the cluster, not for a
// node.)
const (
	RequirementFence     ProofKey = "fence"
	RequirementKernel    ProofKey = "kernel"
	RequirementNodeReach ProofKey = "node-reach"
	RequirementLimits    ProofKey = "limits"
	RequirementPrivilege ProofKey = "privilege"
	// RequirementQuery: "A query pod is closed". Its Proof is for QueryPodClass alone.
	RequirementQuery ProofKey = "query"
)

// The functions that a node proves: /work is shared by the pod's fsGroup, and with ValueFull a default ACL
// works on it too; and with Docker access the kernel's overlay works on the folder of Docker's data and a
// privileged container starts.
const (
	FunctionWork   ProofKey = "work"
	FunctionDocker ProofKey = "docker"
)

// Level is how much of a Requirement is proven (ADR-0089). The value of a function's Proof has this type
// too, because the annotation of a node holds the two in one field, but it is no Level: its names start
// with Value.
type Level string

// The Levels. LevelFull is the Level of each Requirement that has one Level only.
const (
	LevelFull        Level = "full"
	LevelOwn         Level = "own"
	LevelIsolated    Level = "isolated"
	LevelNoListeners Level = "no-listeners"
	// LevelNode and LevelOpen are accepted by an admin, and never proven by a Trial.
	LevelNode Level = "node"
	LevelOpen Level = "open"
)

// The values of the Proof of a function (FunctionWork, FunctionDocker). No admin accepts one.
const (
	// ValueFull: the function works.
	ValueFull Level = "full"
	// ValueGroup is of FunctionWork alone: /work is shared by the group, and takes no default ACL. NeedsACL
	// says which Workspace it serves.
	ValueGroup Level = "group"
)

// lowerLevels are the Levels that the cluster's admin can accept.
var lowerLevels = map[ProofKey][]Level{
	RequirementKernel:    {LevelNode},
	RequirementNodeReach: {LevelNoListeners, LevelOpen},
}

// Accepted is one lower Level that the cluster's admin accepted.
type Accepted struct {
	Level Level
	// Date is the day of it, YYYY-MM-DD.
	Date string
}

// ClusterRecord is the cluster's record. Its zero value is the record of a cluster that has none.
type ClusterRecord struct {
	// RuntimeClasses are the names that the record has, NoRuntimeClass among them, the preferred one
	// first. Empty: the record names none, and Classes gives what that means.
	RuntimeClasses []string
	// Accepted holds each lower Level that the admin accepted.
	Accepted map[ProofKey]Accepted
}

// Classes are the RuntimeClasses that a Sandbox may use. A record that names none has the cluster's
// default runtime alone (ADR-0089).
func (r *ClusterRecord) Classes() []string {
	if len(r.RuntimeClasses) == 0 {
		return []string{NoRuntimeClass}
	}
	return r.RuntimeClasses
}

// ParseClusterRecord reads the cluster's record. It refuses each key, each version and each value
// that it does not know, and the error names the key: a lower Level that the operator cannot read is
// never taken for one that it knows. The caller gives no ConfigMap only when the cluster has none.
func ParseClusterRecord(cm *corev1.ConfigMap) (*ClusterRecord, error) {
	for _, k := range slices.Sorted(maps.Keys(cm.BinaryData)) {
		return nil, fmt.Errorf("%q is a binary key", Bound(k))
	}
	if v := cm.Data[recordVersion]; v != ClusterRecordVersion {
		return nil, fmt.Errorf("%s is %q; this operator reads version %q", recordVersion, Bound(v), ClusterRecordVersion)
	}
	r := &ClusterRecord{Accepted: map[ProofKey]Accepted{}}
	for _, k := range slices.Sorted(maps.Keys(cm.Data)) {
		v := cm.Data[k]
		name, isAccepted := strings.CutPrefix(k, recordAccepted)
		switch {
		case k == recordVersion:
		case k == recordRuntimeClasses:
			classes, err := parseClasses(v)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", k, err)
			}
			r.RuntimeClasses = classes
		case isAccepted && lowerLevels[ProofKey(name)] != nil:
			a, err := parseAccepted(ProofKey(name), v)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", k, err)
			}
			r.Accepted[ProofKey(name)] = a
		default:
			return nil, fmt.Errorf("%q is a key that this operator does not know", Bound(k))
		}
	}
	return r, nil
}

func parseClasses(v string) ([]string, error) {
	names := strings.Split(strings.TrimSuffix(v, "\n"), "\n")
	for i, n := range names {
		if err := checkClass(n); err != nil {
			return nil, err
		}
		if slices.Contains(names[:i], n) {
			return nil, fmt.Errorf("%s is named two times", n)
		}
	}
	return names, nil
}

// checkClass refuses a name that is not NoRuntimeClass and not the name of a RuntimeClass, or that a
// Proof's label key cannot hold.
func checkClass(n string) error {
	if n == NoRuntimeClass {
		return nil
	}
	if n == "" {
		return errors.New("a line has no name")
	}
	if len(validation.IsDNS1123Subdomain(n)) > 0 {
		return fmt.Errorf("%q is not the name of a RuntimeClass", Bound(n))
	}
	if len(n) > validation.LabelValueMaxLength {
		return fmt.Errorf("%q has more than %d characters, so no label of a Proof can name it", n, validation.LabelValueMaxLength)
	}
	return nil
}

func parseAccepted(req ProofKey, v string) (Accepted, error) {
	level, date, _ := strings.Cut(v, " ")
	if !slices.Contains(lowerLevels[req], Level(level)) {
		return Accepted{}, fmt.Errorf("%q does not start with a lower Level of this Requirement %v", Bound(v), lowerLevels[req])
	}
	if _, err := time.Parse(time.DateOnly, date); err != nil {
		return Accepted{}, fmt.Errorf("%q does not end with the date YYYY-MM-DD", Bound(v))
	}
	return Accepted{Level: Level(level), Date: date}, nil
}
