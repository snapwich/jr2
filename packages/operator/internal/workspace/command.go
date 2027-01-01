/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"maps"
	"net"
	"strconv"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
)

// Paths in a Command pod (ADR-0068).
const (
	// CommandSecretsDir holds each secret that the command names, one file each.
	CommandSecretsDir = "/run/jr2/secrets"
)

// CommandPod is the pod of one Command object (ADR-0068): one container of the image of its
// Workspace's Command pods, whose first process is the guest agent, which an init container copies
// in as in a Sandbox. It has its Workspace's Size, the Sandbox's Fence (the labels of the pair's Command policy and the
// Custodian as its only DNS server), the Sandbox's trust files, placement, Proofs and RuntimeClass, and
// no Docker access, no User Container and no restart. It holds the secrets that its command names,
// none for a command with only a `pin` or `files` and none for a pinned Script (ADR-0090), and no other: no key of jr2's and no push
// credential. Its guest agent dials only the Effector, with the Command object's value.
//
// in is the Input of the Command's Workspace object; k holds the Custodian's address, the
// Effector's key and the Sandbox's CA, which the operator read from the Custodian pod.
//
// in.Nodes is of its Sandbox's own RuntimeClass: a Command pod runs Workspace code, so it lands and
// runs as its Sandbox does (ADR-0068, ADR-0089).
func CommandPod(in Input, cmd *jr2v1alpha1.Command, cf *CommandFacts, k SandboxKeys) (*corev1.Pod, error) {
	size := corev1.ResourceList{corev1.ResourceCPU: in.F.Size.CPU.DeepCopy(), corev1.ResourceMemory: in.F.Size.Memory.DeepCopy()}
	requests := size.DeepCopy()
	requests[corev1.ResourceEphemeralStorage] = resource.MustParse(WorkEphemeralStorage)

	env := []corev1.EnvVar{
		{Name: EnvGuestEffector, Value: net.JoinHostPort(k.Address, strconv.Itoa(PortGuestEffector))},
		{Name: EnvGuestEffectorKey, Value: k.Effector},
		// The Command object's value, which the Orchestrator gives the Effector in the start: the
		// guest agent of a Command pod dials the Effector alone (ADR-0068, ADR-0084).
		{Name: EnvGuestEffectorValue, Value: cmd.Spec.Value},
	}
	env = append(append(env, trustEnv()...), cpuHints("command")...)
	mounts := []corev1.VolumeMount{
		{Name: volWork, MountPath: WorkDir},
		{Name: volOptJr2, MountPath: OptJr2, ReadOnly: true},
		// The system store, with the Sandbox's CA and the `caBundle` (ADR-0059).
		{Name: volKitCerts, MountPath: SystemCerts, ReadOnly: true},
	}
	volumes := []corev1.Volume{
		{Name: volWork, VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}},
		memoryDir(volOptJr2, "256Mi"),
		memoryDir(volKitCerts, kitCertsLimit),
		guestTrustVolume(in.C),
	}
	sc := restricted(false)
	if cf.FallbackUser {
		env = append(env, corev1.EnvVar{Name: envHome, Value: FallbackHome})
		mounts = append(mounts, corev1.VolumeMount{Name: volHome, MountPath: FallbackHome})
		volumes = append(volumes, corev1.Volume{Name: volHome, VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}})
		sc.RunAsUser = ptr.To(int64(FallbackUID))
	}
	if len(cf.Secrets) > 0 {
		volumes = append(volumes, secretFiles("command-secrets", cf.Secrets))
		mounts = append(mounts, corev1.VolumeMount{Name: "command-secrets", MountPath: CommandSecretsDir, ReadOnly: true})
	}
	for _, e := range cf.Env {
		env = append(env, corev1.EnvVar{Name: e.Name, Value: e.Value})
	}
	command := corev1.Container{
		Name:    "command",
		Image:   cf.Image,
		Command: []string{GuestBinary},
		Env:     env,
		// The Workspace's Size, reserved whole (ADR-0060), and the disk of the clone.
		Resources:                corev1.ResourceRequirements{Requests: requests, Limits: size},
		VolumeMounts:             mounts,
		SecurityContext:          sc,
		TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
	}
	// The probe of a Sandbox's `sandbox` container, the same program: it asks the guest agent
	// whether it holds its connection to the Effector, and believes only pid 1 (ADR-0063).
	probes(&command, in.C.Kit.Guest.Probe)

	labels := in.Labels(RoleCommand)
	labels[LabelCommand] = cmd.Name
	annotations := in.annotations()
	maps.Copy(annotations, NoDisrupt)
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: CommandPodName(string(cmd.UID)), Namespace: cmd.Namespace, Labels: labels, Annotations: annotations},
		Spec: corev1.PodSpec{
			InitContainers:               []corev1.Container{guestInstall(in.C, k.CA, true)},
			Containers:                   []corev1.Container{command},
			Volumes:                      volumes,
			AutomountServiceAccountToken: ptr.To(false),
			EnableServiceLinks:           ptr.To(false),
			ShareProcessNamespace:        ptr.To(false),
			// The pod ends with its command, and is never made again (ADR-0068).
			RestartPolicy:         corev1.RestartPolicyNever,
			ActiveDeadlineSeconds: ptr.To(cf.DeadlineSeconds),
		},
	}
	if err := behindFence(in, &pod.Spec, k.Address, workGroupOf(in.F)); err != nil {
		return nil, err
	}
	return pod, nil
}
