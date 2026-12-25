// `jr2 cluster init` and `jr2 cluster remove` (ADR-0085, ADR-0019): the setup of a cluster's nodes, apart from any
// Instance. `init` installs Kata Containers with jr2's handler on each node with KVM, after it asks
// (`cluster-init.ts`). `remove` removes what `init` installed, with kata-deploy's cleanup. `jr2 up` changes no node,
// and `jr2 down` removes nothing from a node.

import { pnpmDockerBuild } from "../converge/build.ts";
import { clusterInit, operatorImageSource } from "../cluster-init.ts";
import { KATA_DIRECT_VOLUME_FOLDERS, KATA_DIRECT_VOLUMES, uninstallKata } from "../converge/kata-install.ts";
import { kubectlAdmin } from "../kube.ts";
import { activity, confirmOrBail, type Io } from "../output.ts";
import { commandNamed, parseCommand, renderCommand } from "../command-table.ts";

export async function cluster(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "init") return await init(rest, io);
  if (sub === "remove") return await remove(rest, io);
  activity(io, sub === undefined ? "jr2 cluster: no subcommand" : `unknown cluster subcommand: ${sub}`);
  activity(io, renderCommand(commandNamed("cluster init")));
  activity(io, renderCommand(commandNamed("cluster remove")));
  return 2;
}

async function target(io: Io, values: { context?: unknown }) {
  const kube = io.kubeAdmin ?? kubectlAdmin;
  const context = (values.context as string | undefined) ?? (await kube.context());
  if (!context) throw new Error("no kube context — no cluster to set up");
  return { kube, context, ctx: values.context ? { context: values.context as string } : {} };
}

async function init(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand("cluster init", args);
  if (positionals.length > 0) {
    activity(io, `jr2 cluster init: takes no argument (got ${positionals.join(" ")})`);
    activity(io, renderCommand(commandNamed("cluster init")));
    return 2;
  }
  const { kube, context, ctx } = await target(io, values);
  activity(io, `jr2 cluster init — context ${context}`);
  const kitRegistry = (values["kit-registry"] as string | undefined)?.replace(/\/+$/, "");
  const log = (line: string) => activity(io, line);
  // The operator image of the node read and the trial pods: built from a kit checkout as `jr2 up` builds it, else
  // the published one (ADR-0038). A checkout against a context that is not kind is refused here, before any change.
  const operatorImage = await operatorImageSource({
    build: io.build ?? pnpmDockerBuild,
    ...(io.kitDir ? { kitDir: io.kitDir } : {}),
    context,
    ...(kitRegistry ? { kitRegistry } : {}),
    log,
  });
  return await clusterInit(kube, {
    ...ctx,
    ...(kitRegistry ? { kitRegistry } : {}),
    operatorImage,
    confirm: async (question, lines) => {
      for (const line of lines) activity(io, line);
      return values.yes === true || (await confirmOrBail(io, `${question} (context ${context})`));
    },
    log,
  });
}

async function remove(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseCommand("cluster remove", args);
  if (positionals.length > 0) {
    activity(io, `jr2 cluster remove: takes no argument (got ${positionals.join(" ")})`);
    activity(io, renderCommand(commandNamed("cluster remove")));
    return 2;
  }
  const { kube, context, ctx } = await target(io, values);
  const ok =
    values.yes === true ||
    (await confirmOrBail(
      io,
      `remove the Kata Containers that jr2 cluster init installed on context ${context}, by kata-deploy's cleanup? ` +
        "It restarts containerd on each such node, and leaves an empty imports = [] line in its config.toml, the " +
        "empty folders /opt/kata and /etc/crio, /run/lock with the empty file kata-deploy.lock, the empty folder " +
        `/run/kata, ${KATA_DIRECT_VOLUMES} with ${KATA_DIRECT_VOLUME_FOLDERS}, and the loaded modules vhost, ` +
        "vhost_net and vhost_vsock, and vsock_diag, which jr2's read of each node loads (ADR-0085)",
    ));
  if (!ok) {
    activity(io, "cluster remove: aborted — nothing was changed");
    return 1;
  }
  const kitRegistry = values["kit-registry"] as string | undefined;
  await uninstallKata(kube, {
    ...(kitRegistry ? { kitRegistry: kitRegistry.replace(/\/+$/, "") } : {}),
    ...ctx,
    log: (line) => activity(io, line),
  });
  activity(io, "cluster remove: done");
  return 0;
}
