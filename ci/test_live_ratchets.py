import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr
from unittest.mock import patch

import client_api_census as census
import engineering_rules as engineering
import ratchet_deps
from ratchet_base import event_base, event_bases, merge_base, source_snapshot, queue_increments
from ratchet_runtime import RatchetRuntime, RatchetFailure


class LiveRatchets(unittest.TestCase):
    def setUp(self):
        self.directory=tempfile.TemporaryDirectory();self.addCleanup(self.directory.cleanup)
        self.root=Path(self.directory.name)
        self.git('init','-q','-b','main');self.git('config','user.name','Justin Ehler');self.git('config','user.email','justin@justinehler.com')
        self.path='web/src/request.ts'
        (self.root/self.path).parent.mkdir(parents=True)
        for config in ['web/tsconfig.json','apps/native/tsconfig.json','apps/vega/tsconfig.json','apps/desktop/tsconfig.json']:
            destination=self.root/config;destination.parent.mkdir(parents=True,exist_ok=True)
            (destination.parent/'ratchet-empty.d.ts').write_text('export {};')
            destination.write_text(json.dumps({'compilerOptions':{'target':'ES2022','lib':['ES2022','DOM'],'strict':True,'types':[]},
                **({'include':['src/**/*.ts','src/**/*.tsx']} if config=='web/tsconfig.json' else {'files':['ratchet-empty.d.ts']})}))
        self.prefix='declare function fetch(input: string, init?: object): Promise<unknown>;\n'
        self.source=self.prefix+"fetch('/v1/kept');\nfetch('/v1/removed');\nsetInterval(tick, 1000);\nsetInterval(tick, 1000);\n"
        (self.root/self.path).write_text(self.source)
        self.git('add','.')
        (self.root/'ci').mkdir(exist_ok=True)
        (self.root/'ci/engineering-rules-baseline.json').write_text(json.dumps(engineering.source_counts(self.root)))
        self.base=self.commit('Record upper bounds')

    def git(self,*args):
        return subprocess.check_output(['git',*args],cwd=self.root,text=True,stderr=subprocess.PIPE).strip()

    def commit(self,message):
        self.git('add','.');self.git('commit','-qm',message);return self.git('rev-parse','HEAD')

    def checks(self,base,predecessor=None,queue_head=None):
        args=['--base',base]+(['--predecessor',predecessor]if predecessor else [])+(['--queue-head',queue_head]if queue_head else [])
        with redirect_stdout(io.StringIO()),redirect_stderr(io.StringIO()):
            return (census.main(args,root=self.root),engineering.main(args,root=self.root))

    def test_moved_calls_pass_and_added_calls_fail(self):
        moved=self.root/'web/src/moved.ts'
        moved.write_text(self.prefix+"function renamed() { fetch('/v1/removed'); }\n")
        (self.root/self.path).write_text(self.prefix+"fetch('/v1/kept');\nsetInterval(tick, 1000);\nsetInterval(tick, 1000);\n")
        self.git('add','.')
        self.assertEqual(self.checks(self.base),(0,0))
        moved.write_text(moved.read_text()+"fetch('/v1/added', {method: 'POST'});\n")
        self.assertEqual(self.checks(self.base),(1,0))

    def test_removal_passes_without_editing_engineering_baseline(self):
        (self.root/self.path).write_text(self.prefix+"fetch('/v1/kept');\nsetInterval(tick, 1000);\n")
        self.assertEqual(self.checks(self.base),(0,0))
        self.assertEqual(self.git('diff','--name-only'),self.path)

    def test_dependency_lock_history_cannot_restore_removed_debt(self):
        package=self.root/'node_modules/@test/platform-transport'
        package.mkdir(parents=True)
        (self.root/'.git/info/exclude').write_text('node_modules/\n')
        def install(version):
            manifest={'dependencies':{'@test/platform-transport':version}}
            lock={'lockfileVersion':3,'packages':{'':manifest,'node_modules/@test/platform-transport':{'version':version}}}
            (self.root/'package.json').write_text(json.dumps(manifest))
            (self.root/'package-lock.json').write_text(json.dumps(lock))
            (package/'package.json').write_text(json.dumps({'name':'@test/platform-transport','version':version,'types':'index.d.ts'}))
            parameters='path: string, method?: string' if version=='2.0.0' else 'event: string, category?: string'
            (package/'index.d.ts').write_text(f'export declare function request({parameters}): void;')
        (self.root/self.path).write_text("import {request} from '@test/platform-transport'; request('/v1/new', 'POST');")
        install('2.0.0');self.git('add','.')
        base=self.commit('Version two requester')
        self.assertEqual(len(census.scan(self.root)),1)
        self.assertEqual(self.checks(base),(0,0))
        install('1.0.0');a=self.commit('A downgrades the dependency, removing the typed site')
        self.assertEqual(len(census.scan(self.root)),0)
        self.assertEqual(self.checks(base),(1,1),'different dependency inputs require entry-bound installs, not final types')
        install('2.0.0');b=self.commit('B restores the typed request under the stale bound')
        self.assertEqual(self.checks(base,a,b),(1,1),'B must check its own dependency change')
        (self.root/'web/src/clean.ts').write_text('export {};')
        c=self.commit('C clean')
        self.assertEqual(self.checks(base,b,c),(0,0),'C does not recheck earlier dependency changes')
        (package/'package.json').write_text(json.dumps({'name':'@test/platform-transport','version':'9.0.0','types':'index.d.ts'}))
        self.assertEqual(self.checks(base),(1,1),'even equal entry lockfiles cannot use a mismatched installed package')

    def test_only_manifests_ci_installs_bind_the_dependency_environment(self):
        tool=self.root/'tools/old/package.json';tool.parent.mkdir(parents=True)
        tool.write_text(json.dumps({'devDependencies':{'playwright':'1.0.0'}}));(tool.parent/'package-lock.json').write_text('{}')
        base=self.commit('A tool with its own install that CI never makes')
        self.git('rm','-q','-r','tools/old')
        self.assertEqual(self.checks(base),(0,0),'removing a manifest nothing installs changes no typed result')
        (self.root/'package.json').write_text(json.dumps({'workspaces':['web']}))
        (self.root/'web/package.json').write_text(json.dumps({'dependencies':{'react':'1.0.0'}}))
        base=self.commit('A workspace with a dependency')
        (self.root/'web/package.json').write_text(json.dumps({'dependencies':{'react':'2.0.0'}}));self.git('add','.')
        self.assertEqual(self.checks(base),(1,1),'a workspace manifest is installed, so changing it still needs entry-bound installs')

    def test_baseline_only_engineering_increases_are_rejected(self):
        path=self.root/'ci/engineering-rules-baseline.json'
        baseline=json.loads(path.read_text());baseline['set-interval'][self.path]=99
        path.write_text(json.dumps(baseline))
        self.assertEqual(self.checks(self.base),(0,1))

    def test_executable_extensions_cannot_escape_the_inventories(self):
        for extension in ['mts','cts','mjs','cjs','js','jsx','tsx']:
            with self.subTest(extension=extension):
                extra=self.root/f'web/src/extra.{extension}'
                extra.write_text('export function extra() { return 1; }')
                (self.root/self.path).write_text(self.source+f"import {{extra}} from './extra.{extension}'; extra();")
                self.git('add','.')
                self.assertEqual(self.checks(self.base),(0,0),'the executable extension itself is supported')
                extra.write_text("export function extra() { fetch('/v1/new'); setInterval(tick, 1000); }")
                head=self.commit('Import executable '+extension)
                self.assertEqual(self.checks(self.base,queue_head=head),(1,1))
                self.git('reset','--hard',self.base)

    def test_production_imports_into_excluded_sources_are_inventoried(self):
        for statement in ["import {extra} from './__tests__/extra'; extra();",
                          "import './__tests__/extra';", "import('./__tests__/extra');"]:
            with self.subTest(statement=statement):
                extra=self.root/'web/src/__tests__/extra.ts';extra.parent.mkdir(exist_ok=True)
                extra.write_text('export function extra() { return 1; }')
                (self.root/self.path).write_text(self.source+statement)
                self.git('add','.')
                self.assertEqual(self.checks(self.base),(0,0),'a harmless reachable file remains allowed')
                extra.write_text("export function extra() { fetch('/v1/new'); setInterval(tick, 1000); }")
                head=self.commit('Production imports excluded code')
                self.assertEqual(self.checks(self.base,queue_head=head),(1,1))
                self.git('reset','--hard',self.base)

    def test_malformed_source_fails_closed_in_both_live_gates(self):
        (self.root/self.path).write_text('const broken = "unterminated\n')
        self.assertEqual(self.checks(self.base),(1,1))

    def test_direct_typescript_require_inventories_executable_closures(self):
        for extension in ['ts','cts','tsx']:
            with self.subTest(extension=extension):
                caller=self.root/f'web/src/common.{extension}'
                extra=self.root/'web/src/__tests__/extra.cjs';extra.parent.mkdir(exist_ok=True)
                extra.write_text("exports.extra = function() { fetch('/v1/hidden'); setInterval(tick, 1000); };")
                caller.write_text("declare function require(path: string): any; const {extra} = require('./__tests__/extra.cjs'); extra();")
                head=self.commit('Direct require in '+extension)
                self.assertEqual(self.checks(self.base,queue_head=head),(1,1))
                # The exact .cts fixture executes actual CommonJS, with IO
                # replaced by logging stubs rather than performing a request.
                if extension=='cts':
                    hook=self.root/'runtime-hook.cjs'
                    hook.write_text("global.fetch = p => console.log('FETCH '+p); global.tick = () => {}; global.setInterval = () => console.log('TIMER');")
                    run=subprocess.run(['node','--experimental-strip-types','--require',str(hook),str(caller)],text=True,capture_output=True,check=True)
                    self.assertIn('FETCH /v1/hidden',run.stdout);self.assertIn('TIMER',run.stdout)
                    hook.unlink()
                extra.write_text('exports.extra = function() {return 1;};')
                self.assertEqual(self.checks(self.base),(0,0))
                self.git('reset','--hard',self.base)

    def test_verified_commonjs_and_import_equals_controls_are_inventoried(self):
        for extension,statement in [('ts',"import type {} from './__tests__/extra.cjs'; declare function require(path: string): any; const extra = require('./__tests__/extra.cjs');"),
                                    ('cts',"import extra = require('./__tests__/extra.cjs');"),
                                    ('cjs',"const extra = require('./__tests__/extra.cjs');")]:
            with self.subTest(extension=extension):
                config=self.root/'web/tsconfig.json';options=json.loads(config.read_text());options['compilerOptions']['allowJs']=True;options['include']=['src/**/*'];config.write_text(json.dumps(options))
                caller=self.root/f'web/src/common.{extension}'
                target=self.root/'web/src/__tests__/extra.cjs';target.parent.mkdir(exist_ok=True)
                target.write_text('exports.extra = function() {return 1;};')
                caller.write_text(statement+' extra.extra();')
                self.git('add','.')
                self.assertEqual(self.checks(self.base),(0,0))
                target.write_text("exports.extra = function() {fetch('/v1/hidden'); setInterval(tick, 1000);};")
                head=self.commit('Verified CommonJS load')
                self.assertEqual(self.checks(self.base,queue_head=head),(1,1))
                self.git('reset','--hard',self.base)

    def test_direct_require_dynamic_or_missing_targets_fail_closed(self):
        for expression in ["require('./missing.cjs')", "require('./missing.json')", 'require(specifier)']:
            with self.subTest(expression=expression):
                (self.root/self.path).write_text(self.source+'\ndeclare function require(path: string): any; declare const specifier: string; '+expression+';')
                self.assertEqual(self.checks(self.base),(1,1))

    def test_reachable_excluded_patterns_are_counted(self):
        extra=self.root/'web/src/__tests__/extra.ts';extra.parent.mkdir()
        extra.write_text('export const extra = () => setInterval(tick, 1000);')
        (self.root/self.path).write_text(self.source+"import {extra} from './__tests__/extra'; extra();")
        self.git('add','.')
        self.assertEqual(self.checks(self.base),(0,1))

    def test_census_uses_its_own_config(self):
        (self.root/'web/tsconfig.json').write_text('{"compilerOptions": {"target": "not-a-target"}}')
        self.assertEqual(self.checks(self.base),(0,0))

    def test_named_review_refs_resolve_before_isolated_snapshot_metadata(self):
        self.git('update-ref','refs/remotes/origin/main',self.base)
        self.assertEqual(self.checks('origin/main'),(0,0))

    def test_stale_high_baselines_do_not_allow_reintroduced_sites_or_count_growth(self):
        (self.root/self.path).write_text(self.prefix+"fetch('/v1/kept');\nsetInterval(tick, 1000);\n")
        lower=self.commit('Remove calls without editing upper bounds')
        (self.root/self.path).write_text(self.source)
        self.assertEqual(self.checks(lower),(1,1))
        # Updating a stale-high baseline cannot conceal the growth either.
        with redirect_stdout(io.StringIO()),redirect_stderr(io.StringIO()):
            self.assertEqual(engineering.main(['--update','--base',lower],root=self.root),1)

    def test_merge_group_checks_all_queued_changes_against_target_tip(self):
        self.git('update-ref','refs/remotes/origin/main',self.base)
        # First group grows below a deliberately stale-high ceiling. The second
        # changes no counted call. Comparing only with group.base_sha hides it.
        (self.root/self.path).write_text(self.prefix+"fetch('/v1/kept');\nsetInterval(tick, 1000);\n")
        target=self.commit('Main removes calls, retaining upper bounds')
        self.git('update-ref','refs/remotes/origin/main',target)
        self.git('checkout','-qb','queued-first')
        (self.root/self.path).write_text(self.source)
        first_source=self.commit('First queued PR adds calls')
        self.git('checkout','-qb','group-first',target)
        self.git('merge','--no-ff','-qm','Synthetic first merge group',first_source)
        first=self.git('rev-parse','HEAD')
        self.git('checkout','-qb','queued-second',target)
        (self.root/'web/src/unrelated.ts').write_text('export {};\n')
        second_source=self.commit('Second queued PR is unrelated')
        self.git('checkout','-qb','group-second',first)
        self.git('merge','--no-ff','-qm','Synthetic second merge group',second_source)
        head=self.git('rev-parse','HEAD')
        self.assertEqual(len(self.git('show','-s','--format=%P',head).split()),2)
        event={'merge_group':{'base_ref':'refs/heads/main','base_sha':first,'head_sha':head}}
        with patch('plan.command',side_effect=lambda args,cwd=None:subprocess.check_output(args,cwd=self.root,text=True)):
            selected,predecessor=event_bases(event,{'GITHUB_EVENT_NAME':'merge_group'})
        self.assertEqual((selected,predecessor),(target,first))
        self.assertEqual(self.checks(first),(0,0),'using only the previous queued group would miss growth')
        self.assertEqual(self.checks(selected,predecessor),(1,1))
        # Once that first group has merged, compare the remaining group with it.
        self.git('update-ref','refs/remotes/origin/main',first)
        with patch('plan.command',side_effect=lambda args,cwd=None:subprocess.check_output(args,cwd=self.root,text=True)):
            self.assertEqual(event_base(event,{'GITHUB_EVENT_NAME':'merge_group'}),first)

    def test_later_group_cannot_spend_an_earlier_groups_removal_credit(self):
        target=self.base;self.git('update-ref','refs/remotes/origin/main',target)
        self.git('checkout','-qb','queued-first')
        (self.root/self.path).write_text(self.prefix+"fetch('/v1/kept');\nsetInterval(tick, 1000);\n")
        first_source=self.commit('First queued PR removes calls without baseline edits')
        self.git('checkout','-qb','group-first',target)
        self.git('merge','--no-ff','-qm','Synthetic first group',first_source)
        first=self.git('rev-parse','HEAD')
        self.git('checkout','-qb','queued-second',first)
        (self.root/self.path).write_text(self.source)
        second_source=self.commit('Later queued PR restores the removed calls')
        self.git('checkout','-qb','group-second',first)
        self.git('merge','--no-ff','-qm','Synthetic second group',second_source)
        head=self.git('rev-parse','HEAD');self.assertEqual(len(self.git('show','-s','--format=%P',head).split()),2)
        event={'merge_group':{'base_ref':'refs/heads/main','base_sha':first,'head_sha':head}}
        with patch('plan.command',side_effect=lambda args,cwd=None:subprocess.check_output(args,cwd=self.root,text=True)):
            aggregate,predecessor=event_bases(event,{'GITHUB_EVENT_NAME':'merge_group'})
        self.assertEqual((aggregate,predecessor),(target,first))
        self.assertEqual(self.checks(aggregate),(0,0),'aggregate-only checking incorrectly spends removal credit')
        self.assertEqual(self.checks(aggregate,predecessor),(1,1))

    def test_two_harmless_queued_groups_pass_before_and_after_main_advances(self):
        self.git('update-ref','refs/remotes/origin/main',self.base)
        (self.root/self.path).write_text(self.prefix+"fetch('/v1/kept');\nsetInterval(tick, 1000);\n")
        first=self.commit('First group removes calls')
        (self.root/'web/src/unrelated.ts').write_text('export {};\n');head=self.commit('Second group is harmless')
        event={'merge_group':{'base_ref':'refs/heads/main','base_sha':first,'head_sha':head}}
        for target in [self.base,first]:
            self.git('update-ref','refs/remotes/origin/main',target)
            with patch('plan.command',side_effect=lambda args,cwd=None:subprocess.check_output(args,cwd=self.root,text=True)):
                aggregate,predecessor=event_bases(event,{'GITHUB_EVENT_NAME':'merge_group'})
            self.assertEqual(self.checks(aggregate,predecessor or None),(0,0))

    def group(self,parent,name,source=None,merge=True):
        self.git('checkout','-qb',name+'-source',parent)
        if source is not None:(self.root/self.path).write_text(source)
        else:(self.root/('web/src/'+name+'.ts')).write_text('export {};\n')
        commit=self.commit(name+' source')
        if not merge:return commit
        self.git('checkout','-qb',name+'-group',parent)
        self.git('merge','--no-ff','-qm',name+' synthetic queue merge',commit)
        head=self.git('rev-parse','HEAD')
        self.assertEqual(len(self.git('show','-s','--format=%P',head).split()),2)
        return head

    def three_group_case(self,cleanup=False,merge=True):
        removed=self.prefix+"fetch('/v1/kept');\nsetInterval(tick, 1000);\n"
        first=self.group(self.base,'A',removed,merge=merge)
        second=self.group(first,'B',self.source,merge=merge)
        head=self.group(second,'C',removed if cleanup else None,merge=merge)
        before=self.git('status','--porcelain')
        self.assertEqual(self.checks(self.base,first,head),(1,1),'an entry checks all its own commits, including failed B')
        self.assertEqual(queue_increments(self.root,self.base,head),[(self.base,first),(first,second),(second,head)])
        self.assertEqual(queue_increments(self.root,second,head),[(second,head)])
        self.assertEqual(self.checks(self.base,second,head),(0,0),'C does not recheck B from the preceding entry')
        self.assertEqual(self.git('status','--porcelain'),before,'historical checks do not alter the checkout/index')

    def test_clean_third_group_does_not_recheck_an_earlier_failed_restoration(self):
        self.three_group_case()

    def test_entry_checks_its_own_commits_even_when_a_later_commit_removes_growth(self):
        self.three_group_case(cleanup=True)

    def test_linear_rebase_queue_checks_only_its_own_commits(self):
        self.three_group_case(merge=False)

    def test_three_harmless_groups_pass_before_and_after_main_advances(self):
        first=self.group(self.base,'A',self.prefix+"fetch('/v1/kept');\nsetInterval(tick, 1000);\n")
        second=self.group(first,'B');head=self.group(second,'C')
        for target in [self.base,first]:self.assertEqual(self.checks(target,second,head),(0,0))

    def test_export_subst_cannot_hide_restoration_in_linear_or_merged_queue_history(self):
        original=self.prefix+"fetch('/v1/kept');\n// \nfetch('/v1/removed');\n"
        removed=self.prefix+"fetch('/v1/kept');\n// $Format:%n$fetch('/v1/removed');\n"
        (self.root/self.path).write_text(original)
        target=self.commit('Record original comment-bearing request identity and upper bound')
        for merge in [False,True]:
            with self.subTest(merge=merge):
                name='merged' if merge else 'linear'
                self.git('checkout','-qb',name+'-target',target)
                (self.root/'.gitattributes').write_text(self.path+' export-subst\n')
                first=self.group(target,name+'A',removed,merge=merge)
                second=self.group(first,name+'B',original,merge=merge)
                self.assertEqual(self.checks(target,first,second),(1,0),'B checks restoration against exact removal blobs')
                head=self.group(second,name+'C',merge=merge)
                before=(self.git('rev-parse','HEAD'),self.git('write-tree'),self.git('status','--porcelain'))
                self.assertEqual(self.checks(target),(0,0),'aggregate alone sees no net change')
                self.assertEqual(self.checks(first),(1,0),'the restored call must grow against the exact removal blob')
                self.assertEqual(self.checks(target,second,head),(0,0),'C does not recheck B')
                self.assertEqual(self.checks(first,second,head),(1,0),'final-tree growth against the base is still rejected')
                self.assertEqual((self.git('rev-parse','HEAD'),self.git('write-tree'),self.git('status','--porcelain')),before)
                (self.root/'.gitattributes').unlink();head=self.commit('Later removal of archive attribute')
                self.assertEqual(self.checks(target,second,head),(0,0))

    def test_snapshot_bytes_ignore_export_attributes_filters_and_worktree_edits(self):
        source=b'// $Format:%n$\r\nfetch("/v1/exact");\r\n'
        (self.root/self.path).write_bytes(source)
        native='apps/native/Probe.swift';(self.root/native).parent.mkdir(parents=True,exist_ok=True)
        (self.root/native).write_bytes(b'// $Format:%n$let x = try await URLSession.shared.data(for: request)\n')
        commits=[]
        for attributes in ['export-subst','export-ignore','export-ignore export-subst']:
            (self.root/'.gitattributes').write_text(''.join(path+' '+attributes+' filter=replace\n' for path in [self.path,native]))
            commits.append(self.commit('Record '+attributes+' on exact source blobs'))
        self.git('config','filter.replace.smudge','false');self.git('config','filter.replace.required','true')
        (self.root/self.path).write_text('Uncommitted worktree substitution\n')
        (self.root/native).write_text('Uncommitted native substitution\n')
        for commit in commits:
            with self.subTest(commit=commit),source_snapshot(self.root,commit) as (snapshot,paths):
                self.assertIn(self.path,paths);self.assertIn(native,paths)
                self.assertEqual((snapshot/self.path).read_bytes(),source)
                for path in paths:
                    self.assertEqual((snapshot/path).read_bytes(),subprocess.check_output(['git','cat-file','blob',commit+':'+path],cwd=self.root))
        self.assertEqual((self.root/self.path).read_text(),'Uncommitted worktree substitution\n')

    def test_missing_or_incomplete_source_blob_fails_both_gates_closed(self):
        real_run=subprocess.run
        oid=self.git('rev-parse',self.base+':apps/desktop/tsconfig.json').encode()
        for output in [None,b'missing missing\n',oid+b' blob 20\nshort\n',oid+b' blob 1\nx',oid+b' blob 0\n\nextra']:
            def fault(args,**kwargs):
                if args==['git','cat-file','--batch']:
                    if output is None:raise subprocess.CalledProcessError(128,args,stderr=b'injected missing object')
                    return subprocess.CompletedProcess(args,0,stdout=output,stderr=b'')
                return real_run(args,**kwargs)
            with self.subTest(output=output),patch('ratchet_base.subprocess.run',side_effect=fault):
                with redirect_stdout(io.StringIO()),redirect_stderr(io.StringIO()):
                    self.assertEqual(census.main(['--base',self.base],root=self.root),1)
                    self.assertEqual(engineering.main(['--base',self.base],root=self.root),1)

    def test_historical_source_symlinks_fail_closed_instead_of_omitting_the_file(self):
        (self.root/self.path).unlink();(self.root/self.path).symlink_to('/outside/source.ts')
        commit=self.commit('Tracked source is not a regular blob')
        with self.assertRaisesRegex(ValueError,'not a regular blob'):
            with source_snapshot(self.root,commit):self.fail('must reject the missing regular source')

    def test_incomplete_queue_boundaries_fail_closed(self):
        first=self.group(self.base,'A');head=self.group(first,'B')
        real_output=subprocess.check_output
        def missing_entry(args,**kwargs):
            if args[:2]==['git','log']:return head+' '+first+'\n'
            return real_output(args,**kwargs)
        with patch('ratchet_base.subprocess.check_output',side_effect=missing_entry):
            with self.assertRaisesRegex(ValueError,'every first-parent'):queue_increments(self.root,self.base,head)

    def test_historical_baseline_blob_read_failure_fails_closed(self):
        (self.root/self.path).write_text(self.prefix+"fetch('/v1/kept');\nsetInterval(tick, 1000);\n")
        lower=self.commit('Remove calls, retaining high bounds')
        (self.root/self.path).write_text(self.source)
        real_run=subprocess.run
        def fault(args,**kwargs):
            if args==['git','cat-file','--batch']:
                raise subprocess.CalledProcessError(128,args,stderr=b'injected historical object read failure')
            return real_run(args,**kwargs)
        output=io.StringIO()
        with patch('client_api_census.subprocess.run',side_effect=fault),redirect_stdout(output),redirect_stderr(output):
            self.assertEqual(census.main(['--base',lower],root=self.root),1)
        self.assertIn('injected historical object read failure',output.getvalue())

    def test_manual_self_comparisons_and_unconfigured_pushes_fail_closed(self):
        with patch('plan.command',side_effect=lambda args,cwd=None:subprocess.check_output(args,cwd=self.root,text=True)):
            with self.assertRaisesRegex(ValueError,'earlier base'):
                event_base({}, {'GITHUB_EVENT_NAME':'workflow_dispatch','CI_BASE':self.base})
        with self.assertRaisesRegex(ValueError,'explicit CI_BASE'):event_base({}, {'GITHUB_EVENT_NAME':'push'})

    def test_explicit_target_is_reduced_to_the_actual_branch_merge_base(self):
        self.git('branch','target')
        (self.root/self.path).write_text(self.prefix+"fetch('/v1/kept');\n")
        branch=self.commit('Slice removes calls')
        self.git('checkout','-q','target')
        (self.root/'other.txt').write_text('target advanced\n');tip=self.commit('Target advances independently')
        self.git('checkout','-q',branch)
        self.assertEqual(merge_base(self.root,tip),self.base)
        self.assertEqual(self.checks(tip),(0,0))

    def test_snapshot_preserves_npm_workspace_symbol_resolution(self):
        (self.root/'package.json').write_text(json.dumps({'workspaces':['packages/client-core']}))
        core=self.root/'packages/client-core';(core/'src').mkdir(parents=True)
        (core/'package.json').write_text(json.dumps({'name':'@portico/client-core','types':'src/index.ts'}))
        (core/'src/index.ts').write_text('export declare class HttpLocalApi {farewell(path: string, method: string): void;}')
        (self.root/self.path).write_text("import type {HttpLocalApi} from '@portico/client-core';\ndeclare const api: HttpLocalApi;\napi.farewell('/v1/read', 'DELETE');\n")
        commit=self.commit('Workspace requester imported by package name')
        with source_snapshot(self.root,commit) as (snapshot,paths):
            sites=census.scan(snapshot,paths)
            self.assertEqual([(s['kind'],s['callee'])for s in sites],[('request','api.farewell')])

    def test_snapshot_uses_the_same_third_party_types_without_current_workspace_sources(self):
        library=self.root/'node_modules/local-types';library.mkdir(parents=True)
        (library/'package.json').write_text(json.dumps({'name':'local-types','version':'1.0.0','types':'index.d.ts'}))
        (library/'index.d.ts').write_text('export declare function identity<T>(value: T): T;')
        manifest={'dependencies':{'local-types':'1.0.0'}}
        (self.root/'package.json').write_text(json.dumps(manifest))
        (self.root/'package-lock.json').write_text(json.dumps({'lockfileVersion':3,'packages':{'':manifest,'node_modules/local-types':{'version':'1.0.0'}}}))
        (self.root/self.path).write_text("import {identity} from 'local-types';\nconst local=identity({request(value: number) {return value;}});\nlocal.request(3);\n")
        # node_modules is an installed dependency, never tracked source.
        self.git('add',self.path,'package.json','package-lock.json');self.git('commit','-qm','Use the locked installed declaration')
        actual=engineering.source_counts(self.root)
        self.assertEqual(actual,{})
        with source_snapshot(self.root,'HEAD') as (snapshot,paths):
            self.assertEqual(engineering.source_counts(snapshot,paths),actual)

    def test_an_existing_declaration_without_an_install_lock_fails_closed(self):
        library=self.root/'node_modules/local-types';library.mkdir(parents=True)
        (library/'package.json').write_text(json.dumps({'name':'local-types','version':'1.0.0','types':'index.d.ts'}))
        (library/'index.d.ts').write_text('export declare function identity<T>(value: T): T;')
        (self.root/self.path).write_text("import {identity} from 'local-types'; const local=identity({request(value: number) {return value;}}); local.request(3);")
        with RatchetRuntime(self.root),self.assertRaisesRegex(RatchetFailure,'Installed dependency provenance failure'):
            engineering.source_counts(self.root)

    def test_entry_bound_dependency_root_evaluates_historical_types_and_preserves_fail_closed(self):
        (self.root/'.git/info/exclude').write_text('node_modules/\n')

        def install_pkg(target, version, declaration):
            manifest={'dependencies':{'@test/platform-transport':version}}
            lock={'lockfileVersion':3,'packages':{'':manifest,'node_modules/@test/platform-transport':{'version':version}}}
            (target/'package.json').write_text(json.dumps(manifest))
            (target/'package-lock.json').write_text(json.dumps(lock))
            package=target/'node_modules/@test/platform-transport'
            package.mkdir(parents=True,exist_ok=True)
            (package/'package.json').write_text(json.dumps({'name':'@test/platform-transport','version':version,'types':'index.d.ts'}))
            (package/'index.d.ts').write_text(declaration)

        v1_dts='export declare function helper(value: string): void;\nexport declare function request(event: string, category?: string): void;\n'
        v2_dts='export declare function helper(value: string): void;\nexport declare function request(path: string, method?: string): void;\n'

        (self.root/self.path).write_text("import {helper} from '@test/platform-transport';\nhelper('ok');\nsetInterval(tick, 1000);\n")
        install_pkg(self.root,'1.0.0',v1_dts)
        self.git('add','.')
        (self.root/'ci/engineering-rules-baseline.json').write_text(json.dumps(engineering.source_counts(self.root)))
        base=self.commit('Base at v1.0.0')

        with tempfile.TemporaryDirectory() as dep_tmp:
            dep_base=Path(dep_tmp)/'base-v1';dep_base.mkdir()
            install_pkg(dep_base,'1.0.0',v1_dts)
            dep_wrong=Path(dep_tmp)/'wrong-v3';dep_wrong.mkdir()
            install_pkg(dep_wrong,'3.0.0',v1_dts)

            # Upgrade checkout to v2.0.0 with no new debt.
            install_pkg(self.root,'2.0.0',v2_dts)
            self.git('add','.')
            self.commit('Upgrade transport to v2.0.0 cleanly')

            # (a) Without an entry-bound dependency root, dependency change still fails closed.
            with patch.dict(os.environ,{'PORTICO_RATCHET_DEPENDENCY_ROOTS':''}):
                self.assertEqual(self.checks(base),(1,1),'unmatched dependency change must still fail closed')

            # (b) With an entry-bound root matching base's lockfile, clean upgrade passes.
            with patch.dict(os.environ,{'PORTICO_RATCHET_DEPENDENCY_ROOTS':str(dep_base)}):
                self.assertEqual(self.checks(base),(0,0),'matching entry-bound root allows clean dependency upgrade')

                # Introducing new debt (typed API call from v2.0.0 + engineering pattern) STILL fails (1, 1).
                (self.root/self.path).write_text(
                    "import {helper, request} from '@test/platform-transport';\n"
                    "helper('ok');\nrequest('/v1/added', 'POST');\n"
                    "setInterval(tick, 1000);\nsetInterval(tick, 1000);\n"
                )
                self.assertEqual(self.checks(base),(1,1),'entry-bound root must still catch newly introduced debt')

                # Revert debt back to clean state.
                (self.root/self.path).write_text("import {helper} from '@test/platform-transport';\nhelper('ok');\nsetInterval(tick, 1000);\n")

            # (d) A root with a mismatched package-lock.json hash does NOT satisfy base.
            with patch.dict(os.environ,{'PORTICO_RATCHET_DEPENDENCY_ROOTS':str(dep_wrong)}):
                self.assertEqual(self.checks(base),(1,1),'mismatched lockfile root must fail closed')

            # (c) Tampering installed package version inside base's root STILL fails verifyInstalledPackage.
            (dep_base/'node_modules/@test/platform-transport/package.json').write_text(
                json.dumps({'name':'@test/platform-transport','version':'9.9.9','types':'index.d.ts'})
            )
            with patch.dict(os.environ,{'PORTICO_RATCHET_DEPENDENCY_ROOTS':str(dep_base)}):
                self.assertEqual(self.checks(base),(1,1),'tampered installed package in entry-bound root must fail closed')

    def test_ratchet_deps_noop_and_app_install_with_symlinked_root_and_workspace(self):
        (self.root/'.git/info/exclude').write_text('node_modules/\napps/vega/node_modules/\n')

        # Root workspace + root third-party package
        root_manifest={'workspaces':['packages/client-core'],'dependencies':{'local-types':'1.0.0'}}
        root_lock={'lockfileVersion':3,'packages':{'':root_manifest,'node_modules/local-types':{'version':'1.0.0'}}}
        (self.root/'package.json').write_text(json.dumps(root_manifest))
        (self.root/'package-lock.json').write_text(json.dumps(root_lock))
        local_pkg=self.root/'node_modules/local-types';local_pkg.mkdir(parents=True)
        (local_pkg/'package.json').write_text(json.dumps({'name':'local-types','version':'1.0.0','types':'index.d.ts'}))
        (local_pkg/'index.d.ts').write_text('export declare function identity<T>(value: T): T;\n')

        core=self.root/'packages/client-core';(core/'src').mkdir(parents=True)
        (core/'package.json').write_text(json.dumps({'name':'@portico/client-core','types':'src/index.ts'}))
        (core/'src/index.ts').write_text('export declare function safeCoreHelper(v: string): string;\n')

        def write_vega_dep(target, version, dts):
            vega_dir=target/'apps/vega';vega_dir.mkdir(parents=True,exist_ok=True)
            manifest={'name':'portico-vega','dependencies':{'@test/vega-gfx':version}}
            lock={'lockfileVersion':3,'packages':{'':manifest,'node_modules/@test/vega-gfx':{'version':version}}}
            (vega_dir/'package.json').write_text(json.dumps(manifest))
            (vega_dir/'package-lock.json').write_text(json.dumps(lock))
            pkg=vega_dir/'node_modules/@test/vega-gfx';pkg.mkdir(parents=True,exist_ok=True)
            (pkg/'package.json').write_text(json.dumps({'name':'@test/vega-gfx','version':version,'types':'index.d.ts'}))
            (pkg/'index.d.ts').write_text(dts)

        vega_src=self.root/'apps/vega/src/screen.ts';vega_src.parent.mkdir(parents=True,exist_ok=True)
        vega_src.write_text(
            "import {identity} from 'local-types';\n"
            "import {safeCoreHelper} from '@portico/client-core';\n"
            "import {draw} from '@test/vega-gfx';\n"
            "draw(identity(safeCoreHelper('ok')));\n"
        )
        write_vega_dep(self.root,'1.0.0','export declare function draw(label: string): void;\n')
        self.git('add','.')
        (self.root/'ci/engineering-rules-baseline.json').write_text(json.dumps(engineering.source_counts(self.root)))
        base=self.commit('Base with workspace and vega dependency v1')

        with tempfile.TemporaryDirectory() as dest_tmp:
            # Zero overhead when dependencies are unchanged.
            (self.root/'web/src/noop.ts').write_text('export const ok = 1;\n')
            self.commit('Code-only change')
            noop_dest=Path(dest_tmp)/'noop'
            stdout=io.StringIO()
            with redirect_stdout(stdout):
                rc=ratchet_deps.main(['--root',str(self.root),'--base',base,'--dest',str(noop_dest)])
            self.assertEqual(rc,0)
            self.assertEqual(stdout.getvalue(),'')
            self.assertFalse(noop_dest.exists())

            # Now change ONLY apps/vega dependency (matching PR #5541's shape).
            write_vega_dep(self.root,'2.0.0','export declare function draw(label: string): void;\nexport declare function request(path: string, method?: string): void;\n')
            self.commit('Upgrade apps/vega dependency to v2')

            calls=[]
            def fake_installer(cwd, label, command):
                calls.append((Path(cwd),label,command))
                self.assertEqual(label,'apps/vega')
                # Populate apps/vega/node_modules matching the historical lockfile written by ratchet_deps.
                lock=json.loads((Path(cwd)/'package-lock.json').read_text())
                version=lock['packages']['node_modules/@test/vega-gfx']['version']
                pkg=Path(cwd)/'node_modules/@test/vega-gfx';pkg.mkdir(parents=True,exist_ok=True)
                (pkg/'package.json').write_text(json.dumps({'name':'@test/vega-gfx','version':version,'types':'index.d.ts'}))
                (pkg/'index.d.ts').write_text('export declare function draw(label: string): void;\n')

            vega_dest=Path(dest_tmp)/'vega'
            prepared=ratchet_deps.prepare_dependency_roots(self.root,vega_dest,base=base,installer=fake_installer)
            self.assertEqual(len(prepared),1)
            self.assertEqual(len(calls),1)
            self.assertEqual(calls[0][2],['npm','ci','--ignore-scripts','--legacy-peer-deps','--workspaces=false','--no-audit','--no-fund'])
            # Unchanged root node_modules is symlinked rather than reinstalled.
            self.assertTrue((prepared[0]/'node_modules').is_symlink())
            self.assertEqual((prepared[0]/'node_modules').resolve(),(self.root/'node_modules').resolve())

            with patch.dict(os.environ,{'PORTICO_RATCHET_DEPENDENCY_ROOTS':''}):
                self.assertEqual(self.checks(base),(1,1))
            with patch.dict(os.environ,{'PORTICO_RATCHET_DEPENDENCY_ROOTS':os.pathsep.join(str(p) for p in prepared)}):
                self.assertEqual(self.checks(base),(0,0),'prepared root with symlinked root node_modules + workspace + app dep passes cleanly')
                vega_src.write_text(
                    "import {identity} from 'local-types';\n"
                    "import {safeCoreHelper} from '@portico/client-core';\n"
                    "import {draw, request} from '@test/vega-gfx';\n"
                    "draw(identity(safeCoreHelper('ok')));\n"
                    "request('/v1/added', 'POST');\nsetInterval(tick, 1000);\n"
                )
                self.assertEqual(self.checks(base),(1,1),'newly introduced debt in apps/vega is still rejected')

    def test_ratchet_deps_materializes_local_file_tarballs_and_queue_environments(self):
        (self.root/'.git/info/exclude').write_text('node_modules/\n')
        tarball=self.root/'third_party/hls.js/hls-1.0.0.tgz'
        tarball.parent.mkdir(parents=True,exist_ok=True)
        tarball.write_bytes(b'fake-tarball-v1')

        def set_root_dep(ver, tgz_name):
            web_dir=self.root/'web';web_dir.mkdir(exist_ok=True)
            root_manifest={'workspaces':['web'],'dependencies':{'@test/lib':ver}}
            web_manifest={'name':'portico-web','dependencies':{'hls.js':f'file:../third_party/hls.js/{tgz_name}'}}
            lock={'lockfileVersion':3,'packages':{
                '':root_manifest,
                'web':web_manifest,
                'node_modules/@test/lib':{'version':ver},
                'node_modules/hls.js':{'version':ver,'resolved':f'file:third_party/hls.js/{tgz_name}'},
            }}
            (self.root/'package.json').write_text(json.dumps(root_manifest))
            (web_dir/'package.json').write_text(json.dumps(web_manifest))
            (self.root/'package-lock.json').write_text(json.dumps(lock))

        set_root_dep('1.0.0','hls-1.0.0.tgz')
        main_commit=self.commit('Main v1 with local tarball')

        (self.root/'third_party/hls.js/hls-2.0.0.tgz').write_bytes(b'fake-tarball-v2')
        set_root_dep('2.0.0','hls-2.0.0.tgz')
        pred_commit=self.commit('Queue A upgrades to v2')

        (self.root/'third_party/hls.js/hls-3.0.0.tgz').write_bytes(b'fake-tarball-v3')
        set_root_dep('3.0.0','hls-3.0.0.tgz')
        head_commit=self.commit('Queue B upgrades to v3')

        installed_labels=[]
        def record_installer(cwd, label, command):
            installed_labels.append((Path(cwd),label,command))

        with tempfile.TemporaryDirectory() as dest_tmp:
            prepared=ratchet_deps.prepare_dependency_roots(
                self.root,
                Path(dest_tmp)/'queue',
                base=main_commit,
                predecessor=pred_commit,
                queue_head=head_commit,
                installer=record_installer,
            )
            # Two distinct historical environments (pred_commit v2 and main_commit v1); head_commit v3 matches checkout.
            self.assertEqual(len(prepared),2)
            self.assertEqual([label for _,label,_ in installed_labels],['root','root'])
            for _,_,cmd in installed_labels:
                self.assertEqual(cmd,['npm','ci','--ignore-scripts','--no-audit','--no-fund'])
            # Verify each prepared root received its exact historical local file tarball.
            tarball_bytes={
                (p/'third_party/hls.js/hls-1.0.0.tgz').read_bytes() if (p/'third_party/hls.js/hls-1.0.0.tgz').exists()
                else (p/'third_party/hls.js/hls-2.0.0.tgz').read_bytes()
                for p in prepared
            }
            self.assertEqual(tarball_bytes,{b'fake-tarball-v1',b'fake-tarball-v2'})


if __name__=='__main__':unittest.main()
