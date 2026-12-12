#!/usr/bin/env python3
"""Static performance and memory-discipline checks for the Roku channel.

Guards against regressions on low-end Roku sticks (64-128 MB texture RAM, slow CPUs):
  1. Every remote/dynamic artwork <Poster> in XML declares explicit loadWidth and loadHeight.
  2. Every dynamically created remote artwork Poster in .brs sets loadWidth and loadHeight before uri.
  3. Task threads (components/tasks/*.brs) never touch m.global, call logApp() directly, or read
     m.top.session outside serve()/currentSession().
  4. External observers on m.global, m.group, namePanel, or ApiReply use observeFieldScoped.
  5. Screens with <Timer> nodes or Hold.brs declare a cleanup field wired for MainScene teardown.

Run from apps/roku: python3 tools/perf-check.py
"""
import glob
import os
import re
import sys


def strip_brs_comments(src: str) -> str:
    out = []
    for line in src.splitlines():
        in_str = False
        cut = len(line)
        for i, ch in enumerate(line):
            if ch == '"':
                in_str = not in_str
            elif ch == "'" and not in_str:
                cut = i
                break
        out.append(line[:cut])
    return "\n".join(out)


def check_xml_posters(bad: list[str]) -> None:
    """Every <Poster> without a static pkg:/images/ URI must either only receive pkg:/images/
    URIs in its paired .brs or declare numeric loadWidth and loadHeight attributes."""
    for xml_path in sorted(glob.glob("components/**/*.xml", recursive=True)):
        brs_path = xml_path[:-4] + ".brs"
        brs_src = strip_brs_comments(open(brs_path, encoding="utf-8").read()) if os.path.exists(brs_path) else ""
        with open(xml_path, encoding="utf-8") as f:
            for lineno, line in enumerate(f, 1):
                if "<Poster" not in line:
                    continue
                uri_m = re.search(r'\buri="([^"]*)"', line)
                if uri_m and uri_m.group(1).startswith("pkg:/images/"):
                    continue
                id_m = re.search(r'\bid="([^"]*)"', line)
                poster_id = id_m.group(1) if id_m else ""
                # Check if this poster only ever gets assigned pkg:/images/ static assets in .brs
                if poster_id and brs_src:
                    aliases = {poster_id, "m." + poster_id}
                    for am in re.finditer(r'\b((?:m\.)?\w+)\s*=\s*m\.top\.findNode\(\s*"' + re.escape(poster_id) + r'"\s*\)', brs_src):
                        aliases.add(am.group(1))
                    alias_pat = "|".join(re.escape(a) for a in sorted(aliases, key=len, reverse=True))
                    assigns = re.findall(
                        r'(?:findNode\(\s*"' + re.escape(poster_id) + r'"\s*\)|(?<![\w.])(?:' + alias_pat + r'))\.uri\s*=\s*([^\n]+)',
                        brs_src,
                    )
                    if assigns and all(expr.strip().startswith('"pkg:/images/') for expr in assigns):
                        continue
                lw = re.search(r'\bloadWidth="(\d+)"', line)
                lh = re.search(r'\bloadHeight="(\d+)"', line)
                if not lw or not lh or int(lw.group(1)) <= 0 or int(lh.group(1)) <= 0:
                    bad.append(f"{xml_path}:{lineno}: remote/dynamic <Poster id=\"{poster_id}\"> missing positive loadWidth/loadHeight")


def check_dynamic_posters(bad: list[str]) -> None:
    """Dynamically created Posters assigned non-pkg URIs must set loadWidth and loadHeight before .uri."""
    for brs_path in sorted(glob.glob("components/**/*.brs", recursive=True)):
        lines = strip_brs_comments(open(brs_path, encoding="utf-8").read()).splitlines()
        for idx, line in enumerate(lines):
            m = re.search(r'(\w+)\s*=\s*\S+\.createChild\("Poster"\)', line)
            if not m:
                continue
            var = m.group(1)
            window = lines[idx + 1 : min(len(lines), idx + 15)]
            uri_idx = None
            uri_expr = ""
            lw_idx = None
            lh_idx = None
            for offset, wline in enumerate(window):
                if re.search(r'\b' + re.escape(var) + r'\.loadWidth\s*=', wline) and lw_idx is None:
                    lw_idx = offset
                if re.search(r'\b' + re.escape(var) + r'\.loadHeight\s*=', wline) and lh_idx is None:
                    lh_idx = offset
                um = re.search(r'\b' + re.escape(var) + r'\.uri\s*=\s*(.+)', wline)
                if um and uri_idx is None:
                    uri_idx = offset
                    uri_expr = um.group(1).strip()
            if uri_idx is None or uri_expr.startswith('"pkg:/images/'):
                continue
            if lw_idx is None or lh_idx is None:
                bad.append(f"{brs_path}:{idx + 1}: dynamic Poster '{var}' loads remote URI without loadWidth/loadHeight")
            elif lw_idx > uri_idx or lh_idx > uri_idx:
                bad.append(f"{brs_path}:{idx + 1}: dynamic Poster '{var}' sets loadWidth/loadHeight after .uri")


