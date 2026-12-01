#!/usr/bin/env python3
"""Sync TradingView watchlists into trading-in-the-zone/watchlists.json.

The RS scan page (trading-in-the-zone/rs_30m_4h_1d.html) loads
./watchlists.json on every visit and replaces its built-in preset lists
with the JSON lists, so keeping this file fresh keeps the page fresh.

No third-party packages: Python 3.8+ standard library only.

Auth
----
Copy the ``sessionid`` cookie from a logged-in TradingView browser
session (F12 -> Application -> Cookies -> tradingview.com -> sessionid)
and set it as an environment variable. Never commit it, never paste it
in chat, and never put it on a command line (it would land in shell
history)::

    export TV_SESSIONID='paste-the-cookie-value-here'

Optionally also set ``TV_SESSIONID_SIGN`` to the ``sessionid_sign``
cookie value; some accounts need both cookies for the watchlist API.

How TradingView is queried (undocumented internal API, may change)
-------------------------------------------------------------------
GET https://www.tradingview.com/api/v1/symbols_list/all/
    -> the account's custom watchlists (id + name; symbols included
       when the server returns them)
GET https://www.tradingview.com/api/v1/symbols_list/custom/<id>/
    -> one watchlist with its full symbol list
GET https://www.tradingview.com/api/v1/symbols_list/colored/<color>/
    -> one colour-flagged list (red/orange/yellow/green/blue/purple)

Watchlist entries may contain section markers (e.g. "大盤", "強勢族群");
each section becomes one ``category`` in the JSON, which is exactly the
shape the RS page expects::

    {"updatedAt": "2026-12-02T00:00:00+00:00", "source": "tradingview",
     "lists": [{"id": "tv_123", "name": "強勢標的", "createdAt": "2026-12-02",
                "categories": [{"name": "大盤",
                                "symbols": ["BINANCE:BTCUSDT.P", ...]}]}]}

Usage (run from the repo root)
------------------------------
    python sync_tv_watchlists.py --out trading-in-the-zone/watchlists.json
    python sync_tv_watchlists.py --out trading-in-the-zone/watchlists.json --push

With ``--push`` the script commits the file only when its content
actually changed, then pushes to the current branch's upstream.
A 401/403 means the sessionid expired: copy a fresh one from the
browser and try again.

Scheduling
----------
Windows Task Scheduler / macOS crontab: run the command above on a
schedule with TV_SESSIONID set in the task's environment.
GitHub Actions: .github/workflows/sync-watchlists.yml in this repo
runs it hourly; add the cookie as a repository secret named
TV_SESSIONID (Settings -> Secrets and variables -> Actions).
"""

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

API_BASE = "https://www.tradingview.com/api/v1/symbols_list"
COLORS = [
    ("red", "🔴", "紅色"),
    ("orange", "🟠", "橘色"),
    ("yellow", "🟡", "黃色"),
    ("green", "🟢", "綠色"),
    ("blue", "🔵", "藍色"),
    ("purple", "🟣", "紫色"),
]
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/140.0.7339.133 Safari/537.36"
)


class SyncError(Exception):
    """A failure that should stop the sync with a clear message."""


def build_headers(sessionid, sessionid_sign=None):
    cookie = "sessionid=" + sessionid
    if sessionid_sign:
        # TradingView's web requests carry the signature cookie too;
        # some accounts/endpoints reject requests without it.
        cookie += "; sessionid_sign=" + sessionid_sign
    return {
        "User-Agent": USER_AGENT,
        "Origin": "https://www.tradingview.com",
        "Referer": "https://www.tradingview.com/",
        "Accept": "application/json",
        "Cookie": cookie,
    }


def fetch_json(url, headers, timeout):
    req = urllib.request.Request(url, headers=headers, method="GET")
    last_error = None
    for attempt in (1, 2):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", "replace")[:200]
            except Exception:
                pass
            if exc.code in (401, 403):
                raise SyncError(
                    "TradingView rejected the session (HTTP %s). The sessionid "
                    "probably expired: copy a fresh 'sessionid' cookie from a "
                    "logged-in TradingView browser tab and update TV_SESSIONID. "
                    "Server said: %s" % (exc.code, detail)
                )
            if exc.code >= 500 and attempt == 1:
                last_error = exc
                time.sleep(2)
                continue
            raise SyncError(
                "TradingView request failed (HTTP %s): %s" % (exc.code, detail)
            )
        except (urllib.error.URLError, TimeoutError) as exc:
            # Includes read timeouts: TradingView occasionally stalls a
            # first request; one retry is enough in practice.
            if attempt == 1:
                last_error = exc
                time.sleep(2)
                continue
            raise SyncError("Could not reach TradingView (%s)" % exc)
    raise SyncError("Could not reach TradingView (%s)" % last_error)


def pick_list_array(payload):
    """The list endpoint returns an array, or an object wrapping one."""
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict):
        for key in ("results", "lists", "items"):
            if isinstance(payload.get(key), list):
                return payload[key]
    return []


