// Browser-side clean-up shared by the chart and the table: readable names, tidy labels, formatted values.

import { format as formatSql } from "sql-formatter";
import type { ChartSpec, Column } from "./types";

export type Unit = ChartSpec["unit"];

const NUMERIC_TYPES = new Set(["INT", "LONG", "BIGINT", "DOUBLE", "FLOAT", "DECIMAL", "SHORT", "TINYINT"]);

export function isNumericCol(c: Column): boolean {
  return NUMERIC_TYPES.has((c.type || "").toUpperCase().replace(/\(.*\)/, ""));
}

/** Column whose name says it's a percentage (used when Claude gave no unit). */
export function looksPercent(name: string): boolean {
  return /(^|_)(pct|percent|percentage|rate|share)(_|$)/i.test(name);
}

/** "avg_latest_sat_total_score" -> "Avg latest SAT total score" (Claude's labels win when given). */
export function humanize(name: string, labels?: Record<string, string>): string {
  if (labels?.[name]) return labels[name];
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[_\s]+/).filter(Boolean);
  const out = words.map((w) => {
    const u = w.toUpperCase();
    if (["SAT", "ID", "GPA", "KS", "ACT"].includes(u)) return u;
    if (u === "PCT") return "%";
    if (u === "AVG") return "Avg";
    if (u === "NUM") return "Number of";
    return w.toLowerCase();
  });
  const s = out.join(" ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Format one value for display: thousands separators, no stray ".0", % when it's a percentage. */
export function formatValue(raw: string | null | undefined, unit?: Unit, colName?: string): string {
  if (raw === null || raw === undefined || raw === "") return "—";
  const n = Number(raw);
  if (!isFinite(n) || /^\s*$/.test(raw)) return raw;
  // Years (and IDs/codes) are labels, not quantities: no "2,009".
  if (colName && /(year|yr|_id$|^id$|code)/i.test(colName) && Number.isInteger(n)) return String(n);
  const percent = unit === "percent" || (!unit && colName !== undefined && looksPercent(colName));
  const decimals = Number.isInteger(n) ? 0 : Math.abs(n) >= 100 && !percent ? 0 : 1;
  const text = n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: decimals });
  if (percent) return `${text}%`;
  if (unit === "currency") return `$${text}`;
  return text;
}

/** Pretty-print Genie's one-line SQL so it's readable. */
export function prettySql(sql: string): string {
  try {
    return formatSql(sql, { language: "spark", keywordCase: "upper", tabWidth: 2 });
  } catch {
    return sql;
  }
}

/** Short tick label for an axis (e.g. 12,400 -> 12.4k). */
export function formatTick(n: number, unit?: Unit): string {
  const abs = Math.abs(n);
  const text = abs >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M`
    : abs >= 10_000 ? `${+(n / 1_000).toFixed(1)}k`
    : n.toLocaleString("en-US", { maximumFractionDigits: 1 });
  if (unit === "percent") return `${text}%`;
  if (unit === "currency") return `$${text}`;
  return text;
}

function titleCaseIfShouting(s: string): string {
  if (s !== s.toUpperCase() || !/[A-Z]{3,}/.test(s)) return s;
  return s.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

/**
 * Tidy a set of category labels together: drop a prefix they all share
 * ("KAMEHAMEHA SCHOOLS: MAUI CAMPUS" -> "Maui Campus") and stop the all-caps shouting.
 * Returns a lookup raw -> clean.
 */
export function cleanCategories(values: string[]): Map<string, string> {
  const uniq = [...new Set(values.map((v) => v ?? ""))];
  let prefix = "";
  if (uniq.length > 1) {
    // Longest common prefix that ends at a separator (": ", " - ", " | ").
    let p = uniq[0];
    for (const v of uniq) while (!v.startsWith(p)) p = p.slice(0, -1);
    const cut = Math.max(
      p.lastIndexOf(": ") >= 0 ? p.lastIndexOf(": ") + 2 : 0,
      p.lastIndexOf(" - ") >= 0 ? p.lastIndexOf(" - ") + 3 : 0,
      p.lastIndexOf(" | ") >= 0 ? p.lastIndexOf(" | ") + 3 : 0,
    );
    prefix = p.slice(0, cut);
  }
  const map = new Map<string, string>();
  for (const v of uniq) {
    const stripped = prefix && v.length > prefix.length ? v.slice(prefix.length) : v;
    map.set(v, titleCaseIfShouting(stripped.trim()) || v);
  }
  return map;
}

/** Categorical colors in fixed order (validated for colour-blind separation). Series N always gets slot N. */
export const SERIES_COLORS = ["#0a9396", "#eb6834", "#2a78d6", "#eda100", "#e87ba4", "#6250d6"];
