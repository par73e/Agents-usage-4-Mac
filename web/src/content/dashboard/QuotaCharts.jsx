import React, { useEffect, useMemo, useRef, useState } from "react";
import { Button, ChartMark, ChartTooltip, DataComponent, InfoTooltip, Switch } from "../../data-app-public.jsx";
import { timeTicks } from "./time-ticks.js";
import { QUOTA_LEFT, QUOTA_RIGHT, accountSummary, nextResetTickMs, planLabel, quotaAccounts, quotaCheckAt, quotaChartOrder, quotaEventBand, quotaMarks, quotaLatest, quotaPosition, quotaResetState, quotaTone, quotaView, readingAge, retainQuotaRows, windowLabel } from "./quota-view.js";
import { daysAgo } from "./format.js";
import { zoneMinute } from "./range-compare.js";
import { useAccountHistory } from "./use-live-usage.js";
import "./quota.css";

const TOP = 18, DAY = 86400000;
const number = new Intl.NumberFormat("zh-CN");
function dateLabel(value, timezone, seconds = false) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), hourCycle: "h23" }).format(date);
}
function SnapshotTooltip({ point, timezone }) {
  return <ChartTooltip active label={dateLabel(point.timestamp, timezone, true)} details={[
    { label: "剩余额度", value: `${point.remaining_percent}%`, color: "var(--quota-line)" },
    { label: "已用额度", value: `${point.used_percent}%` },
    { label: "额度周期", value: windowLabel(point.window_minutes).replace("窗口", "") },
    { label: "预计重置", value: point.resets_at ? dateLabel(point.resets_at, timezone) : "未记录" },
  ]} />;
}
function RecoveryTooltip({ event, timezone, narrow }) {
  return <ChartTooltip active label={event.kind === "full_recovery" ? "观察到恢复满额" : "观察到额度回升"} details={[
    { label: "剩余额度", value: `${event.remaining_before}% → ${event.remaining_after}%` },
    { label: "区间起点", value: dateLabel(event.lower_timestamp, timezone, true) },
    { label: "首次观察到", value: dateLabel(event.upper_timestamp, timezone, true) },
  ]}><p className="usage-quota-tooltip-note">{narrow ? "短区间的浅紫标记已加宽便于识别，宽度不代表持续时间。" : "阴影表示两次观测之间的可能发生区间。"}重置原因未知。</p></ChartTooltip>;
}
function useStableQuotaRows(rows, key) {
  const previous = useRef([]);
  return useMemo(() => {
    previous.current = retainQuotaRows(previous.current, rows, key);
    return previous.current;
  }, [rows, key]);
}

