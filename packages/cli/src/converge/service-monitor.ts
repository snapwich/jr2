// The ServiceMonitors that `jr2 up` writes when the config asks for them (`metrics.serviceMonitor`, ADR-0087): one for
// the Orchestrator in the Instance's namespace, and one for the operator in `jr2-system` when this converge manages
// the operator. A Prometheus Operator reads them. jr2 reads the CRD before the first apply, and reads its own
// ServiceMonitor only to delete it when the option is off.

import { METRICS_PATH, ORCHESTRATOR_SERVICE } from "@jr2/orchestrator/internal";
import { LABEL_INSTANCE, OPERATOR_NAMESPACE } from "./deploy.ts";
import type { KubeAdmin } from "../kube.ts";

/** The CRD of the Prometheus Operator's ServiceMonitor. */
export const SERVICE_MONITOR_CRD = "servicemonitors.monitoring.coreos.com";
/** The Orchestrator's ServiceMonitor, in the Instance's namespace. */
export const ORCHESTRATOR_MONITOR = "jr2-orchestrator";
/** The operator's ServiceMonitor, in `jr2-system`. */
export const OPERATOR_MONITOR = "jr2-operator";

/**
 * Whether the cluster has the CRD of the ServiceMonitor, read before the first apply of a converge. A read that fails
 * throws, with the right that the read needs: a read that cannot look is not an absent CRD.
 */
export async function hasServiceMonitorCrd(
  kube: Pick<KubeAdmin, "listJson">,
  ctx: { context?: string },
): Promise<boolean> {
  try {
    const found = await kube.listJson({
      kind: "customresourcedefinition",
      fieldSelector: `metadata.name=${SERVICE_MONITOR_CRD}`,
      ...ctx,
    });
    return found.length > 0;
  } catch (err) {
    throw new Error(
      `cannot read the CRD ${SERVICE_MONITOR_CRD} (${err instanceof Error ? err.message : String(err)}). ` +
        "metrics.serviceMonitor needs `list` on customresourcedefinitions, a cluster-scoped right, for the person " +
        "who runs jr2 up (ADR-0087). Nothing was applied.",
    );
  }
}

/** Why `jr2 up` refuses a converge whose config asks for ServiceMonitors on a cluster with no such CRD. */
export function noServiceMonitorCrdRefusal(context: string): string {
  return (
    `metrics.serviceMonitor is set, and ${context} has no CRD ${SERVICE_MONITOR_CRD}. The Prometheus Operator brings ` +
    "it, and jr2 cluster init does not install it. If you meant another cluster, name it with --context. If not, install " +
    "the Prometheus Operator (or its CRDs) first, or remove metrics.serviceMonitor from jr2.config.ts (ADR-0087). " +
    "Nothing was applied."
  );
}

/**
 * The ServiceMonitors of one converge, as one List. The Orchestrator's selects the Orchestrator's Service by its own
 * label `app` and the Instance's label, and scrapes the port `metrics` over plain HTTP. The operator's, only with
 * `operator: true`, has the stock endpoint of the operator's metrics: the port `https`, the scraper's own
 * ServiceAccount token, and no check of the operator's self-signed certificate. It has no Instance label, because the
 * operator is one for each cluster: the labels of the last converge win on it. The user's `labels` are on both.
 */
export function serviceMonitorObjects(opts: {
  name: string;
  namespace: string;
  labels: Readonly<Record<string, string>>;
  operator: boolean;
}): string {
  const managed = { "app.kubernetes.io/managed-by": "jr2" };
  const items: Array<Record<string, unknown>> = [
    {
      apiVersion: "monitoring.coreos.com/v1",
      kind: "ServiceMonitor",
      metadata: {
        name: ORCHESTRATOR_MONITOR,
        namespace: opts.namespace,
        labels: { ...opts.labels, [LABEL_INSTANCE]: opts.name, ...managed },
      },
      spec: {
        selector: { matchLabels: { app: ORCHESTRATOR_SERVICE, [LABEL_INSTANCE]: opts.name } },
        endpoints: [{ port: "metrics", path: METRICS_PATH, scheme: "http" }],
      },
    },
  ];
  if (opts.operator) {
    items.push({
      apiVersion: "monitoring.coreos.com/v1",
      kind: "ServiceMonitor",
      metadata: { name: OPERATOR_MONITOR, namespace: OPERATOR_NAMESPACE, labels: { ...opts.labels, ...managed } },
      spec: {
        selector: { matchLabels: { "control-plane": "controller-manager", "app.kubernetes.io/name": "operator" } },
        endpoints: [
          {
            port: "https",
            path: "/metrics",
            scheme: "https",
            bearerTokenFile: "/var/run/secrets/kubernetes.io/serviceaccount/token",
            tlsConfig: { insecureSkipVerify: true },
          },
        ],
      },
    });
  }
  return JSON.stringify({ apiVersion: "v1", kind: "List", items });
}

/**
 * With no `metrics.serviceMonitor`, the Orchestrator's ServiceMonitor that an earlier converge wrote goes. A read by
 * name finds it, so a cluster with no CRD needs no CRD read and no cluster-scoped right. The operator's ServiceMonitor
 * stays: another Instance can have asked for it. Gives true when it deleted one.
 */
export async function removeOrchestratorMonitor(
  kube: Pick<KubeAdmin, "getJson" | "deleteObject">,
  opts: { namespace: string; context?: string },
): Promise<boolean> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const found = await kube.getJson({
    kind: SERVICE_MONITOR_CRD,
    name: ORCHESTRATOR_MONITOR,
    namespace: opts.namespace,
    ...ctx,
  });
  if (found === undefined) return false;
  await kube.deleteObject({ kind: SERVICE_MONITOR_CRD, name: ORCHESTRATOR_MONITOR, namespace: opts.namespace, ...ctx });
  return true;
}
