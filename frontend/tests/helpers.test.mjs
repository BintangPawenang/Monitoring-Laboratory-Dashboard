import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDatePresetRange,
  buildTableSchemaSig,
  buildWorkspaceUrl,
  computeActivityPollMs,
  computeChartDomain,
  computeVirtualWindow,
  detectMixedUnitsInRows,
  escapeCsvCell,
  formatAgeSeconds,
  formatCellValue,
  formatDeltaBadge,
  formatMetricNumber,
  formatRelativeDuration,
  getAllowedWorkspaceTabs,
  getColumnFilterKind,
  getSemanticStatus,
  parseSortSpecs,
  parseWorkspaceUrl,
  rankNumericMetricColumns,
  sanitizeFilters,
  serializeSortSpecs,
  validateActivityDateRange
} from "../app/lib/helpers.mjs";

test("formatAgeSeconds only flags ages past 5 minutes and formats units cleanly", () => {
  assert.equal(formatAgeSeconds(null), null);
  assert.equal(formatAgeSeconds(undefined), null);
  assert.equal(formatAgeSeconds(300), null);
  assert.equal(formatAgeSeconds(360), "6 menit");
  assert.equal(formatAgeSeconds(7200), "2 jam");
  assert.equal(formatAgeSeconds(172800), "2 hari");
  assert.equal(formatRelativeDuration(45), "45 dtk");
  assert.equal(formatRelativeDuration(360), "6 menit");
  assert.equal(formatRelativeDuration(7200), "2 jam");
});

test("escapeCsvCell neutralizes CSV formula injection and quotes special characters", () => {
  assert.equal(escapeCsvCell(null), '""');
  assert.equal(escapeCsvCell("normal text"), '"normal text"');
  assert.equal(escapeCsvCell('quote "here"'), '"quote ""here"""');
  assert.equal(escapeCsvCell("=CMD|'/C calc'!A0"), `"'=CMD|'/C calc'!A0"`);
  assert.equal(escapeCsvCell("  +1+1"), `"'  +1+1"`);
  assert.equal(escapeCsvCell("@SUM(A1:A2)"), `"'@SUM(A1:A2)"`);
  assert.equal(escapeCsvCell("-2+3"), `"'-2+3"`);
});

test("formatCellValue and getSemanticStatus classify table cell values consistently", () => {
  assert.equal(formatCellValue(null), null);
  assert.equal(formatCellValue(""), "");
  assert.equal(formatCellValue({ ok: true }), '{"ok":true}');
  assert.equal(formatCellValue(123), "123");
  assert.equal(getSemanticStatus("TIDAK LOLOS"), "fail");
  assert.equal(getSemanticStatus("  Offline "), "fail");
  assert.equal(getSemanticStatus("Lolos"), "pass");
  assert.equal(getSemanticStatus("normal"), "pass");
  assert.equal(getSemanticStatus("Dalam batas toleransi"), "pass");
  assert.equal(getSemanticStatus("Aktif"), "pass");
  assert.equal(getSemanticStatus("sample"), null);
});

test("rankNumericMetricColumns avoids ID/FK columns and selects measurement columns", () => {
  const pengukuranCols = [
    { COLUMN_NAME: "id_pengukuran", DATA_TYPE: "bigint", COLUMN_KEY: "PRI" },
    { COLUMN_NAME: "id_pengguna", DATA_TYPE: "int", COLUMN_KEY: "MUL" },
    { COLUMN_NAME: "id_parameter", DATA_TYPE: "int", COLUMN_KEY: "MUL" },
    { COLUMN_NAME: "nilai_pengukuran", DATA_TYPE: "float", COLUMN_KEY: "" }
  ];
  const ranked = rankNumericMetricColumns(pengukuranCols, []);
  assert.equal(ranked.defaultColumn, "nilai_pengukuran");
  assert.equal(ranked.hasMeasurementColumns, true);

  const idOnlyCols = [
    { COLUMN_NAME: "id_pengguna", DATA_TYPE: "int", COLUMN_KEY: "PRI" },
    { COLUMN_NAME: "tahun_beli", DATA_TYPE: "int", COLUMN_KEY: "" }
  ];
  const rankedIds = rankNumericMetricColumns(idOnlyCols, []);
  assert.equal(rankedIds.defaultColumn, null);
  assert.equal(rankedIds.hasMeasurementColumns, false);
});