function QuotaWindow({ window, result, zoom, sourceRows, threshold, showGapBackground, onGapBackgroundChange, fullRange, onShowRecorded, onResetZoom, provider, compact = false }) {
  // A chart of Magpie's history is of one account and is named by it; one of the logs is of a plan.
  const account = window.label || "";
  const queryId = account ? "quota_accounts" : provider?.quotaQuery || "quota";
  const isAg = provider?.key === "antigravity";
  const scopeNoun = provider?.noun || "会话";
  const plotHeight = compact ? 116 : 190;
  const height = TOP + plotHeight + 34;
  const ref = useRef(null), [width, setWidth] = useState(600);
  const points = useStableQuotaRows(window.points, "snapshot_id");
  const recoveries = useStableQuotaRows(window.events, "id");
  const view = useMemo(() => quotaView({ ...window, points, events: recoveries }, result.bins, zoom), [window, points, recoveries, result.bins, zoom]);
  // The plot is on the page only while the view holds a record.
  const plotted = view.points.length > 0;
  useEffect(() => {
    const element = ref.current; if (!element) return;
    // The plot is not on the page while the range holds no record, so its width is measured each time it appears.
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element); return () => observer.disconnect();
  }, [plotted]);
  const plotWidth = Math.max(1, width - QUOTA_LEFT - QUOTA_RIGHT);
  const x = time => QUOTA_LEFT + quotaPosition(time, view.bins) * plotWidth;
  const y = percent => TOP + plotHeight * (1 - percent / 100);
  const events = view.events.map(event => ({ ...event, sourceRow: event, band: quotaEventBand(event, view.bins, plotWidth) }));
  const marks = useMemo(() => quotaMarks(view.points, view.bins, plotWidth, view.events), [view, plotWidth]);
  const labels = useMemo(() => timeTicks(view.bins, result.timezone, plotWidth), [view.bins, result.timezone, plotWidth]);
  const gaps = [], timeline = [view.context, ...view.points].filter(Boolean);
  for (let i = 1; i < timeline.length; i++) {
    const previous = timeline[i - 1], current = timeline[i];
    if (current.timestamp_ms - previous.timestamp_ms > threshold) gaps.push([previous.timestamp_ms, current.timestamp_ms]);
  }
  if (timeline.length) {
    const last = timeline.at(-1), until = Math.min(view.end, Date.now());
    if (until > last.timestamp_ms) gaps.push([Math.max(view.start, last.timestamp_ms), until]);
  }
  const latest = view.points.at(-1);
  const ids = new Set([...view.points, view.context].filter(Boolean).map(p => p.snapshot_id));
  const evidence = account ? [] : sourceRows.filter(p => ids.has(p.snapshot_id));
  const id = `quota-${window.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  const clipId = `${id}-clip`;
  // A latest record a day old or more, on a chart that reaches into the present,
  // is said out loud: its percentage is not the balance of today.
  const staleDays = points.length && view.end > Date.now() - DAY ? daysAgo(points.at(-1).timestamp_ms) : 0;
  // Whether the selected range holds a record at all: then an empty chart is only a narrowed one.
  const inRange = fullRange && points.some(point => point.timestamp_ms >= fullRange.start_ms && point.timestamp_ms < fullRange.end_ms);
  const windowTitle = `${planLabel(window.plan_type)}${account ? ` ${account}` : ""} · ${windowLabel(window.window_minutes)}`;
  const heading = <div className="usage-quota-latest" data-tone={latest ? quotaTone(latest.remaining_percent) : undefined} data-reviewed-rows><strong>{latest ? `${latest.remaining_percent}%` : "—"}</strong><span>{latest ? "最近一次观测" : "所选范围内没有记录"}</span>
    {staleDays >= 1 && <span className="usage-stale-chip">已 {staleDays} 天没有新记录</span>}</div>;
  const scopeFilters = [{ label: "时间范围", value: `${dateLabel(view.start, result.timezone)} 至 ${dateLabel(view.end, result.timezone)}` }, { label: "时区", value: result.timezone }, { label: "范围", value: `按账户统计 · 不按${scopeNoun}筛选` }];
  const description = `每个点是${account ? "本机 Magpie 读到的这个账户的额度" : isAg ? "同步时通过本机 agy usage --json 采样并保存的账户额度" : "日志报告的账户额度"}，点之间不连线。可开启缺失记录背景，标出超过 15 分钟没有快照的时段。回升阴影标记两次观测之间的可能发生区间，不代表服务端实际重置时间或原因。`;
  if (!view.points.length) return <DataComponent id={id} queryId={queryId} kind="custom" title={`账户剩余额度 · ${windowTitle}`} description={description}
    variant="card" className="usage-quota-card usage-quota-card-quiet" displayRows={[]} sourceRows={evidence} scopeFilters={scopeFilters} headerControls={heading}>
    <div className="usage-quota-quiet">
      {inRange ? <p>图表现在显示的这段时间里没有额度记录。{onResetZoom && <Button onClick={onResetZoom}>显示整个时间范围</Button>}</p>
        : view.context ? <>
        <p>所选时间范围内没有额度记录。最近一次观测是 {dateLabel(view.context.timestamp, result.timezone)}，剩余 {view.context.remaining_percent}%。</p>
        {onShowRecorded && <Button onClick={() => onShowRecorded({ start: zoneMinute(view.context.timestamp_ms - 6 * DAY, result.timezone), end: zoneMinute(view.context.timestamp_ms + DAY / 2, result.timezone) })}>查看那前后的 7 天</Button>}
      </> : <p>所选时间范围内没有额度记录，本地也还没有更早的观测。出现记录后会自动显示；不会从 Token 用量换算百分比。</p>}
    </div>
  </DataComponent>;
  return <DataComponent id={id} queryId={queryId} kind="custom" title={`账户剩余额度 · ${windowTitle}`} description={description}
    variant="card" className="usage-quota-card" displayRows={view.points} sourceRows={evidence} scopeFilters={scopeFilters} headerControls={heading}>
    <div className="usage-quota-meta" data-reviewed-rows><span>{dateLabel(view.start, result.timezone)} ～ {dateLabel(view.end, result.timezone)}</span>
      <InfoTooltip label="来源说明"><p>{account
        ? "来自本机 Magpie 读到的账户额度及其读取历史，不读它的登录信息。按账户统计，不随会话筛选。"
        : isAg
        ? `来自本机 agy usage --json（额度桶 ${window.limit_id}），不含 AI Credits 余额数值。`
        : `日志项 ${window.limit_id} / ${window.slot}。按账户统计，不随${scopeNoun}筛选。`}</p></InfoTooltip></div>
    <div className="usage-quota-toolbar">
      <div className="usage-quota-legend"><span><i />额度快照</span>{showGapBackground && <span><i className="usage-quota-gap-key" />缺少记录</span>}<span><i className="usage-quota-event-key" />额度回升的区间</span></div>
      <div className="usage-quota-tools"><Switch label="显示缺失记录背景" checked={showGapBackground} onChange={onGapBackgroundChange} size="compact" />
        <InfoTooltip label="怎么读这张图"><p>每个点代表一次额度快照，{showGapBackground ? "灰色空档没有记录" : "缺少记录的时段未着色"}；不推算中间百分比。回升区间的标记已加宽，宽度不代表实际时长；{account ? "读数取决于 Magpie 何时读取。" : "日志不含可靠账户身份，切换账户也可能造成变化。"}</p></InfoTooltip></div>
    </div>
    <div className="usage-chart-plot"><div className="usage-quota-plot" ref={ref} style={{ height }} data-chart-interaction-root data-reviewed-rows>
      <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${windowLabel(window.window_minutes)}账户剩余额度，0 至 100%，${view.points.length} 条观测`}>
        <defs><clipPath id={clipId}><rect x={QUOTA_LEFT} y={TOP - 7} width={plotWidth} height={plotHeight + 14} /></clipPath></defs>
        {[0, 25, 50, 75, 100].map(percent => <g key={percent}><line x1={QUOTA_LEFT} x2={width - QUOTA_RIGHT} y1={y(percent)} y2={y(percent)} stroke="var(--border)" strokeOpacity=".6" /><text x={QUOTA_LEFT - 9} y={y(percent) + 4} textAnchor="end" fill="var(--secondary)" fontSize="12">{percent}%</text></g>)}
        <g clipPath={`url(#${clipId})`}>
          {showGapBackground && gaps.map(([a, b], i) => <rect key={i} data-quota-gap-background x={x(Math.max(view.start, a))} y={TOP} width={Math.max(0, x(Math.min(view.end, b)) - x(Math.max(view.start, a)))} height={plotHeight} fill="var(--control-hover)" opacity=".5" />)}
          {/* Apply transparency once to the composed layer. Overlapping
              recovery observations must not imply a stronger recovery. */}
          <g data-quota-recovery-layer opacity=".10">
            {events.map(event => <g key={event.id} data-quota-recovery data-narrow-interval={event.band.narrow || undefined}>
              <rect x={QUOTA_LEFT + (event.band.narrow ? event.band.cueStart : event.band.start)} y={TOP} width={event.band.narrow ? event.band.cueWidth : event.band.actualWidth} height={plotHeight} fill="var(--quota-line)" data-recovery-visibility-cue={event.band.narrow || undefined} />
            </g>)}
          </g>
        </g>
        {labels.map(({ index, text }) => { const at = QUOTA_LEFT + (index + .5) / view.bins.length * plotWidth;
          return <text key={view.bins[index].id} x={at} y={TOP + plotHeight + 22} textAnchor={at + 20 > width - QUOTA_RIGHT ? "end" : "middle"} fill="var(--secondary)" fontSize="12">{text}</text>; })}
      </svg>
      {events.map(event => <ChartMark key={event.id} className="usage-quota-recovery-mark" style={{ left: x(event.upper_ms), top: TOP, height: plotHeight }}
        aria-label={`额度回升区间 ${dateLabel(event.lower_timestamp, result.timezone, true)} 至 ${dateLabel(event.upper_timestamp, result.timezone, true)}，${event.remaining_before}% 到 ${event.remaining_after}%`}
        tooltip={<RecoveryTooltip event={event} timezone={result.timezone} narrow={event.band.narrow} />}
        context={{ kind: "chart", chartType: "quota", label: "观察到额度回升", value: event.remaining_after, row: event.sourceRow }} />)}
      {marks.map(point => <ChartMark key={point.snapshot_id} className={`usage-quota-point${events.some(event => event.upper_ms === point.timestamp_ms) ? " is-recovery" : ""}`} style={{ left: x(point.timestamp_ms), top: y(point.remaining_percent) }}
        aria-label={`${dateLabel(point.timestamp, result.timezone, true)}，剩余额度 ${point.remaining_percent}%`}
        tooltip={<SnapshotTooltip point={point} timezone={result.timezone} />}
        context={{ kind: "chart", chartType: "quota", label: dateLabel(point.timestamp, result.timezone, true), value: point.remaining_percent, row: point }}><span /></ChartMark>)}
    </div></div>
    <div className="usage-model-caption" data-reviewed-rows><span>{number.format(view.points.length)} 条观测</span><span>最近观测 {dateLabel(latest.timestamp, result.timezone)}</span></div>
    {view.events.length > 0 && <details className="usage-quota-events" data-reviewed-rows><summary>观察到 {view.events.length} 次额度回升</summary><div className="usage-quota-event-table"><table><thead><tr><th>首次观察到</th><th>剩余额度变化</th><th>可能发生区间</th></tr></thead><tbody>{[...view.events].reverse().map(event => <tr key={event.id}><td><strong>{event.kind === "full_recovery" ? "恢复满额" : "额度回升"}</strong><span>{dateLabel(event.upper_timestamp, result.timezone, true)}</span></td><td>{event.remaining_before}% → {event.remaining_after}%</td><td>{dateLabel(event.lower_timestamp, result.timezone, true)} ～ {dateLabel(event.upper_timestamp, result.timezone, true)}<small>观测推断 · 原因未知{event.scheduled_reset_changed ? " · 预计重置时间也发生变化" : ""}</small></td></tr>)}</tbody></table></div></details>}
  </DataComponent>;
}

