"""Enforce open-source comment, documentation, and environment hygiene (AGENTS.md).

Scans tracked source comments and Markdown documentation for private rulings, internal
QA walk IDs, private audit/ticket/rule codes, and private mockup filenames, and scans all
tracked text files for personal machine paths and private infrastructure hostnames/IPs.

Usage:
  python3 ci/oss_hygiene.py            check all tracked repository files
"""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

MONTH = (
    r'(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|'
    r'Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)'
)
DATE = rf'\d{{1,2}}\s+{MONTH}(?:\s+\d{{4}})?(?:\s+\d{{1,2}}:\d{{2}})?'

# Comment/doc-only rules: never matched against runtime string literals, i18n copy, or fixtures.
COMMENT_RULES: list[tuple[str, re.Pattern[str]]] = [
    (
        'personal-attribution',
        re.compile(
            rf"\bowner(?:'s|’s)?\s+ruling\b"
            rf"|\bowner(?:'s|’s)?\s+decision\s+(?-i:[A-Z]\d+)\b"
            rf"|\bowner,\s*{DATE}\b"
            rf"|\bowner\s+ruling\b"
            rf"|\bJustin(?:'s|’s)?\s+(?:rule|ruling|decision|says|said|confirmed|asked|wants|note|walk|follow-up|feedback|approves|raises)\b"
            rf"|\bJustin\s*,?\s*\(?{DATE}"
            rf"|\bJUSTIN-ANSWERS\b"
            rf"|\b(?:the\s+)?lead(?:'s|’s)?\s+(?:follow-up|ruling|decision|call|note)\b"
            rf"|\bLead,\s*{DATE}\b"
            rf"|\bruling\s*\((?:Claude|Codex|Opus|Gemini)\b",
            re.IGNORECASE,
        ),
    ),
    (
        'internal-walk',
        re.compile(
            rf"\bW[12]\s+F\d+\b"
            rf"|\b{DATE}\s+walk\b"
            rf"|\b(?:TV-web|Web\s+Audiobooks|owner[- ]settings)\s+walk\b",
            re.IGNORECASE,
        ),
    ),
    (
        'internal-audit-code',
        re.compile(
            r"\bAudit\s+Decisions\b"
            r"|\barea\s+\d+\s+rules?\s+\d+"
            r"|\bdefinition\s+area\s+\d+"
            r"|\bdefinition\s+rule\s+\d+"
            r"|\bplayback\s+rule\s+\d+"
            r"|\b(?:12-)?console\s+rule\s+\d+"
            r"|\bload\s+run\s+\d+\b"
            r"|\bload\s+proof,\s*\d+"
            r"|\b(?:O-159|O-161|O-162|E-tv-\d+|E-mobile-\d+|E-web-\d+|P2-\d+|UX-\d+|BUG-\d+|SMALL-FAULTS|CLIENT-DATA-REVIEW|DEFERRED\.md)\b",
            re.IGNORECASE,
        ),
    ),
    (
        'private-mockup',
        re.compile(
            r"\b(?:mock|tablet|auth|motion|states|desktop-app|connect)\.html\b"
            r"|\bfinal3?-tv-\d+\b"
            r"|\bphone-app\s+(?:frame\s+)?\d+"
            r"|\bphone-app\s+(?:notes|\.pg)\b"
            r"|\bdesktop-settings\s+f\d+\b"
            r"|\bowner-server\s+\d+\b"
            r"|\bJ-30\b"
            r"|\bfinal-desktop-\d+\b",
            re.IGNORECASE,
        ),
    ),
    # Case-sensitive, with a closed list of prefixes: "J-12" is a private finding code, while "utf-8",
    # "SHA-256", "ISO-8601", "AES-256" and "H-264" name public standards. A code's number has at most
    # three digits, which leaves "ST-2084" alone, and "P3-D65" is a colour space.
    (
        'private-finding-code',
        re.compile(
            r"\b(?:J|FX|MU|PR|AU|RD|LT|PB|HM|MC|OW|VS|ST|HW|SC|SRV|CDATA|SEC|PERF|PERF-WEB|WEB"
            r"|BLK-WEB|ACC-LEAF|FB|O|W\d?|P\d)-(?!D65\b)[A-Z]?\d{1,3}[a-z]?\b"
            r"|\bRoot\s+(?:§|ruling\b)"
            r"|\bJustin\b(?!\s+Ehler\b)"
        ),
    ),
]

# Comment/doc rules that hold only under the listed path prefixes. A tree joins a rule once its own
# comments are clean.
SCOPED_COMMENT_RULES: list[tuple[tuple[str, ...], str, re.Pattern[str]]] = [
    (
        (
            'web/src/screens/', 'web/src/platform/', 'web/src/services/', 'web/src/shell/',
            'apps/desktop/src/', 'apps/desktop/src-tauri/src/',
        ),
        'private-design-reference',
        re.compile(
            r"\b(?:desktop|phone|tablet|mobile|owner|live|music|listening|collections|server|account)"
            r"-[a-z]+\s+(?:frames?\s+)?f?\d+[a-z]?\b"
            r"|\bfinal3?-[a-z]+-\d+"
            r"|\bdesign/ui-v1\b"
            r"|\b[Rr]ul(?:e|es|ing|ings)\s+\d+"
            r"|(?<!RFC \d{4} )§\s*\d"
        ),
    ),
]

