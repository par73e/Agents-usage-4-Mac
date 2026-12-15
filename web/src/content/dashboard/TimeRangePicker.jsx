import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ConfigProvider, DatePicker, theme } from "antd";
import zhCN from "antd/es/locale/zh_CN";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import "dayjs/locale/zh-cn";
import { RANGE_PRESETS, displayMinute, localMinute, presetRange, rangeError, rememberRange, restoreHistory, shiftRange, zoneLabel } from "./date-range.js";
import { matchQuotaCycle, previousCycleRange, quotaCycles } from "./quota-view.js";
import { SegmentedControl } from "../../data-app-public.jsx";
import "./time-range.css";
import { useEndpointDrag } from "./use-endpoint-drag.js";

dayjs.extend(utc);
const TZ = [...new Set(["Asia/Shanghai", "UTC", ...(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : ["Asia/Tokyo", "Europe/London", "America/New_York", "America/Los_Angeles"])])];
const readScheme = () => document.documentElement.dataset.colorScheme || "light";
function subscribeScheme(callback) {
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme"] });
  return () => observer.disconnect();
}
// Treat picker values as wall-clock fields. The backend resolves them in the
// explicitly selected IANA zone, rather than silently using the browser's zone.
const pickerValue = range => [dayjs.utc(range.start).locale("zh-cn"), dayjs.utc(range.end).locale("zh-cn")];
const completeDates = value => Array.isArray(value) && value.length === 2 && value.every(date => date?.isValid?.());

