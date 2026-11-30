// A fake API for the apply of jr2's cluster-wide admission policies (ADR-0019): the cluster has each
// object of `have` (`<kind>/<name>`, kind as `kubectl` names it) at its version, and records each
// apply as the `<kind>/<name>` list of its items.

export function policyCluster(have: Record<string, string>) {
  const lowered: Record<string, string> = {
    ValidatingAdmissionPolicy: "validatingadmissionpolicy",
    ValidatingAdmissionPolicyBinding: "validatingadmissionpolicybinding",
  };
  const applied: string[][] = [];
  return {
    applied,
    async listJson<T>(o: { kind: string }): Promise<T[]> {
      return Object.entries(have)
        .filter(([key]) => key.startsWith(`${o.kind}/`))
        .map(([key, version]) => ({
          metadata: { name: key.slice(o.kind.length + 1), labels: { "jr2.dev/version": version } },
        })) as T[];
    },
    async apply(o: { manifest: string }): Promise<void> {
      const list = JSON.parse(o.manifest) as { items: Array<{ kind: string; metadata: { name: string } }> };
      applied.push(list.items.map((i) => `${lowered[i.kind]}/${i.metadata.name}`));
    },
  };
}