# Full-file rules (checked across both comments and string literals).
INFRA_RULES: list[tuple[str, re.Pattern[str]]] = [
    (
        'personal-path-or-host',
        re.compile(
            r"/home/justin\b"
            r"|/Users/(?!owner\b|alice\b|bob\b|user\b|example\b|test\b|name\b|someone\b|username\b|Shared\b|runner\b)[A-Za-z][A-Za-z0-9._-]*/"
            r"|\behler-homelab\b"
            r"|\bportico-mac-build\b"
            r"|\bmini-1\b"
            r"|\b100\.120\.50\.24\b",
        ),
    ),
]

ANY_INFRA_PATTERN = re.compile(
    '|'.join(f'(?:{p.pattern})' for _, p in INFRA_RULES),
)

# Files exempt from all checks because they define or test these rules, or are legal/doc examples.
EXEMPT_FILES = {
    'AGENTS.md',
    'ci/oss_hygiene.py',
    'ci/test_oss_hygiene.py',
}

# Exact per-rule path exemptions where a product/protocol term matches a pattern legitimately.
RULE_PATH_EXEMPTIONS: dict[str, set[str]] = {
    # Jellyfin-compatible HTTP routes use `/Users/<id>/...` path syntax.
    'personal-path-or-host': {
        'server/internal/compat/',
        'docs/integration-qualification.md',
    },
}

C_STYLE_EXTS = {
    '.go', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
    '.css', '.m', '.h', '.kt', '.java', '.swift', '.rs', '.c', '.cpp',
}
HASH_COMMENT_EXTS = {'.py', '.sh', '.bash', '.yml', '.yaml', '.toml', '.rb'}
SQL_EXTS = {'.sql'}
XML_EXTS = {'.xml', '.html', '.svg'}
BRS_EXTS = {'.brs'}
DOC_EXTS = {'.md'}
COMMENT_SCANNED_EXTS = C_STYLE_EXTS | HASH_COMMENT_EXTS | SQL_EXTS | XML_EXTS | BRS_EXTS | DOC_EXTS


def is_exempt(path: str, rule: str) -> bool:
    if path in EXEMPT_FILES:
        return True
    for allowed in RULE_PATH_EXEMPTIONS.get(rule, ()):
        if path == allowed or (allowed.endswith('/') and path.startswith(allowed)):
            return True
    return False


def extract_c_style_comments(text: str) -> list[tuple[int, str]]:
    """Return (1-based line number, comment text) pairs outside strings and templates."""
    results: list[tuple[int, str]] = []
    line = 1
    i = 0
    n = len(text)
    stack: list[str] = []
    while i < n:
        c = text[i]
        if c == '\n':
            line += 1
        top = stack[-1] if stack else None
        if top in ("'", '"'):
            if c == '\\':
                if i + 1 < n and text[i + 1] == '\n':
                    line += 1
                i += 2
                continue
            if c == top or c == '\n':
                stack.pop()
            i += 1
            continue
        if top == '`':
            if c == '\\':
                if i + 1 < n and text[i + 1] == '\n':
                    line += 1
                i += 2
                continue
            if c == '`':
                stack.pop()
                i += 1
                continue
            if text.startswith('${', i):
                stack.append('{')
                i += 2
                continue
            i += 1
            continue
        if text.startswith('//', i):
            end = text.find('\n', i)
            end = n if end < 0 else end
            results.append((line, text[i:end]))
            i = end
            continue
        if text.startswith('/*', i):
            start_line = line
            end = text.find('*/', i + 2)
            end = n if end < 0 else end + 2
            block = text[i:end]
            for offset, seg in enumerate(block.splitlines()):
                results.append((start_line + offset, seg))
            line += block.count('\n')
            i = end
            continue
        if c in ("'", '"', '`'):
            stack.append(c)
        elif c == '{' and top == '{':
            stack.append('{')
        elif c == '}' and top == '{':
            stack.pop()
        i += 1
    return results


def extract_hash_comments(text: str) -> list[tuple[int, str]]:
    """Extract # comments and triple-quoted docstrings for Python/shell/YAML."""
    results: list[tuple[int, str]] = []
    in_triple: str | None = None
    for lineno, line in enumerate(text.splitlines(), 1):
        stripped = line.lstrip()
        if in_triple:
            results.append((lineno, line))
            if in_triple in line:
                in_triple = None
            continue
        if stripped.startswith(('"""', "'''")):
            quote = stripped[:3]
            results.append((lineno, line))
            if stripped.count(quote) == 1:
                in_triple = quote
            continue
        in_str: str | None = None
        i = 0
        while i < len(line):
            ch = line[i]
            if in_str:
                if ch == '\\':
                    i += 2
                    continue
                if ch == in_str:
                    in_str = None
            else:
                if ch in ('"', "'"):
                    in_str = ch
                elif ch == '#':
                    results.append((lineno, line[i:]))
                    break
            i += 1
    return results


