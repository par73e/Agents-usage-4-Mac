"""Unified local usage sources; each returns Codex-compatible rows."""
from __future__ import annotations
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import threading
from .engine import Engine, QueryError
from .providers import antigravity, claude

PROVIDER_LABELS={'codex':'Codex','claude':'Claude Code','antigravity':'Anti Gravity'}


def combined_status(providers):
    generations={name:status['generation'] for name,status in providers.items()}
    generation='r-'+hashlib.sha256(json.dumps(generations,sort_keys=True).encode()).hexdigest()[:16]
    return {**providers['codex'],'generation':generation,'providers':providers}


class RefreshFailed(RuntimeError):
    """Some sources could not be read; every other source was refreshed.

    ``failures`` maps each unreadable source to its reason. A source that
    failed keeps the rows it last returned.
    """
    def __init__(self,failures):
        self.failures=dict(failures)
        super().__init__('；'.join(f'{PROVIDER_LABELS.get(name,name)} 的日志读取失败（{reason}）' for name,reason in failures.items()))


class ProviderRegistry:
    """Every local source behind one index identity.

    The page re-reads its rows when ``generation`` changes, so that value must
    reflect any source: a Codex-only identity left the others stale.
    """
    def __init__(self, codex_root, database, claude_root=None, antigravity_root=None, antigravity_cli=None):
        self.lock=threading.RLock()
        self.engines={'codex':Engine(codex_root,database),'claude':claude.Provider(claude_root),'antigravity':antigravity.Provider(antigravity_root,cli=antigravity_cli,database=database)}

    def engine(self,name):
        if name not in self.engines:raise QueryError('不支持这个智能体数据源。')
        return self.engines[name]

    def refresh(self, wait_quota=True, quiet_error=False):
        # Callers serialize scans (LogSync holds its own lock). Run every source
        # in parallel so disk scans never queue behind each other.
        statuses={};failures={}
        def run(name, engine):
            if name=='antigravity':
                return engine.refresh(wait_quota=wait_quota,quiet_error=quiet_error)
            return engine.refresh()
        with ThreadPoolExecutor(max_workers=max(1,len(self.engines))) as pool:
            futures={name:pool.submit(run,name,engine) for name,engine in self.engines.items()}
            for name in self.engines:
                try:statuses[name]=futures[name].result()
                except Exception as exc:
                    # One unreadable source must not stop the others from refreshing.
                    failures[name]=str(exc)
        # The refreshed sources keep their new rows; the page names the failed ones.
        if failures:raise RefreshFailed(failures)
        return statuses

    @property
    def quota_refreshing(self):
        return any(getattr(engine,'quota_refreshing',False) for engine in self.engines.values())

    @property
    def generation(self):
        return self.status['generation']

    @property
    def status(self):
        # Providers publish whole dictionaries, so lightweight status readers
        # can capture them without waiting on a provider's disk scan.
        return combined_status({name:engine.status.copy() for name,engine in self.engines.items()})
