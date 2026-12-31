"""Release the audited launcher file set from main. Never replace an asset."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import time
import zipfile

REPO = "nafnann6/CodeOndev"
ROOT = Path("launcher")


def gh(*args, body=None):
    return subprocess.check_output(["gh", *args], input=json.dumps(body).encode() if body else None)


def api(route, body=None):
    flags = ["--method", "PUT", "--input", "-"] if body else []
    return json.loads(gh("api", f"repos/{REPO}/{route}", *flags, body=body))


def require(ok, problem):
    if not ok:
        raise RuntimeError(problem)


def package(version):
    meta = json.loads((ROOT / "compatibility.json").read_bytes())
    files = meta.pop("files")
    require(set(meta) == {"requires", "baseVersion"} and meta["baseVersion"] == 10, "Unsupported base")
    require(set(meta["requires"]) == {"bb-runtime.json", "linux-runtime.json", "rootfs-version.json", "package.json"}
            and all(re.fullmatch("[0-9a-f]{64}", h) for h in meta["requires"].values()), "Invalid compatibility pins")
    paths = list(ROOT.rglob("*"))
    require(not any(p.is_symlink() for p in paths), "Symlink in launcher")
    require(sorted(str(p.relative_to(ROOT)) for p in paths if p.is_file()) ==
            sorted(files + ["compatibility.json"]), "Unexpected or missing file")
    require(files == sorted(set(files)) and len(files) == 22, "File set changed")
    entries = {"manifest.json": json.dumps(dict(version=version, **meta), sort_keys=True).encode()}
    for name in files:
        require(re.fullmatch(r"start\.sh|package\.json|src/[a-z-]+\.m?js|public/index\.html|bin/(opencode|shizuku-client\.mjs)|skills/(publish|shizuku|gh-oauth-login)/SKILL\.md|skills/publish/scripts/(publish-check|screenshot)\.mjs", name), "Invalid launcher path")
        path = ROOT / name
        content = path.read_bytes()
        require(content.decode().strip() and len(content) <= 512 * 1024, "Invalid script")
        require(not re.search(rb"gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|sk-[\w-]{20,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY|(?i:secret|password|token)\s*[:=]\s*['\x22][^'\x22]+['\x22]", content), "Review sensitive literal in " + name)
        if name.endswith(".js") or name.endswith(".mjs"):
            subprocess.run(["node", "--check", path], check=True)
        if name in ("start.sh", "bin/opencode"):
            subprocess.run(["sh", "-n", path], check=True)
        entries[name] = content
    require(hashlib.sha256(entries["package.json"]).hexdigest() == meta["requires"]["package.json"], "Package drift")
    require(sum(map(len, entries.values())) <= 2**21, "Launcher too large")
    target = Path(f"launcher-v{version}.zip")
    with zipfile.ZipFile(target, "w") as z:
        for name, data in entries.items():
            info = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
            info.external_attr = (0o100755 if name in ("bin/opencode", "start.sh") or name.endswith(".mjs") else 0o100644) << 16
            z.writestr(info, data, zipfile.ZIP_DEFLATED, compresslevel=9)
    with zipfile.ZipFile(target) as z:
        require(z.namelist() == list(entries) and all(z.read(n) == b for n, b in entries.items()), "ZIP round trip")
    return target


def launcher_tree(sha):
    return next(entry["sha"] for entry in api("git/trees/" + sha)["tree"] if entry["path"] == "launcher")


def main():
    sha = os.environ["GITHUB_SHA"]
    require(api("git/ref/heads/main")["object"]["sha"] == sha, "Stale checkout")
    current = api("contents/config.json?ref=main")
    raw = base64.b64decode(current["content"])
    config = json.loads(raw)
    version = config["launcher"]["version"] + 1
    require(type(version) is int and version >= 12, "Invalid version")
    if version > 12:
        previous = api("git/ref/tags/launcher-v" + str(version - 1))["object"]["sha"]
        if launcher_tree(previous) == launcher_tree(sha):
            print("Launcher source already released")
            return
    tag = f"launcher-v{version}"
    archive = package(version)
    data = archive.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    url = f"https://github.com/{REPO}/releases/download/{tag}/{archive.name}"
    print(tag, digest, len(data), flush=True)
    latest = api("releases/latest")
    refs = api("git/matching-refs/tags/" + tag)
    if not any(ref["ref"] == "refs/tags/" + tag for ref in refs):
        gh("release", "create", tag, str(archive), "--repo", REPO, "--target", sha,
           "--latest=false", "--title", f"Launcher v{version}", "--notes", f"SHA-256 `{digest}`")
    require(api("git/ref/tags/" + tag)["object"]["sha"] == sha, "Conflicting release tag")
    release = api("releases/tags/" + tag)
    if api("releases/latest")["id"] == release["id"]:
        require(latest["id"] != release["id"], "Review Latest before resuming")
        gh("api", "-X", "PATCH", f"repos/{REPO}/releases/{latest['id']}", "-f", "make_latest=true")
    require(api("releases/latest")["id"] == latest["id"], "Latest changed")
    asset, = release["assets"]
    require(not release["draft"] and not release["prerelease"] and asset["browser_download_url"] == url
            and asset["digest"] == "sha256:" + digest, "Release mismatch")
    for attempt in range(8):
        response = subprocess.run(["curl", "-qfsSL", "--max-time", "20", url], stdout=subprocess.PIPE)
        if response.returncode == 0:
            break
        time.sleep(4)
    require(response.returncode == 0 and response.stdout == data, "Public bytes mismatch")
    if version == 12 and os.getenv("PROMOTE_V12") != "true":
        print("Bootstrap verified. Awaiting consumer test and promotion.")
        return
    old = json.dumps(config["launcher"]).encode()
    pointer = dict(version=version, url=url, sha256=digest)
    require(raw.count(old) == 1, "Pointer formatting changed")
    new = raw.replace(old, json.dumps(pointer).encode())
    require(json.loads(new) == dict(config, launcher=pointer), "Unexpected config diff")
    require(api("git/ref/heads/main")["object"]["sha"] == sha, "Main advanced")
    chat = os.getenv("CHAT_ID") or "unknown"
    require(re.fullmatch("thr_[a-z0-9]+|unknown", chat), "Invalid chat id")
    result = api("contents/config.json", dict(branch="main", sha=current["sha"],
        content=base64.b64encode(new).decode(),
        message=f"feat(config): select verified launcher v{version}\n\nChat-Id: {chat}"))
    print(result["commit"]["html_url"])
    require(base64.b64decode(api("contents/config.json?ref=main")["content"]) == new, "Readback failed")


if __name__ == "__main__":
    main()