def check_tasks(bad: list[str]) -> None:
    """Task thread code must not rendezvous on m.global, logApp(), or uncached m.top.session."""
    for brs_path in sorted(glob.glob("components/tasks/*.brs")):
        src = strip_brs_comments(open(brs_path, encoding="utf-8").read())
        lines = src.splitlines()
        cur_fn = ""
        for lineno, line in enumerate(lines, 1):
            fm = re.match(r'^\s*(?:sub|function)\s+(\w+)\s*\(', line, re.I)
            if fm:
                cur_fn = fm.group(1).lower()
            if re.search(r'\bm\.global\b', line):
                bad.append(f"{brs_path}:{lineno}: Task thread reads/writes m.global (cross-thread rendezvous)")
            if re.search(r'\blogApp\s*\(', line):
                bad.append(f"{brs_path}:{lineno}: Task thread calls logApp() directly (use async logEntry field)")
            if re.search(r'=\s*m\.top\.session\b|\bm\.top\.session\.', line) and cur_fn not in ("serve", "currentsession"):
                bad.append(f"{brs_path}:{lineno}: Task thread reads m.top.session in {cur_fn}() (use currentSession())")


def check_scoped_observers(bad: list[str]) -> None:
    """Observers on long-lived external nodes (m.global, m.group, namePanel, ApiReply) must be scoped."""
    for brs_path in sorted(glob.glob("components/**/*.brs", recursive=True) + glob.glob("source/*.brs")):
        if brs_path == "components/MainScene.brs":
            continue
        lines = strip_brs_comments(open(brs_path, encoding="utf-8").read()).splitlines()
        for lineno, line in enumerate(lines, 1):
            if re.search(r'\b(m\.global|m\.group|panel|reply)\.observeField\s*\(', line):
                bad.append(f"{brs_path}:{lineno}: unscoped observeField on long-lived/external node (use observeFieldScoped)")


def check_screen_cleanup(bad: list[str]) -> None:
    """Every pushable/replaceable screen with Timers or Hold.brs must declare a cleanup field."""
    exempt = {
        "components/screens/AudioScreen.xml",     # permanent MainScene singleton (cleaned in leave())
        "components/screens/HomeCustomize.xml",   # child panel owned by HomeScreen
        "components/screens/HomeCustomizeRow.xml",
        "components/screens/JoinPages.xml",       # child panel owned by AccountPages
        "components/screens/LicencesPage.xml",    # child panel owned by SettingsScreen
        "components/screens/MiniGuide.xml",       # child panel owned by PlayerScreen
    }
    for xml_path in sorted(glob.glob("components/screens/*.xml")):
        if xml_path in exempt:
            continue
        src = open(xml_path, encoding="utf-8").read()
        needs_cleanup = ("<Timer" in src) or ("Hold.brs" in src)
        if needs_cleanup and 'id="cleanup"' not in src:
            bad.append(f"{xml_path}: screen uses Timer or Hold.brs without declaring a cleanup field")


def check_batched_content(bad: list[str]) -> None:
    """Live grid/list ContentNodes must be populated off-tree and attached via appendChildren/insertChildren."""
    for brs_path in sorted(glob.glob("components/screens/*.brs")):
        lines = strip_brs_comments(open(brs_path, encoding="utf-8").read()).splitlines()
        for lineno, line in enumerate(lines, 1):
            if re.search(r'\.content\.createChild\("ContentNode"\)', line):
                bad.append(f"{brs_path}:{lineno}: direct .content.createChild(\"ContentNode\") on live grid/list (batch via appendChildren)")


def main() -> int:
    bad: list[str] = []
    check_xml_posters(bad)
    check_dynamic_posters(bad)
    check_tasks(bad)
    check_scoped_observers(bad)
    check_screen_cleanup(bad)
    check_batched_content(bad)
    for item in bad:
        print("PERF CHECK FAIL:", item)
    print(f"perf check: {len(bad)} violations")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