def extract_sql_comments(text: str) -> list[tuple[int, str]]:
    results: list[tuple[int, str]] = []
    for lineno, line in enumerate(text.splitlines(), 1):
        idx = line.find('--')
        if idx >= 0:
            results.append((lineno, line[idx:]))
    return results


def extract_xml_comments(text: str) -> list[tuple[int, str]]:
    results: list[tuple[int, str]] = []
    for m in re.finditer(r'<!--[\s\S]*?-->', text):
        start_line = text.count('\n', 0, m.start()) + 1
        for offset, seg in enumerate(m.group(0).splitlines()):
            results.append((start_line + offset, seg))
    return results


def extract_brs_comments(text: str) -> list[tuple[int, str]]:
    results: list[tuple[int, str]] = []
    for lineno, line in enumerate(text.splitlines(), 1):
        in_str = False
        for i, ch in enumerate(line):
            if ch == '"':
                in_str = not in_str
            elif ch == "'" and not in_str:
                results.append((lineno, line[i:]))
                break
    return results


def comment_lines_for(path: str, text: str) -> list[tuple[int, str]]:
    ext = Path(path).suffix.lower()
    if ext in DOC_EXTS:
        return list(enumerate(text.splitlines(), 1))
    if ext in C_STYLE_EXTS:
        return extract_c_style_comments(text)
    if ext in HASH_COMMENT_EXTS:
        return extract_hash_comments(text)
    if ext in SQL_EXTS:
        return extract_sql_comments(text)
    if ext in XML_EXTS:
        return extract_xml_comments(text)
    if ext in BRS_EXTS:
        return extract_brs_comments(text)
    return []


def scan_text(path: str, text: str) -> list[tuple[str, int, str, str]]:
    """Return list of (path, lineno, rule, snippet) violations in one file."""
    findings: list[tuple[str, int, str, str]] = []
    if path in EXEMPT_FILES:
        return findings

    # 1. Comment & documentation hygiene rules (skip files whose extension has no comment syntax).
    #    Splitting out the comments is slow, so it runs only for the rules the whole text can match.
    if Path(path).suffix.lower() in COMMENT_SCANNED_EXTS:
        rules = [
            *COMMENT_RULES,
            *((rule, pattern) for prefixes, rule, pattern in SCOPED_COMMENT_RULES if path.startswith(prefixes)),
        ]
        candidates = [(rule, pattern) for rule, pattern in rules if pattern.search(text)]
        for lineno, segment in comment_lines_for(path, text) if candidates else []:
            for rule, pattern in candidates:
                if is_exempt(path, rule):
                    continue
                if pattern.search(segment):
                    findings.append((path, lineno, rule, segment.strip()[:120]))

    # 2. Personal paths and private infrastructure hostnames/IPs across all lines.
    if ANY_INFRA_PATTERN.search(text):
        for rule, pattern in INFRA_RULES:
            if is_exempt(path, rule):
                continue
            for lineno, line in enumerate(text.splitlines(), 1):
                if pattern.search(line):
                    findings.append((path, lineno, rule, line.strip()[:120]))

    return findings


def tracked_files(root: Path = ROOT) -> list[str]:
    out = subprocess.run(
        ['git', 'ls-files', '-z'], cwd=root, check=True, capture_output=True
    ).stdout.decode('utf-8')
    return [p for p in out.split('\0') if p]


def scan_repo(root: Path = ROOT, paths: list[str] | None = None) -> list[tuple[str, int, str, str]]:
    findings: list[tuple[str, int, str, str]] = []
    for rel in sorted(tracked_files(root) if paths is None else paths):
        if rel in EXEMPT_FILES:
            continue
        file_path = root / rel
        if not file_path.is_file():
            continue
        raw = file_path.read_bytes()
        if b'\x00' in raw[:8192]:
            continue
        text = raw.decode('utf-8', errors='replace')
        findings.extend(scan_text(rel, text))
    return findings


def main(argv: list[str] | None = None) -> int:
    paths = argv if argv else None
    findings = scan_repo(ROOT, paths)
    if findings:
        for path, lineno, rule, snippet in findings:
            print(f'{path}:{lineno}: [{rule}] {snippet}')
        print(
            f'\noss_hygiene: {len(findings)} violation(s) found. '
            'Rewrite comments/docs as self-contained engineering prose per AGENTS.md.',
            file=sys.stderr,
        )
        return 1
    print('oss hygiene clean')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
