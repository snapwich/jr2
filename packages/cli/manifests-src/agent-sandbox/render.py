"""Render the agent-sandbox manifest that the CLI ships (ADR-0001, ADR-0019), from the release's core manifest on stdin.

usage: curl -fsSL <release>/sandbox.yaml | python3 -I packages/cli/manifests-src/agent-sandbox/render.py v1.0.12 > packages/cli/manifests/agent-sandbox/agent-sandbox.json

The core manifest only: the namespace agent-sandbox-system, the controller's ServiceAccount, ClusterRole and binding,
metrics Service and Deployment, and the CRD sandboxes.agents.x-k8s.io. None of agent-sandbox's extensions.

- Each object gets the annotation `jr2.dev/agent-sandbox` with the release's version, so that `jr2 up` knows an
  agent-sandbox that jr2 installed, and its version.
- The controller runs with `--cache-label-selectors=true`: its caches of pods and Services hold only the objects with
  agent-sandbox's own label.
- The controller's image is pinned to its tag and digest (`docker buildx imagetools inspect`), so that `kitRegistry`
  can re-home it at the same digest (ADR-0044).
"""

import json
import subprocess
import sys

import yaml

ANNOTATION = "jr2.dev/agent-sandbox"
FLAG = "--cache-label-selectors=true"


def digest_of(ref: str) -> str:
    out = subprocess.run(
        ["docker", "buildx", "imagetools", "inspect", ref, "--format", "{{json .Manifest}}"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return json.loads(out)["digest"]


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("usage: render.py <version> < sandbox.yaml")
    version = sys.argv[1]
    docs = [d for d in yaml.safe_load_all(sys.stdin) if d]
    kinds = sorted(d["kind"] for d in docs)
    want = sorted(
        ["Namespace", "ServiceAccount", "ClusterRole", "ClusterRoleBinding", "Service", "Deployment", "CustomResourceDefinition"]
    )
    if kinds != want:
        sys.exit(f"render: the manifest has {kinds}, not the core objects {want}")
    image = None
    for d in docs:
        meta = d.setdefault("metadata", {})
        # `annotations: null` reads as None, which setdefault keeps.
        if meta.get("annotations") is None:
            meta["annotations"] = {}
        meta["annotations"][ANNOTATION] = version
        if d["kind"] == "Deployment":
            [c] = d["spec"]["template"]["spec"]["containers"]
            repo, tag = c["image"].rsplit(":", 1)
            if tag != version:
                sys.exit(f"render: the controller's image {c['image']} is not of {version}")
            image = {"repo": repo, "tag": tag, "digest": digest_of(c["image"])}
            c["image"] = f"{repo}:{tag}@{image['digest']}"
            c["args"] = [*c.get("args", []), FLAG]
    json.dump(
        {
            "generated": "by `just agent-sandbox-manifest` from the core manifest of the agent-sandbox release; do not edit",
            "version": version,
            "annotation": ANNOTATION,
            "image": image,
            "objects": docs,
        },
        sys.stdout,
        indent=1,
    )
    sys.stdout.write("\n")


main()
