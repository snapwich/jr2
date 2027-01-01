/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

// Package v1alpha1 holds the kinds of the API group `jr2.dev` (ADR-0001): the Workspace object,
// which the Orchestrator writes and the operator composes a Sandbox and its Custodian from.
// ADR-0001 names the Orchestrator's kinds `workspaces` and `commands` of `jr2.dev`, and what asks for the
// pod of a function, which is `functions`.
// +kubebuilder:object:generate=true
// +groupName=jr2.dev
package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

var (
	// SchemeGroupVersion is the group and version of these kinds.
	SchemeGroupVersion = schema.GroupVersion{Group: "jr2.dev", Version: "v1alpha1"}

	// GroupVersion is an alias for SchemeGroupVersion.
	GroupVersion = SchemeGroupVersion

	// SchemeBuilder adds these kinds to a scheme.
	SchemeBuilder = runtime.NewSchemeBuilder(func(scheme *runtime.Scheme) error {
		metav1.AddToGroupVersion(scheme, SchemeGroupVersion)
		return nil
	})

	// AddToScheme adds the kinds of this group and version to the given scheme.
	AddToScheme = SchemeBuilder.AddToScheme
)
