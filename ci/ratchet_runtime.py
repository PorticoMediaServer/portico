"""Invocation-scoped exact Git sources, typed worker reuse and a hard budget."""
import copy
from contextvars import ContextVar
import hashlib
import io
import json
import os
from pathlib import Path
import select
import signal
import stat
import subprocess
import tempfile
import threading
import time

TOOL_ROOT=Path(__file__).resolve().parent.parent
SUFFIXES={'.ts','.tsx','.mts','.cts','.js','.jsx','.mjs','.cjs','.json','.kt','.java','.swift','.m','.mm','.rs'}
TYPED={'.ts','.tsx','.mts','.cts','.js','.jsx','.mjs','.cjs','.json'}
EXECUTABLE=TYPED-{'.json'}
DEPENDENCY_FIELDS=('dependencies','devDependencies','peerDependencies','optionalDependencies','overrides','resolutions','workspaces','packageManager')
DEPENDENCY_INPUT_NAMES=('package.json','package-lock.json','npm-shrinkwrap.json','yarn.lock','pnpm-lock.yaml','.npmrc')
_ACTIVE=ContextVar('portico_ratchet_runtime',default=None)


def dependency_input(path):
    return Path(path).name in DEPENDENCY_INPUT_NAMES


# The other `npm ci` installs CI makes besides the root's (merge.yml "Install typed ratchet owning lockfiles").
INSTALLED_APPS=('apps/native','apps/vega','apps/desktop')


def _manifest_workspaces(data):
    try:manifest=json.loads(data)
    except (json.JSONDecodeError,UnicodeError) as error:
        raise RatchetFailure(f'Invalid dependency manifest package.json: {error}') from error
    if not isinstance(manifest,dict):
        raise RatchetFailure('Invalid dependency manifest package.json: expected JSON object')
    workspaces=manifest.get('workspaces',[])
    if not isinstance(workspaces,list) or not all(isinstance(item,str) for item in workspaces):
        raise RatchetFailure('Unsupported workspaces declaration in package.json')
    return workspaces


def installed_directories(records):
    """Where CI installs from: the root, its workspaces and INSTALLED_APPS. A manifest elsewhere
    (an unused tool's package.json) is never installed, so it cannot change a typed result."""
    root=records.get('package.json')
    workspaces=_manifest_workspaces(root[2]) if root else []
    return {'.',*workspaces,*INSTALLED_APPS}


def dependency_environment(records):
    result={};installed=installed_directories(records)
    for path,(_,_,data) in records.items():
        if not dependency_input(path) or str(Path(path).parent) not in installed:continue
        if Path(path).name=='package.json':
            try:manifest=json.loads(data)
            except (json.JSONDecodeError,UnicodeError) as error:
                raise RatchetFailure(f'Invalid dependency manifest {path}: {error}') from error
            if not isinstance(manifest,dict):
                raise RatchetFailure(f'Invalid dependency manifest {path}: expected JSON object')
            selected={k:manifest[k] for k in DEPENDENCY_FIELDS if k in manifest}
            if not selected:continue
            data=json.dumps(selected,sort_keys=True,separators=(',',':')).encode()
        result[path]=hashlib.sha256(data).hexdigest()
    return result


def environment_key(environment):
    return tuple(sorted(environment.items()))


def parse_dependency_roots(value):
    if not value:return []
    return [entry for entry in value.split(os.pathsep) if entry]


