// Draws a result as a chart. Claude decides WHAT to draw (type, measure, grouping, orientation,
// names) via a ChartSpec; this file makes it look the same every time (labels, numbers, colors).

import { useState, useRef } from "react";
import {
  BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip, Legend, ResponsiveContainer,
} from "recharts";
import type { ChartSpec, QueryResult } from "../types";
import {
  cleanCategories, formatTick, formatValue, humanize, looksPercent, SERIES_COLORS,
} from "../format";

const MAX_SERIES = SERIES_COLORS.length;
const INK_MUTED = "#5A606A";
const GRID = "#E3E3DD";

// ── Which chart (Claude's spec, or a simple fallback for older answers) ─────

/** The chart to draw for this result, or null when a chart would add nothing. */
export function resolveSpec(result: QueryResult, spec?: ChartSpec): ChartSpec | null {
  if (result.rows.length < 2) return null;
  // Only draw what Claude planned; no plan = no chart (the old automatic guess made bad charts).
  if (spec) {
    if (spec.type === "none") return null;
    // A heatmap needs a second category; without one, draw bars instead.
    if (spec.type === "heatmap" && !result.columns.some((c) => c.name === spec.series)) {
      return { ...spec, type: "bar" };
    }
    return spec;
  }
  return null;
}

// ── Data shaping ────────────────────────────────────────────────────────────

/** Sort grade-like values numerically (PK, K, 1, 2 …), otherwise keep text order. */
function uniqueSorted(values: string[]): string[] {
  const grade = (v: string): number | null => {
    const u = (v ?? "").trim().toUpperCase();
    if (["PK", "PRE-K", "P4", "P3"].includes(u)) return -1;
    if (["K", "KG", "KINDERGARTEN"].includes(u)) return 0;
    const n = parseFloat(u);
    return isNaN(n) ? null : n;
  };
  return [...new Set(values)].sort((a, b) => {
    const na = grade(a), nb = grade(b);
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return a.localeCompare(b);
  });
}

interface Shaped {
  data: Record<string, string | number>[];
  keys: string[];        // one per bar/line series, already human-readable
  rawByLabel: Map<string, string>;
}

function shape(result: QueryResult, spec: ChartSpec): Shaped {
  const { columns, rows } = result;
  const col = (name: string) => columns.findIndex((c) => c.name === name);
  const xi = col(spec.x);
  const xClean = cleanCategories(rows.map((r) => r[xi]));
  const rawByLabel = new Map<string, string>();
  const order: string[] = [];
  const byX = new Map<string, Record<string, string | number>>();
  const rowFor = (raw: string) => {
    if (!byX.has(raw)) {
      const label = xClean.get(raw) ?? raw;
      rawByLabel.set(label, raw);
      byX.set(raw, { x: label });
      order.push(raw);
    }
    return byX.get(raw)!;
  };

  let keys: string[];
  if (spec.series && col(spec.series) >= 0) {
    // Long format -> one series per value of the grouping column.
    const si = col(spec.series);
    const yi = col(spec.y[0]);
    const sClean = cleanCategories(rows.map((r) => r[si]));
    for (const r of rows) rowFor(r[xi])[sClean.get(r[si]) ?? r[si]] = parseFloat(r[yi]) || 0;
    keys = uniqueSorted(rows.map((r) => sClean.get(r[si]) ?? r[si]));
  } else {
    const ys = spec.y.filter((n) => col(n) >= 0);
    keys = ys.map((n) => humanize(n, spec.labels));
    for (const r of rows) {
      const obj = rowFor(r[xi]);
      ys.forEach((n, k) => { obj[keys[k]] = parseFloat(r[col(n)]) || 0; });
    }
  }

  // Too many series to tell apart: keep the biggest ones.
  if (keys.length > MAX_SERIES) {
    const total = (k: string) => order.reduce((s, x) => s + (Number(byX.get(x)![k]) || 0), 0);
    keys = [...keys].sort((a, b) => total(b) - total(a)).slice(0, MAX_SERIES);
  }

  let data = order.map((x) => byX.get(x)!);
  if (spec.sort === "asc" || spec.sort === "desc") {
    const sum = (d: Record<string, string | number>) => keys.reduce((s, k) => s + (Number(d[k]) || 0), 0);
    data = [...data].sort((a, b) => (spec.sort === "asc" ? sum(a) - sum(b) : sum(b) - sum(a)));
  }
  return { data, keys, rawByLabel };
}

// ── Chart ───────────────────────────────────────────────────────────────────

