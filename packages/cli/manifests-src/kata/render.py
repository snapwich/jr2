"""Render the kata-deploy manifest that the CLI ships (ADR-0085), from `helm template` on stdin.

usage: helm template … | python3 -I packages/cli/manifests-src/kata/render.py packages/cli/manifests-src/kata/values.yaml packages/cli/manifests/kata/kata-deploy.json
       [--refresh] > <new manifest>

The second argument is the manifest that the CLI ships now: its pins are kept (below).

`jr2 up` applies the manifest with kubectl alone, so this does what `helm install` and `helm uninstall` do with the
chart's hooks:

- `install`: each object with no hook, then the post-install dispatcher Job. A `kubectl apply` of the whole render would
  also run the pre-delete cleanup dispatcher at install.
- `cleanup`: the pre-delete cleanup dispatcher Job. The post-delete Job of the chart only deletes RBAC objects of the
  release; `jr2 down --all` deletes the objects of `install` itself, so that Job and its RBAC are left out.

Each image is pinned to its tag and digest, so a tag that moves (the chart's `kubectl:latest`) does not change what a
node runs, and `kitRegistry` can re-home it at the same digest (ADR-0044). An image whose repository and tag the shipped
manifest already pins keeps that digest, so a render for another value does not change an image that the tiers ran.
Only an image that the manifest does not pin, or each image with `--refresh`, gets the digest that its tag names now
(`docker buildx imagetools inspect`).
Each object gets the annotation `jr2.dev/kata`, whose value is the chart's version and a digest of the install, so that
`jr2 up` knows a Kata that jr2 installed, and an install of other values.
"""

import hashlib
import json
import re
import subprocess
import sys

import yaml

ANNOTATION = "jr2.dev/kata"
NODES = "JR2_NODES"
CHART_VERSION = "4.3.1"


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


def main() -> None:
    args = [a for a in sys.argv[1:] if a != "--refresh"]
    refresh = "--refresh" in sys.argv[1:]
    if len(args) != 2:
        sys.exit("usage: render.py <values.yaml> <shipped manifest> [--refresh] < helm template")
    values_text = open(args[0]).read()
    kept = {} if refresh else shipped_pins(args[1])
    docs = [d for d in yaml.safe_load_all(sys.stdin) if d]
    install, cleanup = [], []
    for d in docs:
        hooks = set(filter(None, (d["metadata"].get("annotations") or {}).get("helm.sh/hook", "").split(",")))
        if "post-delete" in hooks:
            continue
        if "pre-delete" in hooks:
            cleanup.append(d)
            continue
        install.append((1 if hooks else 0, d))
    install = [d for _, d in sorted(install, key=lambda x: x[0])]

    text = json.dumps({"install": install, "cleanup": cleanup})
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

    text = image.sub(pin, text)
    if NODES not in text:
        sys.exit(f"render: the node list placeholder {NODES} is not in the render")

    phases = json.loads(text)
    version = f"{CHART_VERSION}-{hashlib.sha256(json.dumps(phases['install'], sort_keys=True).encode()).hexdigest()[:12]}"
    for d in phases["install"] + phases["cleanup"]:
        # `annotations: null` in a template reads as None, which setdefault keeps.
        if d["metadata"].get("annotations") is None:
            d["metadata"]["annotations"] = {}
        d["metadata"]["annotations"][ANNOTATION] = version
        # Helm's hook annotations mean nothing to kubectl; they go, so that nothing reads the objects as Helm's.
        for key in [k for k in d["metadata"]["annotations"] if k.startswith("helm.sh/")]:
            del d["metadata"]["annotations"][key]

    custom = values_text[values_text.index("customRuntimes:") :]
    json.dump(
        {
            "generated": "by `just kata-manifest` from the kata-deploy chart and packages/cli/manifests-src/kata/values.yaml; do not edit",
            "chart": CHART_VERSION,
            "version": version,
            "nodes": NODES,
            "images": pinned,
            "customRuntimes": custom,
            "install": phases["install"],
            "cleanup": phases["cleanup"],
        },
        sys.stdout,
        indent=1,
    )
    sys.stdout.write("\n")


main()
