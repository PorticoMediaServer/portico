"""Invocation caches must preserve the existing counters and fail closed."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from ratchet_runtime import Budget, GitBlobs, RatchetFailure, RatchetRuntime, TOOL_ROOT


class RatchetRuntimeTests(unittest.TestCase):
    def test_parse_errors_precede_fresh_cached_zero_and_retry_results(self):
        result=subprocess.run(['node',str(TOOL_ROOT/'ci/ratchet_rejection_fixture.mjs')],cwd=TOOL_ROOT,capture_output=True,text=True,timeout=45)
        self.assertEqual(result.returncode,0,result.stdout+'\n'+result.stderr)
        self.assertEqual(json.loads(result.stdout)['assertions'],4)


    def test_native_text_preserves_existing_universal_newline_semantics(self):
        from ratchet_runtime import source_text
        from client_api_census import native_sites
        source='fun relay(url: String) {\r\n val request = Request.Builder().url(url).get().build()\r\n}\r\n'
        self.assertEqual(native_sites('apps/native/Probe.kt',source_text(source.encode())),
                         native_sites('apps/native/Probe.kt',source.replace('\r\n','\n')))

    def test_dependency_changes_match_uncached_scanners(self):
        result=subprocess.run(['node',str(TOOL_ROOT/'ci/ratchet_runtime_fixture.mjs')],cwd=TOOL_ROOT,capture_output=True,text=True,timeout=45)
        self.assertEqual(result.returncode,0,result.stdout+'\n'+result.stderr)
        self.assertGreater(json.loads(result.stdout)['assertions'],40)

    def test_hard_budget_terminates_a_stuck_subprocess_and_rejects_invalid_limits(self):
        import sys
        with self.assertRaisesRegex(RatchetFailure,'budget exceeded'):
            Budget(.02).run([sys.executable,'-c','import time; time.sleep(10)'])
        for value in [0,-1,361,float('nan'),float('inf')]:
            with self.subTest(value=value),self.assertRaises(RatchetFailure):Budget(value)

    def test_worker_error_missing_output_and_timeout_fail_closed(self):
        from ratchet_runtime import TypedWorker, SourceView
        import sys
        for program,expected in [('pass','without a result'),('print("not json")','transport failed'),
                                 ('print(\'{"ok":false,"error":"injected"}\')','injected'),
                                 ('import time; time.sleep(10)','budget exceeded')]:
            with self.subTest(program=program),tempfile.TemporaryDirectory() as directory:
                real_popen=subprocess.Popen
                def fake(*args,**kwargs):return real_popen([sys.executable,'-c',program],**kwargs)
                with patch('ratchet_runtime.subprocess.Popen',side_effect=fake):
                    worker=TypedWorker(TOOL_ROOT,'census',Budget(.15),directory)
                try:
                    with self.assertRaisesRegex(RatchetFailure,expected):worker.scan(SourceView('empty',[],{},directory),[])
                finally:worker.close()

    def test_exact_blob_cache_is_shared_and_never_reads_an_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            def git(*args):return subprocess.check_output(['git',*args],cwd=root,text=True).strip()
            git('init','-q');git('config','user.name','Justin Ehler');git('config','user.email','justin@justinehler.com')
            path=root/'web/src/a.ts';path.parent.mkdir(parents=True);path.write_text("fetch('/v1/a');")
            git('add','.');git('commit','-qm','Source one');first=git('rev-parse','HEAD')
            (root/'unrelated.txt').write_text('Uncounted change');git('add','.');git('commit','-qm','Source two');second=git('rev-parse','HEAD')
            with RatchetRuntime(root) as runtime:
                a=runtime.historical(first);b=runtime.historical(second)
                self.assertEqual(a.records,b.records)
                self.assertEqual(runtime.git.stats['blobReads'],1)
                self.assertEqual(git('rev-parse','HEAD'),second)
                for view,expected in [(a,first),(b,second)]:
                    self.assertEqual(subprocess.check_output(['git','rev-parse','HEAD'],cwd=view.root,text=True).strip(),expected)
                    self.assertFalse((view.root/'node_modules').exists())

    def test_entry_bound_dependency_roots_reject_missing_symlink_and_invalid_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            base=Path(directory);root=base/'repo';root.mkdir()
            def git(*args):return subprocess.check_output(['git',*args],cwd=root,text=True).strip()
            git('init','-q');git('config','user.name','Justin Ehler');git('config','user.email','justin@justinehler.com')
            (root/'web/src').mkdir(parents=True);(root/'web/src/a.ts').write_text('export const a = 1;\n')
            git('add','.');git('commit','-qm','Initial')

            # Missing dependency root fails closed.
            with self.assertRaisesRegex(RatchetFailure,'not a regular directory'):
                RatchetRuntime(root,dependency_roots=[base/'does-not-exist'])

            # Symlinked dependency root directory fails closed.
            real_dep=base/'real-dep';real_dep.mkdir()
            link_dep=base/'link-dep';link_dep.symlink_to(real_dep)
            with self.assertRaisesRegex(RatchetFailure,'not a regular directory'):
                RatchetRuntime(root,dependency_roots=[link_dep])

            # Symlinked dependency input file inside a prepared root fails closed.
            outside=base/'outside-lock.json';outside.write_text('{}')
            symlink_file_dep=base/'symlink-file-dep';symlink_file_dep.mkdir()
            (symlink_file_dep/'package-lock.json').symlink_to(outside)
            with self.assertRaisesRegex(RatchetFailure,'without symlinks'):
                RatchetRuntime(root,dependency_roots=[symlink_file_dep])

            # Malformed package.json inside a prepared root fails closed.
            bad_json_dep=base/'bad-json-dep';bad_json_dep.mkdir()
            (bad_json_dep/'package.json').write_text('{not valid json')
            with self.assertRaisesRegex(RatchetFailure,'Invalid dependency manifest'):
                RatchetRuntime(root,dependency_roots=[bad_json_dep])

    def test_multi_environment_workers_isolate_dependency_roots_and_keep_metrics_compatible(self):
        with tempfile.TemporaryDirectory() as directory:
            base=Path(directory);root=base/'repo';root.mkdir()
            def git(*args):return subprocess.check_output(['git',*args],cwd=root,text=True).strip()
            git('init','-q');git('config','user.name','Justin Ehler');git('config','user.email','justin@justinehler.com')
            (root/'.git/info/exclude').write_text('node_modules/\n')
            (root/'web/src').mkdir(parents=True)
            (root/'web/src/a.ts').write_text("import {request} from '@test/pkg'; request('/v1/ping', 'POST');\n")

            def write_env(target, version, params):
                manifest={'dependencies':{'@test/pkg':version}}
                lock={'lockfileVersion':3,'packages':{'':manifest,'node_modules/@test/pkg':{'version':version}}}
                (target/'package.json').write_text(json.dumps(manifest))
                (target/'package-lock.json').write_text(json.dumps(lock))
                pkg=target/'node_modules/@test/pkg';pkg.mkdir(parents=True,exist_ok=True)
                (pkg/'package.json').write_text(json.dumps({'name':'@test/pkg','version':version,'types':'index.d.ts'}))
                (pkg/'index.d.ts').write_text(f'export declare function request({params}): void;\n')

            write_env(root,'1.0.0','event: string, category?: string')
            git('add','.');git('commit','-qm','v1');first=git('rev-parse','HEAD')

            dep_v1=base/'dep-v1';dep_v1.mkdir()
            write_env(dep_v1,'1.0.0','event: string, category?: string')

            write_env(root,'2.0.0','path: string, method?: string')
            git('add','.');git('commit','-qm','v2')

            with patch.dict(os.environ,{'PORTICO_RATCHET_DEPENDENCY_ROOTS':str(dep_v1)}):
                with RatchetRuntime(root) as runtime:
                    old_sites=runtime.census(runtime.historical(first))
                    new_sites=runtime.census(runtime.current())
                    self.assertEqual(len(old_sites),0)
                    self.assertEqual(len(new_sites),1)
                    self.assertEqual(len(runtime.workers),2)
                    metrics=runtime.metrics()
                    self.assertIn('census',metrics['typed'])
                    self.assertEqual(metrics['typed']['census']['projectOpens'],2)
                    json.dumps(metrics)


if __name__=='__main__':unittest.main()
