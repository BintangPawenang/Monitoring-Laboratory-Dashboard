export const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000/api";
export const AUTO_REFRESH_MS = 3000;

export const POLL_INTERVAL_OPTIONS = [
  { value: 3000, label: "3 dtk" },
  { value: 10000, label: "10 dtk" },
  { value: 30000, label: "30 dtk" },
  { value: 0, label: "Manual" }
];

export const PAGE_LIMIT_OPTIONS = [25, 50, 100, 250, 500];

export const SEARCH_MODE_OPTIONS = [
  { value: "contains", label: "Mengandung" },
  { value: "prefix", label: "Awalan" },
  { value: "exact", label: "Persis" }
];

export const TAB_LABELS = {
  overview: "Ringkasan",
  analytics: "Analitik",
  databases: "Database",
  connections: "Koneksi",
  querylab: "Query Lab",
  users: "Manajemen Pengguna",
  activity: "Log Aktivitas"
};

export function trackUiEvent(eventName, target = "", meta = null) {
  if (!eventName) return;
  request("/telemetry/event", {
    method: "POST",
    body: JSON.stringify({
      eventName,
      target: String(target || "").slice(0, 160),
      ...(meta && typeof meta === "object" ? { meta } : {})
    }),
    skipAuthHandler: true
  }).catch(() => {});
}

export const CONNECTION_STATUS_LABELS = {
  connected: "Terhubung",
  disconnected: "Terputus",
  error: "Gangguan"
};

let onUnauthorized = null;

export function setUnauthorizedHandler(fn) {
  onUnauthorized = typeof fn === "function" ? fn : null;
}

export async function request(path, options = {}) {
  const { headers, skipAuthHandler = false, ...rest } = options;
  const res = await fetch(`${API}${path}`, {
    credentials: "include",
    cache: "no-store",
    ...rest,
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "DBViewer",
      ...(headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || "Permintaan gagal diproses.");
    err.status = res.status;
    err.code = data.code || null;
    err.data = data;
    if (
      res.status === 401 &&
      !skipAuthHandler &&
      data.code !== "INVALID_CURRENT_PASSWORD" &&
      !path.startsWith("/auth/login") &&
      !path.startsWith("/auth/me") &&
      onUnauthorized
    ) {
      onUnauthorized(err.message);
    }
    throw err;
  }
  return data;
}

export async function downloadFile(path, fallbackFilename = "export.csv") {
  const res = await fetch(`${API}${path}`, {
    credentials: "include",
    cache: "no-store",
    headers: {
      "X-Requested-With": "DBViewer"
    }
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const err = new Error(data.error || "Ekspor gagal diproses.");
    err.status = res.status;
    err.code = data.code || null;
    if (res.status === 401 && onUnauthorized) {
      onUnauthorized(err.message);
    }
    throw err;
  }
  const disposition = res.headers.get("content-disposition") || "";
  const match = disposition.match(/filename="?([^";]+)"?/i);
  const filename = match?.[1] || fallbackFilename;
  const truncated = res.headers.get("x-export-truncated") === "true";
  const maxRows = Number(res.headers.get("x-export-max-rows")) || 5000;
  const maxBytes = Number(res.headers.get("x-export-max-bytes")) || 10 * 1024 * 1024;

  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  return { truncated, maxRows, maxBytes, filename };
}
