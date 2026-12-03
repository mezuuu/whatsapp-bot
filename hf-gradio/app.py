import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parent
NODE_DIST_URL = "https://nodejs.org/dist"
NODE_MAJOR = 22


def download(url, destination):
    digest = hashlib.sha256()
    with urlopen(url, timeout=60) as response, destination.open("wb") as output:
        while chunk := response.read(1024 * 1024):
            output.write(chunk)
            digest.update(chunk)
    return digest.hexdigest()


def install_node():
    if sys.platform != "linux":
        raise RuntimeError("The Hugging Face Gradio adapter requires Linux.")

    machine = platform.machine().lower()
    architecture = {"x86_64": "x64", "aarch64": "arm64"}.get(machine)
    if not architecture:
        raise RuntimeError(f"Unsupported Linux architecture: {machine}")

    with urlopen(f"{NODE_DIST_URL}/index.json", timeout=30) as response:
        releases = json.load(response)

    platform_name = f"linux-{architecture}"
    release = next(
        (
            item
            for item in releases
            if item["version"].startswith(f"v{NODE_MAJOR}.")
            and item["lts"]
            and platform_name in item["files"]
        ),
        None,
    )
    if release is None:
        raise RuntimeError(f"No Node.js {NODE_MAJOR} LTS release found for {platform_name}.")

    version = release["version"]
    archive_name = f"node-{version}-{platform_name}.tar.xz"
    archive_url = f"{NODE_DIST_URL}/{version}/{archive_name}"
    checksums_url = f"{NODE_DIST_URL}/{version}/SHASUMS256.txt"
    with urlopen(checksums_url, timeout=30) as response:
        checksum_lines = response.read().decode("utf-8").splitlines()

    expected_hash = next(
        (
            line.split()[0]
            for line in checksum_lines
            if len(line.split()) == 2 and line.split()[1].lstrip("*") == archive_name
        ),
        None,
    )
    if expected_hash is None:
        raise RuntimeError(f"Missing SHA-256 checksum for {archive_name}.")

    cache_root = Path(tempfile.gettempdir()) / "hf-node-runtime"
    install_root = cache_root / f"node-{version}-{architecture}"
    node_binary = install_root / "bin" / "node"
    npm_binary = install_root / "bin" / "npm"
    if node_binary.is_file() and npm_binary.is_file():
        return install_root

    cache_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="hf-node-") as temporary_directory:
        temporary_path = Path(temporary_directory)
        archive_path = temporary_path / archive_name
        actual_hash = download(archive_url, archive_path)
        if actual_hash.lower() != expected_hash.lower():
            raise RuntimeError(f"SHA-256 verification failed for {archive_name}.")

        with tarfile.open(archive_path, mode="r:xz") as archive:
            archive.extractall(temporary_path)

        extracted_root = temporary_path / f"node-{version}-{platform_name}"
        if not (extracted_root / "bin" / "node").is_file():
            raise RuntimeError("The downloaded Node.js archive is missing its runtime.")
        shutil.copytree(extracted_root, install_root, dirs_exist_ok=True, symlinks=True)

    if not node_binary.is_file() or not npm_binary.is_file():
        raise RuntimeError("Node.js installation did not produce both node and npm.")
    return install_root


def main():
    if not (ROOT / "package.json").is_file() or not (ROOT / "package-lock.json").is_file():
        raise RuntimeError(
            "Place this file beside backend/package.json and backend/package-lock.json "
            "at the root of the Hugging Face Space."
        )

    runtime_root = install_node()
    node_bin = runtime_root / "bin"
    environment = os.environ.copy()
    environment["PATH"] = f"{node_bin}{os.pathsep}{environment.get('PATH', '')}"
    environment.setdefault("PORT", "7860")
    environment.setdefault("NODE_ENV", "production")
    environment.setdefault("AUTH_DIR", str(ROOT / "auth_info"))
    environment.setdefault("TMP_DIR", str(ROOT / "tmp"))

    subprocess.run(
        [str(node_bin / "npm"), "ci", "--omit=dev"],
        cwd=ROOT,
        env=environment,
        check=True,
    )
    os.execve(
        str(node_bin / "node"),
        [str(node_bin / "node"), str(ROOT / "src" / "index.js")],
        environment,
    )


if __name__ == "__main__":
    main()
