"""Read-only parsers for Anti Gravity's local usage: the IDE's Antigravity Pulse ledger and the CLI's transcripts."""
from __future__ import annotations
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
import hashlib
import json
import re
import sqlite3
from .local import LocalProvider, ParsedFiles, count

EFFORTS={'none','minimal','low','medium','high','xhigh','max','ultra'}
# The ledger writes "XHigh", not "Xhigh".
EFFORT_TITLES={'xhigh':'XHigh'}
LABEL=re.compile(r'^(.*) \(([^()]*)\)$')
UTC=timezone.utc
DEFAULT_TITLES=Path('~/.gemini/antigravity/conversation_summaries.db')
DEFAULT_CLI=Path('~/.gemini/antigravity-cli')


class Titles:
    """The names of Anti Gravity's conversations, by the name of their ledger.

    Anti Gravity names a conversation's ledger after the SHA-256 of the
    conversation's id, and keeps the names in a store of its own. Only three
    columns are read there: the id, the name given to the conversation, and the
    id of the conversation it was started from. Previews and summaries that the
    store also holds are not read.

    The store is read again when it changes. One that cannot be read, because
    it is absent or busy, leaves the names last read in place.
    """
    def __init__(self,path=None):
        self.path=Path(path or DEFAULT_TITLES).expanduser()
        self.signature=None;self.names={};self.readable=False

    def read(self):
        """``{ledger name: (name, name of the parent's ledger or None)}``."""
        try:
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
                    rows=store.execute('SELECT conversation_id,title,parent_conversation_id FROM conversation_summaries').fetchall()
                break
            except sqlite3.Error:continue
        if rows is None:return self.names
        by_id={conversation:(title.strip()[:100] if isinstance(title,str) else '',parent if isinstance(parent,str) else '')
               for conversation,title,parent in rows if isinstance(conversation,str)}
        digest=lambda text:hashlib.sha256(text.encode()).hexdigest()
        self.names={digest(conversation):(title,digest(parent) if parent else None) for conversation,(title,parent) in by_id.items()}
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
    effort=parts.pop() if len(parts)>1 and parts[-1].lower() in EFFORTS else None
    if parts and parts[-1]=='tiered':parts.pop()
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

    def __init__(self, root=None, titles=None, cli=None):
        super().__init__()
        self.root=(root or Path.home()/'.gemini/antigravity/sidecar_data/antigravity-pulse/panel/data/usage-v1').expanduser()
        self.files=ParsedFiles()
        self.titles=Titles(titles)
        # The CLI keeps no ledger of its own. What it used is written in the transcript of each of its conversations.
        self.cli=Path(cli or DEFAULT_CLI).expanduser()
        self.cli_files=ParsedFiles()
        self.cli_titles=Titles(self.cli/'conversation_summaries.db')

    def _name(self,ledger,names):
        """The name of one task: the name given to its conversation, or its parent's
        when it is a sub-agent's. ``None`` when the store has neither."""
        title,parent=names.get(ledger,('',None))
        if title:return title,self.session_kind
        parent_name=names.get(parent,('',None))[0] if parent else ''
        if parent_name:return parent_name+' · 子代理','子代理'
        return None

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
            named=self._name(path.stem,names)
            if named:title,kind=named
            else:title,kind=f'任务 {path.stem[-8:]}',self.session_kind;stats['untitled_tasks']+=1
            for row in result['rows']:
                row['title']=title;row['kind']=kind
            rows.extend(result['rows'])
            stats['partial_records']+=result['partial']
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
            named=self._name(hashlib.sha256(folder.name.encode()).hexdigest(),cli_names)
            if named:title,kind=named
            else:title,kind=f'任务 {folder.name[-8:]}',self.session_kind;stats['untitled_tasks']+=1
            for row in merged.values():row['title']=title;row['kind']=kind
            rows.extend(merged.values())
            stats['partial_records']+=len(partial);stats['cli_tasks']+=1;stats['cli_records']+=len(merged)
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
                try:instant=datetime.fromisoformat(str(item.get('created_at')).replace('Z','+00:00'))
                except ValueError:continue
                rest=(item.get('cache_read_tokens'),item.get('output_tokens'))
                plain=count(given);read,output=(count(value) for value in rest);total=plain+read+output
                if total<=0:continue
                if instant.tzinfo is None:instant=instant.replace(tzinfo=UTC)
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
        data=json.loads(path.read_text())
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
            instant=datetime.fromtimestamp(at/1000,UTC)
            identifier=str(item['id']) if item.get('id') is not None else f'{thread}:{at}'
            # A cache write is not a cache hit: only tokens read from cache count as cached.
            rows[identifier]={'response_id':identifier,'timestamp':instant.isoformat(),'timestamp_ms':int(instant.timestamp()*1000),
                              'thread_id':thread,'turn_id':None,'model':model,'effort':effort,
                              'input_tokens':plain+read+created,'cached_input_tokens':read,'output_tokens':output,
                              'reasoning_output_tokens':0,'total_tokens':total,'compaction':False,'cache_known':True}
            partial+=bool(item.get('partial'))
        return {'rows':list(rows.values()),'partial':partial}
