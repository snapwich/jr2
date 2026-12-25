/*
Copyright 2026 Rich Snapp.

SPDX-License-Identifier: MIT
*/

package workspace

import (
	"strings"
	"unicode/utf8"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	jr2v1alpha1 "github.com/snapwich/jr2/packages/operator/api/jr2/v1alpha1"
)

// MaxMessage bounds each message that the operator copies into the status. A termination message
// of the `sandbox` container is written by Workspace code, so it is data of any size and any
// bytes; the status of one object must stay small.
const MaxMessage = 4096

// maxContainers bounds the containers copied from one pod.
const maxContainers = 16

// Bound makes s valid UTF-8, replaces each control character but a newline and a tab with U+FFFD,
// and cuts it to MaxMessage bytes at a rune boundary. `jr2 status` and the `jr2 workspace` verbs
// print these messages to a person's terminal, and Workspace code writes some of them: an escape
// sequence (an OSC 52 write to the clipboard) or a carriage return that writes over a line must
// not reach the terminal (ADR-0063).
func Bound(s string) string {
	s = strings.ToValidUTF8(s, "�")
	s = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' {
			return r
		}
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
			return '�'
		}
		return r
	}, s)
	if len(s) <= MaxMessage {
		return s
	}
	cut := MaxMessage
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

func condition(pod *corev1.Pod, t corev1.PodConditionType) *corev1.PodCondition {
	for i := range pod.Status.Conditions {
		if pod.Status.Conditions[i].Type == t {
			return &pod.Status.Conditions[i]
		}
	}
	return nil
}

func copyCondition(c *corev1.PodCondition) *jr2v1alpha1.PodCondition {
	if c == nil {
		return nil
	}
	return &jr2v1alpha1.PodCondition{Status: string(c.Status), Reason: Bound(c.Reason), Message: Bound(c.Message)}
}

// PodReady is the pod's Ready condition.
func PodReady(pod *corev1.Pod) bool {
	c := condition(pod, corev1.PodReady)
	return c != nil && c.Status == corev1.ConditionTrue
}

// CopyPod is the copy of one pod's facts (ADR-0063).
func CopyPod(pod *corev1.Pod) *jr2v1alpha1.PodState {
	s := &jr2v1alpha1.PodState{
		Name:                   pod.Name,
		UID:                    string(pod.UID),
		Node:                   pod.Spec.NodeName,
		IP:                     pod.Status.PodIP,
		Ready:                  PodReady(pod),
		Scheduled:              copyCondition(condition(pod, corev1.PodScheduled)),
		ReadyToStartContainers: copyCondition(condition(pod, corev1.PodReadyToStartContainers)),
	}
	add := func(cs corev1.ContainerStatus, init bool) {
		if len(s.Containers) >= maxContainers {
			return
		}
		c := jr2v1alpha1.ContainerState{Name: Bound(cs.Name), Init: init, Ready: cs.Ready, Restarts: cs.RestartCount}
		if w := cs.State.Waiting; w != nil {
			c.Waiting = &jr2v1alpha1.ContainerWait{Reason: Bound(w.Reason), Message: Bound(w.Message)}
		}
		end := cs.State.Terminated
		if end == nil {
			end = cs.LastTerminationState.Terminated
		}
		if end != nil {
			c.LastEnd = &jr2v1alpha1.ContainerEnd{Reason: Bound(end.Reason), ExitCode: end.ExitCode, Message: Bound(end.Message)}
			if !end.FinishedAt.IsZero() {
				c.LastEnd.FinishedAt = end.FinishedAt.DeepCopy()
			}
		}
		s.Containers = append(s.Containers, c)
	}
	for _, cs := range pod.Status.InitContainerStatuses {
		add(cs, true)
	}
	for _, cs := range pod.Status.ContainerStatuses {
		add(cs, false)
	}
	return s
}

// Judge is the verdict of ADR-0021 on one recorded pod of the pair: nil while the pod is the pod
// that was recorded and lives. pod is nil when the pod is gone (the caller has read it by name,
// past its cache); last is the copy of the pod that the operator saw last, for the message of a
// deleted pod.
func Judge(role, name, uid string, pod *corev1.Pod, last *jr2v1alpha1.PodState, now metav1.Time) *jr2v1alpha1.LostState {
	lost := &jr2v1alpha1.LostState{Pod: role, Name: name, UID: uid, At: now}
	switch {
	case pod == nil:
		lost.Reason = "PodDeleted"
		lost.Message = "the " + role + " pod " + name + " is gone"
		if last != nil {
			for _, c := range last.Containers {
				if c.LastEnd != nil && c.LastEnd.Message != "" {
					lost.Message += "; its container " + c.Name + " last ended: " + c.LastEnd.Reason + ": " + c.LastEnd.Message
					break
				}
			}
		}
	case string(pod.UID) != uid:
		lost.Reason = "PodReplaced"
		lost.Message = "the " + role + " pod " + name + " has the UID " + string(pod.UID) + ", not the recorded " + uid
	case pod.DeletionTimestamp != nil:
		lost.Reason = "PodTerminating"
		lost.Message = "the " + role + " pod " + name + " is being deleted"
		if c := condition(pod, corev1.DisruptionTarget); c != nil && c.Status == corev1.ConditionTrue {
			if c.Reason != "" {
				lost.Reason = c.Reason
			}
			if c.Message != "" {
				lost.Message = c.Message
			}
		}
	case pod.Status.Phase == corev1.PodFailed, pod.Status.Phase == corev1.PodSucceeded:
		// A pod that ended in place is Lost with its own reason and message (ADR-0021): the kubelet's
		// `Evicted` and its words for a node-pressure eviction or an emptyDir past its sizeLimit, its
		// `Terminated` for a node shutdown. A pod with no reason of its own gets its phase's here, and
		// the controller replaces it with the reason and words of the kubelet's Evicted Event of the
		// pod, when one comes (evictedWords in internal/controller).
		lost.Reason = "Pod" + string(pod.Status.Phase)
		if pod.Status.Reason != "" {
			lost.Reason = pod.Status.Reason
		}
		lost.Message = pod.Status.Message
	default:
		return nil
	}
	lost.Reason = Bound(lost.Reason)
	lost.Message = Bound(lost.Message)
	return lost
}