def _read_regular_file(root, path, label='source'):
    relative=Path(path)
    if relative.is_absolute() or '..' in relative.parts:
        raise RatchetFailure(f'Invalid {label} path: {path}')
    descriptors=[]
    try:
        flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
        descriptors.append(os.open(root,flags))
        for part in relative.parts[:-1]:
            descriptors.append(os.open(part,flags,dir_fd=descriptors[-1]))
        descriptors.append(os.open(relative.parts[-1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=descriptors[-1]))
        info=os.fstat(descriptors[-1])
        if not stat.S_ISREG(info.st_mode):
            raise RatchetFailure(f'Regular file required for {label}: {path}')
        chunks=[]
        while chunk:=os.read(descriptors[-1],131072):chunks.append(chunk)
        return b''.join(chunks),info
    except OSError as error:
        raise RatchetFailure(f'Cannot read regular {label} without symlinks: {path}: {error}') from error
    finally:
        for descriptor in reversed(descriptors):os.close(descriptor)


def _open_dir_nofollow(root, directory):
    relative=Path(directory)
    if relative.is_absolute() or '..' in relative.parts:
        raise RatchetFailure(f'Invalid dependency directory path: {directory}')
    flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
    descriptors=[]
    try:
        descriptors.append(os.open(root,flags))
        if directory not in ('','.'):
            for part in relative.parts:
                if part in ('','.'):continue
                try:descriptors.append(os.open(part,flags,dir_fd=descriptors[-1]))
                except FileNotFoundError:return None
        return descriptors.pop()
    except OSError as error:
        raise RatchetFailure(f'Cannot traverse dependency directory without symlinks: {directory}: {error}') from error
    finally:
        for descriptor in reversed(descriptors):os.close(descriptor)


def _read_dir_file_nofollow(dir_fd, name, display_path):
    try:
        descriptor=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    except OSError as error:
        raise RatchetFailure(f'Cannot read regular dependency input without symlinks: {display_path}: {error}') from error
    try:
        info=os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode):
            raise RatchetFailure(f'Dependency input is not a regular file: {display_path}')
        chunks=[]
        while chunk:=os.read(descriptor,131072):chunks.append(chunk)
        return b''.join(chunks)
    except OSError as error:
        raise RatchetFailure(f'Cannot read regular dependency input: {display_path}: {error}') from error
    finally:
        os.close(descriptor)


def read_dependency_environment(dependency_root, git_tracked=False, budget=None):
    raw=Path(dependency_root)
    if raw.is_symlink() or not raw.is_dir():
        raise RatchetFailure(f'Dependency root is not a regular directory: {dependency_root}')
    resolved=raw.resolve()
    inputs={}
    if git_tracked:
        runner=budget.run if budget is not None else lambda cmd,**kw:subprocess.run(cmd,check=True,**kw)
        installed_paths=runner(['git','ls-files','-z'],cwd=resolved,capture_output=True).stdout.decode().split('\0')
        for path in installed_paths:
            if not path or not dependency_input(path):continue
            data,_=_read_regular_file(resolved,path,'dependency input')
            inputs[path]=('100644','',data)
        return dependency_environment(inputs)
    root_fd=_open_dir_nofollow(resolved,'.')
    try:root_manifest=_read_dir_file_nofollow(root_fd,'package.json','package.json')
    finally:os.close(root_fd)
    root_records={'package.json':('100644','',root_manifest)} if root_manifest is not None else {}
    for directory in sorted(installed_directories(root_records)):
        normalized='.' if directory in ('','.') else Path(directory).as_posix()
        dir_fd=_open_dir_nofollow(resolved,normalized)
        if dir_fd is None:continue
        try:
            for name in DEPENDENCY_INPUT_NAMES:
                display=name if normalized=='.' else f'{normalized}/{name}'
                data=_read_dir_file_nofollow(dir_fd,name,display)
                if data is not None:inputs[display]=('100644','',data)
        finally:
            os.close(dir_fd)
    return dependency_environment(inputs)


def active_runtime(root):
    runtime=_ACTIVE.get();path=str(Path(root).resolve())
    return runtime if runtime and (path==str(runtime.original) or path in runtime.by_root) else None


def source_text(data, errors='strict'):
    # Match Python Path.read_text's universal-newline behavior. The JS counters
    # still receive original bytes decoded as UTF-8, like Node readFileSync.
    return data.decode('utf8',errors=errors).replace('\r\n','\n').replace('\r','\n')


class RatchetFailure(ValueError):
    pass


