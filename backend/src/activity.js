const pool = require("./core-db");

async function logActivity({ userId = null, action, connectionId = null, details = null, ip = null }) {
  try {
    let merged = details;
    if (ip) {
      const ipStr = String(ip).slice(0, 64);
      if (details && typeof details === "object" && !Array.isArray(details)) {
        merged = { ...details, ip: ipStr };
      } else if (details !== null && details !== undefined) {
        merged = { value: details, ip: ipStr };
      } else {
        merged = { ip: ipStr };
      }
    }
    const payload = merged !== null && merged !== undefined ? JSON.stringify(merged) : null;
    await pool.execute(
      "INSERT INTO activity_logs (user_id, action, connection_id, details) VALUES (?, ?, ?, ?)",
      [userId || null, String(action).slice(0, 100), connectionId ? Number(connectionId) : null, payload]
    );
  } catch (err) {
    console.error("Failed to write activity log:", err.message);
  }
}

async function pruneOldActivityLogs(retentionDays = 90) {
  try {
    const days = Math.max(1, Number(retentionDays) || 90);
    await pool.execute(
      "DELETE FROM activity_logs WHERE created_at < NOW() - INTERVAL ? DAY",
      [days]
    );
  } catch (err) {
    console.error("Failed to prune old activity logs:", err.message);
  }
}

async function pruneOldAlarmAcks(maxAgeHours = 72) {
  try {
    const hours = Math.max(1, Number(maxAgeHours) || 72);
    await pool.execute(
      "DELETE FROM alarm_acknowledgments WHERE acknowledged_at < NOW() - INTERVAL ? HOUR",
      [hours]
    );
  } catch (err) {
    console.error("Failed to prune old alarm acknowledgments:", err.message);
  }
}

async function pruneOldUiEvents(retentionDays = 90) {
  try {
    const days = Math.max(1, Number(retentionDays) || 90);
    await pool.execute(
      "DELETE FROM ui_events WHERE created_at < NOW() - INTERVAL ? DAY",
      [days]
    );
  } catch (err) {
    console.error("Failed to prune old UI telemetry events:", err.message);
  }
}

async function clearServerAlarmAcks(connectionId) {
  if (!connectionId) return;
  try {
    const targetId = String(connectionId);
    const [rows] = await pool.query(
      "SELECT id, fingerprint FROM alarm_acknowledgments WHERE fingerprint LIKE '%srv:%'"
    );
    const matchingIds = rows
      .filter(r =>
        String(r.fingerprint || "")
          .split("|")
          .some(token => token.startsWith("srv:") && token.slice(4).split(",").includes(targetId))
      )
      .map(r => r.id);

    if (matchingIds.length) {
      await pool.query(
        "DELETE FROM alarm_acknowledgments WHERE id IN (?)",
        [matchingIds]
      );
    }
  } catch (err) {
    console.error("Failed to clear server alarm acknowledgments:", err.message);
  }
}

module.exports = {
  logActivity,
  pruneOldActivityLogs,
  pruneOldAlarmAcks,
  pruneOldUiEvents,
  clearServerAlarmAcks
};
