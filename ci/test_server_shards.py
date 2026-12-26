import re
import unittest
import unittest.mock
from collections import Counter

import server_shards
from server_shards import MODULE, PARTS, PINNED, REST, ROOT, packages, partition


class ServerShards(unittest.TestCase):
    def pinned(self):
        return [f'{MODULE}/{path}' for paths in PINNED.values() for path in paths]

    def test_every_server_package_is_in_exactly_one_part(self):
        everything = packages()
        parts = partition(everything)
        self.assertEqual(list(parts), PARTS)
        self.assertTrue(all(parts.values()))
        self.assertEqual(Counter(p for part in parts.values() for p in part), Counter(everything))
        self.assertEqual(len(everything), len(set(everything)))

    def test_a_new_package_is_tested_without_an_edit(self):
        # A package beside or below a pinned one is still new, so the match must be exact.
        new = [MODULE, f'{MODULE}/internal/brandnew', f'{MODULE}/internal/api/child', f'{MODULE}/internal/dbx']
        self.assertEqual(partition(self.pinned() + new)[REST], new)

    def test_a_pin_without_a_package_fails(self):
        with self.assertRaisesRegex(ValueError, 'do not exist: .*/internal/api$'):
            partition([MODULE] + [p for p in self.pinned() if p != f'{MODULE}/internal/api'])

    def test_an_empty_remainder_fails(self):
        with self.assertRaisesRegex(ValueError, 'no packages left'):
            partition(self.pinned())

    def test_a_package_pinned_twice_fails(self):
        with unittest.mock.patch.dict(server_shards.PINNED, {'media': PINNED['api']}):
            with self.assertRaisesRegex(ValueError, 'two parts'):
                partition(self.pinned() + [MODULE])

    def test_the_workflow_runs_every_part(self):
        workflow = (ROOT / '.github/workflows/merge.yml').read_text()
        job = re.search(r'^  server:\n(.*?)^  \w+:\n', workflow, re.M | re.S)[1]
        self.assertEqual(re.findall(r'^        part: \[(.*)\]$', job, re.M), [', '.join(PARTS)])
        # Checks outside the partition run once, on a part that exists.
        self.assertLessEqual(set(re.findall(r"matrix\.part [!=]= '(\w+)'", job)), set(PARTS))
        self.assertIn('packages=$(python3 ../ci/server_shards.py "$PART")', job)


if __name__ == '__main__':
    unittest.main()