class Budget:
    def __init__(self, seconds=None):
        self.seconds=float(os.environ.get('PORTICO_RATCHET_BUDGET_SECONDS','180') if seconds is None else seconds)
        if not 0<self.seconds<=360:raise RatchetFailure('Invalid internal ratchet time budget (must be >0 and <=360 seconds)')
        self.start=time.monotonic();self.deadline=self.start+self.seconds

    def remaining(self):
        value=self.deadline-time.monotonic()
        if value<=0:raise RatchetFailure(f'Ratchet internal time budget exceeded ({self.seconds:g}s); no result accepted')
        return value

    def run(self, command, **kwargs):
        try:return subprocess.run(command,timeout=self.remaining(),check=True,**kwargs)
        except subprocess.TimeoutExpired as error:
            raise RatchetFailure(f'Ratchet internal time budget exceeded ({self.seconds:g}s) during {command[0]}') from error
        except subprocess.CalledProcessError as error:
            detail=error.stderr.decode(errors='replace') if isinstance(error.stderr,bytes) else error.stderr or ''
            raise RatchetFailure(f'Ratchet command failed ({command[0]}): {detail.strip()[:3000]}') from error

    def arm(self):
        self.previous=None
        if threading.current_thread() is threading.main_thread():
            self.previous=(signal.getsignal(signal.SIGALRM),signal.getitimer(signal.ITIMER_REAL),time.monotonic())
            def expired(*_):raise RatchetFailure(f'Ratchet internal time budget exceeded ({self.seconds:g}s); no result accepted')
            signal.signal(signal.SIGALRM,expired)
            prior=self.previous[1][0]
            signal.setitimer(signal.ITIMER_REAL,min(self.remaining(),prior) if prior>0 else self.remaining())

    def disarm(self):
        if self.previous:
            handler,(remaining,interval),started=self.previous
            signal.setitimer(signal.ITIMER_REAL,0);signal.signal(signal.SIGALRM,handler)
            if remaining>0:signal.setitimer(signal.ITIMER_REAL,max(.000001,remaining-(time.monotonic()-started)),interval)


class GitBlobs:
    def __init__(self, root, budget):
        self.root=Path(root);self.budget=budget;self.trees={};self.blobs={}
        self.stats={'treeReads':0,'blobReads':0,'blobHits':0}
        self.algorithm=self.git(['rev-parse','--show-object-format']).decode().strip()
        if self.algorithm not in {'sha1','sha256'}:raise RatchetFailure('Unknown Git object format')

    def git(self, args):
        return self.budget.run(['git',*args],cwd=self.root,capture_output=True).stdout

    def tree(self, ref):
        tree=self.git(['rev-parse','--verify',ref+'^{tree}']).decode().strip()
        if tree not in self.trees:
            entries={}
            for record in self.git(['ls-tree','-rz',tree]).split(b'\0'):
                if not record:continue
                metadata,name=record.split(b'\t',1);mode,kind,oid=metadata.split()
                path=name.decode()
                if Path(path).is_absolute() or '..' in Path(path).parts:raise RatchetFailure('Invalid historical source path')
                entries[path]=(mode.decode(),kind.decode(),oid.decode())
            self.trees[tree]=entries;self.stats['treeReads']+=1
        return tree,self.trees[tree]

    def load(self, oids):
        wanted=list(dict.fromkeys(oids));missing=[oid for oid in wanted if oid not in self.blobs]
        self.stats['blobHits']+=len(wanted)-len(missing)
        if missing:
            answer=self.budget.run(['git','cat-file','--batch'],cwd=self.root,
                input=''.join(oid+'\n' for oid in missing).encode(),capture_output=True).stdout
            stream=io.BytesIO(answer)
            for oid in missing:
                header=stream.readline().split()
                if len(header)!=3 or header[:2]!=[oid.encode(),b'blob'] or not header[2].isdigit():
                    raise RatchetFailure(f'Cannot read exact historical blob {oid}')
                size=int(header[2]);data=stream.read(size)
                if len(data)!=size or stream.read(1)!=b'\n':raise RatchetFailure('Truncated historical source blob')
                self.blobs[oid]=data;self.stats['blobReads']+=1
            if stream.read():raise RatchetFailure('Unexpected historical blob output')
        return {oid:self.blobs[oid] for oid in wanted}

    def json(self, ref, path, optional=False):
        _,entries=self.tree(ref)
        if path not in entries:
            if optional:return None
            raise RatchetFailure(f'Required historical {path} missing at {ref}')
        mode,kind,oid=entries[path]
        if kind!='blob' or mode not in {'100644','100755'}:raise RatchetFailure(f'Historical {path} is not a regular blob')
        data=self.load([oid])[oid]
        try:return json.loads(data)
        except (json.JSONDecodeError,UnicodeError) as error:raise RatchetFailure(f'Invalid historical JSON {path} at {ref}') from error

    def oid(self, data):
        return hashlib.new(self.algorithm,b'blob '+str(len(data)).encode()+b'\0'+data).hexdigest()


