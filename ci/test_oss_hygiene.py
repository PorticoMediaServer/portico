"""Unit tests for ci/oss_hygiene.py."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import oss_hygiene


class OssHygieneTests(unittest.TestCase):
    def test_catches_personal_attributions_in_comments_and_docs(self):
        cases = [
            ('server/internal/api/foo.go', "// Justin's rule: always return 404\n"),
            ('server/internal/api/foo.go', "// Fixed value (owner's ruling of 16 Nov 2026)\n"),
            ('web/src/kit/Foo.tsx', '/* owner, 18 Nov: keep one row */\n'),
            ('web/src/kit/Foo.tsx', "// the lead's follow-up: open on season 2\n"),
            ('docs/guide.md', 'Decided by Lead, 19 Nov.\n'),
            ('apps/native/Native/Foo.m', '// Keep partial bytes (JUSTIN-ANSWERS #17)\n'),
        ]
        for path, text in cases:
            with self.subTest(path=path, text=text):
                findings = oss_hygiene.scan_text(path, text)
                self.assertTrue(
                    any(rule == 'personal-attribution' for _, _, rule, _ in findings),
                    f'expected personal-attribution for {text!r}, got {findings}',
                )

    def test_catches_walks_audit_codes_and_mockups_in_comments(self):
        cases = [
            ('web/src/a.ts', '// W2 F11 (16 Nov walk): count plays after 1s\n', 'internal-walk'),
            ('web/src/a.ts', '// Per Audit Decisions, keep posters 2:3\n', 'internal-audit-code'),
            ('server/internal/api/a.go', '// Temporary copies (area 9 rule 24)\n', 'internal-audit-code'),
            ('server/internal/streaming/a.go', '// Playback rule 13 keeps original\n', 'internal-audit-code'),
            ('packages/client-core/src/a.ts', '// O-159: tolerant response decoding\n', 'internal-audit-code'),
            ('web/src/a.ts', '// BUG-044: avoid focus bounce\n', 'internal-audit-code'),
            ('web/src/a.css', '/* mock.html no artwork placeholder */\n', 'private-mockup'),
            ('apps/native/src-next/kit/a.tsx', '// final3-tv-12 layout spacing\n', 'private-mockup'),
            ('apps/roku/source/A.brs', "' auth.html frame 8 sign-in flow\n", 'private-mockup'),
            ('apps/native/src-next/kit/a.tsx', '// phone-app frame 15b artist layout\n', 'private-mockup'),
            ('web/src/a.tsx', '// connect.html frame 7 chooser\n', 'private-mockup'),
            ('web/src/a.ts', '// desktop-app.html#15 retry wake\n', 'private-mockup'),
        ]
        for path, text, expected_rule in cases:
            with self.subTest(path=path, expected=expected_rule):
                findings = oss_hygiene.scan_text(path, text)
                self.assertTrue(
                    any(rule == expected_rule for _, _, rule, _ in findings),
                    f'expected {expected_rule} for {text!r}, got {findings}',
                )

    def test_catches_private_codes_only_where_the_tree_is_clean(self):
        cases = [
            ('web/src/screens/a.tsx', '// J-29: keep the gutter\n', 'private-finding-code'),
            ('web/test/a.test.ts', '// Justin: members keep Select\n', 'private-finding-code'),
            ('web/src/kit/a.module.css', '/* FX-S2: the touch menu */\n', 'private-finding-code'),
            ('apps/desktop/src-tauri/src/a.rs', '/// P1-3: remove() keeps the file\n', 'private-finding-code'),
            ('web/src/screens/a.tsx', "/* the series' rows (phone-read 4) */\n", 'private-design-reference'),
            ('web/src/screens/a.tsx', '// desktop-player f4b: the end card\n', 'private-design-reference'),
            ('web/src/platform/a.ts', '// a stopped stream is kept (rule 50)\n', 'private-design-reference'),
            ('web/src/shell/a.ts', '// the launch gate (C-DESIGN §2)\n', 'private-design-reference'),
        ]
        for path, text, expected_rule in cases:
            with self.subTest(path=path, text=text):
                rules = [rule for _, _, rule, _ in oss_hygiene.scan_text(path, text)]
                self.assertEqual(rules, [expected_rule])
                self.assertEqual(oss_hygiene.scan_text('packages/client-core/src/a.ts', text), [])

    def test_ordinary_technical_prose_is_not_a_private_code(self):
        for text in (
            '// CRC-8 over a UTF-8 header, then SHA-256\n',
            '// RFC 6716 §3.1 gives the packet length\n',
            '// Before commit only frame 0 is served\n',
            '// Copyright (c) 2026 Justin Ehler\n',
            '// Shift+F10 opens the menu; a phone-sized window has 2 columns\n',
            "const id = 'J-29';\n",
        ):
            with self.subTest(text=text):
                self.assertEqual(oss_hygiene.scan_text('web/src/screens/a.ts', text), [])

    def test_catches_personal_paths_and_private_hosts_everywhere(self):
        cases = [
            ('apps/desktop/src-tauri/src/main.rs', 'let p = "/home/justin/Media";\n'),
            ('scripts/dev.py', 'HOST = "ehler-homelab"\n'),
            ('scripts/dev.py', 'BUILD_HOST = "portico-mac-build"\n'),
            ('docs/notes.md', 'Tested on mini-1 yesterday.\n'),
            ('web/src/dev/a.ts', 'const origin = "http://100.120.50.24:8787";\n'),
            ('scripts/dev.sh', 'DIR="/Users/jdoe/src"\n'),
        ]
        for path, text in cases:
            with self.subTest(path=path, text=text):
                findings = oss_hygiene.scan_text(path, text)
                self.assertTrue(
                    any(rule == 'personal-path-or-host' for _, _, rule, _ in findings),
                    f'expected personal-path-or-host for {text!r}, got {findings}',
                )

    def test_ignores_runtime_ui_strings_fixtures_and_exemptions(self):
        cases = [
            (
                'packages/i18n/src/catalog/en-US/connection-trust.ts',
                "export const copy = 'if its owner says the server was reset';\n",
            ),
            (
                'server/internal/scan/reading_embedded_test.go',
                'const title = "What the owner says"\n',
            ),
            (
                'server/internal/storagepaths/paths_test.go',
                'home := "/Users/owner/Library/Application Support/Portico"\n',
            ),
            (
                'server/internal/compat/compat_test.go',
                'path := "/Users/0a1b/Items"\n',
            ),
            (
                'server/internal/db/segments.go',
                "// SegmentMarker includes the owner's decision to dismiss a marker.\n",
            ),
            (
                'docs/guide.md',
                "The server owner's decision applies to all profiles (see definition 1).\n",
            ),
            (
                'scripts/build.sh',
                'CACHE="/Users/Shared/Portico" && RUNNER="/Users/runner/work/portico"\n',
            ),
            (
                'AGENTS.md',
                'Never write "Justin says", "owner\'s ruling", "W1 F3", or "mock.html".\n',
            ),
            (
                'packages/design/src/frame-regions.ts',
                "export const x = {from: ['phone-app 14', 'final3-tv-12']};\n",
            ),
        ]
        for path, text in cases:
            with self.subTest(path=path):
                self.assertEqual(oss_hygiene.scan_text(path, text), [])

    def test_scan_repo_checks_given_paths_and_skips_binaries(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'ok.ts').write_text('// Explains the actual invariant.\n', encoding='utf-8')
            (root / 'bad.go').write_text("// Owner's ruling: always fail closed.\n", encoding='utf-8')
            (root / 'bin.dat').write_bytes(b"\x00\x01/home/justin/secret\x00")
            findings = oss_hygiene.scan_repo(root, ['ok.ts', 'bad.go', 'bin.dat'])
            self.assertEqual(len(findings), 1)
            self.assertEqual(findings[0][0], 'bad.go')
            self.assertEqual(findings[0][2], 'personal-attribution')

    def test_tv_rail_has_no_allowlist_exemption(self):
        path = 'apps/native/src-next/shell/TVRail.tsx'
        self.assertEqual(len(oss_hygiene.scan_text(path, '// UX-26: focus order\n')), 1)
        findings = oss_hygiene.scan_text(path, 'const p = "/home/justin/tmp";\n')
        self.assertEqual(len(findings), 1)
        self.assertEqual(findings[0][2], 'personal-path-or-host')


if __name__ == '__main__':
    unittest.main()
