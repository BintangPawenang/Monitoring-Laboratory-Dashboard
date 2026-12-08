"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./components/Icons";
import { HmiStatusBanner } from "./components/HmiStatusBanner";
import { OverviewTab } from "./components/OverviewTab";
import { AnalyticsTab } from "./components/AnalyticsTab";
import { DatabaseExplorerTab } from "./components/DatabaseExplorerTab";
import { ConnectionsTab } from "./components/ConnectionsTab";
import { QueryLabTab } from "./components/QueryLabTab";
import { UsersTab } from "./components/UsersTab";
import { ActivityTab } from "./components/ActivityTab";
import { ReportSnapshotModal } from "./components/ReportSnapshotModal";
import {
  PasswordField,
  ConnectionModal,
  DeleteConnectionModal,
  ChangePasswordModal,
  AdminResetPasswordModal,
  ConfirmUserActionModal,
  UserAccessModal,
  ShortcutsModal
} from "./components/Modals";
import {
  PAGE_LIMIT_OPTIONS,
  POLL_INTERVAL_OPTIONS,
  TAB_LABELS,
  downloadFile,
  request,
  setUnauthorizedHandler,
  trackUiEvent
} from "./lib/api";
import {
  buildWorkspaceUrl,
  formatAgeSeconds,
  formatRelativeDuration,
  getAllowedWorkspaceTabs,
  parseWorkspaceUrl,
  rankNumericMetricColumns,
  sanitizeFilters,
  serializeSortSpecs
} from "./lib/helpers.mjs";

const EMPTY_CONN_FORM = {
  connectionName: "",
  host: "",
  port: 3306,
  username: "",
  password: "",
  sslEnabled: false
};

