// Excel-style result table: sort, search, per-column filters, 10 rows per page (TanStack Table v8).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getFacetedUniqueValues,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  type Column as TColumn,
  type FilterFn,
  type SortingFn,
} from "@tanstack/react-table";
import type { QueryResult } from "../types";
import { isNumericCol } from "../format";

const PAGE_SIZE = 10;
type Row = string[];

interface Props {
  result: QueryResult;
  header: (colName: string) => string;
  cell: (colIndex: number, raw: string) => string;
  /** Called with the rows left after search/filters (for Export CSV). */
  onFilteredRows?: (rows: Row[]) => void;
}

const num = (v: unknown) => (v === null || v === undefined || v === "" ? NaN : Number(v));

// Checkbox filter: keep rows whose value is one of the ticked values.
const inSet: FilterFn<Row> = (row, id, picked: string[]) =>
  !picked?.length || picked.includes(String(row.getValue(id) ?? ""));

// Number range filter: [min, max], either side may be empty.
const inRange: FilterFn<Row> = (row, id, [min, max]: [string, string]) => {
  const v = num(row.getValue(id));
  if (min !== "" && min !== undefined && !(v >= Number(min))) return false;
  if (max !== "" && max !== undefined && !(v <= Number(max))) return false;
  return true;
};

// Numbers sort as numbers ("845" after "137"), blanks last.
const numeric: SortingFn<Row> = (a, b, id) => {
  const x = num(a.getValue(id)), y = num(b.getValue(id));
  if (isNaN(x) && isNaN(y)) return 0;
  if (isNaN(x)) return 1;
  if (isNaN(y)) return -1;
  return x - y;
};