class SourceView:
    def __init__(self, identity, paths, records, root):
        self.identity=identity;self.paths=paths;self.records=records;self.root=Path(root)

    def typed_sources(self):
        return {path:{'oid':oid,'text':data.decode('utf8',errors='replace')}
                for path,(_,oid,data) in self.records.items() if Path(path).suffix in TYPED}


class TypedWorker:
    def __init__(self, root, kind, budget, scratch, dependency_root=None):
        self.root=Path(root);self.dependency_root=Path(dependency_root or root);self.kind=kind;self.budget=budget
        suffix=hashlib.sha256(str(self.dependency_root).encode()).hexdigest()[:12]
        self.error=(Path(scratch)/f'{kind}-{suffix}-stderr.log').open('w+')
        self.process=subprocess.Popen(['node',str(TOOL_ROOT/'ci/typed_ratchet.mjs')],cwd=TOOL_ROOT,
            stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=self.error,text=True,start_new_session=True)
        os.set_blocking(self.process.stdin.fileno(),False)
        self.stats={}
        self.failure=None

    def scan(self, view, paths, configs=None, project_files=None):
        if self.failure:raise RatchetFailure(self.failure)
        payload={'root':str(self.root),'dependencyRoot':str(self.dependency_root),'kind':self.kind,'files':paths,'projectFiles':project_files or paths,'sources':view.typed_sources(),'configs':configs or []}
        try:
            request=(json.dumps(payload,separators=(',',':'))+'\n').encode();sent=0
            while sent<len(request):
                _,ready,_=select.select([],[self.process.stdin],[],self.budget.remaining())
                if not ready:raise RatchetFailure('Ratchet internal time budget exceeded sending typed sources')
                try:sent+=os.write(self.process.stdin.fileno(),request[sent:sent+65536])
                except BlockingIOError:continue
            response=bytearray()
            while b'\n' not in response:
                ready,_,_=select.select([self.process.stdout],[],[],self.budget.remaining())
                if not ready:raise RatchetFailure('Ratchet internal time budget exceeded waiting for typed worker; no result accepted')
                chunk=os.read(self.process.stdout.fileno(),65536)
                if not chunk:
                    self.error.flush();self.error.seek(0)
                    raise RatchetFailure('Typed ratchet worker exited without a result: '+self.error.read(4000))
                response.extend(chunk)
                if len(response)>67108864:raise RatchetFailure('Typed ratchet result exceeds the internal response bound')
            if response.split(b'\n',1)[1]:raise RatchetFailure('Unexpected extra typed worker output')
            answer=json.loads(response)
            if answer.get('ok') is not True:raise RatchetFailure('Typed ratchet worker failed: '+str(answer.get('error','unknown'))[:6000])
            self.stats=answer['stats'];return answer
        except (OSError,ValueError) as error:
            self.failure=str(error)
            self.close()
            if isinstance(error,RatchetFailure):raise
            raise RatchetFailure(f'Typed ratchet transport failed: {error}') from error

    def close(self):
        process=self.process
        if process.poll() is None:
            try:process.stdin.close();process.wait(timeout=min(2,max(.05,self.budget.deadline-time.monotonic())))
            except (OSError,subprocess.TimeoutExpired):
                try:os.killpg(process.pid,signal.SIGKILL)
                except ProcessLookupError:pass
                process.wait()
        for stream in [process.stdout,process.stdin,self.error]:
            if stream and not stream.closed:stream.close()