// Shown for sources whose local records carry no quota snapshots. It is plain
// copy: there are no rows behind it to inspect.
export function QuotaUnavailable({ provider }) {
  return <p className="usage-unavailable-line" role="note" aria-label="账户剩余额度" title={`${provider.label} 的本地记录不含账户额度，不从 Token 换算。`}><strong>账户剩余额度</strong><span className="usage-unavailable-badge">未提供</span></p>;
}

// What is left, for every account Magpie has read and, without that, every plan the
// logs name: one line per account or plan and window with the latest reading and the
// reset it expected then. The charts that show how it got there follow below, folded
// away until opened.
function useQuotaClock(points, rows, isAg, end, quotaRefreshing, onRefreshQuota) {
  const [now, setNow] = useState(() => Date.now());
  const autoChecked = useRef(new Map());
  useEffect(() => {
    let timer;
    const tick = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const current = Date.now();
      setNow(current);
      let nextCheck = Infinity, shouldCheck = false;
      if (isAg && end >= current - 15 * 60_000 && onRefreshQuota && !quotaRefreshing) {
        for (const { window, point } of rows) {
          const key = `${window.key}|${point.resets_at}`;
          let record = autoChecked.current.get(key);
          if (quotaCheckAt(point, record) <= current) {
            record = { count: (record?.count || 0) + 1, lastAt: current };
            autoChecked.current.set(key, record);
            shouldCheck = true;
          }
          nextCheck = Math.min(nextCheck, quotaCheckAt(point, record));
        }
      }
      if (shouldCheck) void onRefreshQuota("antigravity");
      timer = setTimeout(tick, nextResetTickMs(points, current, nextCheck));
    };
    tick();
    document.addEventListener("visibilitychange", tick);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", tick); };
  }, [points, rows, isAg, end, quotaRefreshing, onRefreshQuota]);
  return now;
}

