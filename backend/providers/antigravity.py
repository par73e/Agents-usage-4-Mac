"""Read-only parsers for Anti Gravity's local usage: the IDE's Antigravity Pulse ledger and the CLI's transcripts."""
from __future__ import annotations
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
import hashlib
import json
import math
import re
import shutil
import sqlite3
import subprocess
import threading
from urllib.parse import unquote, urlparse
from .local import LocalProvider, ParsedFiles, count, generation_of
from ..engine import INDEX_WRITERS
from ..quota import deduplicate_quota

EFFORTS={'none','minimal','low','medium','high','xhigh','max','ultra'}
# The ledger writes "XHigh", not "Xhigh".
EFFORT_TITLES={'xhigh':'XHigh'}
LABEL=re.compile(r'^(.*) \(([^()]*)\)$')
WINDOW_SPEC=re.compile(r'^(\d+)([mhd])$')
UTC=timezone.utc
DEFAULT_TITLES=Path('~/.gemini/antigravity/conversation_summaries.db')
DEFAULT_CLI=Path('~/.gemini/antigravity-cli')
_UNSET=object()


def agy_executable():
    """Locate the installed ``agy`` CLI even when launched with a minimal PATH."""
    found=shutil.which('agy')
    if found:return found
    for candidate in (Path.home()/'.local/bin/agy',Path('/opt/homebrew/bin/agy'),Path('/usr/local/bin/agy'),Path.home()/'.gemini/antigravity-cli/bin/agy'):
        if candidate.is_file():return str(candidate)
    return None


def _window_minutes(window):
    """Map an ``agy usage`` window name to ``(minutes, slot)``."""
    if not isinstance(window,str):return None
    text=window.strip().lower()
    if text=='weekly':return 10080,'secondary'
    if text=='daily':return 1440,'primary'
    if text=='monthly':return 43200,'secondary'
    match=WINDOW_SPEC.match(text)
    if not match:return None
    amount,unit=int(match[1]),match[2]
    if amount<=0:return None
    minutes=amount*({'m':1,'h':60,'d':1440}[unit])
    return minutes,('primary' if minutes<=1440 else 'secondary')


def parse_agy_usage(payload, sampled_at=None):
    """Parse ``agy usage --json`` output into Codex-compatible quota snapshot rows.

    Only observed remaining percentages, reset deadlines, and model group names
    are kept. Never fabricates AI credits balances or account identities.
    """
    if not isinstance(payload,dict):return []
    command=payload.get('command')
    data=command.get('data') if isinstance(command,dict) else None
    groups=data.get('groups') if isinstance(data,dict) else None
    if not isinstance(groups,list):return []
    instant=(sampled_at or datetime.now(UTC)).astimezone(UTC).replace(microsecond=0)
    ts_iso=instant.isoformat()
    ts_ms=int(instant.timestamp()*1000)
    rows=[]
    for group in groups:
        if not isinstance(group,dict):continue
        group_name=group.get('name')
        plan=group_name.strip()[:64] if isinstance(group_name,str) and group_name.strip() else None
        buckets=group.get('buckets')
        if not isinstance(buckets,list):continue
        for bucket in buckets:
            if not isinstance(bucket,dict):continue
            limit_id=bucket.get('id')
            if not isinstance(limit_id,str) or not limit_id.strip():continue
            limit_id=limit_id.strip()
            parsed_window=_window_minutes(bucket.get('window'))
            if not parsed_window:continue
            minutes,slot=parsed_window
            fraction=bucket.get('remaining_fraction')
            if isinstance(fraction,bool) or not isinstance(fraction,(int,float)) or not math.isfinite(fraction) or not 0<=fraction<=1:
                continue
            remaining=max(0,min(100,round(fraction*100)))
            used=100-remaining
            reset_raw=bucket.get('reset_time')
            reset_at=None
            if isinstance(reset_raw,str) and reset_raw.strip():
                try:
                    reset_dt=datetime.fromisoformat(reset_raw.strip().replace('Z','+00:00'))
                    if reset_dt.tzinfo is not None:reset_at=reset_dt.astimezone(UTC).isoformat()
                except ValueError:pass
            row={'timestamp':ts_iso,'timestamp_ms':ts_ms,'limit_id':limit_id,'slot':slot,
                 'window_minutes':minutes,'window_key':f'antigravity:{limit_id}:{minutes}',
                 'used_percent':used,'remaining_percent':remaining,'resets_at':reset_at}
            row['snapshot_id']=hashlib.sha256(json.dumps(row,sort_keys=True).encode()).hexdigest()[:24]
            row['plan_type']=plan
            rows.append(row)
    return rows