class RatchetRuntime:
    def __init__(self, root, seconds=None, dependency_root=None, dependency_roots=None):
        self.original=Path(root).resolve();self.budget=Budget(seconds)
        self.dependency_root=Path(dependency_root or self.original).resolve()
        self.git=GitBlobs(self.original,self.budget);self.views={};self.by_root={};self.native={};self.workers={};self.results={};self.rule_counts={}
        self.census_inventories={}
        self.initial_head=self.git.git(['rev-parse','--verify','HEAD^{commit}']).decode().strip()
        # Register the main checkout's installed dependency environment and any
        # explicitly supplied entry-bound dependency roots. Every evaluated tree
        # must still match a verified dependency root; unmatched entries fail closed.
        self.installed_environment=read_dependency_environment(self.dependency_root,git_tracked=True,budget=self.budget)
        self.dependency_environments={environment_key(self.installed_environment):self.dependency_root}
        extra_roots=list(dependency_roots) if dependency_roots is not None else parse_dependency_roots(os.environ.get('PORTICO_RATCHET_DEPENDENCY_ROOTS',''))
        for extra in extra_roots:
            extra_path=Path(extra)
            if extra_path.is_symlink() or not extra_path.is_dir():
                raise RatchetFailure(f'Entry-bound dependency root is not a regular directory: {extra}')
            resolved_extra=extra_path.resolve()
            environment=read_dependency_environment(resolved_extra,git_tracked=False,budget=self.budget)
            self.dependency_environments.setdefault(environment_key(environment),resolved_extra)
        self.object_store=Path(self.git.git(['rev-parse','--path-format=absolute','--git-common-dir']).decode().strip())/'objects'
        self.scratch=tempfile.TemporaryDirectory(prefix='portico-ratchet-',dir=os.environ.get('TMPDIR'))
        self.stats={'nativeAnalysed':0,'nativeReused':0,'materializedFiles':0}

    def historical(self, ref):
        commit=self.git.git(['rev-parse','--verify',ref+'^{commit}']).decode().strip()
        tree,entries=self.git.tree(ref)
        if commit in self.views:return self.views[commit]
        wanted={p:record for p,record in entries.items() if Path(p).suffix in SUFFIXES or dependency_input(p)}
        for path,(mode,kind,_) in wanted.items():
            if mode not in {'100644','100755'} or kind!='blob':raise RatchetFailure(f'Historical source {path} is not a regular blob; symlinks are forbidden')
        data=self.git.load(record[2] for record in wanted.values())
        records={p:(mode,oid,data[oid]) for p,(mode,_,oid) in wanted.items()}
        view=self.materialize('git-'+commit,list(records),records,commit);self.views[commit]=view;return view

    def current(self, root=None, paths=None):
        root=Path(root or self.original).resolve()
        if str(root) in self.by_root:return self.by_root[str(root)]
        if self.git.git(['rev-parse','--verify','HEAD^{commit}']).decode().strip()!=self.initial_head:
            raise RatchetFailure('Git HEAD changed during the ratchet invocation')
        paths=paths if paths is not None else self.git.budget.run(['git','ls-files','-z'],cwd=root,capture_output=True).stdout.decode().split('\0')
        paths=[p for p in paths if p]
        records={}
        for path in paths:
            if Path(path).suffix not in SUFFIXES and not dependency_input(path):continue
            data,info=_read_regular_file(root,path,'current source')
            records[path]=('100755' if info.st_mode&0o111 else '100644',self.git.oid(data),data)
        identity='working-'+hashlib.sha256(json.dumps([(p,v[0],v[1]) for p,v in sorted(records.items())]).encode()).hexdigest()
        if identity not in self.views:self.views[identity]=self.materialize(identity,paths,records,self.initial_head)
        return self.views[identity]

    def materialize(self, identity, paths, records, head):
        self.budget.remaining()
        destination=Path(self.scratch.name)/identity;destination.mkdir()
        for path,(mode,_,data) in records.items():
            self.budget.remaining()
            at=destination/path;at.parent.mkdir(parents=True,exist_ok=True);at.write_bytes(data)
            at.chmod(0o755 if mode=='100755' else 0o644);self.stats['materializedFiles']+=1
        # Isolated read-only metadata gives each historical entry its own HEAD
        # ancestry. Pointing every view at the final checkout's Git directory
        # would incorrectly validate review receipts against a later entry.
        self.budget.run(['git','init','-q',str(destination)],capture_output=True)
        (destination/'.git/objects/info/alternates').write_text(str(self.object_store)+'\n')
        self.budget.run(['git','update-ref','refs/heads/ratchet',head],cwd=destination,capture_output=True)
        self.budget.run(['git','symbolic-ref','HEAD','refs/heads/ratchet'],cwd=destination,capture_output=True)
        view=SourceView(identity,paths,records,destination);self.by_root[str(destination)]=view
        return view

    def worker(self, kind, dependency_root=None):
        dep_root=Path(dependency_root or self.dependency_root).resolve()
        key=(kind,str(dep_root))
        if key not in self.workers:self.workers[key]=TypedWorker(self.original,kind,self.budget,self.scratch.name,dep_root)
        return self.workers[key]

    def ensure_head(self):
        if self.git.git(['rev-parse','--verify','HEAD^{commit}']).decode().strip()!=self.initial_head:
            raise RatchetFailure('Git HEAD changed during the ratchet invocation; no result accepted')

    def census(self, view, files=None):
        from client_api_census import production,native_sites
        dep_root=self.verify_environment(view)
        key=('census',view.identity,None if files is None else tuple(sorted(files)))
        if key in self.results:return copy.deepcopy(self.results[key])
        if files is not None and ('census',view.identity,None) in self.results:
            return copy.deepcopy([s for s in self.results[('census',view.identity,None)] if s['file'] in files])
        all_paths=sorted(p for p in view.paths if production(p));paths=all_paths if files is None else [p for p in all_paths if p in files]
        js=[p for p in paths if Path(p).suffix in EXECUTABLE];project_files=[p for p in all_paths if Path(p).suffix in EXECUTABLE]
        answer=self.worker('census',dep_root).scan(view,js,project_files=project_files) if js else {'sites':[],'inventory':[]}
        self.census_inventories[view.identity]=answer['inventory']
        sites=answer['sites']
        for path in paths:
            if path in js:continue
            if path not in view.records:raise RatchetFailure('Missing counted source '+path)
            _,oid,data=view.records[path];native_key=(path,oid)
            if native_key not in self.native:
                self.native[native_key]=native_sites(path,source_text(data));self.stats['nativeAnalysed']+=1
            else:self.stats['nativeReused']+=1
            sites.extend(copy.deepcopy(self.native[native_key]))
        self.results[key]=sites
        return copy.deepcopy(self.results[key])


    def verify_environment(self,view):
        environment=dependency_environment(view.records)
        matched=self.dependency_environments.get(environment_key(environment))
        if matched is not None:return matched
        changed=sorted(p for p in environment.keys()|self.installed_environment.keys()
                       if environment.get(p)!=self.installed_environment.get(p))
        raise RatchetFailure('Historical dependency environment differs from the final install inputs: '+', '.join(changed)+
                             '; entry-bound dependency installs are required; no typed result accepted')

    def metrics(self):
        typed={}
        for (kind,_),worker in self.workers.items():
            if kind not in typed:typed[kind]=dict(worker.stats)
            else:
                for metric,value in worker.stats.items():
                    if isinstance(value,(int,float)):typed[kind][metric]=typed[kind].get(metric,0)+value
                    else:typed[kind][metric]=value
        return {**self.git.stats,**self.stats,'elapsedSeconds':time.monotonic()-self.budget.start,'typed':typed}

    def close(self):
        try:
            for worker in self.workers.values():worker.close()
        finally:self.scratch.cleanup()

    def __enter__(self):self.budget.arm();self.token=_ACTIVE.set(self);return self
    def __exit__(self,*_):
        try:self.close()
        finally:_ACTIVE.reset(self.token);self.budget.disarm()