function QuotaAccounts({ result, windows, accounts, accountError, sourceRows, provider, fetchError, quotaRefreshing, onRefreshQuota }) {
  const isAg = provider?.key === "antigravity";
  const scopeNoun = provider?.noun || "会话";
  // ``accounts`` is Magpie's reading of each Codex account. The logs name plans only.
  const byAccount = Boolean(accounts);
  const subject = isAg ? "模型组" : byAccount ? "账户" : "套餐";
  const groups = useMemo(() => byAccount ? accounts : quotaAccounts(windows), [byAccount, accounts, windows]);
  const zone = result.timezone;
  const rows = useMemo(() => groups.flatMap(group => (group.windows || []).map((window, index) => ({ group, window, index, point: quotaLatest(window) })).filter(row => row.point)), [groups]);
  const points = useMemo(() => rows.map(row => row.point), [rows]);
  const end = Date.parse(result.end);
  const now = useQuotaClock(points, rows, isAg, end, quotaRefreshing, onRefreshQuota);
  const hasSecondary = useMemo(() => groups.some(group => group.windows.length > 1 && group.windows.some(w => w.window_minutes <= 300)), [groups]);
  const [expandShort, setExpandShort] = useState(() => {
    try { return localStorage.getItem("codex-usage:quota-expand-short") === "true"; } catch { return false; }
  });
  useEffect(() => { try { localStorage.setItem("codex-usage:quota-expand-short", String(expandShort)); } catch {} }, [expandShort]);
  const displayGroups = useMemo(() => groups.map(group => {
    const primary = group.windows.filter(w => w.window_minutes > 300);
    const short = group.windows.filter(w => w.window_minutes <= 300);
    const items = !expandShort && primary.length && short.length
      ? primary.map((window, index) => ({ group, window, index, rowCount: primary.length, point: quotaLatest(window), collapsedShort: index === 0 ? short : [] }))
      : group.windows.map((window, index) => ({ group, window, index, rowCount: group.windows.length, point: quotaLatest(window), collapsedShort: [] }));
    return { key: `${group.plan || ""}:${group.label || ""}`, items };
  }), [groups, expandShort]);
  const reachesNow = end > now - DAY;
  const includesNow = end >= now - 15 * 60_000;
  const ids = new Set(rows.map(row => row.point.snapshot_id));
  // Magpie's readings are not among the reviewed rows.
  const evidence = byAccount ? [] : sourceRows.filter(row => ids.has(row.snapshot_id));
  const resetReadyLabels = includesNow
    ? rows.filter(({ point }) => quotaResetState(point, now).expectedReset)
      .map(({ group, window }) => `${planLabel(group.plan)}${group.label ? ` ${group.label}` : ""} ${windowLabel(window.window_minutes).replace("窗口", "")}`)
    : [];
  const scopeFilters = [{ label: "时间范围", value: `${dateLabel(result.start, zone)} 至 ${dateLabel(result.end, zone)}` }, { label: "时区", value: zone }, { label: "范围", value: `按${subject}统计 · 不按${scopeNoun}筛选` }];
  const description = byAccount
    ? "每个数字是本机 Magpie 最近一次读到的账户余额：按账户显示剩余比例、读取时间，以及当时预计的重置时间，不随所选时间范围变化。读数取决于 Magpie 何时读取，超过 15 分钟没有新读数会标出。下方的额度变化明细同样按账户绘制，取自 Magpie 保存的读取历史。不从 Token 用量换算百分比。"
    : isAg
    ? "每个数字是通过本机 agy usage --json 在启动、手动同步或到达预计重置时间自动核验时保存的实时账户额度：按模型组显示最近一次采样的剩余比例、采样时间，以及当时预计的重置时间；不含付费 AI Credits 数值余额，也不从 Token 用量换算百分比。"
    : "每个数字是日志报告的一次账户额度观测：所选范围内最近一次观测的剩余比例、观测时间，以及当时预计的重置时间。超过预计重置时间后会标示“预计已重置”，实际恢复比例将在下次新会话写入日志后更新。日志只写明套餐、不写明账号，同一套餐的多个账号合在一行；没有记录的时长不推算，也不从 Token 用量换算百分比。";
  return <DataComponent id={isAg ? "antigravity-quota-accounts" : byAccount ? "codex-account-balances" : "quota-accounts"} queryId={byAccount ? "quota_accounts" : provider?.quotaQuery || "quota"} kind="custom" title="账户额度" description={description}
    variant="card" className="usage-quota-card usage-quota-accounts" displayRows={points} sourceRows={evidence} scopeFilters={scopeFilters}
    headerControls={hasSecondary ? <div className="usage-quota-summary-tools"><Switch label="展开 5 小时" checked={expandShort} onChange={setExpandShort} size="compact" /></div> : null}>
    <div className="usage-quota-account-scroll"><table className="usage-quota-account-table" data-provider={provider?.key} data-source={byAccount ? "magpie" : undefined} data-reviewed-rows aria-label={`各${subject}的剩余额度`}>
      <thead><tr><th scope="col">{subject}</th><th scope="col">剩余</th><th scope="col">窗口</th><th scope="col">观测时间</th><th scope="col">预计重置</th></tr></thead>
      {displayGroups.map(section => <tbody key={section.key} className="usage-quota-group">{section.items.map(({ group, window, index, rowCount, point, collapsedShort }) => {
        const staleDays = reachesNow ? daysAgo(point.timestamp_ms, now) : 0;
        // Magpie writes about once a minute: a reading a gap old is said beside its time.
        const stale = byAccount ? readingAge(point.timestamp_ms, now) : staleDays >= 1 ? `已 ${staleDays} 天没有新记录` : "";
        const reset = includesNow ? quotaResetState(point, now) : { phase: "none", text: "", expectedReset: false, msLeft: null };
        const tone = reset.expectedReset ? "reset" : quotaTone(point.remaining_percent);
        const isShortWindow = window.window_minutes <= 300;
        const resetTip = reset.expectedReset
          ? (byAccount
            ? `Magpie 于 ${dateLabel(point.timestamp, zone)} 读到这份额度，预计在 ${dateLabel(point.resets_at, zone)} 重置。已到预计时间，下次读取后更新为实测值。`
            : isAg
            ? `上次观测于 ${dateLabel(point.timestamp, zone)}，预计在 ${dateLabel(point.resets_at, zone)} 重置。已到预计时间，页面会自动调用 agy usage 核验最新额度。`
            : `上次日志观测于 ${dateLabel(point.timestamp, zone)}，预计在 ${dateLabel(point.resets_at, zone)} 重置。当前已过预计时间，发起新会话写入日志后将更新为实测值。`)
          : undefined;
        const isGroupEnd = index === rowCount - 1;
        return <tr key={window.key} data-window-tier={isShortWindow ? "secondary" : "primary"} data-group-end={isGroupEnd || undefined} data-reset-passed={reset.expectedReset || undefined}>
          {index === 0 && <th scope="rowgroup" rowSpan={rowCount} data-single-window={rowCount === 1 || undefined}>{planLabel(group.plan)}{group.label && <small className="usage-quota-account">{group.label}</small>}</th>}
          <td data-tone={tone}><span className="usage-quota-meter" aria-hidden="true"><i style={{ width: `${point.remaining_percent}%` }} /></span><strong>{point.remaining_percent}%</strong></td>
          <td>{windowLabel(window.window_minutes).replace("窗口", "")}{collapsedShort.map(sw => {
            const sp = quotaLatest(sw);
            const sr = includesNow ? quotaResetState(sp, now) : { phase: "none", text: "", expectedReset: false };
            const sTone = sr.expectedReset ? "reset" : quotaTone(sp.remaining_percent);
            const sTitle = `${windowLabel(sw.window_minutes)}：剩余 ${sp.remaining_percent}% · 观测 ${dateLabel(sp.timestamp, zone)}${sp.resets_at ? ` · 预计重置 ${dateLabel(sp.resets_at, zone)}${sr.text ? `（${sr.text}）` : ""}` : ""} · 点击展开详情`;
            return <button key={sw.key} type="button" className="usage-quota-short-pill" data-tone={sTone} title={sTitle} onClick={() => setExpandShort(true)}>5h {sr.expectedReset ? "已重置" : `${sp.remaining_percent}%`}</button>;
          })}</td>
          <td>{dateLabel(point.timestamp, zone)}{stale && <span className="usage-stale-chip">{stale}</span>}</td>
          <td>{point.resets_at ? <>{dateLabel(point.resets_at, zone)}{reset.expectedReset
            ? <span className={`usage-quota-reset-chip ${isAg && quotaRefreshing ? "is-checking" : "is-reset"}`} title={resetTip}>{isAg && quotaRefreshing ? "到时 · 自动核验中…" : "预计已重置"}</span>
            : reset.phase === "imminent" ? <span className="usage-quota-reset-chip is-imminent">{reset.text}</span>
            : reset.text && <small className="usage-quota-reset-rel">{reset.text}</small>}</> : "未记录"}</td>
        </tr>; })}</tbody>)}
    </table></div>
    {resetReadyLabels.length > 0 && <p className="usage-quota-reset-banner" role="status" title={byAccount ? "按 Magpie 上次读取的预计重置时间推算，下次读取后更新实测值" : isAg ? "已触发自动核验最新额度" : "按上次日志的预计重置时间推算，发起新会话后更新实测值"}>
      <span className="usage-quota-reset-dot" aria-hidden="true" />
      <span>{resetReadyLabels.join("、")} {isAg && quotaRefreshing ? "已到重置时间，正在核验…" : "已到预计重置时间"}</span>
    </p>}
    {fetchError && <p className="usage-quota-fetch-note" role="status">额度拉取失败（{fetchError}），显示上次快照。</p>}
    {accountError && <p className="usage-quota-fetch-note" role="status">未能读取 Magpie 的账户额度（{accountError}）{accounts ? "，显示上次读到的。" : "。"}</p>}
  </DataComponent>;
}