interface Props {
  result: QueryResult;
  spec: ChartSpec;
}

// ── Chart type picker ───────────────────────────────────────────────────────

type ChartType = Exclude<ChartSpec["type"], "none">;
const TYPE_LABELS: Record<ChartType, string> = {
  bar: "Bars", grouped_bar: "Grouped bars", stacked_bar: "Stacked", line: "Lines", heatmap: "Heatmap",
};

/** Can values be added up into a total? (counts, money — not averages, scores or rates) */
function additive(result: QueryResult, spec: ChartSpec): boolean {
  if (spec.unit === "count" || spec.unit === "currency") return true;
  if (spec.unit) return false;
  return !spec.y.some((n) => looksPercent(n) || /(avg|average|mean|median|score|rate)/i.test(n));
}

/** Chart types that honestly fit this result, Claude's pick first. */
export function chartOptions(result: QueryResult, spec: ChartSpec): ChartType[] {
  const hasSeries = !!spec.series && result.columns.some((c) => c.name === spec.series);
  const multi = hasSeries || spec.y.length > 1;
  const timeLike = /(year|date|month|quarter|term|semester|week|day|period)/i.test(spec.x);
  const opts: ChartType[] = multi ? ["grouped_bar"] : ["bar"];
  if (multi && additive(result, spec)) opts.push("stacked_bar");
  if (hasSeries && spec.y.length >= 1) opts.push("heatmap");
  // Lines suit time; across unordered categories they go last.
  if (timeLike) opts.unshift("line"); else opts.push("line");
  const claude = (spec.type === "bar" && multi ? "grouped_bar" : spec.type) as ChartType;
  return opts.includes(claude) ? [claude, ...opts.filter((o) => o !== claude)] : opts;
}

/** Same rule the bar chart uses when Claude didn't fix the orientation. */
function autoHorizontal(result: QueryResult, spec: ChartSpec): boolean {
  if (spec.orientation) return spec.orientation === "horizontal";
  const { data } = shape(result, spec);
  const maxLabel = Math.max(...data.map((d) => String(d.x).length), 1);
  return maxLabel > 18 || data.length > 8;
}

export default function ResultChart({ result, spec }: Props) {
  const options = chartOptions(result, spec);
  const [type, setType] = useState<ChartType>(options[0]);
  const [flipped, setFlipped] = useState(false);
  const isBar = type === "bar" || type === "grouped_bar" || type === "stacked_bar";
  const base: ChartSpec = { ...spec, type };
  const horizontal = autoHorizontal(result, base) !== flipped;
  const effective: ChartSpec = isBar ? { ...base, orientation: horizontal ? "horizontal" : "vertical" } : base;

  return (
    <div>
      {(options.length > 1 || isBar) && (
        <div className="chart-picker" role="group" aria-label="Chart type">
          {options.length > 1 && options.map((o, i) => (
            <button key={o} className={`chart-picker-btn ${o === type ? "active" : ""}`}
              aria-pressed={o === type} onClick={() => setType(o)}
              title={i === 0 ? "Claude's pick" : undefined}>
              {TYPE_LABELS[o]}
            </button>
          ))}
          {isBar && (
            <button className="chart-picker-btn chart-picker-flip" onClick={() => setFlipped((f) => !f)}
              title="Switch between vertical and horizontal bars">
              ⇄ Flip
            </button>
          )}
        </div>
      )}
      <ChartBody result={result} spec={effective} />
    </div>
  );
}

