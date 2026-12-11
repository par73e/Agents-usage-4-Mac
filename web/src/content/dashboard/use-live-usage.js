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

// Poll only lightweight status. Download reviewed rows atomically when their
// generation changes; the chart and source inspector then see the same data.
export function useLiveUsage(initialSnapshot, enabled) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [state, setState] = useState({ connected: false, busy: Boolean(enabled), quotaRefreshing: false, error: "", failures: {}, checkedAt: null });
  // The newest snapshot this hook holds. It answers a caller that needs to know,
  // once a sync is over, whether the rows it asked with are still the current ones.
  const latest = useRef(initialSnapshot);
  const currentGeneration = useRef(null), pending = useRef(null), mounted = useRef(false);
  const pollTimer = useRef(0), pollAttempts = useRef(0);
  const clearPoll = useCallback(() => {
    if (pollTimer.current) { clearTimeout(pollTimer.current); pollTimer.current = 0; }
    pollAttempts.current = 0;
  }, []);
  // Resolves with the newest snapshot once this sync, and any earlier one, is over.
  const synchronize = useCallback(async (force = false) => {
    if (!enabled) return;
    if (force) clearPoll();
    if (pending.current) {
      await pending.current;
      if (!force) return latest.current;
    }
    const request = (async () => {
      if (mounted.current && (force || !currentGeneration.current)) setState(s => ({ ...s, busy: true }));
      try {
        const status = await jsonRequest(force ? "/api/v1/index/refresh" : "/api/v1/status",
          force ? { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" } : {}, force);
        // Rows are read whenever they changed, after a scan that failed too. A
        // source that could not be read holds the rows it last returned and the
        // others hold their newest ones; keeping the old rows here would leave
        // a refreshed source asking with an outdated identity and no charts.
        if (status.generation !== currentGeneration.current) {
          const next = await jsonRequest("/api/v1/snapshot");
          if (next.id !== initialSnapshot.id || !generation(next) || !Array.isArray(next.queries?.usage?.rows))
            throw new Error("本机数据版本不完整，稍后自动重试");
          if (mounted.current) {
            currentGeneration.current = generation(next);
            latest.current = next;
            setSnapshot(next);
          }
        }
        if (status.refresh_error)
          throw Object.assign(new Error(status.refresh_error), { failures: status.refresh_failures || {} });
        const quotaBusy = Boolean(status.quota_refreshing);
        if (mounted.current) {
          setState({ connected: true, busy: quotaBusy, quotaRefreshing: quotaBusy, error: "", failures: {}, checkedAt: status.checked_at, interval: status.poll_interval });
          if (quotaBusy && pollAttempts.current < 30) {
            pollAttempts.current += 1;
            pollTimer.current = setTimeout(() => { pollTimer.current = 0; void synchronize(false); }, 650);
          } else {
            clearPoll();
          }
        }
      } catch (error) {
        clearPoll();
        if (mounted.current) setState(s => ({ ...s, connected: false, busy: false, quotaRefreshing: false, failures: error.failures || {},
          error: error.name === "AbortError" ? "本机服务响应超时" : error.message }));
      }
      return latest.current;
    })();
    pending.current = request;
    try { return await request; } finally { if (pending.current === request) pending.current = null; }
  }, [enabled, initialSnapshot.id, clearPoll]);

  useEffect(() => {
    if (!enabled) return;
    mounted.current = true;
    void synchronize();
    return () => { mounted.current = false; clearPoll(); };
  }, [enabled, synchronize, clearPoll]);

  const refresh = useCallback(() => synchronize(true), [synchronize]);
  const reconcile = useCallback(() => synchronize(false), [synchronize]);
  const refreshQuota = useCallback(async (provider = "antigravity") => {
    if (!enabled) return;
    clearPoll();
    if (mounted.current) setState(s => ({ ...s, busy: true, quotaRefreshing: true }));
    try {
      const status = await jsonRequest("/api/v1/quota/refresh", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider }),
      });
      if (!mounted.current) return;
      const quotaBusy = Boolean(status.quota_refreshing);
      setState(s => ({ ...s, connected: true, busy: quotaBusy, quotaRefreshing: quotaBusy, error: "" }));
      if (quotaBusy) {
        pollAttempts.current = 1;
        pollTimer.current = setTimeout(() => { pollTimer.current = 0; void synchronize(false); }, 650);
      } else {
        void synchronize(false);
      }
    } catch {
      if (mounted.current) setState(s => ({ ...s, busy: false, quotaRefreshing: false }));
    }
  }, [enabled, clearPoll, synchronize]);
  const control = useMemo(() => enabled ? { ...state, refresh, reconcile, refreshQuota } : undefined, [enabled, state, refresh, reconcile, refreshQuota]);
  return { snapshot, control };
}
