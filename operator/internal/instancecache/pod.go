/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package instancecache

import (
	"strconv"
	"strings"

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
	// names only.
	ConfigMap string
	// TokenSecret holds the caller token in its key "token". The pod of
	// each Custodian of the Instance holds the same Secret, and no Sandbox
	// does.
	TokenSecret string
	// CredentialSecrets are the clone Secrets of git.credentials, each
	// mounted at /var/run/jr2/git/<name>. The cache reads only the one
	// whose entry matches a Repo (ADR-0051).
	CredentialSecrets []string
	// Callers selects the pods that may connect to the cache: the
	// Custodians of the Instance (ADR-0084). The operator sets the label on
	// each Custodian pod that it makes.
	Callers map[string]string
	// ClusterCIDRs are the pod and Service ranges of the cluster. The
	// cache's egress excludes them, with the link-local range, so a url
	// whose name resolves to an address of the cluster does not reach it.
	ClusterCIDRs []string
	// RemotePorts are the ports of the remotes that the cache may reach;
	// empty is 22, 80 and 443.
	RemotePorts []int32
}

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
	for k, v := range sh.Labels {
		labels[k] = v
	}
	for k, v := range own {
		labels[k] = v
	}
	meta := metav1.ObjectMeta{Name: Name, Namespace: sh.Namespace, Labels: labels}
	storage := sh.Storage
	if storage.IsZero() {
		storage = resource.MustParse("20Gi")
	}
	var class *string
	if sh.StorageClass != "" {
		class = ptr.To(sh.StorageClass)
	}

	volumes := []corev1.Volume{
		{Name: "scratch", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{
			SizeLimit: ptr.To(resource.MustParse("10Gi"))}}},
		{Name: "config", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{
			LocalObjectReference: corev1.LocalObjectReference{Name: sh.ConfigMap}}}},
		{Name: "token", VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{
			SecretName: sh.TokenSecret, DefaultMode: ptr.To[int32](0o440),
			Items: []corev1.KeyToPath{{Key: "token", Path: "token"}}}}},
	}
	mounts := []corev1.VolumeMount{
		{Name: "cache", MountPath: "/cache"},
		{Name: "scratch", MountPath: "/tmp"},
		{Name: "config", MountPath: "/etc/jr2/cache", ReadOnly: true},
		{Name: "token", MountPath: "/var/run/jr2/cache-token", ReadOnly: true},
	}
	for i, name := range sh.CredentialSecrets {
		v := "git-" + strconv.Itoa(i)
		// Optional: an entry whose Secret is absent clones anonymously
		// (ADR-0051), and the pod still starts.
		volumes = append(volumes, corev1.Volume{Name: v, VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{
			SecretName: name, DefaultMode: ptr.To[int32](0o440), Optional: ptr.To(true)}}})
		mounts = append(mounts, corev1.VolumeMount{Name: v, MountPath: "/var/run/jr2/git/" + name, ReadOnly: true})
	}

	container := corev1.Container{
		Name:  "cache",
		Image: sh.Image,
		Args: []string{"instance-cache", "serve",
			"--cache-dir=/cache", "--scratch-dir=/tmp/jr2", "--secrets-dir=/var/run/jr2/git",
			"--config=/etc/jr2/cache/config.json", "--token-file=/var/run/jr2/cache-token/token",
			"--listen=:" + strconv.Itoa(Port)},
		Env:   []corev1.EnvVar{{Name: "HOME", Value: "/tmp/jr2"}, {Name: "TMPDIR", Value: "/tmp/jr2"}},
		Ports: []corev1.ContainerPort{{Name: "http", ContainerPort: Port, Protocol: corev1.ProtocolTCP}},
		// No endpoint of the cache answers with no token, so the probe is
		// the port's.
		ReadinessProbe: &corev1.Probe{ProbeHandler: corev1.ProbeHandler{
			TCPSocket: &corev1.TCPSocketAction{Port: intstr.FromInt32(Port)}}, PeriodSeconds: 5},
		Resources: corev1.ResourceRequirements{
			Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("250m"),
				corev1.ResourceMemory: resource.MustParse("512Mi")},
			Limits: corev1.ResourceList{corev1.ResourceMemory: resource.MustParse("2Gi")},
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
				ObjectMeta: metav1.ObjectMeta{Name: "cache", Labels: labels},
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
			Ports: []corev1.ServicePort{{Name: "http", Port: Port, TargetPort: intstr.FromInt32(Port),
				Protocol: corev1.ProtocolTCP}},
		},
	}
	return sts, svc, networkPolicy(sh, meta, selector)
}

