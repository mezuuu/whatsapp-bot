import os
import shutil
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parent


def main():
    required_files = (ROOT / "package.json", ROOT / "package-lock.json", ROOT / "src" / "index.js")
    missing_files = [str(file_path.name) for file_path in required_files if not file_path.is_file()]
    if missing_files:
        raise RuntimeError(
            "The Space root is missing required backend files: " + ", ".join(missing_files)
        )

    node = shutil.which("node")
    npm = shutil.which("npm")
    if not node or not npm:
        raise RuntimeError("This Gradio Space image must provide both Node.js and npm on PATH.")

    node_version = subprocess.run(
        [node, "--version"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    version_parts = node_version.removeprefix("v").split(".")
    if not version_parts[0].isdigit() or int(version_parts[0]) < 20:
        raise RuntimeError(f"Node.js 20 or newer is required; found {node_version}.")

    environment = os.environ.copy()
    environment.setdefault("PORT", "7860")
    environment.setdefault("NODE_ENV", "production")
    environment.setdefault("AUTH_DIR", str(ROOT / "auth_info"))
    environment.setdefault("TMP_DIR", str(ROOT / "tmp"))

    print(f"Using Node.js {node_version} from the Gradio Space image.", flush=True)
    subprocess.run(
        [npm, "ci", "--omit=dev"],
        cwd=ROOT,
        env=environment,
        check=True,
    )
    subprocess.run(
        [node, str(ROOT / "src" / "index.js")],
        cwd=ROOT,
        env=environment,
        check=True,
    )


if __name__ == "__main__":
    main()
