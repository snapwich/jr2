/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"maps"
	"strconv"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/utils/ptr"
)

// Name is the name of the cache's StatefulSet, Service and NetworkPolicy
// (ADR-0051).
const Name = "jr2-repo-cache"

// Port is the port of the cache's container and of its Service: one number
// for both, so a CNI that judges a policy before or after it changes the
// Service's address to the pod's permits the same traffic (ADR-0084).
const Port = 8080

// The cache runs as this user and group, which are not root, and its volume
// is this group's.
const runAs = 65532

// Shape is what the pod of the cache needs from `jr2 up`. This package does
// not apply it: another track wires it into `jr2 up`.
type Shape struct {
	Namespace string
	// Image is the operator's image: it holds the cache's program, git,
	// git-lfs, ssh and the CA bundle.
	Image string
	// Labels go on each object and on the pod, beside the cache's own.
	Labels map[string]string
	// Storage is the size of the cache's volume; StorageClass is "" for
	// the cluster's default.
	Storage      resource.Quantity
	StorageClass string
	// ConfigMap holds the cache's config.json (Config): git.credentials,
	// names only, and the cluster's CIDRs.
	ConfigMap string
	// Credentials are the clone credentials of git.credentials, each mounted
	// at /var/run/jr2/git/<folder>. The cache reads only the ones whose entry
	// matches a Repo (ADR-0051).
	Credentials []CredentialFolder
	// Callers selects the pods that may connect to the cache: the
	// Custodians of the Instance (ADR-0084). The operator sets the label on
	// each Custodian pod that it makes.
	Callers map[string]string
	// PriorityClass is the Instance's control class (ADR-0060): the one that
	// `priorityClasses.control` names, "" for ControlPriorityClass.
	PriorityClass string
}

// CredentialFolder is one folder of clone credentials: the keys of one
// Secret, each at the path of its file, and no other key.
type CredentialFolder struct {
	Folder string
	Secret string
	Files  []corev1.KeyToPath
}

// ControlPriorityClass is jr2's own class of the pods that every run needs
// (ADR-0060), the cache's among them.
const ControlPriorityClass = "jr2-control"

// CallerLabel is the label that selects the Custodians of an Instance, as
// the cache's NetworkPolicy reads it, with the value CallerRole.
const (
	CallerLabel = "jr2.dev/role"
	CallerRole  = "custodian"
)