def symbol_from_entry(entry):
    """Return the symbol string for a plain symbol entry, else None."""
    if isinstance(entry, str):
        return entry.strip().upper() or None
    if isinstance(entry, dict):
        for key in ("symbol", "s", "raw"):
            value = entry.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip().upper()
    return None


def is_section_entry(entry):
    """True when a watchlist entry is a section header, not a symbol."""
    if not isinstance(entry, dict):
        return False
    if entry.get("type") in ("section", "header"):
        return True
    if entry.get("isSection"):
        return True
    if "section" in entry and isinstance(entry.get("section"), str):
        return True
    # A dict with a name/title but no symbol field is a header.
    if symbol_from_entry(entry) is None and isinstance(
        entry.get("name") or entry.get("title"), str
    ):
        return True
    return False


def section_name(entry):
    for key in ("section", "name", "title"):
        value = entry.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return "未分類"


def entries_to_categories(entries):
    """Group a watchlist's raw entries into [{name, symbols}].

    String / symbol entries go into the current category; a section
    marker starts a new category. TradingView serialises section
    headers as plain strings starting with "###" (sometimes followed
    by an invisible U+2064), and as dicts with a section/name field.
    Without any markers everything lands in a single "全部" category.
    Symbols are de-duplicated, order kept.
    """
    categories = [{"name": "全部", "symbols": []}]
    seen = set()

    def start_section(name):
        name = (name or "").strip()
        if not name:
            return
        if not categories[-1]["symbols"] and categories[-1]["name"] == "全部":
            categories[-1]["name"] = name  # rename the empty default
        elif categories[-1]["name"] != name:
            categories.append({"name": name, "symbols": []})

    for entry in entries or []:
        if isinstance(entry, str):
            stripped = entry.strip()
            if stripped.startswith("###"):
                # Section header: "###強勢族群" or "###\u2064先進封裝"
                start_section(
                    stripped[3:].lstrip("\u2064\u200b\ufeff").strip()
                )
                continue
        if is_section_entry(entry):
            start_section(section_name(entry))
            continue
        symbol = symbol_from_entry(entry)
        if not symbol or symbol in seen:
            continue
        seen.add(symbol)
        categories[-1]["symbols"].append(symbol)
    return [c for c in categories if c["symbols"]]


def fetch_watchlists(sessionid, api_base, timeout, include_colored=True,
                     sessionid_sign=None):
    headers = build_headers(sessionid, sessionid_sign)
    catalog = fetch_json(api_base.rstrip("/") + "/all/", headers, timeout)
    meta_lists = pick_list_array(catalog)
    if not meta_lists:
        raise SyncError(
            "TradingView returned no watchlists. Check that the account "
            "has watchlists and that TV_SESSIONID belongs to it."
        )

    today = datetime.now(timezone.utc).date().isoformat()
    out_lists = []
    for meta in meta_lists:
        if not isinstance(meta, dict):
            continue
        list_id = meta.get("id")
        name = meta.get("name") or (("清單 %s" % list_id) if list_id else "未命名清單")
        symbols = meta.get("symbols")
        if not isinstance(symbols, list):
            # /all/ did not include symbols: fetch this list in full.
            if list_id is None:
                continue
            detail = fetch_json(
                "%s/custom/%s/" % (api_base.rstrip("/"), list_id), headers, timeout
            )
            if isinstance(detail, dict):
                name = detail.get("name") or name
                symbols = detail.get("symbols")
        categories = entries_to_categories(symbols if isinstance(symbols, list) else [])
        if not categories:
            print("  skip empty list: %s" % name, file=sys.stderr)
            continue
        out_lists.append(
            {
                "id": "tv_%s" % list_id if list_id is not None else "tv_%s" % name,
                "name": name,
                "createdAt": today,
                "categories": categories,
            }
        )

    if include_colored:
        # /all/ already returns the colour-flagged lists for some
        # accounts (named e.g. "綠色清單"); do not add them twice.
        known_symbol_sets = {
            frozenset(sym for cat in lst["categories"] for sym in cat["symbols"])
            for lst in out_lists
        }
        for color, emoji, label in COLORS:
            try:
                payload = fetch_json(
                    "%s/colored/%s/" % (api_base.rstrip("/"), color), headers, timeout
                )
            except SyncError as exc:
                print("  warning: coloured list %s skipped: %s" % (color, exc),
                      file=sys.stderr)
                continue
            symbols = payload.get("symbols") if isinstance(payload, dict) else None
            categories = entries_to_categories(
                symbols if isinstance(symbols, list) else []
            )
            if categories:
                symbol_set = frozenset(
                    sym for cat in categories for sym in cat["symbols"]
                )
                if symbol_set in known_symbol_sets:
                    continue  # already present via /all/
                known_symbol_sets.add(symbol_set)
                out_lists.append(
                    {
                        "id": "tv_colored_%s" % color,
                        "name": "%s %s清單" % (emoji, label),
                        "createdAt": today,
                        "categories": categories,
                    }
                )
    return out_lists