export function QuotaCharts({ result, zoom, sourceRows, fullRange, onShowRecorded, onResetZoom, provider, index, accountQuotas, quotaRefreshing = false, onRefreshQuota = null }) {
  const windows = result.quota?.windows || [];
  const isAg = provider?.key === "antigravity";
  const fetchError = index?.scan?.quota_fetch_error || "";
  // Magpie's reading names each Codex account, which the logs do not: the summary, and the charts below it, are then by account.
  const accounts = accountSummary(accountQuotas?.accounts, Date.parse(result.end), Date.now());
  const byAccount = Boolean(accounts);
  const [showGapBackground, setShowGapBackground] = useState(() => {
    try { return localStorage.getItem("codex-usage:quota-gap-background") === "true"; } catch { return false; }
  });
  useEffect(() => { try { localStorage.setItem("codex-usage:quota-gap-background", String(showGapBackground)); } catch {} }, [showGapBackground]);
  // The charts are folded under the summary and are put on the page only while opened.
  const [open, setOpen] = useState(false);
  const [detailFilter, setDetailFilter] = useState("all");
  const [compactCharts, setCompactCharts] = useState(() => {
    try { const saved = localStorage.getItem("codex-usage:quota-compact-charts"); return saved == null ? true : saved === "true"; } catch { return true; }
  });
  useEffect(() => { try { localStorage.setItem("codex-usage:quota-compact-charts", String(compactCharts)); } catch {} }, [compactCharts]);
  // While opened, each account's charts are read for the selected range, and read again while the page is on screen.
  const history = useAccountHistory(byAccount && open, fullRange?.start_ms, fullRange?.end_ms);
  // The charts follow the summary's order: by account where Magpie names them, else by plan as the logs do.
  const charts = useMemo(() => byAccount ? history.charts || [] : quotaChartOrder(windows), [byAccount, history.charts, windows]);
  const detailGroups = useMemo(() => {
    const map = new Map();
    for (const w of charts) {
      const key = `${w.plan_type || ""}:${w.label || ""}`;
      if (!map.has(key)) {
        const handle = w.label ? (w.label.includes("@") ? w.label.slice(0, w.label.indexOf("@")) : w.label) : "";
        map.set(key, { key, label: handle ? `${planLabel(w.plan_type)} ${handle}` : planLabel(w.plan_type), count: 0 });
      }
      map.get(key).count += 1;
    }
    return [...map.values()];
  }, [charts]);
  const activeDetailFilter = detailFilter === "all" || detailGroups.some(g => g.key === detailFilter) ? detailFilter : "all";
  const visibleCharts = activeDetailFilter === "all"
    ? charts
    : charts.filter(w => `${w.plan_type || ""}:${w.label || ""}` === activeDetailFilter);
  const windowCount = byAccount ? accounts.reduce((total, group) => total + group.windows.length, 0) : charts.length;
  if (!windows.length && !accounts) return <section className="usage-rank-card" aria-label="账户剩余额度"><div className="usage-rank-head"><h2>账户剩余额度</h2></div><p className="usage-rank-empty">{isAg
    ? (fetchError ? `暂未拉取到 Anti Gravity 账户额度（${fetchError}）。确认本机 agy 已登录且网络可用后点击“立即同步”重试；不会从 Token 用量换算百分比。`
      : "这个时间范围内还没有已保存的 Anti Gravity 额度快照。点击“立即同步”通过本机 agy usage 拉取后会自动显示；不会从 Token 用量换算百分比。")
    : "这个时间范围内没有可用的额度快照。日志中出现额度记录后会自动显示；不会从 Token 用量换算百分比。"}</p></section>;
  // What the opened details say: why no chart of Magpie's history can be drawn yet, or beside the charts that a failed later read left standing.
  const missing = !byAccount ? "" : !history.charts ? history.error || "正在读取 Magpie 的额度历史…"
    : charts.length ? history.error && `未能读取 Magpie 的额度历史（${history.error}），显示上次读到的。` || ""
    : history.error || "所选时间范围内没有 Magpie 读到的额度记录。";
  return <section className="usage-quota-section" aria-label="账户额度变化">
    <QuotaAccounts result={result} windows={windows} accounts={accounts} accountError={accountQuotas?.error} sourceRows={sourceRows} provider={provider} fetchError={fetchError} quotaRefreshing={quotaRefreshing} onRefreshQuota={onRefreshQuota} />
    {/* The details is open exactly while ``open`` says, also after a range without it took it off the page. */}
    {(byAccount || windows.length > 0) && <details className="usage-quota-details" open={open} onToggle={event => setOpen(event.currentTarget.open)}><summary>查看额度变化明细 · {windowCount} 个窗口</summary>
      {open && <>{missing && <p className={history.error ? "usage-quota-fetch-note" : "usage-quota-quiet"} role="status">{missing}</p>}
        {(detailGroups.length > 1 || charts.length > 1) && <div className="usage-quota-detail-bar">
          {detailGroups.length > 1 && <div className="usage-quota-detail-filter" role="group" aria-label="按账户或模型组筛选明细图">
            <button type="button" className={activeDetailFilter === "all" ? "is-active" : ""} aria-pressed={activeDetailFilter === "all"} onClick={() => setDetailFilter("all")}>全部 ({charts.length})</button>
            {detailGroups.map(group => <button key={group.key} type="button" className={activeDetailFilter === group.key ? "is-active" : ""} aria-pressed={activeDetailFilter === group.key} onClick={() => setDetailFilter(group.key)}>{group.label}</button>)}
          </div>}
          {charts.length > 1 && <div className="usage-quota-detail-tools"><Switch label="紧凑显示" checked={compactCharts} onChange={setCompactCharts} size="compact" /></div>}
        </div>}
        {visibleCharts.length > 0 && <div className={`usage-quota-detail-list${compactCharts && visibleCharts.length > 1 ? " is-compact" : ""}`}>{visibleCharts.map(window => <QuotaWindow key={window.key} window={window} result={result} zoom={zoom} sourceRows={sourceRows} threshold={result.quota?.gap_threshold_ms ?? 15 * 60_000}
          showGapBackground={showGapBackground} onGapBackgroundChange={setShowGapBackground} fullRange={fullRange} onShowRecorded={onShowRecorded} onResetZoom={onResetZoom} provider={provider} compact={compactCharts && visibleCharts.length > 1} />)}</div>}</>}
    </details>}
  </section>;
}
