"""Inspect and evict selected old, registry-backed Nexus staging image sets.

Run manually on the designated staging host, outside any deployment window.
Defaults to inspection. Pass complete Git SHAs, oldest first. No prune, forced
removal, volume deletion or stopping containers. Preserve the printed digest
list as rollback evidence. Confirm the configured retention pins before use.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
import subprocess
import time

REPO = re.compile(r"ghcr\.io/ashour158/nexus-[a-z0-9-]+")
SHA = re.compile(r"[0-9a-f]{40}")
STATE = Path("/var/lib/nexus-stage")


def docker(*args):
    return subprocess.check_output(
        ["docker", *args], text=True, timeout=600 if args[:2] == ("image", "rm") else 90
    ).strip()


def candidates(lines, approved, pins):
    sets = {}
    for line in lines:
        repo, tag, digest = line.split()
        if not REPO.fullmatch(repo) or not SHA.fullmatch(tag):
            continue
        sets.setdefault(tag, {})[repo] = digest
    protected = set(sorted(approved, key=approved.get, reverse=True)[:5]) | pins
    return {
        tag: refs
        for tag, refs in sets.items()
        if tag in approved
        and tag not in protected
        and len(refs) == 33
        and all(
            re.fullmatch(r"sha256:[a-f0-9]{64}", digest) for digest in refs.values()
        )
    }


def inventory():
    approved = {
        p.stem: p.stat().st_mtime
        for p in STATE.glob("*.ok")
        if SHA.fullmatch(p.stem) and not p.is_symlink()
    }
    files = [Path("/etc/nexus/staging.env"), Path("/etc/nexus/hetzner.yml")]
    files.extend(p for p in (STATE / "rollback").rglob("*") if p.is_file())
    pins = {
        tag
        for path in files
        for tag in SHA.findall(path.name + "\n" + path.read_text(errors="ignore"))
    }
    for attempt in range(4):
        containers = docker("ps", "-aq").split()
        if not containers:
            raise RuntimeError("expected a staging host with containers")
        try:
            refs = docker(
                "inspect", "--format", "{{.Config.Image}} {{.Image}}", *containers
            )
            break
        except subprocess.CalledProcessError:
            if attempt == 3:
                raise
            time.sleep(2)
    pins.update(SHA.findall(refs))
    lines = docker(
        "image", "ls", "--digests", "--format", "{{.Repository}} {{.Tag}} {{.Digest}}"
    )
    groups = candidates(lines.splitlines(), approved, pins)
    return {
        tag: group
        for tag, group in groups.items()
        if not any(d in refs for d in group.values())
    }


def verify(item):
    repo, digest = item
    data = json.loads(docker("manifest", "inspect", repo + "@" + digest))
    return data.get("schemaVersion") == 2 and bool(
        data.get("manifests") or data.get("layers")
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tags", nargs="*")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    groups = inventory()
    if not args.tags:
        if args.apply:
            parser.error("provide an explicit release list")
        print("\n".join(sorted(groups)))
    for tag in args.tags:
        if tag not in groups:
            raise RuntimeError("not an eligible staging release")
        refs = groups[tag]
        with ThreadPoolExecutor(max_workers=4) as pool:
            if not all(pool.map(verify, refs.items())):
                raise RuntimeError("registry verification failed")
        print(json.dumps({"release": tag, "digests": refs}), flush=True)
        if args.apply:
            if inventory().get(tag) != refs:
                raise RuntimeError("container pins or local digests changed")
            for repo, digest in refs.items():
                ref = repo + ":" + tag
                pinned = docker(
                    "image", "inspect", "--format", "{{json .RepoDigests}}", ref
                )
                if repo + "@" + digest not in json.loads(pinned):
                    raise RuntimeError("digest changed before removal")
                docker("image", "rm", "--no-prune", ref)
            print("Evicted", tag, flush=True)
            time.sleep(2)


if __name__ == "__main__":
    main()