// Objects gives the cache's StatefulSet, Service and NetworkPolicy.
func Objects(sh Shape) (*appsv1.StatefulSet, *corev1.Service, *networkingv1.NetworkPolicy) {
	own := map[string]string{"app.kubernetes.io/name": Name, "app.kubernetes.io/component": "repo-cache"}
	labels := map[string]string{}
	maps.Copy(labels, sh.Labels)
	maps.Copy(labels, own)
	meta := metav1.ObjectMeta{Name: Name, Namespace: sh.Namespace, Labels: labels}
	storage := sh.Storage
	if storage.IsZero() {
		storage = resource.MustParse("20Gi")
	}
	var class *string
	if sh.StorageClass != "" {
		class = ptr.To(sh.StorageClass)
	}

	volumes := make([]corev1.Volume, 0, 2+len(sh.Credentials))
	volumes = append(volumes,
		corev1.Volume{Name: "scratch", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{
			SizeLimit: ptr.To(resource.MustParse("10Gi"))}}},
		corev1.Volume{Name: volConfig, VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{
			LocalObjectReference: corev1.LocalObjectReference{Name: sh.ConfigMap}}}},
	)
	mounts := make([]corev1.VolumeMount, 0, 3+len(sh.Credentials))
	mounts = append(mounts,
		corev1.VolumeMount{Name: volCache, MountPath: "/cache"},
		corev1.VolumeMount{Name: "scratch", MountPath: "/tmp"},
		corev1.VolumeMount{Name: volConfig, MountPath: "/etc/jr2/cache", ReadOnly: true},
	)
	for i, c := range sh.Credentials {
		v := "git-" + strconv.Itoa(i)
		// Optional: the pod starts when a Secret or a key is absent, and the
		// clone that needs it says so (ADR-0051).
		volumes = append(volumes, corev1.Volume{Name: v, VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{
			SecretName: c.Secret, Items: c.Files, DefaultMode: ptr.To[int32](0o440), Optional: ptr.To(true)}}})
		mounts = append(mounts, corev1.VolumeMount{Name: v, MountPath: "/var/run/jr2/git/" + c.Folder, ReadOnly: true})
	}

	container := corev1.Container{
		Name:  "cache",
		Image: sh.Image,
		Args: []string{"instance-cache", cmdServe,
			"--cache-dir=/cache", "--scratch-dir=/tmp/jr2", "--secrets-dir=/var/run/jr2/git",
			"--config=/etc/jr2/cache/config.json", "--listen=:" + strconv.Itoa(Port)},
		Env:   []corev1.EnvVar{{Name: "HOME", Value: "/tmp/jr2"}, {Name: "TMPDIR", Value: "/tmp/jr2"}},
		Ports: []corev1.ContainerPort{{Name: portNameHTTP, ContainerPort: Port, Protocol: corev1.ProtocolTCP}},
		// Each endpoint of the cache needs a Repo's url, so the probe is the
		// port's.
		ReadinessProbe: &corev1.Probe{ProbeHandler: corev1.ProbeHandler{
			TCPSocket: &corev1.TCPSocketAction{Port: intstr.FromInt32(Port)}}, PeriodSeconds: 5},
		Resources: corev1.ResourceRequirements{
			Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("50m"),
				corev1.ResourceMemory: resource.MustParse("128Mi")},
			Limits: corev1.ResourceList{corev1.ResourceMemory: resource.MustParse("1Gi")},
		},
		VolumeMounts: mounts,
		SecurityContext: &corev1.SecurityContext{
			RunAsNonRoot:             ptr.To(true),
			RunAsUser:                ptr.To[int64](runAs),
			RunAsGroup:               ptr.To[int64](runAs),
			AllowPrivilegeEscalation: ptr.To(false),
			Privileged:               ptr.To(false),
			ReadOnlyRootFilesystem:   ptr.To(true),
			Capabilities:             &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}},
			SeccompProfile:           &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
		},
	}
	selector := &metav1.LabelSelector{MatchLabels: own}
	priority := sh.PriorityClass
	if priority == "" {
		priority = ControlPriorityClass
	}
	sts := &appsv1.StatefulSet{
		TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "StatefulSet"},
		ObjectMeta: meta,
		Spec: appsv1.StatefulSetSpec{
			Replicas:    ptr.To[int32](1),
			ServiceName: Name,
			Selector:    selector,
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: labels},
				Spec: corev1.PodSpec{
					// The cache has no Role: nothing in it talks to the API
					// server (ADR-0051).
					AutomountServiceAccountToken: ptr.To(false),
					EnableServiceLinks:           ptr.To(false),
					PriorityClassName:            priority,
					SecurityContext: &corev1.PodSecurityContext{
						RunAsNonRoot:        ptr.To(true),
						RunAsUser:           ptr.To[int64](runAs),
						RunAsGroup:          ptr.To[int64](runAs),
						FSGroup:             ptr.To[int64](runAs),
						FSGroupChangePolicy: ptr.To(corev1.FSGroupChangeOnRootMismatch),
						SeccompProfile:      &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
					},
					TerminationGracePeriodSeconds: ptr.To[int64](30),
					Containers:                    []corev1.Container{container},
					Volumes:                       volumes,
				},
			},
			VolumeClaimTemplates: []corev1.PersistentVolumeClaim{{
				ObjectMeta: metav1.ObjectMeta{Name: volCache, Labels: labels},
				Spec: corev1.PersistentVolumeClaimSpec{
					AccessModes:      []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce},
					StorageClassName: class,
					Resources: corev1.VolumeResourceRequirements{
						Requests: corev1.ResourceList{corev1.ResourceStorage: storage}},
				},
			}},
			PersistentVolumeClaimRetentionPolicy: &appsv1.StatefulSetPersistentVolumeClaimRetentionPolicy{
				WhenDeleted: appsv1.DeletePersistentVolumeClaimRetentionPolicyType,
				WhenScaled:  appsv1.RetainPersistentVolumeClaimRetentionPolicyType,
			},
		},
	}
	svc := &corev1.Service{
		TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Service"},
		ObjectMeta: meta,
		Spec: corev1.ServiceSpec{
			Selector: own,
			Ports: []corev1.ServicePort{{Name: portNameHTTP, Port: Port, TargetPort: intstr.FromInt32(Port),
				Protocol: corev1.ProtocolTCP}},
		},
	}
	return sts, svc, networkPolicy(sh, meta, selector)
}

// networkPolicy admits the Custodians of the Instance on the cache's port,
// and nothing else (ADR-0051, ADR-0084). It is the gate of who calls the
// cache: the cache checks no token, and `jr2 up` refuses a cluster whose CNI
// does not enforce a NetworkPolicy (ADR-0084). It has no egress rule, so the
// cache's egress is open on the network, as a Custodian's is: a policy cannot
// decide by name, and a rule for an address range does not mean the same on
// each CNI (on Cilium an ipBlock matches no node and no pod of the cluster),
// so a remote at a private address would be reachable on one CNI and not on
// another. The cache's dial guard decides each address (guard.go), and so it
// is the only control of the cache's egress: a private address, and an
// address of the cluster's pod and Service CIDRs of the config, only for a
// host that the config names exactly, as the Custodian's guard does
// (ADR-0059).
func networkPolicy(sh Shape, meta metav1.ObjectMeta, selector *metav1.LabelSelector) *networkingv1.NetworkPolicy {
	callers := sh.Callers
	if len(callers) == 0 {
		callers = map[string]string{CallerLabel: CallerRole}
	}
	return &networkingv1.NetworkPolicy{
		TypeMeta:   metav1.TypeMeta{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy"},
		ObjectMeta: meta,
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: *selector,
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress},
			Ingress: []networkingv1.NetworkPolicyIngressRule{{
				From:  []networkingv1.NetworkPolicyPeer{{PodSelector: &metav1.LabelSelector{MatchLabels: callers}}},
				Ports: []networkingv1.NetworkPolicyPort{{Protocol: ptr.To(corev1.ProtocolTCP), Port: ptr.To(intstr.FromInt32(Port))}},
			}},
		},
	}
}