def fetch_agy_usage(executable=None, timeout=12):
    """Query the local ``agy usage --json`` command for live account quota snapshots."""
    binary=executable or agy_executable()
    if not binary:raise FileNotFoundError('未找到 agy 命令行工具')
    proc=subprocess.run([str(binary),'usage','--json'],capture_output=True,text=True,timeout=timeout)
    if proc.returncode!=0:
        detail=(proc.stderr or proc.stdout or '').strip().splitlines()
        reason=detail[-1][:120] if detail else f'退出码 {proc.returncode}'
        raise RuntimeError(f'agy usage 执行失败（{reason}）')
    try:payload=json.loads(proc.stdout)
    except ValueError as exc:raise RuntimeError('agy usage 返回了无法解析的 JSON') from exc
    rows=parse_agy_usage(payload,datetime.now(UTC))
    if not rows:raise RuntimeError('agy usage 未返回有效的额度桶')
    return rows


DEFAULT_QUOTA_FETCHER=fetch_agy_usage


def _workspace_name(raw):
    """Extract the workspace folder name from a JSON array of file:// URIs."""
    if not isinstance(raw,str) or not raw.strip():return None
    try:uris=json.loads(raw)
    except ValueError:return None
    if not isinstance(uris,list):return None
    for uri in uris:
        if not isinstance(uri,str) or not uri.strip():continue
        parsed=urlparse(uri.strip())
        path=unquote(parsed.path if parsed.scheme=='file' else uri.strip()).rstrip('/')
        name=Path(path).name
        if name:return name
    return None


class Titles:
    """The names of Anti Gravity's conversations, by the name of their ledger.

    Anti Gravity names a conversation's ledger after the SHA-256 of the
    conversation's id, and keeps the names in a store of its own. Only four
    columns are read there: the id, the name given to the conversation, the
    id of the conversation it was started from, and its workspace URIs. Previews
    and summaries that the store also holds are not read.

    The store is read again when it changes. One that cannot be read, because
    it is absent or busy, leaves the names last read in place.
    """
    def __init__(self,path=None):
        self.path=Path(path or DEFAULT_TITLES).expanduser().resolve()
        self.signature=None;self.names={};self.workspaces={};self.readable=False

    def read(self):
        """``{ledger name: (name, name of the parent's ledger or None)}``."""
        try:
            if not self.path.is_file():
                self.signature=None
                return self.names
            signature=tuple((p.stat().st_size,p.stat().st_mtime_ns) if p.exists() else None
                            for p in (self.path,self.path.with_name(self.path.name+'-wal')))
        except OSError:return self.names
        if signature==self.signature:return self.names
        rows=None
        # A store in write-ahead mode needs its shared-memory file to be read-only. Without it the store is
        # read as a file that does not change, which leaves out what is still waiting to be written in.
        for mode in ('ro','ro&immutable=1'):
            try:
                with closing(sqlite3.connect(f'{self.path.as_uri()}?mode={mode}',uri=True,timeout=2)) as store:
                    try:
                        rows=store.execute('SELECT conversation_id,title,parent_conversation_id,workspace_uris FROM conversation_summaries').fetchall()
                    except sqlite3.OperationalError as exc:
                        if 'no such column' not in str(exc).lower():raise
                        rows=[(c,t,p,None) for c,t,p in store.execute('SELECT conversation_id,title,parent_conversation_id FROM conversation_summaries').fetchall()]
                break
            except sqlite3.Error:continue
        if rows is None:return self.names
        by_id={conversation:(title.strip()[:100] if isinstance(title,str) else '',parent if isinstance(parent,str) else '',_workspace_name(workspace))
               for conversation,title,parent,workspace in rows if isinstance(conversation,str)}
        digest=lambda text:hashlib.sha256(text.encode()).hexdigest()
        self.names={digest(conversation):(title,digest(parent) if parent else None) for conversation,(title,parent,_) in by_id.items()}
        self.workspaces={digest(conversation):workspace for conversation,(_,_,workspace) in by_id.items() if workspace}
        self.signature=signature;self.readable=True
        return self.names