test("detectMixedUnitsInRows identifies multi-parameter mixing and single-unit views", () => {
  const cols = [{ COLUMN_NAME: "id_parameter" }, { COLUMN_NAME: "nilai_pengukuran" }];
  const mixed = detectMixedUnitsInRows(
    [
      { id_parameter: 1, nilai_pengukuran: 25.4 },
      { id_parameter: 2, nilai_pengukuran: 55.1 }
    ],
    cols
  );
  assert.equal(mixed.mixed, true);
  assert.equal(mixed.column, "id_parameter");
  assert.equal(mixed.distinctCount, 2);

  const homogeneous = detectMixedUnitsInRows(
    [
      { id_parameter: 1, nilai_pengukuran: 25.4 },
      { id_parameter: 1, nilai_pengukuran: 26.0 }
    ],
    cols
  );
  assert.equal(homogeneous.mixed, false);
  assert.equal(homogeneous.unitValue, "1");
  assert.equal(formatMetricNumber(31.799999), "31.8");
});

test("buildTableSchemaSig distinguishes different tables even when columns are identical", () => {
  const cols = [{ COLUMN_NAME: "id" }, { COLUMN_NAME: "value" }, { COLUMN_NAME: "created_at" }];
  const sigA = buildTableSchemaSig(10, "sensor_line_a", cols);
  const sigB = buildTableSchemaSig(11, "sensor_line_b", cols);
  assert.notEqual(sigA, sigB);
});

test("computeActivityPollMs respects pause/manual (0) and honors longer topbar intervals", () => {
  assert.equal(computeActivityPollMs(0), 0);
  assert.equal(computeActivityPollMs(3000), 9000);
  assert.equal(computeActivityPollMs(10000), 10000);
  assert.equal(computeActivityPollMs(30000), 30000);
});

test("validateActivityDateRange rejects inverted date ranges", () => {
  assert.notEqual(validateActivityDateRange("2026-12-10", "2026-11-01"), "");
  assert.equal(validateActivityDateRange("2026-11-01", "2026-11-01"), "");
  assert.equal(validateActivityDateRange("2026-11-01", ""), "");
});

test("parseWorkspaceUrl and buildWorkspaceUrl preserve valid explorer parameters including filters and multi-sort", () => {
  const allowedTabs = ["overview", "databases", "connections"];
  const built = buildWorkspaceUrl("/", {
    tab: "databases",
    selectedDb: { id: 5 },
    selectedTable: { id: 12 },
    page: 2,
    limit: 100,
    appliedTableSearch: "PT001",
    searchColumn: "id_alat",
    searchMode: "prefix",
    sortBy: "tanggal",
    sortDir: "asc",
    filters: [
      { column: "id_parameter", op: "eq", value: "1" },
      { column: "nilai_pengukuran", op: "gt", value: "30" },
      { column: "waktu_pengukuran", op: "between", value: "2026-11-24 00:00:00", valueTo: "2026-11-24 23:59:59" },
      { column: "keterangan", op: "is_null" }
    ],
    sortSpecs: [
      { column: "id_parameter", dir: "asc" },
      { column: "nilai_pengukuran", dir: "desc" }
    ]
  });
  assert.equal(built.navSig, "databases|5|12");
  const parsed = parseWorkspaceUrl(built.url.split("?")[1], allowedTabs, [25, 50, 100]);
  assert.deepEqual(parsed, {
    tab: "databases",
    dbId: 5,
    tableId: 12,
    page: 2,
    limit: 100,
    search: "PT001",
    searchColumn: "id_alat",
    searchMode: "prefix",
    sortBy: "id_parameter",
    sortDir: "asc",
    filters: [
      { column: "id_parameter", op: "eq", value: "1" },
      { column: "nilai_pengukuran", op: "gt", value: "30" },
      { column: "waktu_pengukuran", op: "between", value: "2026-11-24 00:00:00", valueTo: "2026-11-24 23:59:59" },
      { column: "keterangan", op: "is_null" }
    ],
    sortSpecs: [
      { column: "id_parameter", dir: "asc" },
      { column: "nilai_pengukuran", dir: "desc" }
    ]
  });

  const fallback = parseWorkspaceUrl("tab=users&limit=999&page=-3&searchMode=invalid&filters=badjson", allowedTabs, [25, 50, 100]);
  assert.equal(fallback.tab, "overview");
  assert.equal(fallback.limit, 50);
  assert.equal(fallback.page, 1);
  assert.equal(fallback.searchMode, "contains");
  assert.deepEqual(fallback.filters, []);
  assert.deepEqual(fallback.sortSpecs, []);
});

