import { useCallback, useEffect, useMemo, useRef, useState } from "react";

function generation(snapshot) {
  return snapshot.queries?.index_state?.rows?.[0]?.generation;
}

// ``settle`` hands back the body of a failed request that still carries the
// index status, which is what a scan answers with when a source cannot be read.
async function jsonRequest(path, options = {}, settle = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    // The browser reports a refused or dropped connection as a TypeError.
    let response;
    try { response = await fetch(path, { cache: "no-store", ...options, signal: controller.signal }); }
    catch (error) { throw error.name === "TypeError" ? new Error("无法连接本机服务") : error; }
    const value = await response.json();
    if (!response.ok && !(settle && typeof value?.generation === "string"))
      throw new Error(value.refresh_error || value.error || "本机服务暂时不可用");
    return value;
  } finally { clearTimeout(timer); }
}

const RETURN_REFRESH_MS = 60_000;
const INDEX_REFRESH_POLL_MS = 650;
const INDEX_REFRESH_MAX_POLLS = 30;

function sleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

// Poll only lightweight status. Reviewed rows and their generation travel together.
export function useLiveUsage(initialSnapshot, enabled) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [state, setState] = useState({ connected: false, busy: Boolean(enabled), quotaRefreshing: false, error: "", failures: {}, checkedAt: null, snapshotGeneration: null });
  const latest = useRef(initialSnapshot);
  const currentGeneration = useRef(null), pending = useRef(null), mounted = useRef(false);
  const revision = useRef(0), pollTimer = useRef(0), pollAttempts = useRef(0), lastCheckedAt = useRef(0);
  const stopTimer = useCallback(() => { clearTimeout(pollTimer.current); pollTimer.current = 0; }, []);

  const synchronize = useCallback(async (operation = "status", provider = "antigravity") => {
    if (!enabled || !mounted.current) return;
    const isScan = operation === "scan" || operation === "auto-scan";
    const explicit = operation === "scan" || operation === "quota";
    if (!explicit && pending.current) return pending.current;
    if (explicit || operation === "auto-scan") {
      revision.current++;
      pollAttempts.current = 0;
    }
    stopTimer();
    const current = revision.current;
    const active = () => mounted.current && revision.current === current;
    if (explicit || operation === "auto-scan" || !currentGeneration.current) {
      setState(s => ({ ...s, busy: true, quotaRefreshing: operation === "quota", quotaPollingTimedOut: false }));
    }
    const request = (async () => {
      try {
        const path = isScan ? "/api/v1/index/refresh" : operation === "quota" ? "/api/v1/quota/refresh" : "/api/v1/status";
        const body = operation === "quota" ? { provider } : operation === "auto-scan" ? { quiet: true } : {};
        const options = isScan || operation === "quota" ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {};
        let status = await jsonRequest(path, options, isScan);
        if (!active()) return latest.current;
        const checkedMs = status.checked_at ? Date.parse(status.checked_at) : NaN;
        if (Number.isFinite(checkedMs)) lastCheckedAt.current = checkedMs;
        else if (isScan) lastCheckedAt.current = Date.now();

        // A quiet scan replaces the three provider indexes in parallel.  During
        // that short publication window the status endpoint can report a mixed
        // generation.  Do not let the dashboard query that moving state.  The
        // old version remains visible while we wait for one completed status.
        let polls = 0;
        while (!isScan && status.refreshing && active() && polls < INDEX_REFRESH_MAX_POLLS) {
          await sleep(INDEX_REFRESH_POLL_MS);
          if (!active()) return latest.current;
          status = await jsonRequest("/api/v1/status");
          const nextCheckedMs = status.checked_at ? Date.parse(status.checked_at) : NaN;
          if (Number.isFinite(nextCheckedMs)) lastCheckedAt.current = nextCheckedMs;
          polls++;
        }
        if (!active()) return latest.current;
        if (!isScan && status.refreshing) {
          throw new Error("本机索引刷新超时，请稍后重试");
        }

        if (status.generation !== currentGeneration.current) {
          let next;
          let stable = false;
          for (let attempt = 0; attempt < 3 && !stable; attempt++) {
            next = await jsonRequest("/api/v1/snapshot");
            if (!active()) return latest.current;
            if (next.id !== initialSnapshot.id || !generation(next) || !Array.isArray(next.queries?.usage?.rows))
              throw new Error("本机数据版本不完整");
            // The scan may start just after the status request above. Verify
            // that the snapshot and a fresh status describe the same index
            // before publishing it to query components.
            const verified = await jsonRequest("/api/v1/status");
            if (!active()) return latest.current;
            status = verified;
            const verifiedMs = status.checked_at ? Date.parse(status.checked_at) : NaN;
            if (Number.isFinite(verifiedMs)) lastCheckedAt.current = verifiedMs;
            if (!status.refreshing && generation(next) === status.generation) stable = true;
          }
          if (!stable) throw new Error("本机索引仍在更新，请稍后重试");
          currentGeneration.current = generation(next);
          latest.current = next;
          setSnapshot(next);
        }
        const quotaBusy = Boolean(status.quota_refreshing);
        if (!quotaBusy) pollAttempts.current = 0;
        const keepPolling = quotaBusy && pollAttempts.current < 30;
        setState({ connected: true, busy: keepPolling, quotaRefreshing: keepPolling, quotaPollingTimedOut: quotaBusy && !keepPolling,
          error: status.refresh_error || "", failures: status.refresh_failures || {}, checkedAt: status.checked_at,
          providers: status.providers, snapshotGeneration: currentGeneration.current });
        if (keepPolling) {
          pollAttempts.current++;
          pollTimer.current = setTimeout(() => {
            pollTimer.current = 0;
            if (active()) void synchronize();
          }, 650);
        }
      } catch (error) {
        if (active()) {
          stopTimer();
          setState(s => ({ ...s, connected: false, busy: false, quotaRefreshing: false, quotaPollingTimedOut: false, failures: {},
            error: error.name === "AbortError" ? "本机服务响应超时" : error.message }));
        }
      }
      return latest.current;
    })();
    pending.current = request;
    try { return await request; } finally { if (pending.current === request) pending.current = null; }
  }, [enabled, initialSnapshot.id, stopTimer]);

  useEffect(() => {
    if (!enabled) return;
    mounted.current = true;
    const refreshIfStale = () => {
      if (!mounted.current || document.hidden || pending.current) return;
      if (Date.now() - lastCheckedAt.current >= RETURN_REFRESH_MS) void synchronize("auto-scan");
    };
    void synchronize().then(() => { if (lastCheckedAt.current > 0) refreshIfStale(); });
    document.addEventListener("visibilitychange", refreshIfStale);
    window.addEventListener("focus", refreshIfStale);
    return () => {
      mounted.current = false;
      revision.current++;
      pending.current = null;
      pollAttempts.current = 0;
      stopTimer();
      document.removeEventListener("visibilitychange", refreshIfStale);
      window.removeEventListener("focus", refreshIfStale);
    };
  }, [enabled, synchronize, stopTimer]);

  const refresh = useCallback(() => synchronize("scan"), [synchronize]);
  const reconcile = useCallback(() => synchronize(), [synchronize]);
  const refreshQuota = useCallback(provider => synchronize("quota", provider), [synchronize]);
  const control = useMemo(() => enabled ? { ...state, refresh, reconcile, refreshQuota } : undefined, [enabled, state, refresh, reconcile, refreshQuota]);
  return { snapshot, control };
}

