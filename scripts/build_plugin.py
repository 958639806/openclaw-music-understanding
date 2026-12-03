"""Pack the standalone OpenClaw music review plugin."""

import argparse
from pathlib import Path
from tarfile import open as tar_open


def main():
    skill = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    files = {name: skill / "plugin" / name for name in (
        "package.json", "openclaw.plugin.json", "index.js", "music-review.js", "render.js", "qq-completion.js",
    )}
    files["LICENSE"] = skill / "LICENSE"
    if not all(path.is_file() for path in files.values()):
        parser.error("The QQ adapter and the complete plugin source tree are required.")
    with args.output.open("xb") as output:
        with tar_open(fileobj=output, mode="w:gz") as archive:
            for name, path in files.items():
                entry = archive.gettarinfo(str(path), arcname="package/" + name)
                entry.uid = entry.gid = 0
                entry.uname = entry.gname = ""
                entry.mode = 0o644
                entry.mtime = 0
                with path.open("rb") as source:
                    archive.addfile(entry, source)


if __name__ == "__main__":
    main()
