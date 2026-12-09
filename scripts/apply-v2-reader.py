#!/usr/bin/env python3
"""Safely attach Knowledge Planet V2 Reader CSS/JS to specified note HTML files.

Never modifies, trims, or rewrites article body content, tables, images, or scripts.
Idempotent: skips files already marked with <!-- kp-v2-reader -->.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MARKER = "<!-- kp-v2-reader -->"

FONT_SNIPPET = """  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Noto+Sans+TC:wght@400;500;600;700&display=swap">"""

V2_SNIPPET = """  <!-- kp-v2-reader -->
  <link rel="stylesheet" href="../assets/css/medical-reader.css?v=2.0.0">
  <script defer src="../assets/js/medical-reader-data.js?v=2.0.0"></script>
  <script defer src="../assets/js/medical-reader.js?v=2.0.0"></script>"""


def patch_html_tag(html: str) -> str:
    def repl(match):
        tag = match.group(0)
        # Ensure kp-v2-reader class is present
        if re.search(r'\bclass\s*=\s*"([^"]*)"', tag):
            tag = re.sub(
                r'\bclass\s*=\s*"([^"]*)"',
                lambda m: m.group(0) if "kp-v2-reader" in m.group(1).split() else f'class="{m.group(1)} kp-v2-reader"',
                tag,
                count=1,
            )
        else:
            tag = tag[:-1] + ' class="kp-v2-reader">'
        # Ensure default data-theme="dark" if absent
        if "data-theme=" not in tag:
            tag = tag[:-1] + ' data-theme="dark">'
        return tag

    return re.sub(r"<html\b[^>]*>", repl, html, count=1, flags=re.IGNORECASE)


def apply_to_file(path: Path) -> bool:
    raw = path.read_text(encoding="utf-8")
    if MARKER in raw:
        return False

    updated = patch_html_tag(raw)
    has_noto = "Noto+Sans+TC" in updated or "Noto Sans TC" in updated
    has_inter = "family=Inter" in updated
    inject_parts = []
    if not (has_noto and has_inter):
        inject_parts.append(FONT_SNIPPET)
    inject_parts.append(V2_SNIPPET)
    inject_block = "\n".join(inject_parts) + "\n</head>"

    if "</head>" not in updated.lower():
        raise ValueError(f"No </head> tag in {path}")

    updated = re.sub(r"</head>", inject_block, updated, count=1, flags=re.IGNORECASE)
    path.write_text(updated, encoding="utf-8")
    return True


def main():
    targets = sys.argv[1:]
    if not targets:
        print("Usage: apply-v2-reader.py <file1.html> [file2.html ...]")
        sys.exit(1)

    changed = 0
    for arg in targets:
        p = Path(arg)
        if not p.is_absolute():
            p = ROOT / arg
        if not p.is_file():
            print(f"MISSING: {arg}")
            continue
        if apply_to_file(p):
            print(f"PATCHED: {p.relative_to(ROOT)}")
            changed += 1
        else:
            print(f"SKIPPED (already V2): {p.relative_to(ROOT)}")
    print(f"Total patched: {changed}")


if __name__ == "__main__":
    main()