def split_label(label):
    """``"Gemini 4 Hydrogen (High)"`` becomes ``("Gemini 4 Hydrogen", "high")``.

    Only a known effort name is split. ``"Orchestrator (Argon)"`` stays whole with
    an unknown effort instead of being given one it does not state.
    """
    if not isinstance(label,str):return 'unknown','unknown'
    match=LABEL.match(label.strip())
    if match and match[2].lower() in EFFORTS:return match[1].strip(),match[2].lower()
    return label.strip() or 'unknown','unknown'


def model_label(identifier):
    """``"gemini-4-hydrogen-high"`` becomes ``"Gemini 4 Hydrogen (High)"`` and
    ``"claude-opus-5-5-medium"`` becomes ``"Claude Opus 5.5 (Medium)"``.

    A CLI transcript names a model by its id, the IDE's ledger by this label.
    The id is written the ledger's way, so that what one model used in the IDE
    and in the CLI is ranked under one name. Only a known effort name at the
    end is an effort. A ``tiered`` before it is left out, as the ledger leaves
    it out, and numbers that follow numbers are one version (``5-5`` is ``5.5``).
    """
    if not isinstance(identifier,str):return None
    parts=identifier.strip().split('-')
    effort=parts.pop().lower() if len(parts)>1 and parts[-1].lower() in EFFORTS else None
    if parts and parts[-1].lower()=='tiered':parts.pop()
    if not parts:return identifier.strip()
    words=[];version=''
    for part in reversed(parts):
        if part.isdigit():version=part+('.'+version if version else '')
        else:
            if version:words.append(version);version=''
            words.append(part)
    if version:words.append(version)
    name=' '.join(part[:1].upper()+part[1:] for part in reversed(words))
    return f'{name} ({EFFORT_TITLES.get(effort,effort.capitalize())})' if effort else name


