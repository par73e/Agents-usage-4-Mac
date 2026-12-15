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

// Poll only lightweight status. Reviewed rows and their generation travel together.
export function useLiveUsage(initialSnapshot, enabled) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [state, setState] = useState({ connected: false, busy: Boolean(enabled), quotaRefreshing: false, error: "", failures: {}, checkedAt: null });
  const latest = useRef(initialSnapshot);
  const currentGeneration = useRef(null), pending = useRef(null), mounted = useRef(false);
  const revision = useRef(0), pollTimer = useRef(0), pollAttempts = useRef(0);
  const stopTimer = useCallback(() => { clearTimeout(pollTimer.current); pollTimer.current = 0; }, []);

  const synchronize = useCallback(async (operation = "status", provider = "antigravity") => {
    if (!enabled || !mounted.current) return;
    const explicit = operation !== "status";
    if (!explicit && pending.current) return pending.current;
    if (explicit) {
      revision.current++;
      pollAttempts.current = 0;
    }
    stopTimer();
    const current = revision.current;
    const active = () => mounted.current && revision.current === current;
    if (explicit || !currentGeneration.current) {
      setState(s => ({ ...s, busy: true, quotaRefreshing: operation === "quota", quotaPollingTimedOut: false }));
    }
    const request = (async () => {
      try {
        const path = operation === "scan" ? "/api/v1/index/refresh" : operation === "quota" ? "/api/v1/quota/refresh" : "/api/v1/status";
        const options = explicit ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(operation === "quota" ? { provider } : {}) } : {};
        const status = await jsonRequest(path, options, operation === "scan");
        if (!active()) return latest.current;
        if (status.generation !== currentGeneration.current) {
          const next = await jsonRequest("/api/v1/snapshot");
          if (!active()) return latest.current;
          if (next.id !== initialSnapshot.id || !generation(next) || !Array.isArray(next.queries?.usage?.rows))
            throw new Error("本机数据版本不完整");
          currentGeneration.current = generation(next);
          latest.current = next;
          setSnapshot(next);
        }
        const quotaBusy = Boolean(status.quota_refreshing);
        if (!quotaBusy) pollAttempts.current = 0;
        const keepPolling = quotaBusy && pollAttempts.current < 30;
        setState({ connected: true, busy: keepPolling, quotaRefreshing: keepPolling, quotaPollingTimedOut: quotaBusy && !keepPolling,
          error: status.refresh_error || "", failures: status.refresh_failures || {}, checkedAt: status.checked_at, providers: status.providers });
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
    void synchronize();
    return () => {
      mounted.current = false;
      revision.current++;
      pending.current = null;
      pollAttempts.current = 0;
      stopTimer();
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
