"""Render the kata-deploy manifest that the CLI ships (ADR-0085), from one `helm template` for each VMM.

usage: python3 -I packages/cli/manifests-src/kata/render.py <renders> packages/cli/manifests/kata/kata-deploy.json
       [--refresh] > <new manifest>

`<renders>` is a folder with one render of the chart for each VMM, `cloud-hypervisor.yaml` and `qemu.yaml`. The second
argument is the manifest that the CLI ships now: its pins are kept (below).

`jr2 cluster init` applies the manifest with kubectl alone, so this does what `helm install` and `helm uninstall` do with
the chart's hooks:

- `install`: each object with no hook. An object that is the same in each render is in `install` of the manifest, jr2's
  RuntimeClass among them: a cluster has one, so the renders must agree on it. An object that differs is in `install` of
  its VMM (`vmms`): the handler's configuration, the template of the node Jobs, and the post-install dispatcher Job,
  which comes last. A `kubectl apply` of a whole render would also run the pre-delete cleanup dispatcher at install.
- `cleanup`: the pre-delete cleanup dispatcher Job, which is the same in each render. The post-delete Job of the chart only
  deletes RBAC objects of the release; `jr2 cluster remove` deletes the objects of `install` itself, so that Job and its
  RBAC are left out.

`arches` of a VMM is the architectures on which its handler installs, as the chart gives them to kata-deploy.

Each image is pinned to its tag and digest, so a tag that moves (the chart's `kubectl:latest`) does not change what a
node runs, and `kitRegistry` can re-home it at the same digest (ADR-0044). An image whose repository and tag the shipped
manifest already pins keeps that digest, so a render for another value does not change an image that the tiers ran.
Only an image that the manifest does not pin, or each image with `--refresh`, gets the digest that its tag names now
(`docker buildx imagetools inspect`).
Each object gets the annotation `jr2.dev/kata`, whose value is the chart's version and a digest of the install, so that
jr2 knows a Kata that jr2 installed, and an install of other values.
"""

import hashlib
import json
import pathlib
import re
import subprocess
import sys

import yaml

ANNOTATION = "jr2.dev/kata"
NODES = "JR2_NODES"
CHART_VERSION = "4.3.1"
VMMS = ["cloud-hypervisor", "qemu"]
RUNTIME_CLASS = "kata-jr2"
CUSTOM_CONFIGS = "kata-deploy-custom-configs"