class Provider(LocalProvider):
    key='antigravity'
    session_kind='任务'
    capabilities=('quota_snapshots',)

    def __init__(self, root=None, titles=None, cli=None, database=None, quota_fetcher=_UNSET):
        super().__init__()
        self.root=(root or Path.home()/'.gemini/antigravity/sidecar_data/antigravity-pulse/panel/data/usage-v1').expanduser()
        self.files=ParsedFiles()
        self.titles=Titles(titles)
        # The CLI keeps no ledger of its own. What it used is written in the transcript of each of its conversations.
        self.cli=Path(cli or DEFAULT_CLI).expanduser()
        self.cli_files=ParsedFiles()
        self.cli_titles=Titles(self.cli/'conversation_summaries.db')
        self.database=Path(database).expanduser() if database else None
        self.quota_fetcher=DEFAULT_QUOTA_FETCHER if quota_fetcher is _UNSET else quota_fetcher
        self._quota_memory={}
        self._quota_pending={}
        self._quota_store_error=None
        self._quota_thread=None
        self._quota_quiet=False
        self.quota_refreshing=False
        self._quota_last_error=None
        self._quota_last_fetched=0
        if self.database:
            self.database.parent.mkdir(parents=True,exist_ok=True)
            with INDEX_WRITERS, closing(sqlite3.connect(self.database,timeout=10)) as db, db:
                db.execute('CREATE TABLE IF NOT EXISTS antigravity_quota_snapshots(snapshot_id TEXT PRIMARY KEY,timestamp_ms INTEGER NOT NULL,data TEXT NOT NULL)')

    def _load_quota(self):
        stored=None
        if self.database:
            try:
                with closing(sqlite3.connect(self.database,timeout=10)) as db:
                    stored=[json.loads(raw) for (raw,) in db.execute('SELECT data FROM antigravity_quota_snapshots ORDER BY timestamp_ms, snapshot_id')]
            except (sqlite3.Error,ValueError):pass
        with self.lock:
            if stored is None:
                rows=dict(self._quota_pending if self.database else self._quota_memory)
                stored=self.quota_rows
            else:
                rows=dict(self._quota_pending)
            # Persisted observations take precedence for matching IDs.
            rows.update((row['snapshot_id'],row) for row in stored)
            return list(rows.values())

    def _save_quota(self, rows):
        with self.lock:
            additions={row['snapshot_id']:row for row in rows}
            if not self.database:
                self._quota_memory.update(additions)
                return
            self._quota_pending.update(additions)
            pending=dict(self._quota_pending)
        if not pending:return
        try:
            # The quota table shares the Codex index: wait for its log read rather than collide with it.
            with INDEX_WRITERS, closing(sqlite3.connect(self.database,timeout=10)) as db, db:
                db.executemany('INSERT OR IGNORE INTO antigravity_quota_snapshots(snapshot_id,timestamp_ms,data) VALUES(?,?,?)',
                               [(key,row['timestamp_ms'],json.dumps(row,ensure_ascii=False)) for key,row in pending.items()])
        except sqlite3.Error as exc:
            with self.lock:
                if self._quota_pending:self._quota_store_error=str(exc)[:160]
            return
        with self.lock:
            for key,row in pending.items():
                if self._quota_pending.get(key) is row:del self._quota_pending[key]
            if not self._quota_pending:self._quota_store_error=None

    def _quota_stats(self, stats):
        stats.pop('quota_live_fetched',None)
        stats.pop('quota_fetch_error',None)
        stats.pop('quota_store_error',None)
        stats['quota_pending_count']=len(self._quota_pending)
        if self._quota_last_fetched:stats['quota_live_fetched']=self._quota_last_fetched
        if self._quota_last_error:stats['quota_fetch_error']=self._quota_last_error
        if self._quota_store_error:stats['quota_store_error']=self._quota_store_error

    def _apply_quota(self, rows, fetched_count, error):
        quota_rows,quota_conflicts=deduplicate_quota(rows) if rows else ([],0)
        with self.lock:
            generation=generation_of(self.key,self.rows,quota_rows)
            self._quota_last_error=error
            self._quota_last_fetched=fetched_count
            scan=dict(self.status.get('scan') or {})
            self._quota_stats(scan)
            self.quota_rows=quota_rows
            self.generation=generation
            self.status={**self.status,'generation':generation,'updated_at':datetime.now(UTC).isoformat(),
                         'quota_record_count':len(quota_rows),
                         'quota_first':quota_rows[0]['timestamp'] if quota_rows else None,
                         'quota_latest':quota_rows[-1]['timestamp'] if quota_rows else None,
                         'quota_conflicts':quota_conflicts,'quota_refreshing':self.quota_refreshing,'scan':scan}

    def _fetch_quota(self):
        try:return self.quota_fetcher() or [],None
        except Exception as exc:return [],str(exc)[:160]

    def start_quota_refresh(self, quiet_error=False):
        """Kick off a coalesced background fetch so disk sync returns immediately."""
        if not callable(self.quota_fetcher):return False
        with self.lock:
            if self._quota_thread is not None:
                if not quiet_error:
                    self._quota_quiet=False
                return True
            self._quota_quiet=bool(quiet_error)
            def worker():
                try:
                    fetched,error=self._fetch_quota()
                    self._save_quota(fetched)
                    with self.lock:
                        quiet=self._quota_quiet
                        if error and quiet:
                            error=self._quota_last_error
                            fetched_count=self._quota_last_fetched
                        else:
                            fetched_count=len(fetched)
                    self._apply_quota(self._load_quota(),fetched_count,error)
                except Exception as exc:
                    with self.lock:
                        if not self._quota_quiet:
                            self._quota_last_error=str(exc)[:160]
                            self._quota_last_fetched=0
                            scan=dict(self.status.get('scan') or {})
                            self._quota_stats(scan)
                            self.status={**self.status,'scan':scan}
                finally:
                    with self.lock:
                        if self._quota_thread is threading.current_thread():
                            self._quota_thread=None
                            self._quota_quiet=False
                            self.quota_refreshing=False
                            self.status={**self.status,'quota_refreshing':False}
            self._quota_thread=threading.Thread(target=worker,name='antigravity-quota-sync',daemon=True)
            self.quota_refreshing=True
            self.status={**self.status,'quota_refreshing':True}
            try:self._quota_thread.start()
            except RuntimeError:
                self._quota_thread=None
                self.quota_refreshing=False
                self.status={**self.status,'quota_refreshing':False}
                raise
            return True

    def scan_quota(self, stats, wait_quota=True, quiet_error=False):
        if not callable(self.quota_fetcher):return self._load_quota()
        if wait_quota and self._quota_thread is None:
            fetched,error=self._fetch_quota()
            if not (error and quiet_error):
                self._quota_last_error=error
                self._quota_last_fetched=len(fetched)
            self._save_quota(fetched)
        elif not wait_quota:
            self.start_quota_refresh(quiet_error=quiet_error)
        self._quota_stats(stats)
        return self._load_quota()

    def _workspace(self,ledger,names,workspaces):
        """Workspace folder name for one ledger, falling back to its parent conversation."""
        workspaces=workspaces or {}
        if workspaces.get(ledger):return workspaces[ledger]
        _,parent=names.get(ledger,('',None))
        return workspaces.get(parent) if parent else None

    def _name(self,ledger,names):
        """The name of one task: the name given to its conversation, or its parent's
        when it is a sub-agent's. ``None`` when the store has neither."""
        title,parent=names.get(ledger,('',None))
        if title:return title,self.session_kind
        parent_name=names.get(parent,('',None))[0] if parent else ''
        if parent_name:return parent_name+' · 子代理','子代理'
        return None

    def _task_meta(self,ledger,fallback_id,names,workspaces,stats):
        named=self._name(ledger,names)
        if named:title,kind=named
        else:title,kind=f'任务 {fallback_id[-8:]}',self.session_kind;stats['untitled_tasks']+=1
        meta={'title':title,'kind':kind}
        project=self._workspace(ledger,names,workspaces)
        if project:meta['project']=project
        return meta

    def scan(self):
        rows=[];stats=Counter()
        paths=sorted(self.root.glob('*/*.json')) if self.root.is_dir() else []
        names=self.titles.read()
        for path in paths:
            result,fresh=self.files.parse(path,self._read)
            if not fresh:stats['unreadable_files']+=1
            if not result:continue
            # One record file is one task. Its name comes from Anti Gravity's own
            # list of conversations; a task missing there is told apart by its
            # identifier and time span.
            extra=self._task_meta(path.stem,path.stem,names,self.titles.workspaces,stats)
            rows.extend({**row,**extra} for row in result['rows'])
            stats['partial_records']+=result['partial']
        self.files.prune(paths)
        if paths and not self.titles.readable:stats['titles_unavailable']=1
        # One CLI conversation is one task, named from the CLI's own list of conversations.
        conversations=self._cli_conversations()
        cli_names=self.cli_titles.read()
        for folder,files in conversations:
            thread='cli-'+folder.name;merged={};partial=set()
            for path in files:
                result,fresh=self.cli_files.parse(path,lambda path:self._read_cli(path,thread))
                if not fresh:stats['unreadable_files']+=1
                for row in (result or {}).get('rows',[]):merged[row['response_id']]=row
                partial.update((result or {}).get('partial',()))
            if not merged:continue
            ledger=hashlib.sha256(folder.name.encode()).hexdigest()
            extra=self._task_meta(ledger,folder.name,cli_names,self.cli_titles.workspaces,stats)
            rows.extend({**row,**extra} for row in merged.values())
            stats['partial_records']+=len(partial);stats['cli_tasks']+=1;stats['cli_records']+=len(merged)
        self.cli_files.prune(path for _,files in conversations for path in files)
        if conversations and not self.cli_titles.readable:stats['titles_unavailable']=1
        return rows,len(paths)+len(conversations),stats

    def _cli_conversations(self):
        """``[(folder of a conversation, the files that hold its transcript)]``, for the conversations that have one.

        Next to a conversation's transcript the CLI keeps numbered copies of it
        under ``chunks/transcript/``. They hold the same responses, which are
        kept once. ``transcript_full`` is not read: it has the same responses
        with their text untruncated.
        """
        brain=self.cli/'brain'
        found=[]
        for folder in sorted(p for p in brain.iterdir() if p.is_dir()) if brain.is_dir() else []:
            logs=folder/'.system_generated/logs';main=logs/'transcript.jsonl'
            files=([main] if main.is_file() else [])+sorted((logs/'chunks/transcript').glob('*.jsonl'))
            if files:found.append((folder,files))
        return found

    def _read_cli(self,path,thread):
        """The model responses in one transcript, and the ones with a number missing.

        Of a line only its time, its three numbers and the id of its model are
        kept; what was said in the conversation is not read into the index.
        The IDE's ledger leaves out the system's own calls (checkpoints), so
        those of the CLI are left out too.
        """
        rows={};partial=set()
        with path.open(encoding='utf-8',errors='replace') as stream:
            for line in stream:
                if '"input_tokens"' not in line:continue
                try:item=json.loads(line)
                except ValueError:continue  # the last line, still being written
                if not isinstance(item,dict) or item.get('source')=='SYSTEM':continue
                given=item.get('input_tokens')
                if isinstance(given,bool) or not isinstance(given,int):continue
                try:
                    instant=datetime.fromisoformat(str(item.get('created_at')).replace('Z','+00:00'))
                    instant=instant.replace(tzinfo=UTC) if instant.tzinfo is None else instant.astimezone(UTC)
                except (ValueError,OverflowError):continue
                rest=(item.get('cache_read_tokens'),item.get('output_tokens'))
                plain=count(given);read,output=(count(value) for value in rest);total=plain+read+output
                if total<=0:continue
                step=item.get('step_index')
                # A step holds one response, so the step number tells responses apart. Without one, time and numbers do.
                identifier=f'{thread}:{step}' if isinstance(step,int) and not isinstance(step,bool) else f'{thread}:{instant.isoformat()}:{plain}:{read}:{output}'
                model,effort=split_label(model_label(item.get('model')))
                # The transcript has no cache write of its own, as the ledger has none: tokens read from cache are the cached part.
                rows[identifier]={'response_id':identifier,'timestamp':instant.isoformat(),'timestamp_ms':int(instant.timestamp()*1000),
                                  'thread_id':thread,'turn_id':None,'model':model,'effort':effort,
                                  'input_tokens':plain+read,'cached_input_tokens':read,'output_tokens':output,
                                  'reasoning_output_tokens':0,'total_tokens':total,'compaction':False,'cache_known':True}
                if any(isinstance(value,bool) or not isinstance(value,int) for value in rest):partial.add(identifier)
        return {'rows':list(rows.values()),'partial':sorted(partial)}

    def _read(self,path):
        data=json.loads(path.read_text(encoding='utf-8'))
        records=data.get('records') if isinstance(data,dict) else None
        if not isinstance(records,list):return None  # e.g. backfill-v1.json is sync state, not a ledger
        account=data.get('account')
        # Record ids are unique within an account; scope them so accounts never merge.
        thread=f'{account[:8]}-{path.stem}' if isinstance(account,str) and account else path.stem
        rows={};partial=0
        for item in records:
            if not isinstance(item,dict):continue
            at=item.get('at')
            if isinstance(at,bool) or not isinstance(at,(int,float)):continue
            plain=count(item.get('uncached'));read=count(item.get('cacheRead'))
            created=count(item.get('cacheWrite'));output=count(item.get('output'))
            total=plain+read+created+output
            if total<=0:continue
            model,effort=split_label(item.get('model'))
            try:
                if not math.isfinite(at):continue
                instant=datetime.fromtimestamp(at/1000,UTC)
            except (ValueError,OverflowError,OSError):continue
            identifier=str(item['id']) if item.get('id') is not None else f'{thread}:{at}'
            # A cache write is not a cache hit: only tokens read from cache count as cached.
            rows[identifier]={'response_id':identifier,'timestamp':instant.isoformat(),'timestamp_ms':int(instant.timestamp()*1000),
                              'thread_id':thread,'turn_id':None,'model':model,'effort':effort,
                              'input_tokens':plain+read+created,'cached_input_tokens':read,'output_tokens':output,
                              'reasoning_output_tokens':0,'total_tokens':total,'compaction':False,'cache_known':True}
            partial+=bool(item.get('partial'))
        return {'rows':list(rows.values()),'partial':partial}