export default function DataTable({ result, header, cell, onFilteredRows }: Props) {
  const [sorting, setSorting] = useState<{ id: string; desc: boolean }[]>([]);
  const [globalFilter, setGlobalFilter] = useState("");
  const [columnFilters, setColumnFilters] = useState<{ id: string; value: unknown }[]>([]);
  const [openFilter, setOpenFilter] = useState<{ id: string; top: number; left: number } | null>(null);

  const columns = useMemo(() => {
    const h = createColumnHelper<Row>();
    return result.columns.map((c, ci) => {
      const numeric_ = isNumericCol(c);
      return h.accessor((r) => r[ci], {
        id: String(ci),
        header: header(c.name),
        cell: (info) => cell(ci, info.getValue() as string),
        meta: { numeric: numeric_ },
        filterFn: numeric_ ? inRange : inSet,
        sortingFn: numeric_ ? numeric : "alphanumeric",
        sortUndefined: "last",
      });
    });
  }, [result, header, cell]);

  const table = useReactTable({
    data: result.rows,
    columns,
    state: { sorting, globalFilter, columnFilters },
    onSortingChange: setSorting as never,
    onGlobalFilterChange: setGlobalFilter,
    onColumnFiltersChange: setColumnFilters as never,
    // Search matches what the user sees (e.g. "Maui" or "44.2%") as well as the raw value.
    globalFilterFn: (row, id, q: string) => {
      const raw = String(row.getValue(id) ?? "");
      const shown = cell(Number(id), raw);
      const needle = q.toLowerCase();
      return raw.toLowerCase().includes(needle) || shown.toLowerCase().includes(needle);
    },
    getColumnCanGlobalFilter: () => true,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getFacetedUniqueValues: getFacetedUniqueValues(),
    getPaginationRowModel: getPaginationRowModel(),
    initialState: { pagination: { pageIndex: 0, pageSize: PAGE_SIZE } },
    autoResetPageIndex: true,
  });

  const closeFilter = useCallback(() => setOpenFilter(null), []);
  const filtered = table.getPrePaginationRowModel().rows;
  useEffect(() => {
    onFilteredRows?.(filtered.map((r) => r.original));
  }, [filtered, onFilteredRows]);

  const total = filtered.length;
  const { pageIndex } = table.getState().pagination;
  const from = total === 0 ? 0 : pageIndex * PAGE_SIZE + 1;
  const to = Math.min(total, (pageIndex + 1) * PAGE_SIZE);
  const anyFilter = globalFilter !== "" || columnFilters.length > 0;

  return (
    <div className="dt">
      <div className="dt-toolbar">
        <div className="dt-search">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
          </svg>
          <input
            value={globalFilter}
            onChange={(e) => setGlobalFilter(e.target.value)}
            placeholder="Search this table"
            aria-label="Search this table"
          />
        </div>
        {anyFilter && (
          <button className="dt-clear" onClick={() => { setGlobalFilter(""); setColumnFilters([]); }}>
            Clear filters
          </button>
        )}
        {sorting.length > 0 && (
          <button className="dt-clear" onClick={() => setSorting([])}>
            Clear sort
          </button>
        )}
      </div>

      <div style={{ overflowX: "auto" }}>
        <table className="result-table">
          <thead>
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((h) => {
                  const sorted = h.column.getIsSorted();
                  const filtered_ = h.column.getIsFiltered();
                  return (
                    <th key={h.id} aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : "none"}>
                      <div className="dt-th">
                        <button className="dt-sort" onClick={h.column.getToggleSortingHandler()}
                          title="Sort">
                          {flexRender(h.column.columnDef.header, h.getContext())}
                          <span className={`dt-arrow ${sorted ? "on" : ""}`}>
                            {sorted === "asc" ? "▲" : sorted === "desc" ? "▼" : "↕"}
                          </span>
                        </button>
                        <button
                          className={`dt-filter-btn ${filtered_ ? "on" : ""}`}
                          aria-label={`Filter ${h.column.columnDef.header as string}`}
                          onClick={(e) => {
                            const r = e.currentTarget.getBoundingClientRect();
                            setOpenFilter(openFilter?.id === h.id ? null
                              : { id: h.id, top: r.bottom + 6, left: Math.min(r.left, window.innerWidth - 296) });
                          }}
                        >
                          <svg width="16" height="16" viewBox="0 0 24 24" fill={filtered_ ? "currentColor" : "none"}
                            stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
                            <path d="M3 4h18l-7 8v6l-4 2v-8z" />
                          </svg>
                        </button>
                        {openFilter?.id === h.id && (
                          <FilterPopover column={h.column} cell={cell} at={openFilter} onClose={closeFilter} />
                        )}
                      </div>
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((r, i, pageRows) => {
              // Merged-cell look: show a repeated first-column value once per group.
              // Only while rows sit together (unsorted, or sorted by that column); always shown at a page top.
              const first = String(r.original[0] ?? "");
              const prev = i > 0 ? String(pageRows[i - 1].original[0] ?? "") : null;
              const grouping = sorting.length === 0 || sorting[0].id === "0";
              const repeat = grouping && prev === first;
              const newGroup = grouping && prev !== null && prev !== first;
              return (
                <tr key={r.id} className={newGroup ? "dt-group-start" : undefined}>
                  {r.getVisibleCells().map((c, ci) => (
                    <td key={c.id}>
                      {ci === 0 && repeat ? null : flexRender(c.column.columnDef.cell, c.getContext())}
                    </td>
                  ))}
                </tr>
              );
            })}
            {total === 0 && (
              <tr><td colSpan={columns.length} className="dt-empty">No rows match your search or filters.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {(total > PAGE_SIZE || anyFilter || result.truncated) && (
        <div className="dt-pager">
          <span>
            {total === 0 ? "0 rows" : `Showing ${from}–${to} of ${total.toLocaleString("en-US")}`}
            {anyFilter && total !== result.rows.length && ` (filtered from ${result.rows.length.toLocaleString("en-US")})`}
          </span>
          {total > PAGE_SIZE && (
            <div className="dt-pager-btns">
              <button className="result-action-btn" onClick={() => table.previousPage()}
                disabled={!table.getCanPreviousPage()}>‹ Prev</button>
              <span>Page {pageIndex + 1} of {table.getPageCount()}</span>
              <button className="result-action-btn" onClick={() => table.nextPage()}
                disabled={!table.getCanNextPage()}>Next ›</button>
            </div>
          )}
        </div>
      )}
      {result.truncated && (
        <div className="dt-note">
          Only the first {result.rows.length.toLocaleString("en-US")} of {result.row_count.toLocaleString("en-US")} rows
          came back. Ask a narrower question to see the rest.
        </div>
      )}
    </div>
  );
}

function FilterPopover({ column, cell, at, onClose }: {
  column: TColumn<Row, unknown>;
  cell: (colIndex: number, raw: string) => string;
  at: { top: number; left: number };
  onClose: () => void;
}) {
  const style = { top: at.top, left: Math.max(8, at.left) };
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    // Defer so the click that opened it doesn't close it.
    const t = setTimeout(() => document.addEventListener("mousedown", away));
    document.addEventListener("keydown", esc);
    // It's pinned to the screen, so close it when the page scrolls under it.
    const scroll = (e: Event) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    window.addEventListener("scroll", scroll, true);
    return () => {
      clearTimeout(t); document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc); window.removeEventListener("scroll", scroll, true);
    };
  }, [onClose]);

  const numeric = (column.columnDef.meta as { numeric?: boolean })?.numeric;
  const ci = Number(column.id);

  if (numeric) {
    const [min, max] = (column.getFilterValue() as [string, string]) ?? ["", ""];
    const set = (lo: string, hi: string) => column.setFilterValue(lo === "" && hi === "" ? undefined : [lo, hi]);
    return (
      <div className="dt-pop" ref={ref} style={style}>
        <div className="dt-pop-title">Show values between</div>
        <div className="dt-range">
          <input type="number" placeholder="Min" value={min} onChange={(e) => set(e.target.value, max)} autoFocus />
          <span>and</span>
          <input type="number" placeholder="Max" value={max} onChange={(e) => set(min, e.target.value)} />
        </div>
        {column.getIsFiltered() && <button className="dt-clear" onClick={() => column.setFilterValue(undefined)}>Clear</button>}
      </div>
    );
  }

  // Distinct values in this column with counts, sorted A–Z by what's shown.
  const facets = [...column.getFacetedUniqueValues().entries()]
    .map(([v, n]) => ({ raw: String(v ?? ""), label: cell(ci, String(v ?? "")), n }))
    .sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true }));
  const picked = (column.getFilterValue() as string[]) ?? [];
  const toggle = (raw: string) => {
    const next = picked.includes(raw) ? picked.filter((p) => p !== raw) : [...picked, raw];
    column.setFilterValue(next.length ? next : undefined);
  };

  return (
    <div className="dt-pop" ref={ref} style={style}>
      <div className="dt-pop-title">Show only</div>
      <div className="dt-checks">
        {facets.map((f) => (
          <label key={f.raw} className="dt-check">
            <input type="checkbox" checked={picked.includes(f.raw)} onChange={() => toggle(f.raw)} />
            <span>{f.label}</span>
            <span className="dt-count">{f.n}</span>
          </label>
        ))}
      </div>
      {picked.length > 0 && <button className="dt-clear" onClick={() => column.setFilterValue(undefined)}>Clear</button>}
    </div>
  );
}