def digest_of(ref: str) -> str:
    out = subprocess.run(
        ["docker", "buildx", "imagetools", "inspect", ref, "--format", "{{json .Manifest}}"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return json.loads(out)["digest"]


def shipped_pins(path: str) -> dict[tuple[str, str], str]:
    """The digest of each image that the shipped manifest pins, by its repository and tag."""
    try:
        images = json.load(open(path)).get("images", [])
    except FileNotFoundError:
        return {}
    return {(i["repo"], i["tag"]): i["digest"] for i in images}


def phases_of(render: str) -> tuple[list, list]:
    """The objects of the install, a hook's last, and those of the cleanup."""
    install, cleanup = [], []
    for d in [d for d in yaml.safe_load_all(render) if d]:
        hooks = set(filter(None, (d["metadata"].get("annotations") or {}).get("helm.sh/hook", "").split(",")))
        if "post-delete" in hooks:
            continue
        if "pre-delete" in hooks:
            cleanup.append(d)
            continue
        install.append((1 if hooks else 0, d))
    return [d for _, d in sorted(install, key=lambda x: x[0])], cleanup


def arches_of(install: list) -> list[str]:
    """The architectures of jr2's handler: the last field of its line in kata-deploy's list of custom runtimes."""
    lists = [d["data"]["custom-runtimes.list"] for d in install if d["metadata"]["name"] == CUSTOM_CONFIGS]
    lines = [line for text in lists for line in text.split("\n") if line.strip()]
    if len(lines) != 1 or not lines[0].startswith(f"{RUNTIME_CLASS}:"):
        sys.exit(f"render: {CUSTOM_CONFIGS} must have the one custom runtime {RUNTIME_CLASS}, and has {lines}")
    return lines[0].split(":")[4].split(",")


def main() -> None:
    args = [a for a in sys.argv[1:] if a != "--refresh"]
    refresh = "--refresh" in sys.argv[1:]
    if len(args) != 2:
        sys.exit("usage: render.py <renders> <shipped manifest> [--refresh]")
    here = pathlib.Path(__file__).parent
    kept = {} if refresh else shipped_pins(args[1])
    renders = {vmm: phases_of((pathlib.Path(args[0]) / f"{vmm}.yaml").read_text()) for vmm in VMMS}
    first, *others = renders.values()
    if any(cleanup != first[1] for _, cleanup in others):
        sys.exit("render: the cleanup differs between the VMMs, and jr2 has one removal")
    install = [d for d in first[0] if all(d in other for other, _ in others)]
    if not any(d["kind"] == "RuntimeClass" for d in install):
        sys.exit(f"render: the RuntimeClass {RUNTIME_CLASS} differs between the VMMs, and a cluster has one")
    own = {vmm: [d for d in objects if d not in install] for vmm, (objects, _) in renders.items()}

    text = json.dumps({"install": install, "vmms": own, "cleanup": first[1]})
    # An image is in a container's `image`, or in the YAML text of the node Jobs' template (a ConfigMap's value).
    image = re.compile(r'image:\s*([^\s"\\]+)|"image":\s*"([^"]+)"')
    refs = sorted(set(m for pair in image.findall(text) for m in pair if m))
    pinned, pin_of = [], {}
    for ref in refs:
        repo, tag = ref.rsplit(":", 1)
        digest = kept.get((repo, tag)) or digest_of(ref)
        pinned.append({"repo": repo, "tag": tag, "digest": digest})
        pin_of[ref] = f"{repo}:{tag}@{digest}"

    # Pin each ref where the pattern found it, in one pass: a text replace of one ref would also change a longer ref
    # that starts with it (`x:1` in `x:1.2`).
    def pin(m: re.Match[str]) -> str:
        g = 1 if m.group(1) else 2
        start, end = m.start(g) - m.start(), m.end(g) - m.start()
        return m.group()[:start] + pin_of[m.group(g)] + m.group()[end:]

    phases = json.loads(image.sub(pin, text))
    for vmm, objects in phases["vmms"].items():
        if NODES not in json.dumps(objects):
            sys.exit(f"render: the node list placeholder {NODES} is not in the render of {vmm}")
    installed = {"install": phases["install"], "vmms": phases["vmms"]}
    version = f"{CHART_VERSION}-{hashlib.sha256(json.dumps(installed, sort_keys=True).encode()).hexdigest()[:12]}"
    for d in [*phases["install"], *(d for objects in phases["vmms"].values() for d in objects), *phases["cleanup"]]:
        # `annotations: null` in a template reads as None, which setdefault keeps.
        if d["metadata"].get("annotations") is None:
            d["metadata"]["annotations"] = {}
        d["metadata"]["annotations"][ANNOTATION] = version
        # Helm's hook annotations mean nothing to kubectl; they go, so that nothing reads the objects as Helm's.
        for key in [k for k in d["metadata"]["annotations"] if k.startswith("helm.sh/")]:
            del d["metadata"]["annotations"][key]

    def custom_runtimes(vmm: str) -> str:
        values = (here / f"values.{vmm}.yaml").read_text()
        return values[values.index("customRuntimes:") :]

    json.dump(
        {
            "generated": "by `just kata-manifest` from the kata-deploy chart and packages/cli/manifests-src/kata/; do not edit",
            "chart": CHART_VERSION,
            "version": version,
            "nodes": NODES,
            "images": pinned,
            "install": phases["install"],
            "vmms": {
                vmm: {
                    "arches": arches_of(renders[vmm][0]),
                    "customRuntimes": custom_runtimes(vmm),
                    "install": phases["vmms"][vmm],
                }
                for vmm in VMMS
            },
            "cleanup": phases["cleanup"],
        },
        sys.stdout,
        indent=1,
    )
    sys.stdout.write("\n")


main()