function ChartBody({ result, spec }: Props) {
  if (spec.type === "heatmap") return <Heatmap result={result} spec={spec} />;

  const { data, keys } = shape(result, spec);
  const unit = spec.unit ?? (looksPercent(spec.y[0]) ? "percent" : undefined);
  const multi = keys.length > 1;
  const color = (i: number) => SERIES_COLORS[i % SERIES_COLORS.length];
  const tooltip = (
    <Tooltip
      formatter={(v) => formatValue(String(v), unit)}
      contentStyle={{ borderRadius: 8, border: `1px solid ${GRID}`, fontSize: 13 }}
    />
  );
  const legend = multi ? <Legend wrapperStyle={{ fontSize: 13 }} /> : null;
  const maxLabel = Math.max(...data.map((d) => String(d.x).length), 1);
  const tick = { fontSize: 12, fill: INK_MUTED };

  const header = (
    <div style={{ display: "flex", flexDirection: "column", gap: 2, marginBottom: 12 }}>
      {spec.title && <strong style={{ fontSize: 15 }}>{spec.title}</strong>}
      {(spec.y_label || !multi) && (
        <span style={{ fontSize: 13, color: INK_MUTED }}>
          {spec.y_label ?? humanize(spec.y[0], spec.labels)}
        </span>
      )}
    </div>
  );

  if (spec.type === "line") {
    // Show every time label when they fit; rotate them when there are many.
    const rotate = data.length > 8 || maxLabel * data.length > 90;
    return (
      <div>
        {header}
        <ResponsiveContainer width="100%" height={340}>
          <LineChart data={data} margin={{ top: 5, right: 24, bottom: 5, left: 8 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={GRID} />
            <XAxis dataKey="x" tick={tick} interval={data.length > 24 ? "preserveStartEnd" : 0}
              angle={rotate ? -35 : 0} textAnchor={rotate ? "end" : "middle"} height={rotate ? 60 : 30} />
            <YAxis tick={tick} tickFormatter={(v) => formatTick(v, unit)} width={56} />
            {tooltip}
            {legend}
            {keys.map((k, i) => (
              <Line key={k} type="monotone" dataKey={k} stroke={color(i)} strokeWidth={2} dot={{ r: 4 }} />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
    );
  }

  // Bars (single, grouped or stacked), vertical or horizontal.
  const stacked = spec.type === "stacked_bar";
  const horizontal = spec.orientation === "horizontal" || (spec.orientation !== "vertical" && (maxLabel > 18 || data.length > 8));
  const perRow = stacked || !multi ? 36 : keys.length * 16 + 20;
  const radius = (i: number): [number, number, number, number] | undefined =>
    stacked ? (i === keys.length - 1 ? (horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0]) : undefined)
      : horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0];
  const bars = keys.map((k, i) => (
    <Bar key={k} dataKey={k} fill={color(i)} stackId={stacked ? "s" : undefined} radius={radius(i)} maxBarSize={48} />
  ));

  if (horizontal) {
    const labelWidth = Math.min(240, Math.max(80, maxLabel * 7 + 16));
    return (
      <div>
        {header}
        <ResponsiveContainer width="100%" height={Math.max(160, data.length * perRow + 70)}>
          <BarChart data={data} layout="vertical" margin={{ top: 5, right: 24, bottom: 5, left: 8 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={GRID} horizontal={false} />
            <XAxis type="number" tick={tick} tickFormatter={(v) => formatTick(v, unit)} />
            <YAxis type="category" dataKey="x" tick={tick} width={labelWidth} interval={0} />
            {tooltip}
            {legend}
            {bars}
          </BarChart>
        </ResponsiveContainer>
      </div>
    );
  }

  const rotate = maxLabel * data.length > 80;
  return (
    <div>
      {header}
      <ResponsiveContainer width="100%" height={340}>
        <BarChart data={data} margin={{ top: 5, right: 24, bottom: 5, left: 8 }}>
          <CartesianGrid strokeDasharray="3 3" stroke={GRID} vertical={false} />
          <XAxis dataKey="x" tick={tick} interval={0} angle={rotate ? -35 : 0}
            textAnchor={rotate ? "end" : "middle"} height={rotate ? Math.min(110, maxLabel * 6 + 24) : 30} />
          <YAxis tick={tick} tickFormatter={(v) => formatTick(v, unit)} width={56} />
          {tooltip}
          {legend}
          {bars}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

// ── Heatmap ─────────────────────────────────────────────────────────────────

function interpolateColor(t: number): string {
  // Light teal -> brand teal (single-hue sequential scale).
  const r = Math.round(227 + (11 - 227) * t);
  const g = Math.round(241 + (110 - 241) * t);
  const b = Math.round(240 + (110 - 240) * t);
  return `rgb(${r},${g},${b})`;
}

interface TooltipData {
  rowLabel: string;
  colLabel: string;
  values: { name: string; value: string }[];
  x: number;
  y: number;
}

function Heatmap({ result, spec }: Props) {
  const { columns, rows } = result;
  const [colorBy, setColorBy] = useState(0);
  const [tooltip, setTooltip] = useState<TooltipData | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const col = (name: string) => columns.findIndex((c) => c.name === name);
  const rowIdx = col(spec.x);           // Claude puts the dimension with more values on the rows
  const colIdx = col(spec.series ?? "");
  const valueIdxs = spec.y.map(col).filter((i) => i >= 0);
  const unitFor = (i: number) => spec.unit ?? (looksPercent(columns[i].name) ? "percent" : undefined);
  const name = (i: number) => humanize(columns[i].name, spec.labels);

  const rowClean = cleanCategories(rows.map((r) => r[rowIdx]));
  const colClean = cleanCategories(rows.map((r) => r[colIdx]));
  const rowValues = uniqueSorted(rows.map((r) => r[rowIdx]));
  const colValues = uniqueSorted(rows.map((r) => r[colIdx]));

  const colorIdx = valueIdxs[colorBy] ?? valueIdxs[0];
  const lookup = new Map<string, string[]>();
  let minVal = Infinity, maxVal = -Infinity;
  for (const row of rows) {
    lookup.set(`${row[rowIdx]}|${row[colIdx]}`, row);
    const v = parseFloat(row[colorIdx]) || 0;
    minVal = Math.min(minVal, v);
    maxVal = Math.max(maxVal, v);
  }
  const range = maxVal - minVal || 1;

  const showTooltip = (rv: string, cv: string, e: React.MouseEvent) => {
    const row = lookup.get(`${rv}|${cv}`);
    if (!row || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    setTooltip({
      rowLabel: rowClean.get(rv) ?? rv,
      colLabel: colClean.get(cv) ?? cv,
      values: valueIdxs.map((i) => ({ name: name(i), value: formatValue(row[i], unitFor(i)) })),
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    });
  };

  return (
    <div className="heatmap-container" ref={containerRef}>
      {spec.title && <strong style={{ fontSize: 15, display: "block", marginBottom: 8 }}>{spec.title}</strong>}
      <div className="heatmap-controls">
        {valueIdxs.length > 1 && (
          <div className="heatmap-metric-picker">
            <span className="heatmap-picker-label">Color by</span>
            <select value={colorBy} onChange={(e) => setColorBy(Number(e.target.value))} className="heatmap-select">
              {valueIdxs.map((i, k) => <option key={i} value={k}>{name(i)}</option>)}
            </select>
          </div>
        )}
        <div className="heatmap-legend">
          <span className="heatmap-legend-label">{name(colorIdx)}</span>
          <div className="heatmap-gradient">
            <span>{formatValue(String(minVal), unitFor(colorIdx))}</span>
            <div className="heatmap-gradient-bar" />
            <span>{formatValue(String(maxVal), unitFor(colorIdx))}</span>
          </div>
        </div>
      </div>

      <div className="heatmap-scroll">
        <table className="heatmap-table">
          <thead>
            <tr>
              <th className="heatmap-corner">{name(rowIdx)} \ {name(colIdx)}</th>
              {colValues.map((c) => <th key={c} className="heatmap-col-header">{colClean.get(c) ?? c}</th>)}
            </tr>
          </thead>
          <tbody>
            {rowValues.map((rv) => (
              <tr key={rv}>
                <th className="heatmap-row-header">{rowClean.get(rv) ?? rv}</th>
                {colValues.map((cv) => {
                  const row = lookup.get(`${rv}|${cv}`);
                  if (!row) return <td key={cv} className="heatmap-cell heatmap-empty">—</td>;
                  const t = ((parseFloat(row[colorIdx]) || 0) - minVal) / range;
                  return (
                    <td
                      key={cv}
                      className="heatmap-cell"
                      style={{ backgroundColor: interpolateColor(t), color: t > 0.55 ? "#FFFFFF" : "#15181C" }}
                      onMouseEnter={(e) => showTooltip(rv, cv, e)}
                      onMouseMove={(e) => {
                        if (!containerRef.current) return;
                        const rect = containerRef.current.getBoundingClientRect();
                        setTooltip((p) => (p ? { ...p, x: e.clientX - rect.left, y: e.clientY - rect.top } : null));
                      }}
                      onMouseLeave={() => setTooltip(null)}
                    >
                      {valueIdxs.map((i, k) => (
                        <span key={i} className={k === 0 ? "heatmap-value" : "heatmap-secondary"}>
                          {formatValue(row[i], unitFor(i))}
                        </span>
                      ))}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {tooltip && (
        <div className="heatmap-tooltip" style={{ left: tooltip.x + 12, top: tooltip.y - 8 }}>
          <div className="heatmap-tooltip-header">
            {name(rowIdx)}: <strong>{tooltip.rowLabel}</strong> &nbsp;·&nbsp; {name(colIdx)}: <strong>{tooltip.colLabel}</strong>
          </div>
          {tooltip.values.map((v) => (
            <div key={v.name} className="heatmap-tooltip-row">
              <span className="heatmap-tooltip-name">{v.name}</span>
              <span className="heatmap-tooltip-val">{v.value}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