export default function Home() {
  const [user, setUser] = useState(null);
  const [login, setLogin] = useState({ username: "", password: "" });
  const [error, setError] = useState("");
  const [modalError, setModalError] = useState("");
  const [toast, setToast] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState(null);

  const [tab, setTab] = useState("overview");
  const [stats, setStats] = useState({});
  const [connections, setConnections] = useState([]);
  const [databases, setDatabases] = useState([]);

  const [selectedDb, setSelectedDb] = useState(null);
  const [tables, setTables] = useState([]);
  const [selectedTable, setSelectedTable] = useState(null);
  const [tableData, setTableData] = useState({ rows: [], columns: [], columnMeta: [] });
  const [metricColumn, setMetricColumn] = useState("");
  const [tableSummary, setTableSummary] = useState(null);
  const [tableStale, setTableStale] = useState(false);
  const [tableLoading, setTableLoading] = useState(false);

  const [dbSearch, setDbSearch] = useState("");
  const [tableSearchInput, setTableSearchInput] = useState("");
  const [appliedTableSearch, setAppliedTableSearch] = useState("");
  const [searchColumn, setSearchColumn] = useState("");
  const [searchMode, setSearchMode] = useState("contains");
  const [filters, setFilters] = useState([]);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(50);
  const [sortBy, setSortBy] = useState("");
  const [sortDir, setSortDir] = useState("desc");
  const [sortSpecs, setSortSpecs] = useState([]);

  const [overviewHealth, setOverviewHealth] = useState(null);
  const [overviewHealthLoading, setOverviewHealthLoading] = useState(false);
  const [dataQuality, setDataQuality] = useState(null);
  const [dataQualityLoading, setDataQualityLoading] = useState(false);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const [showReportModal, setShowReportModal] = useState(false);

  const [apiComm, setApiComm] = useState({ status: "online", lastSuccessAt: null, errorMessage: "" });
  const [tableComm, setTableComm] = useState({ status: "online", lastSuccessAt: null, errorMessage: "" });
  const [alarmAcks, setAlarmAcks] = useState({});
  const [pollIntervalMs, setPollIntervalMs] = useState(3000);
  const [isPaused, setIsPaused] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [isVisible, setIsVisible] = useState(true);
  const [theme, setTheme] = useState("light");

  const [connModalOpen, setConnModalOpen] = useState(false);
  const [editingConnId, setEditingConnId] = useState(null);
  const [form, setForm] = useState(EMPTY_CONN_FORM);
  const [deleteTarget, setDeleteTarget] = useState(null);

  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [passwordForm, setPasswordForm] = useState({ currentPassword: "", newPassword: "" });

  const [users, setUsers] = useState([]);
  const [userForm, setUserForm] = useState({ username: "", password: "", role: "user" });
  const [resetTargetUser, setResetTargetUser] = useState(null);
  const [resetNewPassword, setResetNewPassword] = useState("");
  const [userActionRequest, setUserActionRequest] = useState(null);
  const [accessTargetUser, setAccessTargetUser] = useState(null);

  const basePollingRef = useRef(false);
  const baseTickRef = useRef(0);
  const tablePollingRef = useRef(false);
  const tableRequestSeq = useRef(0);
  const tablesReqSeqRef = useRef(0);
  const baseAbortRef = useRef(null);
  const tablesAbortRef = useRef(null);
  const tableRowsAbortRef = useRef(null);
  const tableSummaryAbortRef = useRef(null);
  const tableSummarySeqRef = useRef(0);
  const usersAbortRef = useRef(null);
  const overviewAbortRef = useRef(null);
  const overviewSeqRef = useRef(0);
  const dataQualityAbortRef = useRef(null);
  const dataQualitySeqRef = useRef(0);
  const cursorStackRef = useRef(new Map());
  const wasHiddenRef = useRef(false);
  const urlHydratedRef = useRef(false);
  const isApplyingUrlRef = useRef(false);
  const urlNavSeqRef = useRef(0);
  const pendingUrlUnlockSeqRef = useRef(null);
  const [urlApplyTick, setUrlApplyTick] = useState(0);
  const lastNavSigRef = useRef(null);

  const latestRef = useRef({});
  latestRef.current = {
    user,
    tab,
    selectedDb,
    selectedTable,
    databases,
    page,
    limit,
    appliedTableSearch,
    searchColumn,
    searchMode,
    filters,
    sortBy,
    sortDir,
    sortSpecs,
    isPaused,
    pollIntervalMs
  };

  const anyModalOpen = Boolean(
    connModalOpen ||
      deleteTarget ||
      showPasswordModal ||
      resetTargetUser ||
      userActionRequest ||
      accessTargetUser ||
      showShortcutsModal ||
      showReportModal
  );
  const pollingActive = Boolean(user && isVisible && !isPaused && pollIntervalMs > 0);

  function abortAllRequests() {
    baseAbortRef.current?.abort();
    tablesAbortRef.current?.abort();
    tableRowsAbortRef.current?.abort();
    tableSummaryAbortRef.current?.abort();
    usersAbortRef.current?.abort();
    overviewAbortRef.current?.abort();
    dataQualityAbortRef.current?.abort();
  }

  function resetWorkspaceState() {
    setUser(null);
    setTab("overview");
    setModalError("");
    setToast("");
    setBusyKey(null);
    setStats({});
    setConnections([]);
    setDatabases([]);
    setSelectedDb(null);
    setTables([]);
    setSelectedTable(null);
    setTableData({ rows: [], columns: [], columnMeta: [] });
    setMetricColumn("");
    setTableSummary(null);
    setTableStale(false);
    setTableLoading(false);
    setDbSearch("");
    setTableSearchInput("");
    setAppliedTableSearch("");
    setSearchColumn("");
    setSearchMode("contains");
    setFilters([]);
    setPage(1);
    setLimit(50);
    setSortBy("");
    setSortDir("desc");
    setSortSpecs([]);
    setOverviewHealth(null);
    setOverviewHealthLoading(false);
    setDataQuality(null);
    setDataQualityLoading(false);
    setShowShortcutsModal(false);
    setShowReportModal(false);
    setApiComm({ status: "online", lastSuccessAt: null, errorMessage: "" });
    setTableComm({ status: "online", lastSuccessAt: null, errorMessage: "" });
    setAlarmAcks({});
    setUsers([]);
    setConnModalOpen(false);
    setEditingConnId(null);
    setForm(EMPTY_CONN_FORM);
    setDeleteTarget(null);
    setShowPasswordModal(false);
    setPasswordForm({ currentPassword: "", newPassword: "" });
    setResetTargetUser(null);
    setResetNewPassword("");
    setUserActionRequest(null);
    setAccessTargetUser(null);
    cursorStackRef.current.clear();
    urlNavSeqRef.current += 1;
    isApplyingUrlRef.current = false;
    pendingUrlUnlockSeqRef.current = null;
    lastNavSigRef.current = null;
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }

  async function loadBase({ silent = false } = {}) {
    baseAbortRef.current?.abort();
    const controller = new AbortController();
    baseAbortRef.current = controller;
    try {
      const data = await request("/bootstrap", { signal: controller.signal });
      setStats(data.stats || {});
      setConnections(data.connections || []);
      setDatabases(data.databases || []);
      setAlarmAcks(data.alarmAcks || {});
      setApiComm({
        status: "online",
        lastSuccessAt: new Date().toISOString(),
        errorMessage: ""
      });

      const curDb = latestRef.current.selectedDb;
      if (curDb) {
        const matched = (data.databases || []).find(d => Number(d.id) === Number(curDb.id));
        if (!matched) {
          tablesAbortRef.current?.abort();
          tableRowsAbortRef.current?.abort();
          setSelectedDb(null);
          setTables([]);
          setSelectedTable(null);
          setTableData({ rows: [], columns: [], columnMeta: [] });
          setTableStale(false);
          setTableComm({ status: "online", lastSuccessAt: null, errorMessage: "" });
        } else if (
          matched.connection_status !== curDb.connection_status ||
          matched.schema_name !== curDb.schema_name
        ) {
          setSelectedDb(matched);
        }
      }
      return data;
    } catch (e) {
      if (e?.name === "AbortError" || e?.status === 401) return null;
      setApiComm(prev => ({
        status: "error",
        lastSuccessAt: prev.lastSuccessAt,
        errorMessage: e.message
      }));
      if (!silent) throw e;
      return null;
    }
  }

  async function fetchOverviewHealth({ silent = false, refresh = false } = {}) {
    overviewAbortRef.current?.abort();
    const controller = new AbortController();
    overviewAbortRef.current = controller;
    const seq = ++overviewSeqRef.current;
    if (!silent) setOverviewHealthLoading(true);
    try {
      const qs = refresh ? "?refresh=1" : "";
      const data = await request(`/overview/health-summary${qs}`, {
        signal: controller.signal
      });
      if (seq === overviewSeqRef.current) {
        setOverviewHealth(data);
      }
      return data;
    } catch (e) {
      if (e?.name === "AbortError" || e?.status === 401) return null;
      if (!silent) setError(e.message);
      return null;
    } finally {
      if (seq === overviewSeqRef.current) {
        setOverviewHealthLoading(false);
      }
    }
  }

  async function fetchDataQuality({ silent = false, refresh = false } = {}) {
    dataQualityAbortRef.current?.abort();
    const controller = new AbortController();
    dataQualityAbortRef.current = controller;
    const seq = ++dataQualitySeqRef.current;
    if (!silent) setDataQualityLoading(true);
    try {
      const qs = refresh ? "?refresh=1" : "";
      const data = await request(`/data-quality/summary${qs}`, {
        signal: controller.signal
      });
      if (seq === dataQualitySeqRef.current) {
        setDataQuality(data);
      }
      return data;
    } catch (e) {
      if (e?.name === "AbortError" || e?.status === 401) return null;
      if (!silent) setError(e.message);
      return null;
    } finally {
      if (seq === dataQualitySeqRef.current) {
        setDataQualityLoading(false);
      }
    }
  }

  async function triggerDataQualityScan() {
    setDataQualityLoading(true);
    setError("");
    try {
      const res = await request("/data-quality/scan", { method: "POST" });
      setDataQuality(res);
      trackUiEvent("data_quality_scanned", "overview", {
        totalFindings: res?.summary?.totalFindings ?? 0
      });
      setToast(
        `Pemindaian kualitas data selesai (${res?.scanResult?.scannedTables ?? 0} tabel, ${res?.summary?.totalFindings ?? 0} temuan).`
      );
    } catch (e) {
      setError(e.message);
    } finally {
      setDataQualityLoading(false);
    }
  }

  async function loadTablesForDb(db, { silent = false } = {}) {
    if (!db) {
      tablesAbortRef.current?.abort();
      tablesReqSeqRef.current += 1;
      setTables([]);
      return [];
    }
    tablesAbortRef.current?.abort();
    const controller = new AbortController();
    tablesAbortRef.current = controller;
    const seq = ++tablesReqSeqRef.current;

    try {
      const dbTables = await request(`/databases/${db.id}/tables`, {
        signal: controller.signal
      });
      if (seq !== tablesReqSeqRef.current) return null;
      setTables(dbTables);

      const curTable = latestRef.current.selectedTable;
      if (curTable && !dbTables.some(t => Number(t.id) === Number(curTable.id))) {
        tableRowsAbortRef.current?.abort();
        setSelectedTable(null);
        setTableData({ rows: [], columns: [], columnMeta: [] });
        setTableStale(false);
        setTableComm({ status: "online", lastSuccessAt: null, errorMessage: "" });
      }
      return dbTables;
    } catch (e) {
      if (e?.name === "AbortError" || e?.status === 401) return null;
      if (!silent && seq === tablesReqSeqRef.current) {
        setError(e.message);
      }
      return null;
    }
  }

  async function fetchTableRows(
    t,
    p = 1,
    s = appliedTableSearch,
    sBy = sortBy,
    sDir = sortDir,
    sCol = searchColumn,
    lim = limit,
    {
      silent = false,
      showLoader = false,
      sMode = searchMode,
      nextFilters = filters,
      nextSortSpecs = sortSpecs
    } = {}
  ) {
    if (!t) return;
    tableRowsAbortRef.current?.abort();
    const controller = new AbortController();
    tableRowsAbortRef.current = controller;

    const reqId = ++tableRequestSeq.current;
    if (showLoader) setTableLoading(true);

    const params = new URLSearchParams({
      page: String(p),
      limit: String(lim),
      search: s
    });
    if (sBy) params.set("sortBy", sBy);
    if (sDir) params.set("sortDir", sDir);
    const cleanSortSpecs = (nextSortSpecs || []).slice(0, 3).filter(item => item?.column);
    if (cleanSortSpecs.length > 1) {
      params.set("sort", serializeSortSpecs(cleanSortSpecs));
    }
    if (sCol) params.set("searchColumn", sCol);
    if (sMode && sMode !== "contains") params.set("searchMode", sMode);
    const cleanFilters = sanitizeFilters(nextFilters);
    if (cleanFilters.length > 0) {
      params.set("filters", JSON.stringify(cleanFilters));
    }
    const pageCursor = p > 1 ? cursorStackRef.current.get(p) : null;
    if (pageCursor) params.set("cursor", pageCursor);

    try {
      const data = await request(`/tables/${t.id}/rows?${params.toString()}`, {
        signal: controller.signal
      });
      if (reqId === tableRequestSeq.current) {
        setTableData(data);
        if (data.nextCursor) {
          cursorStackRef.current.set(p + 1, data.nextCursor);
        } else {
          cursorStackRef.current.delete(p + 1);
        }
        setTableStale(false);
        setTableComm({
          status: "online",
          lastSuccessAt: data.fetchedAt || new Date().toISOString(),
          errorMessage: ""
        });
      }
    } catch (e) {
      if (e?.name === "AbortError" || e?.status === 401) return;
      if (reqId === tableRequestSeq.current) {
        const isConnFault =
          e.status === 503 ||
          !e.status ||
          (e.status >= 500 && e.code !== "QUERY_TIMEOUT");
        if (isConnFault) {
          setTableStale(true);
          setTableComm(prev => ({
            status: "error",
            lastSuccessAt: prev.lastSuccessAt,
            errorMessage: e.message
          }));
        }
        if (!silent || !isConnFault) {
          setError(e.message);
        }
      }
    } finally {
      if (showLoader && reqId === tableRequestSeq.current) {
        setTableLoading(false);
      }
    }
  }

  async function loadUsers() {
    usersAbortRef.current?.abort();
    const controller = new AbortController();
    usersAbortRef.current = controller;
    try {
      const rows = await request("/users", { signal: controller.signal });
      setUsers(rows);
    } catch (e) {
      if (e?.name === "AbortError" || e?.status === 401) return;
      setError(e.message);
    }
  }

  async function applyUrlState(userObj, dbList) {
    if (typeof window === "undefined" || !userObj) return;
    const navSeq = ++urlNavSeqRef.current;
    isApplyingUrlRef.current = true;
    pendingUrlUnlockSeqRef.current = null;

    tablesAbortRef.current?.abort();
    tableRowsAbortRef.current?.abort();
    tableSummaryAbortRef.current?.abort();
    cursorStackRef.current.clear();
    setMetricColumn("");
    setTableSummary(null);

    try {
      const allowedTabs = getAllowedWorkspaceTabs(userObj);
      const parsed = parseWorkspaceUrl(window.location.search, allowedTabs, PAGE_LIMIT_OPTIONS);

      setTab(parsed.tab);
      setPage(parsed.page);
      setLimit(parsed.limit);
      setTableSearchInput(parsed.search);
      setAppliedTableSearch(parsed.search);
      setSearchColumn(parsed.searchColumn);
      setSearchMode(parsed.searchMode);
      setFilters(parsed.filters || []);
      setSortSpecs(parsed.sortSpecs || []);
      setSortBy(parsed.sortBy);
      setSortDir(parsed.sortDir);
      setTableStale(false);
      setTableComm({ status: "online", lastSuccessAt: null, errorMessage: "" });

      if (parsed.tab === "databases" && parsed.dbId && dbList?.length) {
        const matchedDb = dbList.find(d => Number(d.id) === parsed.dbId);
        if (matchedDb) {
          setSelectedDb(matchedDb);
          setSelectedTable(null);
          setTableData({ rows: [], columns: [], columnMeta: [] });
          const dbTables = await loadTablesForDb(matchedDb, { silent: true });
          if (navSeq !== urlNavSeqRef.current) return;

          if (parsed.tableId && dbTables?.length) {
            const matchedTable = dbTables.find(t => Number(t.id) === parsed.tableId);
            if (matchedTable) {
              setSelectedTable(matchedTable);
              await fetchTableRows(
                matchedTable,
                parsed.page,
                parsed.search,
                parsed.sortBy,
                parsed.sortDir,
                parsed.searchColumn,
                parsed.limit,
                {
                  silent: true,
                  showLoader: true,
                  sMode: parsed.searchMode,
                  nextFilters: parsed.filters || [],
                  nextSortSpecs: parsed.sortSpecs || []
                }
              );
              return;
            }
          }
          setSelectedTable(null);
          setTableData({ rows: [], columns: [], columnMeta: [] });
          return;
        }
      }

      setSelectedDb(null);
      setTables([]);
      setSelectedTable(null);
      setTableData({ rows: [], columns: [], columnMeta: [] });
    } finally {
      if (navSeq === urlNavSeqRef.current) {
        pendingUrlUnlockSeqRef.current = navSeq;
        setUrlApplyTick(n => n + 1);
      }
    }
  }

  async function hydrateFromUrl(userObj, bootData) {
    await applyUrlState(userObj, bootData?.databases || []);
    urlHydratedRef.current = true;
  }

  async function checkSession() {
    try {
      const x = await request("/auth/me", { skipAuthHandler: true });
      setUser(x.user);
      const boot = await loadBase();
      await hydrateFromUrl(x.user, boot);
      fetchOverviewHealth({ silent: true });
      fetchDataQuality({ silent: true });
    } catch {
      setUser(null);
      urlHydratedRef.current = true;
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setUnauthorizedHandler(msg => {
      abortAllRequests();
      resetWorkspaceState();
      setLoading(false);
      setError(msg || "Sesi Anda telah berakhir atau dicabut. Silakan masuk kembali.");
    });
    checkSession();
    return () => {
      setUnauthorizedHandler(null);
      abortAllRequests();
    };
  }, []);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("dbviewer_theme");
      if (saved === "dark" || saved === "light") {
        setTheme(saved);
        document.documentElement.dataset.theme = saved;
      } else if (window.matchMedia?.("(prefers-color-scheme: dark)")?.matches) {
        setTheme("dark");
        document.documentElement.dataset.theme = "dark";
      }
    } catch {}
  }, []);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = theme;
    }
    try {
      localStorage.setItem("dbviewer_theme", theme);
    } catch {}
  }, [theme]);

  useEffect(() => {
    const onPopState = () => {
      const cur = latestRef.current;
      if (!cur.user) return;
      applyUrlState(cur.user, cur.databases);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (!user || !urlHydratedRef.current || typeof window === "undefined") return;

    const { url: nextUrl, navSig } = buildWorkspaceUrl(window.location.pathname, {
      tab,
      selectedDb,
      selectedTable,
      page,
      limit,
      appliedTableSearch,
      searchColumn,
      searchMode,
      filters,
      sortBy,
      sortDir,
      sortSpecs
    });

    if (isApplyingUrlRef.current) {
      if (pendingUrlUnlockSeqRef.current === urlNavSeqRef.current) {
        isApplyingUrlRef.current = false;
        pendingUrlUnlockSeqRef.current = null;
        lastNavSigRef.current = navSig;
      }
      return;
    }

    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl !== currentUrl) {
      if (lastNavSigRef.current !== null && lastNavSigRef.current !== navSig) {
        window.history.pushState(null, "", nextUrl);
      } else {
        window.history.replaceState(null, "", nextUrl);
      }
    }
    lastNavSigRef.current = navSig;
  }, [
    user,
    tab,
    selectedDb,
    selectedTable,
    page,
    limit,
    appliedTableSearch,
    searchColumn,
    searchMode,
    filters,
    sortBy,
    sortDir,
    sortSpecs,
    urlApplyTick
  ]);

  useEffect(() => {
    if (tab !== "databases") {
      tableRowsAbortRef.current?.abort();
      setTableStale(false);
      setTableComm({ status: "online", lastSuccessAt: null, errorMessage: "" });
    }
  }, [tab]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 4500);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    const handleVisibility = () => {
      const hidden = document.hidden;
      if (hidden) {
        wasHiddenRef.current = true;
      } else if (wasHiddenRef.current) {
        wasHiddenRef.current = false;
        const cur = latestRef.current;
        if (cur.user && !cur.isPaused && cur.pollIntervalMs > 0) {
          loadBase({ silent: true });
          if (cur.tab === "overview") {
            fetchOverviewHealth({ silent: true });
          }
          if (cur.selectedDb) {
            loadTablesForDb(cur.selectedDb, { silent: true });
          }
          if (cur.tab === "databases" && cur.selectedTable) {
            fetchTableRows(
              cur.selectedTable,
              cur.page,
              cur.appliedTableSearch,
              cur.sortBy,
              cur.sortDir,
              cur.searchColumn,
              cur.limit,
              {
                silent: true,
                sMode: cur.searchMode,
                nextFilters: cur.filters,
                nextSortSpecs: cur.sortSpecs
              }
            );
          }
        }
      }
      setIsVisible(!hidden);
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, []);

  useEffect(() => {
    if (!pollingActive) return;
    const timer = setInterval(async () => {
      baseTickRef.current += 1;
      if (tab === "databases" && selectedTable && baseTickRef.current % 3 !== 0) return;
      if (basePollingRef.current) return;
      basePollingRef.current = true;
      try {
        await loadBase({ silent: true });
        if (latestRef.current.tab === "overview" && (pollIntervalMs >= 10000 || baseTickRef.current % 5 === 0)) {
          await fetchOverviewHealth({ silent: true });
        }
        if (latestRef.current.selectedDb) {
          await loadTablesForDb(latestRef.current.selectedDb, { silent: true });
        }
      } catch {
        // Error state sudah dicatat oleh loadBase
      } finally {
        basePollingRef.current = false;
      }
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [pollingActive, pollIntervalMs, selectedDb, tab, selectedTable]);

  useEffect(() => {
    if (!pollingActive || tab !== "databases" || !selectedTable) return;
    const timer = setInterval(async () => {
      if (tablePollingRef.current) return;
      tablePollingRef.current = true;
      try {
        await fetchTableRows(
          selectedTable,
          page,
          appliedTableSearch,
          sortBy,
          sortDir,
          searchColumn,
          limit,
          {
            silent: true,
            sMode: searchMode,
            nextFilters: filters,
            nextSortSpecs: sortSpecs
          }
        );
      } finally {
        tablePollingRef.current = false;
      }
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [
    pollingActive,
    pollIntervalMs,
    tab,
    selectedTable,
    page,
    limit,
    appliedTableSearch,
    searchColumn,
    searchMode,
    filters,
    sortBy,
    sortDir,
    sortSpecs
  ]);

  useEffect(() => {
    if (!user || !selectedTable || !tableData?.isLatestView || typeof tableData?.dataAgeSeconds !== "number") {
      return;
    }
    setNowTick(Date.now());
    const timer = setInterval(() => {
      setNowTick(Date.now());
    }, 15000);
    return () => clearInterval(timer);
  }, [user, selectedTable, tableData?.isLatestView, tableData?.dataAgeSeconds, tableData?.fetchedAt]);

  useEffect(() => {
    if (!selectedTable) return;
    if (tableSearchInput === appliedTableSearch) return;
    const timer = setTimeout(() => {
      cursorStackRef.current.clear();
      setPage(1);
      setAppliedTableSearch(tableSearchInput);
      fetchTableRows(
        selectedTable,
        1,
        tableSearchInput,
        sortBy,
        sortDir,
        searchColumn,
        limit,
        {
          silent: false,
          showLoader: true,
          sMode: searchMode,
          nextFilters: filters,
          nextSortSpecs: sortSpecs
        }
      );
    }, 400);
    return () => clearTimeout(timer);
  }, [
    tableSearchInput,
    appliedTableSearch,
    selectedTable,
    sortBy,
    sortDir,
    sortSpecs,
    searchColumn,
    searchMode,
    filters,
    limit
  ]);

  const metricRankInfo = useMemo(
    () => rankNumericMetricColumns(tableData?.columnMeta || [], tableData?.maskedColumns || []),
    [tableData?.columnMeta, tableData?.maskedColumns]
  );

  const activeMetricColName = useMemo(() => {
    if (!metricRankInfo.columns.length) return "";
    if (metricColumn && metricRankInfo.columns.some(c => c.COLUMN_NAME === metricColumn)) {
      return metricColumn;
    }
    return metricRankInfo.defaultColumn || "";
  }, [metricRankInfo, metricColumn]);

  useEffect(() => {
    tableSummaryAbortRef.current?.abort();
    if (
      !user ||
      tab !== "databases" ||
      !selectedTable?.id ||
      !activeMetricColName ||
      !tableData?.fetchedAt
    ) {
      setTableSummary(null);
      return;
    }
    const controller = new AbortController();
    tableSummaryAbortRef.current = controller;
    const seq = ++tableSummarySeqRef.current;

    const params = new URLSearchParams({ column: activeMetricColName });
    if (appliedTableSearch) params.set("search", appliedTableSearch);
    if (searchColumn) params.set("searchColumn", searchColumn);
    if (searchMode && searchMode !== "contains") params.set("searchMode", searchMode);
    const cleanFilters = sanitizeFilters(filters);
    if (cleanFilters.length > 0) params.set("filters", JSON.stringify(cleanFilters));

    request(`/tables/${selectedTable.id}/summary?${params.toString()}`, {
      signal: controller.signal
    })
      .then(summaryData => {
        if (seq === tableSummarySeqRef.current) {
          setTableSummary(summaryData);
        }
      })
      .catch(err => {
        if (err?.name === "AbortError" || err?.status === 401) return;
        if (seq === tableSummarySeqRef.current) {
          setTableSummary(null);
        }
      });

    return () => {
      controller.abort();
    };
  }, [
    user,
    tab,
    selectedTable?.id,
    activeMetricColName,
    appliedTableSearch,
    searchColumn,
    searchMode,
    filters,
    tableData?.fetchedAt
  ]);

  useEffect(() => {
    if (tab === "users" && user?.role === "admin") {
      loadUsers();
    } else {
      usersAbortRef.current?.abort();
    }
    return () => {
      usersAbortRef.current?.abort();
    };
  }, [tab, user]);

  useEffect(() => {
    if (!user?.id || !tab) return;
    trackUiEvent("tab_view", tab);
  }, [user?.id, tab]);

  async function openTable(
    t,
    p = 1,
    s = appliedTableSearch,
    sBy = sortBy,
    sDir = sortDir,
    sCol = searchColumn,
    lim = limit,
    sMode = searchMode,
    nextFilters = filters,
    nextSortSpecs = sortSpecs
  ) {
    setSelectedTable(t);
    setPage(p);
    await fetchTableRows(t, p, s, sBy, sDir, sCol, lim, {
      silent: false,
      showLoader: true,
      sMode,
      nextFilters,
      nextSortSpecs
    });
  }

  function selectDb(d) {
    tableRowsAbortRef.current?.abort();
    tableSummaryAbortRef.current?.abort();
    cursorStackRef.current.clear();
    setSelectedDb(d);
    setSelectedTable(null);
    setTableData({ rows: [], columns: [], columnMeta: [] });
    setMetricColumn("");
    setTableSummary(null);
    setTableSearchInput("");
    setAppliedTableSearch("");
    setSearchColumn("");
    setSearchMode("contains");
    setFilters([]);
    setSortBy("");
    setSortDir("desc");
    setSortSpecs([]);
    setTableStale(false);
    setTableComm({ status: "online", lastSuccessAt: null, errorMessage: "" });
    setPage(1);
    loadTablesForDb(d);
  }

  function selectTable(t) {
    tableSummaryAbortRef.current?.abort();
    cursorStackRef.current.clear();
    setMetricColumn("");
    setTableSummary(null);
    setPage(1);
    setTableSearchInput("");
    setAppliedTableSearch("");
    setSearchColumn("");
    setSearchMode("contains");
    setFilters([]);
    setSortBy("");
    setSortDir("desc");
    setSortSpecs([]);
    setTableStale(false);
    setTableComm({ status: "online", lastSuccessAt: null, errorMessage: "" });
    openTable(t, 1, "", "", "desc", "", limit, "contains", [], []);
  }

  function handleSort(colName, isShift = false) {
    if (!selectedTable) return;
    cursorStackRef.current.clear();
    const activeSortCol = sortBy || tableData.sortBy || "";
    const activeSortDir = sortBy ? sortDir : (tableData.sortDir || "desc");

    let nextSpecs;
    if (isShift) {
      const base = sortSpecs.length
        ? sortSpecs
        : activeSortCol
          ? [{ column: activeSortCol, dir: activeSortDir }]
          : [];
      const existingIdx = base.findIndex(s => s.column === colName);
      if (existingIdx >= 0) {
        nextSpecs = base.map((s, idx) =>
          idx === existingIdx ? { column: s.column, dir: s.dir === "desc" ? "asc" : "desc" } : s
        );
      } else if (base.length >= 3) {
        nextSpecs = [...base.slice(0, 2), { column: colName, dir: "desc" }];
      } else {
        nextSpecs = [...base, { column: colName, dir: "desc" }];
      }
    } else {
      const nextDir = activeSortCol === colName && activeSortDir === "desc" ? "asc" : "desc";
      nextSpecs = [{ column: colName, dir: nextDir }];
    }

    const primary = nextSpecs[0];
    setSortSpecs(nextSpecs);
    setSortBy(primary.column);
    setSortDir(primary.dir);
    setPage(1);
    openTable(
      selectedTable,
      1,
      appliedTableSearch,
      primary.column,
      primary.dir,
      searchColumn,
      limit,
      searchMode,
      filters,
      nextSpecs
    );
  }

  function handleSearchColumnChange(nextCol) {
    cursorStackRef.current.clear();
    setSearchColumn(nextCol);
    setPage(1);
    if (appliedTableSearch && selectedTable) {
      openTable(
        selectedTable,
        1,
        appliedTableSearch,
        sortBy,
        sortDir,
        nextCol,
        limit,
        searchMode,
        filters,
        sortSpecs
      );
    }
  }

  function handleSearchModeChange(nextMode) {
    cursorStackRef.current.clear();
    setSearchMode(nextMode);
    setPage(1);
    if (appliedTableSearch && selectedTable) {
      openTable(
        selectedTable,
        1,
        appliedTableSearch,
        sortBy,
        sortDir,
        searchColumn,
        limit,
        nextMode,
        filters,
        sortSpecs
      );
    }
  }

  function handleChangeFilters(nextFilters) {
    cursorStackRef.current.clear();
    const clean = sanitizeFilters(nextFilters);
    setFilters(clean);
    setPage(1);
    if (selectedTable) {
      if (clean.length > 0) {
        trackUiEvent("filter_applied", selectedTable.table_name, { count: clean.length });
      }
      openTable(
        selectedTable,
        1,
        appliedTableSearch,
        sortBy,
        sortDir,
        searchColumn,
        limit,
        searchMode,
        clean,
        sortSpecs
      );
    }
  }

  function handleLimitChange(nextLimit) {
    if (!PAGE_LIMIT_OPTIONS.includes(nextLimit)) return;
    cursorStackRef.current.clear();
    setLimit(nextLimit);
    setPage(1);
    if (selectedTable) {
      openTable(
        selectedTable,
        1,
        appliedTableSearch,
        sortBy,
        sortDir,
        searchColumn,
        nextLimit,
        searchMode,
        filters,
        sortSpecs
      );
    }
  }

  function applySearchNow() {
    if (!selectedTable) return;
    cursorStackRef.current.clear();
    setPage(1);
    setAppliedTableSearch(tableSearchInput);
    openTable(
      selectedTable,
      1,
      tableSearchInput,
      sortBy,
      sortDir,
      searchColumn,
      limit,
      searchMode,
      filters,
      sortSpecs
    );
  }

  function clearTableSearch() {
    cursorStackRef.current.clear();
    setTableSearchInput("");
    setAppliedTableSearch("");
    setPage(1);
    if (selectedTable) {
      openTable(selectedTable, 1, "", sortBy, sortDir, searchColumn, limit, searchMode, filters, sortSpecs);
    }
  }

  async function openTableWithContext({
    databaseId,
    tableId,
    filters: nextFilters = [],
    sortBy: nextSortBy = "",
    sortDir: nextSortDir = "desc",
    sortSpecs: nextSortSpecs = []
  }) {
    if (!databaseId || !tableId) return;
    const matchedDb = databases.find(d => Number(d.id) === Number(databaseId));
    if (!matchedDb) return;

    tableRowsAbortRef.current?.abort();
    tableSummaryAbortRef.current?.abort();
    cursorStackRef.current.clear();

    const cleanFilters = sanitizeFilters(nextFilters);
    const effectiveSpecs = nextSortSpecs?.length
      ? nextSortSpecs
      : nextSortBy
        ? [{ column: nextSortBy, dir: nextSortDir === "asc" ? "asc" : "desc" }]
        : [];
    const effSortBy = effectiveSpecs[0]?.column || nextSortBy || "";
    const effSortDir = effectiveSpecs[0]?.dir || (nextSortDir === "asc" ? "asc" : "desc");

    setTab("databases");
    setSelectedDb(matchedDb);
    setMetricColumn("");
    setTableSummary(null);
    setTableSearchInput("");
    setAppliedTableSearch("");
    setSearchColumn("");
    setSearchMode("contains");
    setFilters(cleanFilters);
    setSortSpecs(effectiveSpecs);
    setSortBy(effSortBy);
    setSortDir(effSortDir);
    setPage(1);
    setTableStale(false);
    setTableComm({ status: "online", lastSuccessAt: null, errorMessage: "" });

    const dbTables = await loadTablesForDb(matchedDb);
    const matchedTable = dbTables?.find(t => Number(t.id) === Number(tableId)) || null;
    if (matchedTable) {
      await openTable(
        matchedTable,
        1,
        "",
        effSortBy,
        effSortDir,
        "",
        limit,
        "contains",
        cleanFilters,
        effectiveSpecs
      );
    } else {
      setSelectedTable(null);
      setTableData({ rows: [], columns: [], columnMeta: [] });
    }
  }

  function handleNavigateFk(fk, value = "") {
    if (!fk?.targetDatabaseId || !fk?.targetTableId) return;
    const valStr = value !== null && value !== undefined ? String(value).trim() : "";
    const nextFilters = valStr && fk.targetColumn
      ? [{ column: fk.targetColumn, op: "eq", value: valStr }]
      : [];
    trackUiEvent("fk_jump_clicked", fk.targetTable || String(fk.targetTableId));
    openTableWithContext({
      databaseId: fk.targetDatabaseId,
      tableId: fk.targetTableId,
      filters: nextFilters
    });
  }

  async function handleExportFull(format = "csv") {
    if (!selectedTable) return;
    setBusyKey("export");
    setError("");
    trackUiEvent("export_triggered", selectedTable.table_name, { format });
    try {
      const params = new URLSearchParams({ format });
      if (appliedTableSearch) params.set("search", appliedTableSearch);
      if (searchColumn) params.set("searchColumn", searchColumn);
      if (searchMode && searchMode !== "contains") params.set("searchMode", searchMode);
      const cleanFilters = sanitizeFilters(filters);
      if (cleanFilters.length > 0) params.set("filters", JSON.stringify(cleanFilters));
      if (sortSpecs.length > 1) {
        params.set("sort", serializeSortSpecs(sortSpecs));
      } else {
        if (sortBy) params.set("sortBy", sortBy);
        if (sortDir) params.set("sortDir", sortDir);
      }
      const res = await downloadFile(
        `/tables/${selectedTable.id}/export?${params.toString()}`,
        `${selectedTable.table_name}.${format}`
      );
      setToast(
        res?.truncated
          ? "Ekspor selesai (dibatasi maksimal 5.000 baris / 10 MB)."
          : "Ekspor data selesai (maks. 5.000 baris / 10 MB)."
      );
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function refreshAll() {
    setError("");
    try {
      await loadBase();
      if (latestRef.current.tab === "overview") {
        await Promise.all([
          fetchOverviewHealth({ silent: false, refresh: true }),
          fetchDataQuality({ silent: false, refresh: true })
        ]);
      }
      if (latestRef.current.selectedDb) {
        await loadTablesForDb(latestRef.current.selectedDb);
      }
      if (latestRef.current.tab === "databases" && latestRef.current.selectedTable) {
        await fetchTableRows(
          latestRef.current.selectedTable,
          latestRef.current.page,
          latestRef.current.appliedTableSearch,
          latestRef.current.sortBy,
          latestRef.current.sortDir,
          latestRef.current.searchColumn,
          latestRef.current.limit,
          {
            silent: false,
            showLoader: true,
            sMode: latestRef.current.searchMode,
            nextFilters: latestRef.current.filters,
            nextSortSpecs: latestRef.current.sortSpecs
          }
        );
      }
    } catch (e) {
      if (e?.name !== "AbortError") setError(e.message);
    }
  }

  async function signIn(e) {
    e.preventDefault();
    setBusyKey("login");
    setError("");
    try {
      const x = await request("/auth/login", { method: "POST", body: JSON.stringify(login) });
      setUser(x.user);
      setLogin({ username: "", password: "" });
      const boot = await loadBase();
      await hydrateFromUrl(x.user, boot);
      fetchOverviewHealth({ silent: true });
      fetchDataQuality({ silent: true });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function signOut() {
    abortAllRequests();
    await request("/auth/logout", { method: "POST", skipAuthHandler: true }).catch(() => {});
    setError("");
    resetWorkspaceState();
  }

  function openAddConnectionModal() {
    setModalError("");
    setEditingConnId(null);
    setForm(EMPTY_CONN_FORM);
    setConnModalOpen(true);
  }

  function openEditConnectionModal(conn) {
    setModalError("");
    setEditingConnId(conn.id);
    setForm({
      connectionName: conn.connection_name || "",
      host: conn.host || "",
      port: conn.port || 3306,
      username: conn.mysql_username || "",
      password: "",
      sslEnabled: Boolean(conn.ssl_enabled)
    });
    setConnModalOpen(true);
  }

  async function submitConnectionModal(e) {
    e.preventDefault();
    setBusyKey("conn-modal");
    setModalError("");
    try {
      let res;
      if (editingConnId) {
        res = await request(`/connections/${editingConnId}`, {
          method: "PUT",
          body: JSON.stringify(form)
        });
      } else {
        res = await request("/connections", { method: "POST", body: JSON.stringify(form) });
      }
      const baseMsg = res?.message || (editingConnId
        ? "Koneksi berhasil diperbarui dan discovery selesai."
        : "Koneksi berhasil ditambahkan dan discovery selesai.");
      setToast(res?.warning ? `${baseMsg} ${res.warning}` : baseMsg);
      setConnModalOpen(false);
      setEditingConnId(null);
      setForm(EMPTY_CONN_FORM);
      await loadBase();
      if (latestRef.current.selectedDb) {
        await loadTablesForDb(latestRef.current.selectedDb);
      }
    } catch (e) {
      setModalError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function testConnectionHealth(conn) {
    setBusyKey(`test:${conn.id}`);
    setError("");
    try {
      await request(`/connections/${conn.id}/test`, { method: "POST" });
      await loadBase();
      setToast(`Koneksi "${conn.connection_name}" aktif dan sehat.`);
    } catch (e) {
      await loadBase({ silent: true }).catch(() => {});
      setError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function rediscover(id) {
    setBusyKey(`discover:${id}`);
    setError("");
    try {
      await request(`/connections/${id}/discover`, { method: "POST" });
      await loadBase();
      if (latestRef.current.selectedDb) {
        await loadTablesForDb(latestRef.current.selectedDb);
      }
      setToast("Pembaruan daftar database dan tabel selesai.");
    } catch (e) {
      await loadBase({ silent: true }).catch(() => {});
      setError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function confirmRemoveConnection() {
    if (!deleteTarget) return;
    setBusyKey(`delete:${deleteTarget.id}`);
    setModalError("");
    try {
      await request(`/connections/${deleteTarget.id}`, { method: "DELETE" });
      if (selectedDb?.connection_id === deleteTarget.id) {
        selectDb(null);
        setTables([]);
      }
      setDeleteTarget(null);
      await loadBase();
      setToast("Koneksi dan metadata terkait telah dihapus.");
    } catch (e) {
      setModalError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function changePassword(e) {
    e.preventDefault();
    setBusyKey("change-password");
    setModalError("");
    try {
      await request("/auth/change-password", { method: "POST", body: JSON.stringify(passwordForm) });
      setShowPasswordModal(false);
      setPasswordForm({ currentPassword: "", newPassword: "" });
      setToast("Password akun berhasil diperbarui dan sesi lain telah dicabut.");
    } catch (e) {
      setModalError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function createUser(e) {
    e.preventDefault();
    setBusyKey("create-user");
    setError("");
    try {
      await request("/users", { method: "POST", body: JSON.stringify(userForm) });
      setUserForm({ username: "", password: "", role: "user" });
      await loadUsers();
      setToast("Akun pengguna berhasil dibuat.");
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function activateUser(targetUser) {
    setBusyKey(`user:${targetUser.id}`);
    setError("");
    try {
      await request(`/users/${targetUser.id}/status`, {
        method: "PATCH",
        body: JSON.stringify({ active: true })
      });
      await loadUsers();
      setToast(`Akun ${targetUser.username} diaktifkan.`);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function executeConfirmUserAction() {
    if (!userActionRequest) return;
    const { type, user: targetUser, nextRole } = userActionRequest;
    setBusyKey(`user:${targetUser.id}`);
    setModalError("");
    try {
      if (type === "deactivate") {
        await request(`/users/${targetUser.id}/status`, {
          method: "PATCH",
          body: JSON.stringify({ active: false })
        });
        setToast(`Akun ${targetUser.username} dinonaktifkan.`);
      } else if (type === "role") {
        await request(`/users/${targetUser.id}/role`, {
          method: "PATCH",
          body: JSON.stringify({ role: nextRole })
        });
        setToast(`Peran akun ${targetUser.username} diubah menjadi ${nextRole}.`);
      } else if (type === "delete") {
        await request(`/users/${targetUser.id}`, { method: "DELETE" });
        setToast(`Akun ${targetUser.username} telah dihapus.`);
      }
      setUserActionRequest(null);
      await loadUsers();
    } catch (e) {
      setModalError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function submitAdminResetPassword(e) {
    e.preventDefault();
    if (!resetTargetUser) return;
    setBusyKey(`user:${resetTargetUser.id}`);
    setModalError("");
    try {
      await request(`/users/${resetTargetUser.id}/reset-password`, {
        method: "POST",
        body: JSON.stringify({ newPassword: resetNewPassword })
      });
      setToast(`Password akun ${resetTargetUser.username} berhasil direset.`);
      setResetTargetUser(null);
      setResetNewPassword("");
    } catch (e) {
      setModalError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function saveUserAccess(targetUser, payload) {
    if (!targetUser) return;
    setBusyKey(`user:${targetUser.id}`);
    setModalError("");
    try {
      await request(`/users/${targetUser.id}/access`, {
        method: "PUT",
        body: JSON.stringify(payload)
      });
      setAccessTargetUser(null);
      await loadUsers();
      setToast(`Hak akses server untuk ${targetUser.username} berhasil diperbarui.`);
    } catch (e) {
      setModalError(e.message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleAcknowledgeAlarm(fingerprint, priority, reason, servers, note = "") {
    try {
      const res = await request("/alarms/acknowledge", {
        method: "POST",
        body: JSON.stringify({ fingerprint, priority, reason, servers, note })
      });
      setAlarmAcks(prev => ({
        ...prev,
        [res.fingerprint || fingerprint]: res
      }));
      setToast("Alarm berhasil diakui dan dicatat ke Log Aktivitas.");
    } catch (e) {
      setError(e.message);
    }
  }

  const visibleDbs = useMemo(
    () =>
      databases.filter(d =>
        `${d.schema_name} ${d.connection_name}`.toLowerCase().includes(dbSearch.toLowerCase())
      ),
    [databases, dbSearch]
  );

  const effectiveDataAgeSeconds = useMemo(() => {
    if (!selectedTable || !tableData?.isLatestView) return null;
    if (typeof tableData.dataAgeSeconds !== "number") return null;
    const fetchedMs = tableData.fetchedAt ? Date.parse(tableData.fetchedAt) : NaN;
    const elapsedSinceFetch = Number.isFinite(fetchedMs)
      ? Math.max(0, Math.floor((nowTick - fetchedMs) / 1000))
      : 0;
    return tableData.dataAgeSeconds + elapsedSinceFetch;
  }, [selectedTable, tableData?.isLatestView, tableData?.dataAgeSeconds, tableData?.fetchedAt, nowTick]);

  const dataAgeLabel = useMemo(
    () => formatAgeSeconds(effectiveDataAgeSeconds),
    [effectiveDataAgeSeconds]
  );

  const dataAgeWarning =
    selectedTable && dataAgeLabel
      ? `Data terbaru pada ${selectedTable.table_name} (${tableData.timeColumnName}) berusia ${dataAgeLabel} (${tableData.latestDataTimestamp})`
      : "";

  const staleOverviewTop = useMemo(
    () => (overviewHealth?.freshness || []).find(f => f.status === "stale") || null,
    [overviewHealth]
  );

  const overviewFreshnessWarning =
    tab === "overview" && overviewHealth?.summary?.staleTables > 0
      ? `${overviewHealth.summary.staleTables} tabel real-time melebihi batas kemutakhiran SLA${
          staleOverviewTop
            ? ` (${staleOverviewTop.schemaName}.${staleOverviewTop.tableName} tertunda ${formatRelativeDuration(
                staleOverviewTop.ageSeconds
              )})`
            : ""
        }`
      : "";

  const erroredServers = useMemo(
    () => connections.filter(c => c.status === "error"),
    [connections]
  );
  const erroredServersCount = erroredServers.length;

  const activeTableComm =
    tab === "databases" && selectedTable
      ? tableComm
      : { status: "online", lastSuccessAt: null, errorMessage: "" };

  const alarmFingerprint = useMemo(() => {
    const parts = [];
    if (apiComm.status === "error") parts.push("api:error");
    const faultServerIds = new Set(erroredServers.map(s => String(s.id)));
    if (activeTableComm.status === "error") {
      if (selectedDb?.connection_id) {
        faultServerIds.add(String(selectedDb.connection_id));
      } else if (selectedTable?.id) {
        parts.push(`tbl:${selectedTable.id}`);
      }
    }
    if (faultServerIds.size > 0) {
      parts.push("srv:" + Array.from(faultServerIds).sort().join(","));
    }
    if (dataAgeWarning && selectedTable?.id) {
      parts.push(`age:${selectedTable.id}:${tableData?.latestDataTimestamp || ""}`);
    }
    if (overviewFreshnessWarning && staleOverviewTop) {
      parts.push(`ovw:${staleOverviewTop.tableId}:${staleOverviewTop.latestTimestamp || ""}`);
    }
    return parts.join("|");
  }, [
    apiComm.status,
    erroredServers,
    activeTableComm.status,
    selectedDb?.connection_id,
    selectedTable?.id,
    dataAgeWarning,
    tableData?.latestDataTimestamp,
    overviewFreshnessWarning,
    staleOverviewTop
  ]);

  const currentAck = alarmFingerprint ? alarmAcks[alarmFingerprint] || null : null;

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (!user) {
      document.title = "Masuk · DB Viewer";
      return;
    }
    const hasFault =
      apiComm.status === "error" || activeTableComm.status === "error" || erroredServersCount > 0;
    const baseTitle = `${TAB_LABELS[tab] || "Dashboard"} · DB Viewer`;
    document.title = hasFault ? `[ALARM] ${baseTitle}` : baseTitle;
  }, [user, tab, apiComm.status, activeTableComm.status, erroredServersCount]);

  useEffect(() => {
    if (!user) return;
    const onKeyDown = e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (anyModalOpen || document.querySelector(".modalBackdrop, .drawerBackdrop")) return;
      const tag = e.target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable) {
        return;
      }
      if (e.key === "/") {
        const searchEl = document.querySelector("[data-shortcut-search='true']");
        if (searchEl && typeof searchEl.focus === "function") {
          e.preventDefault();
          searchEl.focus();
        }
      } else if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        refreshAll();
      } else if (e.key === "?") {
        e.preventDefault();
        setShowShortcutsModal(v => !v);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [user, anyModalOpen]);

  if (loading) return <main id="main-content" tabIndex={-1} className="loading">Memuat DB Viewer…</main>;

  if (!user) {
    return (
      <main id="main-content" tabIndex={-1} className="loginShell">
        <form className="loginCard" onSubmit={signIn}>
          <div className="loginCardTop">
            <div className="brandMark">
              <Icon name="database" />
            </div>
            <button
              type="button"
              className="iconButton themeToggleBtn"
              aria-label={theme === "dark" ? "Aktifkan mode terang" : "Aktifkan mode gelap"}
              title={theme === "dark" ? "Mode Terang" : "Mode Gelap"}
              onClick={() => setTheme(t => (t === "dark" ? "light" : "dark"))}
            >
              <Icon name={theme === "dark" ? "sun" : "moon"} size={16} />
            </button>
          </div>
          <p className="eyebrow">MONITORING MULTI-DATABASE</p>
          <h1>DB Viewer</h1>
          <p className="muted">Masuk untuk memantau database MySQL yang terhubung.</p>
          <label>
            Username
            <input
              value={login.username}
              onChange={e => setLogin({ ...login, username: e.target.value })}
              autoComplete="username"
              required
            />
          </label>
          <label>
            Password
            <PasswordField
              value={login.password}
              onChange={e => setLogin({ ...login, password: e.target.value })}
              autoComplete="current-password"
              required
            />
          </label>
          {error && <div className="error" role="alert">{error}</div>}
          <button className="primary full" disabled={busyKey === "login"}>
            {busyKey === "login" ? "Memproses…" : "Masuk"}
          </button>
          <div className="secureNote">
            <Icon name="shield" size={16} /> Akses baca-saja · Sesi terenkripsi
          </div>
        </form>
      </main>
    );
  }

  const hasCommError = apiComm.status === "error" || activeTableComm.status === "error";
  const manuallyPaused = isPaused || pollIntervalMs === 0;
  const intervalLabel = pollIntervalMs > 0 ? `${pollIntervalMs / 1000} dtk` : "Manual";

  const livePillClass = hasCommError
    ? "livePill error"
    : !isVisible || manuallyPaused || erroredServersCount > 0
      ? "livePill paused"
      : "livePill";

  const livePillPrimary = hasCommError
    ? "GANGGUAN KOMUNIKASI"
    : !isVisible || manuallyPaused
      ? "DIJEDA"
      : erroredServersCount > 0
        ? `PERINGATAN · ${intervalLabel}`
        : `ONLINE · ${intervalLabel}`;

  const livePillSecondary = hasCommError
    ? " · Data Beku"
    : !isVisible
      ? " (Tab Latar) · Baca-saja"
      : pollIntervalMs === 0
        ? " (Manual) · Baca-saja"
        : isPaused
          ? " (Operator) · Baca-saja"
          : erroredServersCount > 0
            ? " · Server Gangguan"
            : " · Baca-saja";

  const activeSortBy = sortBy || tableData.sortBy || "";
  const activeSortDir = sortBy ? sortDir : (tableData.sortDir || "desc");

  return (
    <div className="appShell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brandMark">
            <Icon name="database" />
          </div>
          <div>
            <b>DB Viewer</b>
            <small>MONITOR DATABASE</small>
          </div>
        </div>

        <nav aria-label="Navigasi utama">
          <div className="navLabel">RUANG KERJA</div>
          <button
            type="button"
            className={`navItem ${tab === "overview" ? "active" : ""}`}
            aria-current={tab === "overview" ? "page" : undefined}
            title="Ringkasan"
            onClick={() => setTab("overview")}
          >
            <Icon name="grid" /> Ringkasan
          </button>
          <button
            type="button"
            className={`navItem ${tab === "analytics" ? "active" : ""}`}
            aria-current={tab === "analytics" ? "page" : undefined}
            title="Analitik"
            onClick={() => setTab("analytics")}
          >
            <Icon name="chart" /> Analitik
          </button>
          <button
            type="button"
            className={`navItem ${tab === "databases" ? "active" : ""}`}
            aria-current={tab === "databases" ? "page" : undefined}
            title="Database"
            onClick={() => setTab("databases")}
          >
            <Icon name="database" /> Database
            <span className="navCount">{databases.length}</span>
          </button>
          <button
            type="button"
            className={`navItem ${tab === "connections" ? "active" : ""}`}
            aria-current={tab === "connections" ? "page" : undefined}
            title="Koneksi"
            onClick={() => setTab("connections")}
          >
            <Icon name="plug" /> Koneksi
          </button>
          {(user.role === "admin" || user.can_run_sql) && (
            <button
              type="button"
              className={`navItem ${tab === "querylab" ? "active" : ""}`}
              aria-current={tab === "querylab" ? "page" : undefined}
              title="Query Lab"
              onClick={() => setTab("querylab")}
            >
              <Icon name="terminal" /> Query Lab
            </button>
          )}

          {user.role === "admin" && (
            <>
              <div className="navLabel adminLabel">ADMINISTRASI</div>
              <button
                type="button"
                className={`navItem ${tab === "users" ? "active" : ""}`}
                aria-current={tab === "users" ? "page" : undefined}
                title="Manajemen Pengguna"
                onClick={() => setTab("users")}
              >
                <Icon name="users" /> Manajemen Pengguna
              </button>
              <button
                type="button"
                className={`navItem ${tab === "activity" ? "active" : ""}`}
                aria-current={tab === "activity" ? "page" : undefined}
                title="Log Aktivitas"
                onClick={() => setTab("activity")}
              >
                <Icon name="activity" /> Log Aktivitas
              </button>
            </>
          )}
        </nav>

        <div className="sidebarBottom">
          <div className="userAvatar" aria-hidden="true">{user.username.slice(0, 1).toUpperCase()}</div>
          <div className="userMeta">
            <b>{user.username}</b>
            <small>{user.role}</small>
          </div>
          <div className="sidebarActions">
            <button
              type="button"
              className="iconButton"
              aria-label="Ganti password"
              title="Ganti password"
              onClick={() => {
                setModalError("");
                setPasswordForm({ currentPassword: "", newPassword: "" });
                setShowPasswordModal(true);
              }}
            >
              <Icon name="key" size={16} />
            </button>
            <button
              type="button"
              className="iconButton"
              aria-label="Keluar dari akun"
              title="Keluar"
              onClick={signOut}
            >
              <Icon name="logout" size={16} />
            </button>
          </div>
        </div>
      </aside>

      <main id="main-content" tabIndex={-1} className="main">
        <header className="topbar">
          <div className="topbarBreadcrumbs">
            <span className="breadcrumb">Ruang Kerja</span>
            <Icon name="chevron" />
            <b>{TAB_LABELS[tab]}</b>
            {tab === "databases" && selectedDb && (
              <>
                <Icon name="chevron" />
                <span className="breadcrumb">{selectedDb.schema_name}</span>
              </>
            )}
            {tab === "databases" && selectedTable && (
              <>
                <Icon name="chevron" />
                <b>{selectedTable.table_name}</b>
              </>
            )}
          </div>
          <div className="topActions">
            <span
              className={livePillClass}
              title={apiComm.errorMessage || activeTableComm.errorMessage || "Status komunikasi"}
            >
              <i /> {livePillPrimary}
              <span className="pillDetail">{livePillSecondary}</span>
            </span>
            <button
              type="button"
              className="secondary smallButton"
              disabled={pollIntervalMs === 0}
              onClick={() => setIsPaused(prev => !prev)}
              title={isPaused ? "Lanjutkan pembaruan otomatis" : "Jeda pembaruan otomatis"}
            >
              {isPaused ? "Lanjutkan" : "Jeda"}
            </button>
            <select
              className="intervalSelect"
              aria-label="Interval auto-refresh"
              value={String(pollIntervalMs)}
              onChange={e => {
                const next = Number(e.target.value);
                setPollIntervalMs(next);
                if (next > 0) setIsPaused(false);
              }}
            >
              {POLL_INTERVAL_OPTIONS.map(opt => (
                <option key={opt.value} value={String(opt.value)}>
                  {opt.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="iconButton themeToggleBtn"
              aria-label={theme === "dark" ? "Aktifkan mode terang" : "Aktifkan mode gelap"}
              title={theme === "dark" ? "Mode Terang" : "Mode Gelap"}
              onClick={() => setTheme(t => (t === "dark" ? "light" : "dark"))}
            >
              <Icon name={theme === "dark" ? "sun" : "moon"} size={16} />
            </button>
            <button
              type="button"
              className="iconButton"
              aria-label="Pintasan keyboard dan glosarium"
              title="Pintasan & glosarium (?)"
              onClick={() => setShowShortcutsModal(true)}
            >
              <Icon name="help" size={16} />
            </button>
            <button
              type="button"
              className="iconButton"
              aria-label="Muat ulang semua data"
              title="Muat ulang (r)"
              onClick={refreshAll}
            >
              <Icon name="refresh" />
            </button>
          </div>
        </header>

        <div className="content">
          <HmiStatusBanner
            apiComm={apiComm}
            tableComm={activeTableComm}
            connections={connections}
            dataAgeWarning={dataAgeWarning}
            overviewFreshnessWarning={overviewFreshnessWarning}
            alarmFingerprint={alarmFingerprint}
            ackInfo={currentAck}
            onAcknowledge={handleAcknowledgeAlarm}
            onRetry={refreshAll}
          />

          {error && !anyModalOpen && (
            <div className="error banner" role="alert">
              <span>{error}</span>
              <button
                type="button"
                aria-label="Tutup pesan kesalahan"
                onClick={() => setError("")}
              >
                ×
              </button>
            </div>
          )}
          {toast && (
            <div className="success banner" role="status" aria-live="polite">
              <span>{toast}</span>
              <button
                type="button"
                aria-label="Tutup notifikasi"
                onClick={() => setToast("")}
              >
                ×
              </button>
            </div>
          )}

          {tab === "overview" && (
            <OverviewTab
              user={user}
              stats={stats}
              connections={connections}
              databases={databases}
              overviewHealth={overviewHealth}
              overviewHealthLoading={overviewHealthLoading}
              dataQuality={dataQuality}
              dataQualityLoading={dataQualityLoading}
              busyKey={busyKey}
              onRefreshAll={refreshAll}
              onRefreshHealth={() => fetchOverviewHealth({ silent: false, refresh: true })}
              onRefreshDataQuality={() => fetchDataQuality({ silent: false, refresh: true })}
              onScanDataQuality={triggerDataQualityScan}
              onNavigateTab={setTab}
              onOpenReportSnapshot={() => {
                trackUiEvent("report_snapshot_opened", "overview");
                setShowReportModal(true);
              }}
              onRediscover={rediscover}
              onSelectDatabase={d => {
                selectDb(d);
                setTab("databases");
              }}
              onDrillDownTable={openTableWithContext}
            />
          )}

          {tab === "analytics" && (
            <AnalyticsTab
              user={user}
              databases={databases}
              onDrillDownTable={openTableWithContext}
              onOpenReportSnapshot={() => {
                trackUiEvent("report_snapshot_opened", "analytics");
                setShowReportModal(true);
              }}
              onTrackEvent={trackUiEvent}
            />
          )}

          {tab === "databases" && (
            <DatabaseExplorerTab
              user={user}
              dbSearch={dbSearch}
              setDbSearch={setDbSearch}
              visibleDbs={visibleDbs}
              selectedDb={selectedDb}
              onSelectDb={selectDb}
              tables={tables}
              selectedTable={selectedTable}
              onSelectTable={selectTable}
              tableData={tableData}
              tableStale={tableStale}
              tableLoading={tableLoading}
              activeSortBy={activeSortBy}
              activeSortDir={activeSortDir}
              sortSpecs={sortSpecs}
              onSort={handleSort}
              onNavigateFk={handleNavigateFk}
              onRefreshTableMeta={() =>
                selectedTable &&
                fetchTableRows(
                  selectedTable,
                  page,
                  appliedTableSearch,
                  sortBy,
                  sortDir,
                  searchColumn,
                  limit,
                  {
                    silent: true,
                    showLoader: false,
                    sMode: searchMode,
                    nextFilters: filters,
                    nextSortSpecs: sortSpecs
                  }
                )
              }
              tableSearchInput={tableSearchInput}
              setTableSearchInput={setTableSearchInput}
              searchColumn={searchColumn}
              onChangeSearchColumn={handleSearchColumnChange}
              searchMode={searchMode}
              onChangeSearchMode={handleSearchModeChange}
              onApplySearchNow={applySearchNow}
              onClearTableSearch={clearTableSearch}
              filters={filters}
              onChangeFilters={handleChangeFilters}
              page={page}
              limit={limit}
              onChangePage={nextPage =>
                openTable(
                  selectedTable,
                  nextPage,
                  appliedTableSearch,
                  sortBy,
                  sortDir,
                  searchColumn,
                  limit,
                  searchMode,
                  filters,
                  sortSpecs
                )
              }
              onChangeLimit={handleLimitChange}
              onRefreshTable={() =>
                openTable(
                  selectedTable,
                  page,
                  appliedTableSearch,
                  sortBy,
                  sortDir,
                  searchColumn,
                  limit,
                  searchMode,
                  filters,
                  sortSpecs
                )
              }
              onExportFull={handleExportFull}
              metricColumn={metricColumn}
              onChangeMetricColumn={setMetricColumn}
              tableSummary={tableSummary}
              busyKey={busyKey}
              dataAgeLabel={dataAgeLabel}
              pollIntervalMs={pollIntervalMs}
              isPaused={isPaused}
            />
          )}

          {tab === "connections" && (
            <ConnectionsTab
              user={user}
              connections={connections}
              busyKey={busyKey}
              onOpenAdd={openAddConnectionModal}
              onOpenEdit={openEditConnectionModal}
              onTest={testConnectionHealth}
              onRediscover={rediscover}
              onOpenDelete={c => {
                setModalError("");
                setDeleteTarget(c);
              }}
            />
          )}

          {tab === "querylab" && (user.role === "admin" || user.can_run_sql) && (
            <QueryLabTab
              user={user}
              connections={connections}
              databases={databases}
              onTrackEvent={trackUiEvent}
            />
          )}

          {tab === "users" && user.role === "admin" && (
            <UsersTab
              currentUser={user}
              users={users}
              connections={connections}
              userForm={userForm}
              setUserForm={setUserForm}
              busyKey={busyKey}
              onCreateUser={createUser}
              onActivateUser={activateUser}
              onRequestDeactivate={u => {
                setModalError("");
                setUserActionRequest({ type: "deactivate", user: u });
              }}
              onRequestRoleChange={(u, nextRole) => {
                if (u.role === nextRole) return;
                setModalError("");
                setUserActionRequest({ type: "role", user: u, nextRole });
              }}
              onRequestDeleteUser={u => {
                setModalError("");
                setUserActionRequest({ type: "delete", user: u });
              }}
              onOpenResetPassword={u => {
                setModalError("");
                setResetNewPassword("");
                setResetTargetUser(u);
              }}
              onOpenUserAccess={u => {
                setModalError("");
                setAccessTargetUser(u);
              }}
            />
          )}

          {tab === "activity" && user.role === "admin" && (
            <ActivityTab
              isVisible={isVisible}
              isPaused={isPaused}
              pollIntervalMs={pollIntervalMs}
            />
          )}
        </div>
      </main>

      <ConnectionModal
        open={connModalOpen}
        isEdit={Boolean(editingConnId)}
        form={form}
        setForm={setForm}
        busy={busyKey === "conn-modal"}
        error={modalError}
        onSubmit={submitConnectionModal}
        onClose={() => {
          setConnModalOpen(false);
          setEditingConnId(null);
          setForm(EMPTY_CONN_FORM);
          setModalError("");
        }}
      />

      <DeleteConnectionModal
        target={deleteTarget}
        busy={Boolean(deleteTarget && busyKey === `delete:${deleteTarget.id}`)}
        error={modalError}
        onConfirm={confirmRemoveConnection}
        onClose={() => {
          setDeleteTarget(null);
          setModalError("");
        }}
      />

      <ChangePasswordModal
        open={showPasswordModal}
        username={user.username}
        form={passwordForm}
        setForm={setPasswordForm}
        busy={busyKey === "change-password"}
        error={modalError}
        onSubmit={changePassword}
        onClose={() => {
          setShowPasswordModal(false);
          setPasswordForm({ currentPassword: "", newPassword: "" });
          setModalError("");
        }}
      />

      <AdminResetPasswordModal
        targetUser={resetTargetUser}
        newPassword={resetNewPassword}
        setNewPassword={setResetNewPassword}
        busy={Boolean(resetTargetUser && busyKey === `user:${resetTargetUser.id}`)}
        error={modalError}
        onSubmit={submitAdminResetPassword}
        onClose={() => {
          setResetTargetUser(null);
          setResetNewPassword("");
          setModalError("");
        }}
      />

      <ConfirmUserActionModal
        actionRequest={userActionRequest}
        busy={Boolean(userActionRequest && busyKey === `user:${userActionRequest.user.id}`)}
        error={modalError}
        onConfirm={executeConfirmUserAction}
        onClose={() => {
          setUserActionRequest(null);
          setModalError("");
        }}
      />

      <UserAccessModal
        targetUser={accessTargetUser}
        connections={connections}
        busy={Boolean(accessTargetUser && busyKey === `user:${accessTargetUser.id}`)}
        error={modalError}
        onSave={saveUserAccess}
        onClose={() => {
          setAccessTargetUser(null);
          setModalError("");
        }}
      />

      <ShortcutsModal
        open={showShortcutsModal}
        onClose={() => setShowShortcutsModal(false)}
      />

      <ReportSnapshotModal
        open={showReportModal}
        onClose={() => setShowReportModal(false)}
        overviewData={overviewHealth}
        dataQuality={dataQuality}
        user={user}
        onPrintReport={() => trackUiEvent("report_snapshot_printed", tab)}
      />
    </div>
  );
}