def git(repo, *args, check=True):
    result = subprocess.run(
        ["git", "-C", repo, *args],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    if check and result.returncode != 0:
        raise SyncError(
            "git %s failed: %s" % (" ".join(args), result.stderr.strip())
        )
    return result


def push_if_changed(repo, out_path, changed):
    """Commit + push the output file, but only when it changed."""
    if not changed:
        print("No change in %s; nothing to commit." % out_path)
        return
    rel = os.path.relpath(out_path, repo)
    git(repo, "add", "--", rel)
    status = git(repo, "status", "--porcelain", "--", rel).stdout.strip()
    if not status:
        print("No change in %s; nothing to commit." % out_path)
        return
    today = datetime.now(timezone.utc).date().isoformat()
    git(repo, "commit", "-m", "Sync TradingView watchlists (%s)" % today)
    # -u origin HEAD also sets the upstream on a first push, so this
    # works in a fresh clone and in GitHub Actions alike.
    result = git(repo, "push", "-u", "origin", "HEAD", check=False)
    if result.returncode != 0:
        raise SyncError(
            "Committed %s but 'git push' failed: %s\n"
            "The commit is saved locally; run 'git push' manually."
            % (rel, result.stderr.strip())
        )
    print("Committed and pushed %s." % rel)


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Sync TradingView watchlists to watchlists.json "
                    "for the RS scan page."
    )
    parser.add_argument("--out", required=True,
                        help="Output JSON path, e.g. trading-in-the-zone/watchlists.json")
    parser.add_argument("--repo", default=".",
                        help="Repo root (default: current directory). "
                             "--out is resolved relative to it.")
    parser.add_argument("--push", action="store_true",
                        help="Commit the file (only if changed) and push.")
    parser.add_argument("--api-base", default=API_BASE,
                        help=argparse.SUPPRESS)  # testing / API moves
    parser.add_argument("--only", default=None,
                        help="Only sync watchlists whose name contains this text.")
    parser.add_argument("--no-colored", action="store_true",
                        help="Do not sync the colour-flagged lists.")
    parser.add_argument("--timeout", type=float, default=30,
                        help="HTTP timeout in seconds (default 30).")
    args = parser.parse_args(argv)

    sessionid = (os.environ.get("TV_SESSIONID") or "").strip().strip('"').strip("'")
    sessionid_sign = (
        os.environ.get("TV_SESSIONID_SIGN") or ""
    ).strip().strip('"').strip("'") or None
    if not sessionid:
        print(
            "TV_SESSIONID is not set. Copy the 'sessionid' cookie from a "
            "logged-in TradingView browser tab (F12 -> Application -> "
            "Cookies -> tradingview.com) and export it:\n"
            "  export TV_SESSIONID='paste-the-cookie-value-here'",
            file=sys.stderr,
        )
        return 1

    repo = os.path.abspath(args.repo)
    out_path = os.path.abspath(os.path.join(repo, args.out))
    os.makedirs(os.path.dirname(out_path), exist_ok=True)

    try:
        lists = fetch_watchlists(
            sessionid, args.api_base, args.timeout,
            include_colored=not args.no_colored,
            sessionid_sign=sessionid_sign,
        )
    except SyncError as exc:
        print("Error: %s" % exc, file=sys.stderr)
        return 1

    if args.only:
        lists = [x for x in lists if args.only in x["name"]]
        if not lists:
            print("No watchlist name contains %r; nothing written." % args.only,
                  file=sys.stderr)
            return 1

    payload = {
        "updatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": "tradingview",
        "lists": lists,
    }
    # Idempotency: a run must not rewrite the file (and trigger a
    # commit) when the lists themselves are unchanged. updatedAt and
    # createdAt would otherwise differ on every run, so keep the
    # previous file's createdAt per list id and compare lists only.
    changed = True
    try:
        with open(out_path, "r", encoding="utf-8") as handle:
            existing = json.load(handle)
        old_by_id = {
            lst.get("id"): lst.get("createdAt")
            for lst in existing.get("lists", [])
            if isinstance(lst, dict)
        }
        for lst in lists:
            if old_by_id.get(lst["id"]):
                lst["createdAt"] = old_by_id[lst["id"]]
        payload["lists"] = lists
        changed = existing.get("lists") != lists
    except (FileNotFoundError, ValueError, AttributeError):
        pass
    new_bytes = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if changed:
        with open(out_path, "wb") as handle:
            handle.write(new_bytes)

    total_symbols = sum(
        len(cat["symbols"]) for lst in lists for cat in lst["categories"]
    )
    print(
        "Wrote %s: %d lists, %d symbols (%s)."
        % (out_path, len(lists), total_symbols,
           "changed" if changed else "unchanged")
    )
    for lst in lists:
        print("  - %s: %d symbols in %d categories"
              % (lst["name"],
                 sum(len(c["symbols"]) for c in lst["categories"]),
                 len(lst["categories"])))

    if args.push:
        try:
            push_if_changed(repo, out_path, changed)
        except SyncError as exc:
            print("Error: %s" % exc, file=sys.stderr)
            return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