// networkPolicy admits the Custodians of the Instance on the cache's port,
// and nothing else (ADR-0051, ADR-0084). Its egress is DNS and the remotes'
// ports on addresses outside the cluster and outside the link-local range.
// It does not exclude the private ranges: a company's git host has a private
// address, and a policy cannot decide by name. The cache's dial guard
// decides it (guard.go): a private address only for a host that the config
// names exactly, as the Custodian's guard does (ADR-0059). The policy is the
// second barrier for the cluster's own ranges and the link-local one; the
// pod's loopback is the guard's alone.
func networkPolicy(sh Shape, meta metav1.ObjectMeta, selector *metav1.LabelSelector) *networkingv1.NetworkPolicy {
	callers := sh.Callers
	if len(callers) == 0 {
		callers = map[string]string{CallerLabel: CallerRole}
	}
	tcp, udp := ptr.To(corev1.ProtocolTCP), ptr.To(corev1.ProtocolUDP)
	ports := sh.RemotePorts
	if len(ports) == 0 {
		ports = []int32{22, 80, 443}
	}
	var remotePorts []networkingv1.NetworkPolicyPort
	for _, p := range ports {
		remotePorts = append(remotePorts, networkingv1.NetworkPolicyPort{Protocol: tcp, Port: ptr.To(intstr.FromInt32(p))})
	}
	except4 := append([]string{"169.254.0.0/16", "127.0.0.0/8", "0.0.0.0/8"}, ipv4(sh.ClusterCIDRs)...)
	except6 := append([]string{"fe80::/10", "::1/128"}, ipv6(sh.ClusterCIDRs)...)
	return &networkingv1.NetworkPolicy{
		TypeMeta:   metav1.TypeMeta{APIVersion: "networking.k8s.io/v1", Kind: "NetworkPolicy"},
		ObjectMeta: meta,
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: *selector,
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress, networkingv1.PolicyTypeEgress},
			Ingress: []networkingv1.NetworkPolicyIngressRule{{
				From:  []networkingv1.NetworkPolicyPeer{{PodSelector: &metav1.LabelSelector{MatchLabels: callers}}},
				Ports: []networkingv1.NetworkPolicyPort{{Protocol: tcp, Port: ptr.To(intstr.FromInt32(Port))}},
			}},
			Egress: []networkingv1.NetworkPolicyEgressRule{
				{
					To: []networkingv1.NetworkPolicyPeer{{
						NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{
							"kubernetes.io/metadata.name": "kube-system"}},
						PodSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"k8s-app": "kube-dns"}},
					}},
					Ports: []networkingv1.NetworkPolicyPort{
						{Protocol: udp, Port: ptr.To(intstr.FromInt32(53))},
						{Protocol: tcp, Port: ptr.To(intstr.FromInt32(53))},
					},
				},
				{
					To: []networkingv1.NetworkPolicyPeer{
						{IPBlock: &networkingv1.IPBlock{CIDR: "0.0.0.0/0", Except: except4}},
						{IPBlock: &networkingv1.IPBlock{CIDR: "::/0", Except: except6}},
					},
					Ports: remotePorts,
				},
			},
		},
	}
}

func ipv4(cidrs []string) []string {
	var out []string
	for _, c := range cidrs {
		if !strings.Contains(c, ":") {
			out = append(out, c)
		}
	}
	return out
}

func ipv6(cidrs []string) []string {
	var out []string
	for _, c := range cidrs {
		if strings.Contains(c, ":") {
			out = append(out, c)
		}
	}
	return out
}