// ``storageKey`` keeps the recent-range history per source, like every other
// part of the view, so one source's ranges never surface under another.
// ``providerLabel`` and ``providerCount`` name the choice of applying a change
// to this source only, which is the default, or to every source at once.
export function TimeRangePicker({ value, followNow, relativeKey, onApply, storageKey = "codex-usage:recent-ranges", providerLabel = "当前平台", providerCount = 1, quotaRows = [], accountQuotas = null }) {
  const root = useRef(null), picker = useRef(null), line = useRef(null), cycleMenu = useRef(null);
  // When the page was moved to show the panel: from where, and where it then was.
  const moved = useRef(null);
  // Applying or cancelling puts the page back. A page scrolled by hand in the
  // meantime is left where it is.
  const putBack = () => {
    const state = moved.current;
    moved.current = null;
    if (state && Math.abs(window.scrollY - state.at) < 1) window.scrollTo({ top: state.home, behavior: "instant" });
  };
  const [open, setOpen] = useState(false), [cycleOpen, setCycleOpen] = useState(false), [error, setError] = useState("");
  // Applying to every source is a deliberate choice each time the panel opens.
  const [scope, setScope] = useState("current");
  const [dates, setDates] = useState(() => pickerValue(value));
  const [preview, setPreview] = useState(() => pickerValue(value));
  const [editing, setEditing] = useState(0), [panelMonth, setPanelMonth] = useState(() => pickerValue(value));
  const draft = completeDates(preview) ? preview : dates;
  const editEndpoint = index => {
    setEditing(index);
    requestAnimationFrame(() => { picker.current?.focus({ index }); setEditing(index); });
  };
  const { begin, drag } = useEndpointDrag({ root, open, range: draft.map(date => date?.format("YYYY-MM-DDTHH:mm")),
    onEdit: editEndpoint,
    onPreview: next => { const result = next.map(date => dayjs.utc(date).locale("zh-cn")); setDates(result); setPreview(result); },
    onMonth: direction => setPanelMonth(current => {
      const base = current?.[editing] || draft[editing];
      if (!base) return current;
      const next = base.add(direction, "month"); return [next, next];
    }),
  });
  const [history, setHistory] = useState(() => { try { return restoreHistory(JSON.parse(localStorage.getItem(storageKey) || "[]")); } catch { return []; } });
  const scheme = useSyncExternalStore(subscribeScheme, readScheme, () => "light");
  const dark = scheme === "dark";
  const antTheme = useMemo(() => ({
    algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: { fontFamily: "inherit", fontSize: 13, borderRadius: 8, controlHeight: 42,
      colorPrimary: dark ? "#8dbbff" : "#246fe6", colorBgContainer: dark ? "#28292d" : "#ffffff",
      colorBgElevated: dark ? "#292a2e" : "#ffffff", colorText: dark ? "#eff1f5" : "#202631",
      colorTextSecondary: dark ? "#a7afbc" : "#626e7f", colorBorder: dark ? "#43464e" : "#d7dce4" },
  }), [dark]);
  useEffect(() => { if (!open) { const next = pickerValue(value); setDates(next); setPreview(next); setPanelMonth(next); } }, [open, value.start, value.end, value.timezone]);
  // When the panel was last closed on purpose, and when the page last heard a
  // press from the person using it.
  const dismissed = useRef({ at: 0, heard: 0 });
  useEffect(() => {
    const heard = () => { dismissed.current.heard = performance.now(); };
    document.addEventListener("pointerdown", heard);
    document.addEventListener("keydown", heard);
    return () => { document.removeEventListener("pointerdown", heard); document.removeEventListener("keydown", heard); };
  }, []);
  // The component closes its panel itself after a finished selection and then
  // asks to open it again, moving focus on to the end field. Closing the panel
  // right after a date was picked on its calendar gets the same request. It is
  // granted here only when it comes with a press: one that arrives after the
  // panel was closed on purpose, and before anything else was pressed, is the
  // component's own and is let pass.
  const dismiss = () => { dismissed.current.at = performance.now(); setScope("current"); setOpen(false); };
  const askedToOpen = () => {
    if (open) return;
    const { at, heard } = dismissed.current;
    if (at >= heard && performance.now() - at < 1500) return;
    setError(""); setScope("current"); setCycleOpen(false); setOpen(true);
  };
  useEffect(() => {
    if (!open) return;
    const outside = event => { if (!root.current?.contains(event.target)) dismiss(); };
    const escape = event => { if (event.key === "Escape") { putBack(); dismiss(); } };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  useEffect(() => {
    if (!cycleOpen) return;
    const outside = event => { if (!cycleMenu.current?.contains(event.target)) setCycleOpen(false); };
    const escape = event => { if (event.key === "Escape") setCycleOpen(false); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [cycleOpen]);
  useEffect(() => { try { localStorage.setItem(storageKey, JSON.stringify(history)); } catch {} }, [history, storageKey]);
  // The panel opens in the input's own row, so it always sits right under the
  // input: the component's own placing could put it over the heading, or above
  // the top of the page on a window with little room, where it could not be
  // reached. A window too short for it scrolls it inside.
  //
  // The panel moves with the page. On a short window its action bar would open
  // below the fold, so as soon as the panel is placed the page moves by the
  // least amount that shows the whole panel, and goes back when the panel is
  // applied or cancelled. A phone sheet is fixed and sized to the window, so
  // it never moves the page.
  useEffect(() => {
    if (!open) return;
    let frame = 0, live = true;
    const observer = new ResizeObserver(() => reveal());
    const popupOf = () => root.current?.querySelector(".usage-range-popup");
    const reveal = () => {
      const popup = popupOf(), anchor = line.current;
      // A panel on its way out, or already gone, no longer moves the page.
      if (!live || !popup || !anchor || /-leave-(?:prepare|start|active)/.test(popup.className)) return;
      // The resting place is read from the layout, which the entrance animation does not touch. A phone sheet has another containing block and is skipped.
      if (popup.offsetParent !== anchor) return;
      // A narrow window may have no room to the right of the input. The panel
      // slides left to the window's edge, and no further than its left edge.
      // Its width is read from the layout: the entrance animation scales it.
      const left = anchor.getBoundingClientRect().left;
      const room = document.documentElement.clientWidth - 12 - left - popup.offsetWidth;
      root.current.style.setProperty("--usage-range-shift", `${room < 0 ? Math.max(room, 12 - left) : 0}px`);
      const height = popup.offsetHeight;
      const beyond = anchor.getBoundingClientRect().top + anchor.clientTop + popup.offsetTop + height + 8 - window.innerHeight;
      if (beyond > 0 && height + 60 <= window.innerHeight) {
        const from = window.scrollY;
        window.scrollBy({ top: beyond, behavior: "instant" });
        // A later move, such as a taller month or a resize, still leads back to where the page was before the first.
        moved.current = moved.current && Math.abs(from - moved.current.at) < 1 ? { ...moved.current, at: window.scrollY } : { home: from, at: window.scrollY };
      }
    };
    // The picker places its panel one frame after it mounts; until then the panel waits off screen.
    const watch = () => {
      if (!live) return;
      const popup = popupOf();
      if (popup && !/-(?:enter|appear)-prepare/.test(popup.className)) { reveal(); observer.observe(popup); }
      else frame = requestAnimationFrame(watch);
    };
    frame = requestAnimationFrame(watch);
    window.addEventListener("resize", reveal);
    // Closed any other way, such as a press outside, the page simply stays.
    return () => { live = false; cancelAnimationFrame(frame); observer.disconnect(); window.removeEventListener("resize", reveal); moved.current = null; };
  }, [open]);

  function commit(next, nextFollow = false, nextRelative = null, scopeOverride = null) {
    const issue = rangeError(next);
    if (issue) { setError(issue); return; }
    onApply(next, nextFollow, nextRelative, scopeOverride ?? scope);
    putBack();
    setHistory(current => rememberRange(current, { ...next, followNow: nextFollow, relativeKey: nextRelative }));
    setError(""); dismiss(); setCycleOpen(false); setDates(pickerValue(next));
  }
  const cycleGroups = useMemo(() => quotaCycles(quotaRows, value.timezone, Date.now(), accountQuotas?.accounts), [quotaRows, accountQuotas?.accounts, value.timezone, cycleOpen]);
  const activeCycle = useMemo(() => matchQuotaCycle(cycleGroups, value, followNow, relativeKey), [cycleGroups, value, followNow, relativeKey]);
  // "昨天" is a fixed range: it keeps its own name and highlight without following now.
  function choosePreset(key, scopeOverride) { commit(presetRange(key, value.timezone), key !== "yesterday", key, scopeOverride); }
  function chooseCycle(cycle) {
    const end = cycle.active
      ? localMinute(new Date(Math.max(Math.floor(Date.now() / 60_000) * 60_000 + 60_000, cycle.startMs + 60_000)), value.timezone)
      : cycle.end;
    commit({ start: cycle.start, end, timezone: value.timezone }, cycle.followNow, null, "current");
  }
  function stepRange(direction) {
    if (direction < 0 && activeCycle?.active) {
      const prev = previousCycleRange(activeCycle, value.timezone);
      if (prev) { commit(prev, false, null, "current"); return; }
    }
    const next = shiftRange(value, direction, relativeKey);
    if (!next) return;
    const nextKey = relativeKey === "today" && direction < 0 ? "yesterday" : null;
    commit(next, false, nextKey, "current");
  }
  const canStepForward = !followNow && Boolean(shiftRange(value, 1, relativeKey));
  const QUICK_PRESETS = [
    { key: "last6h", label: "6 小时" },
    { key: "today", label: "今天" },
    { key: "yesterday", label: "昨天" },
    { key: "last24h", label: "24 小时" },
    { key: "thisWeek", label: "本周" },
    { key: "last7d", label: "7 天" },
    { key: "last30d", label: "30 天" },
  ];
  const isQuickPreset = QUICK_PRESETS.some(item => item.key === relativeKey);
  function chooseRecent(item) {
    const next = item.relativeKey ? presetRange(item.relativeKey, item.timezone)
      : { ...item, end: item.followNow ? localMinute(new Date(Date.now() + 60000), item.timezone) : item.end };
    commit(next, Boolean(item.followNow), item.relativeKey || null);
  }
  const activeLabel = RANGE_PRESETS.find(preset => preset.key === relativeKey)?.label || (followNow ? "固定起点 · 截至现在" : "自定义时间范围");
  const locale = useMemo(() => ({ ...zhCN, DatePicker: { ...zhCN.DatePicker, lang: { ...zhCN.DatePicker.lang, ok: "应用时间范围" } } }), []);
  // With every source selected, say that presets and the zone follow too.
  const hint = drag?.text || (scope === "all"
    ? `将同步应用到全部 ${providerCount} 个平台`
    : zoneLabel(value.timezone));
  // A Latin name gets the space the rest of the page puts between it and Chinese.
  const currentLabel = `仅${/^[A-Za-z]/.test(providerLabel) ? " " : ""}${providerLabel}`;

  function renderCell(current, info) {
    if (info.type !== "date") return info.originNode;
    const endpoints = draft.map((date, index) => date?.isSame(current, "day") ? index : null).filter(index => index !== null);
    if (!endpoints.length) return info.originNode;
    const index = endpoints.length === 1 ? endpoints[0] : editing;
    return React.cloneElement(info.originNode, {
      className: `${info.originNode.props.className || ""} usage-date-endpoint`,
      onPointerDown: event => begin(event, index),
      onMouseDown: event => event.preventDefault(),
      onContextMenu: event => event.preventDefault(),
      onClick: event => { event.preventDefault(); event.stopPropagation(); editEndpoint(index); },
      children: <>{info.originNode.props.children}{endpoints.map(endpoint => <span className={`usage-date-handle usage-date-handle-${endpoint}`} key={endpoint}
        role="button" tabIndex={0} aria-label={`编辑${endpoint ? "结束" : "开始"}端点 ${current.format("YYYY-MM-DD")}，长按可拖动`}
        onPointerDown={event => { event.stopPropagation(); begin(event, endpoint); }}
        onClick={event => { event.preventDefault(); event.stopPropagation(); editEndpoint(endpoint); }}
        onKeyDown={event => { if (["Enter", " "].includes(event.key)) { event.preventDefault(); event.stopPropagation(); editEndpoint(endpoint); } }}
      >{endpoint ? "止" : "起"}</span>)}</>,
    });
  }

  return <div className="usage-range-control" ref={root} data-endpoint-dragging={drag?.active || undefined}>
    <div className="usage-range-heading">
      <span className="usage-range-title">时间范围</span>
      <div className="usage-range-quick" role="group" aria-label="常用时间范围">
        {QUICK_PRESETS.map(preset => <button key={preset.key} type="button" className={relativeKey === preset.key ? "is-active" : ""}
          aria-pressed={relativeKey === preset.key} onClick={() => choosePreset(preset.key, "current")}>{preset.label}</button>)}
        {cycleGroups.length > 0 && <>
          <span className="usage-range-quick-sep" aria-hidden="true" />
          <div className="usage-cycle-menu" ref={cycleMenu}>
            <button type="button" className={`usage-cycle-trigger${activeCycle ? " is-active" : ""}${cycleOpen ? " is-open" : ""}`}
              aria-haspopup="menu" aria-expanded={cycleOpen} aria-pressed={Boolean(activeCycle)}
              onClick={() => { if (!cycleOpen) dismiss(); setCycleOpen(current => !current); }}>
              <span>{activeCycle ? activeCycle.pillLabel : "本周期"}</span>
              <svg className="usage-cycle-caret" viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3 4.5 3 3 3-3" /></svg>
            </button>
            {cycleOpen && <div className="usage-cycle-popover" role="menu" aria-label="按额度周期筛选">
              {cycleGroups.map(group => <div className="usage-cycle-group" key={group.key || group.label || group.plan || "unnamed"}>
                <div className="usage-cycle-group-label">{group.label}</div>
                {group.cycles.map(cycle => {
                  const selected = activeCycle?.key === cycle.key;
                  return <button key={cycle.key} type="button" role="menuitemradio" aria-checked={selected}
                    className={`usage-cycle-item${selected ? " is-selected" : ""}${!cycle.active ? " is-expired" : ""}`}
                    onClick={() => chooseCycle(cycle)}>
                    <span className="usage-cycle-item-top">
                      <span className="usage-cycle-item-name">{cycle.windowText}{!cycle.active && <em className="usage-cycle-tag">上周期</em>}</span>
                      <span className="usage-cycle-item-rem">{cycle.active ? `剩 ${cycle.remainingPercent}%` : "已重置"}</span>
                    </span>
                    <small className="usage-cycle-item-span">{cycle.spanText}</small>
                  </button>;
                })}
              </div>)}
            </div>}
          </div>
        </>}
      </div>
      {!isQuickPreset && !activeCycle && <span className="usage-range-mode">{activeLabel}</span>}
    </div>
    <div className="usage-range-line" ref={line}>
      <div className="usage-range-stepper" role="group" aria-label="按当前跨度翻页">
        <button type="button" className="usage-range-step" aria-label="上一时段" title="向前移动一个同等长度的时段" onClick={() => stepRange(-1)}>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3.5 5.5 8 10 12.5" /></svg>
        </button>
        <button type="button" className="usage-range-step" aria-label="下一时段" title={canStepForward ? "向后移动一个同等长度的时段" : "已到当前最新时段"} disabled={!canStepForward} onClick={() => stepRange(1)}>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" /></svg>
        </button>
      </div>
      <label className="usage-range-sr" htmlFor="usage-range-start">开始时间</label><label className="usage-range-sr" htmlFor="usage-range-end">结束时间</label>
      <ConfigProvider locale={locale} theme={antTheme}>
        <DatePicker.RangePicker ref={picker} className="usage-range-input"
          id={{ start: "usage-range-start", end: "usage-range-end" }}
          placeholder={["开始时间", "结束时间"]} value={dates} open={open}
          onOpenChange={next => { if (next) askedToOpen(); }}
          onChange={next => { if (completeDates(next)) { setDates(next); setPreview(next); } }}
          onCalendarChange={next => { setPreview(next); setError(""); }}
          onFocus={(_event, info) => { if (info?.range) setEditing(info.range === "end" ? 1 : 0); }}
          pickerValue={panelMonth}
          onPickerValueChange={next => { if (completeDates(next)) setPanelMonth(next); }}
          cellRender={renderCell}
          format={["YYYY-MM-DD HH:mm", "YYYY/MM/DD HH:mm"]}
          showTime={{ format: "HH:mm", showSecond: false, minuteStep: 1 }}
          needConfirm={false} previewValue={false} allowClear={false} inputReadOnly={false}
          classNames={{ popup: { root: "usage-range-popup" } }}
          getPopupContainer={() => line.current}
          // The action bar sits under the shortcuts and the calendar together, so
          // its "apply to" choice visibly governs presets and zone as well.
          panelRender={panel => <div className="usage-range-shell">
            <div className="usage-range-panel">
              <aside className="usage-range-shortcuts" aria-label="快捷与最近时间范围">
                <div className="usage-range-section-title">快捷范围</div>
                <div className="usage-range-preset-list">{RANGE_PRESETS.map(preset => <button type="button" key={preset.key}
                  className={relativeKey === preset.key ? "is-active" : ""}
                  onClick={() => choosePreset(preset.key)}>{preset.label}</button>)}</div>
                {history.length > 0 && <details className="usage-range-recent" open><summary>最近使用</summary>
                  <div>{history.map((item, index) => <button type="button" key={index} onClick={() => chooseRecent(item)}>
                    <span>{RANGE_PRESETS.find(preset => preset.key === item.relativeKey)?.label || displayMinute(item.start)}</span>
                    <small>{item.relativeKey ? zoneLabel(item.timezone) : `${item.followNow ? "截至现在" : "至 " + displayMinute(item.end)} · ${zoneLabel(item.timezone)}`}</small>
                  </button>)}</div>
                </details>}
              </aside>
              <div className="usage-range-calendar"><div className="usage-range-endpoints" role="group" aria-label="选择要编辑的端点" onFocusCapture={event => event.stopPropagation()}>
                {[0, 1].map(index => <button type="button" key={index} aria-pressed={editing === index}
                  onMouseDown={event => event.preventDefault()} onClick={event => { event.stopPropagation(); editEndpoint(index); }}>
                  <span>{index ? "结束" : "开始"}</span><strong>{draft[index]?.format("MM-DD HH:mm") || "请选择"}</strong>
                </button>)}
              </div>{panel}</div>
            </div>
            <div className="usage-range-footer">
              <div className="usage-range-scope"><span>应用到</span><SegmentedControl ariaLabel="应用范围" value={scope} onChange={setScope} options={[
                { value: "current", label: currentLabel }, { value: "all", label: `全部 ${providerCount} 个平台` }]} /></div>
              <div className={`usage-range-panel-hint${drag?.invalid ? " usage-range-drag-invalid" : ""}`} role="status">{hint}</div>
              <button type="button" className="usage-range-confirm" onMouseDown={event => event.preventDefault()} onClick={event => {
                event.stopPropagation();
                if (draft?.every(Boolean)) commit({ start: draft[0].format("YYYY-MM-DDTHH:mm"), end: draft[1].format("YYYY-MM-DDTHH:mm"), timezone: value.timezone });
              }}>应用时间范围</button>
            </div>
          </div>}
        />
      </ConfigProvider>
      <label className="usage-range-zone"><span>时区</span><select aria-label="统计时区" value={value.timezone} onChange={event => {
        const timezone = event.target.value;
        const zoneScope = open ? scope : "current";
        if (activeCycle) {
          const start = localMinute(new Date(activeCycle.startMs), timezone);
          const end = activeCycle.active
            ? localMinute(new Date(Math.max(Math.floor(Date.now() / 60_000) * 60_000 + 60_000, activeCycle.startMs + 60_000)), timezone)
            : localMinute(new Date(activeCycle.endMs), timezone);
          commit({ start, end, timezone }, activeCycle.followNow, null, zoneScope);
          return;
        }
        commit(relativeKey ? presetRange(relativeKey, timezone) : { ...value, timezone }, followNow, relativeKey, zoneScope);
      }}>{TZ.map(zone => <option key={zone} value={zone}>{zone === "Asia/Shanghai" ? "北京时间 · UTC+8" : zone}</option>)}</select></label>
    </div>
    {error && <p className="usage-range-error" role="alert">{error}</p>}
  </div>;
}