// Read a local endpoint every half-minute while the page is on screen. What was
// read belongs to the path it came from, and stands in while another path is
// being read, so that what it feeds is not taken off the page for a moment: a
// hidden page stops until it is on screen again, a read in flight reads again
// once it lands, and a failed read keeps the last read of that path.
function usePolledJson(path) {
  const [state, setState] = useState({ path: "", data: null, error: "" });
  useEffect(() => {
    if (!path) return;
    let timer = 0, active = true, reading = false;
    const read = async () => {
      clearTimeout(timer);
      // A hidden page stops until it is on screen again; a read in flight reads again once it lands.
      if (document.hidden || reading) return;
      reading = true;
      try {
        const data = await jsonRequest(path);
        if (active) setState({ path, data, error: "" });
      } catch (error) {
        if (active) setState(current => ({ path, data: current.path === path ? current.data : null, error: error.name === "AbortError" ? "本机服务响应超时" : error.message }));
      } finally {
        reading = false;
        if (active) timer = setTimeout(read, 30_000);
      }
    };
    void read();
    document.addEventListener("visibilitychange", read);
    return () => { active = false; clearTimeout(timer); document.removeEventListener("visibilitychange", read); };
  }, [path]);
  // The last read of another path stands in without its error until this path is read: a failed read clears it.
  return state.path === path ? state : { path, data: path && state.path ? state.data : null, error: "" };
}

// What Magpie has read of each Codex account: the balances of each account,
// which the logs do not name.
export function useAccountQuotas(enabled) {
  const { data, error } = usePolledJson(enabled ? "/api/v1/quota/accounts" : "");
  return { accounts: data?.accounts || null, error };
}

// The charts under those balances, one per account, for a range of time in
// milliseconds. Read only while asked for.
export function useAccountHistory(enabled, startMs, endMs) {
  const path = enabled && startMs < endMs
    ? `/api/v1/quota/accounts/history?start_ms=${Math.floor(startMs / 60_000) * 60_000}&end_ms=${Math.ceil(endMs / 60_000) * 60_000}` : "";
  const { data, error } = usePolledJson(path);
  return { charts: data?.charts || null, error };
}
