const LOG_LEVELS = { error: 0, warn: 1, info: 2 };

function formatLog(level, msg, meta) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...(meta && typeof meta === "object" ? meta : {})
  };
  if (process.env.LOG_FORMAT === "pretty") {
    return JSON.stringify(entry, null, 2);
  }
  return JSON.stringify(entry);
}

function writeLog(level, msg, meta) {
  const line = formatLog(level, msg, meta);
  if (LOG_LEVELS[level] <= LOG_LEVELS.warn) {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

const logger = {
  info(msg, meta) {
    writeLog("info", msg, meta);
  },
  warn(msg, meta) {
    writeLog("warn", msg, meta);
  },
  error(msg, meta) {
    writeLog("error", msg, meta);
  }
};

module.exports = logger;