test("filter helpers, date presets, and sort specs validate and enforce bounds", () => {
  assert.equal(getColumnFilterKind({ DATA_TYPE: "datetime" }), "datetime");
  assert.equal(getColumnFilterKind({ DATA_TYPE: "date" }), "date");
  assert.equal(getColumnFilterKind({ DATA_TYPE: "decimal" }), "numeric");
  assert.equal(getColumnFilterKind({ DATA_TYPE: "varchar" }), "text");

  const refNow = new Date(2026, 10, 24, 15, 30, 0);
  const todayDt = buildDatePresetRange("today", "datetime", refNow);
  assert.equal(todayDt.value, "2026-11-24 00:00:00");
  assert.equal(todayDt.valueTo, "2026-11-24 23:59:59");
  const todayDate = buildDatePresetRange("today", "date", refNow);
  assert.equal(todayDate.value, "2026-11-24");
  assert.equal(todayDate.valueTo, "2026-11-24");

  const manyFilters = Array.from({ length: 12 }, (_, i) => ({ column: `c${i}`, op: "eq", value: "1" }));
  manyFilters.push({ column: "bad", op: "DROP TABLE", value: "1" });
  const sanitized = sanitizeFilters(manyFilters);
  assert.equal(sanitized.length, 8);

  const parsedSorts = parseSortSpecs("a:asc,b:desc,a:desc,c:asc,d:asc");
  assert.equal(parsedSorts.length, 3);
  assert.equal(serializeSortSpecs(parsedSorts), "a:asc,b:desc,c:asc");
});

test("Fase 2 helpers handle workspace tab RBAC, delta badges, and SVG chart domains", () => {
  assert.deepEqual(getAllowedWorkspaceTabs({ role: "user", can_run_sql: false }), [
    "overview",
    "analytics",
    "databases",
    "connections"
  ]);
  assert.deepEqual(getAllowedWorkspaceTabs({ role: "user", can_run_sql: true }), [
    "overview",
    "analytics",
    "databases",
    "connections",
    "querylab"
  ]);
  assert.deepEqual(getAllowedWorkspaceTabs({ role: "admin" }), [
    "overview",
    "analytics",
    "databases",
    "connections",
    "querylab",
    "users",
    "activity"
  ]);

  const up = formatDeltaBadge(1.5, 12.34, "°C");
  assert.equal(up.direction, "up");
  assert.equal(up.text, "+1.5 °C (+12.3%)");

  const down = formatDeltaBadge(-2, -10);
  assert.equal(down.direction, "down");
  assert.equal(down.text, "-2 (-10%)");

  assert.equal(formatDeltaBadge(null, null), null);

  const flatDomain = computeChartDomain([25, 25], null, null);
  assert.ok(flatDomain.min < 25 && flatDomain.max > 25);

  const boundedDomain = computeChartDomain([24, 28], 18, 35);
  assert.ok(boundedDomain.min < 18 && boundedDomain.max > 35);
});

test("Fase 3 computeVirtualWindow and high-limit URL hydration handle >100 rows cleanly", () => {
  const small = computeVirtualWindow({ scrollTop: 0, viewportHeight: 540, totalRows: 50, rowHeight: 38, overscan: 10, threshold: 100 });
  assert.equal(small.enabled, false);
  assert.equal(small.startIndex, 0);
  assert.equal(small.endIndex, 50);

  const atTop = computeVirtualWindow({ scrollTop: 0, viewportHeight: 540, totalRows: 500, rowHeight: 38, overscan: 10, threshold: 100 });
  assert.equal(atTop.enabled, true);
  assert.equal(atTop.startIndex, 0);
  assert.equal(atTop.topSpacerPx, 0);
  assert.ok(atTop.endIndex < 50 && atTop.bottomSpacerPx > 0);

  const mid = computeVirtualWindow({ scrollTop: 3800, viewportHeight: 540, totalRows: 500, rowHeight: 38, overscan: 10, threshold: 100 });
  assert.equal(mid.enabled, true);
  assert.equal(mid.startIndex, 90);
  assert.equal(mid.topSpacerPx, 90 * 38);
  assert.equal(mid.bottomSpacerPx, (500 - mid.endIndex) * 38);

  const parsed250 = parseWorkspaceUrl("tab=databases&db=1&table=2&limit=250", ["overview", "databases"], [25, 50, 100, 250, 500]);
  assert.equal(parsed250.limit, 250);
  const parsed500 = parseWorkspaceUrl("tab=databases&db=1&table=2&limit=500", ["overview", "databases"], [25, 50, 100, 250, 500]);
  assert.equal(parsed500.limit, 500);
});
