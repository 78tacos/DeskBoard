// Shared file storage for the Desk Board server and the MCP server.
const fs = require("fs");
const path = require("path");

const DIR = process.env.DESKBOARD_DIR ? path.resolve(process.env.DESKBOARD_DIR) : __dirname;
const FILES = {
  data: path.join(DIR, "data.json"),
  requests: path.join(DIR, "requests.json"),
  collected: path.join(DIR, "collected.json"),
  config: path.join(DIR, "config.json")
};
const COLS = ["todos", "projects", "attention", "links", "chatmap", "reviews", "checklists", "apps"];

const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const heldLocks = new Map();
const releasedLocks = new Map();
let tmpSeq = 0;

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, Math.ceil(ms));
}

function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) {
      const err = new Error("Short write: wrote " + offset + " of " + buf.length + " bytes");
      err.code = "EIO";
      throw err;
    }
    offset += written;
  }
}

function unlinkBestEffort(file) {
  let delay = 5;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.unlinkSync(file);
      return true;
    } catch (e) {
      if (e.code === "ENOENT") return true;
      if (!RETRY_CODES.has(e.code)) return false;
      sleepSync(delay);
      delay = Math.min(40, delay * 2);
    }
  }
  return false;
}

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function makeParseError(file, detail, cause) {
  const err = new Error("Failed to parse " + path.basename(file) + ": " + detail);
  err.code = "EJSONPARSE";
  if (cause) err.cause = cause;
  return err;
}

// Cross-process advisory lock using atomic O_CREAT | O_EXCL lockfiles with retry/backoff and stale lock recovery.
// Re-entrant within the same Node process so nested store helpers do not deadlock.
function withLock(file, fn, opts) {
  const lockFile = path.resolve(file) + ".lock";
  const depth = heldLocks.get(lockFile) || 0;
  if (depth > 0) {
    heldLocks.set(lockFile, depth + 1);
    try { return fn(); }
    finally { heldLocks.set(lockFile, depth); }
  }

  const options = opts || {};
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000;
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 15000;
  const deadline = Date.now() + timeoutMs;
  const token = process.pid + ":" + Date.now() + ":" + uid();
  let delay = 10;

  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lockFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    } catch (e) {
      if (e.code !== "EEXIST" && !RETRY_CODES.has(e.code)) throw e;

      let reclaimed = false;
      try {
        const st = fs.statSync(lockFile);
        const age = Date.now() - st.mtimeMs;
        let stale = age > staleMs;
        const orphanToken = releasedLocks.get(lockFile);
        let isOwnOrphan = false;
        if (!stale && (orphanToken || age > 500)) {
          try {
            const raw = fs.readFileSync(lockFile, "utf8").trim();
            if (orphanToken && raw === orphanToken) {
              stale = true;
              isOwnOrphan = true;
            } else if (age > 500) {
              const pid = Number(raw.split(":")[0]);
              if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) stale = true;
            }
          } catch (e2) { /* ignore transient read errors while inspecting lock */ }
        }
        if (stale) {
          const stalePath = lockFile + ".stale." + process.pid + "." + (++tmpSeq);
          try {
            fs.renameSync(lockFile, stalePath);
            try { fs.unlinkSync(stalePath); } catch (e2) { /* ignore */ }
            if (isOwnOrphan) releasedLocks.delete(lockFile);
            reclaimed = true;
          } catch (e2) {
            if (isOwnOrphan) {
              try {
                fs.unlinkSync(lockFile);
                releasedLocks.delete(lockFile);
                reclaimed = true;
              } catch (e3) { /* still locked; retry with backoff */ }
            }
          }
        }
      } catch (e2) {
        if (e2.code === "ENOENT") {
          releasedLocks.delete(lockFile);
          reclaimed = true;
        }
      }
      if (reclaimed) continue;

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const err = new Error("Timed out waiting for lock on " + path.basename(file));
        err.code = "ELOCKTIMEOUT";
        throw err;
      }
      const jitter = Math.floor(Math.random() * 5);
      sleepSync(Math.min(remaining, delay + jitter));
      delay = Math.min(50, Math.ceil(delay * 1.5));
      continue;
    }

    try {
      writeAllSync(fd, Buffer.from(token, "utf8"));
    } catch (e) {
      try { fs.closeSync(fd); } catch (e2) { /* ignore */ }
      unlinkBestEffort(lockFile);
      throw e;
    }
    try {
      fs.closeSync(fd);
    } catch (e) {
      unlinkBestEffort(lockFile);
      throw e;
    }
    releasedLocks.delete(lockFile);
    break;
  }

  heldLocks.set(lockFile, 1);
  try {
    return fn();
  } finally {
    let released = false;
    try {
      released = releaseLock(lockFile, token);
    } finally {
      heldLocks.delete(lockFile);
    }
    if (released) releasedLocks.delete(lockFile);
    else releasedLocks.set(lockFile, token);
  }
}

function releaseLock(lockFile, token) {
  let delay = 5;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const current = fs.readFileSync(lockFile, "utf8").trim();
      if (current && current !== token) return true; // lock was reclaimed by another process
      fs.unlinkSync(lockFile);
      return true;
    } catch (e) {
      if (e.code === "ENOENT") return true;
      if (!RETRY_CODES.has(e.code)) return false;
      sleepSync(delay);
      delay = Math.min(40, delay * 2);
    }
  }
  return false;
}

function readFileWithRetry(file, opts) {
  const options = opts || {};
  const maxRetries = Number.isFinite(options.maxRetries) ? options.maxRetries : 8;
  let delay = Number.isFinite(options.initialDelayMs) ? options.initialDelayMs : 10;
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.readFileSync(file, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") throw e;
      if (RETRY_CODES.has(e.code) && attempt < maxRetries) {
        sleepSync(delay);
        delay = Math.min(80, Math.ceil(delay * 1.6));
        continue;
      }
      throw e;
    }
  }
}

function readJson(file, fallback, opts) {
  const options = opts || {};
  let raw;
  try {
    raw = readFileWithRetry(file, options);
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    if (options.ignoreErrors) return fallback;
    throw e;
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    if (options.ignoreErrors) return fallback;
    throw makeParseError(file, e.message, e);
  }
}

function writeJson(file, obj, opts) {
  const options = opts || {};
  const maxRetries = Number.isFinite(options.maxRetries) ? options.maxRetries : 15;
  const maxDelayMs = Number.isFinite(options.maxDelayMs) ? options.maxDelayMs : 100;
  let delay = Number.isFinite(options.initialDelayMs) ? options.initialDelayMs : 10;
  const tmp = file + "." + process.pid + "." + (++tmpSeq) + ".tmp";
  const text = JSON.stringify(obj, null, 2);

  try {
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      writeAllSync(fd, Buffer.from(text, "utf8"));
      try { fs.fsyncSync(fd); } catch (e) { if (e.code !== "EINVAL") throw e; }
    } finally {
      fs.closeSync(fd);
    }

    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (e) {
        if (RETRY_CODES.has(e.code) && attempt < maxRetries) {
          sleepSync(delay);
          delay = Math.min(maxDelayMs, Math.ceil(delay * 1.5));
          continue;
        }
        throw e;
      }
    }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    throw e;
  }
}

const MISSING = Symbol("missing");
const MAX_UNREADABLE_BACKUPS = 10;

function readData() {
  let d;
  try {
    d = readJson(FILES.data, MISSING);
  } catch (e) {
    protectData();
    throw e;
  }
  if (d === MISSING) {
    const empty = {};
    COLS.forEach((c) => { empty[c] = []; });
    return empty;
  }
  if (!d || typeof d !== "object" || Array.isArray(d)) {
    protectData();
    throw makeParseError(FILES.data, "expected a JSON object");
  }
  COLS.forEach((c) => { if (!Array.isArray(d[c])) d[c] = []; });
  return d;
}

function pad(n) { return String(n).padStart(2, "0"); }
// Keeps one copy of the board per day (the last 14 days) and saves an unreadable data.json before it can be overwritten.
function protectData() {
  try {
    if (!fs.existsSync(FILES.data)) return;
    const raw = fs.readFileSync(FILES.data, "utf8");
    if (!raw.trim()) return;
    const dir = path.join(path.dirname(FILES.data), "backups");
    fs.mkdirSync(dir, { recursive: true });
    const n = new Date();
    let readable = true;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) readable = false;
    } catch (e) { readable = false; }
    if (!readable) {
      const unreadable = fs.readdirSync(dir).filter((x) => /^data-unreadable-\d{8}-\d{6}\.json$/.test(x)).sort();
      const latest = unreadable[unreadable.length - 1];
      if (latest && fs.readFileSync(path.join(dir, latest), "utf8") === raw) {
        unreadable.slice(0, -MAX_UNREADABLE_BACKUPS).forEach((x) => fs.unlinkSync(path.join(dir, x)));
        return;
      }
      const outName = "data-unreadable-" + n.getFullYear() + pad(n.getMonth() + 1) + pad(n.getDate()) + "-" + pad(n.getHours()) + pad(n.getMinutes()) + pad(n.getSeconds()) + ".json";
      fs.writeFileSync(path.join(dir, outName), raw);
      fs.readdirSync(dir).filter((x) => /^data-unreadable-\d{8}-\d{6}\.json$/.test(x)).sort().slice(0, -MAX_UNREADABLE_BACKUPS).forEach((x) => fs.unlinkSync(path.join(dir, x)));
      return;
    }
    const file = path.join(dir, "data-" + n.getFullYear() + "-" + pad(n.getMonth() + 1) + "-" + pad(n.getDate()) + ".json");
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, raw);
      fs.readdirSync(dir).filter((x) => /^data-\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort().slice(0, -14).forEach((x) => fs.unlinkSync(path.join(dir, x)));
    }
  } catch (e) { /* a backup problem must never stop the board saving */ }
}

function writeData(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) {
    throw new TypeError("Board data must be a JSON object.");
  }
  return withLock(FILES.data, () => {
    protectData();
    const out = {};
    COLS.forEach((c) => { out[c] = Array.isArray(d[c]) ? d[c] : []; });
    writeJson(FILES.data, out);
  });
}

function updateData(fn) {
  return withLock(FILES.data, () => {
    const d = readData();
    const result = fn(d);
    writeData(d);
    return result;
  });
}

function dataMtime() {
  try { return Math.floor(fs.statSync(FILES.data).mtimeMs); } catch (e) { return 0; }
}

// AI requests that Claude Desktop answers (see mcp-server.js). Also records when a session last touched the board.
function readRequests(opts) {
  let r;
  try {
    r = readJson(FILES.requests, MISSING, opts);
  } catch (e) {
    if (e && e.code === "EJSONPARSE") return { heartbeat: 0, requests: [] };
    throw e;
  }
  if (r === MISSING || !r || typeof r !== "object" || Array.isArray(r)) {
    return { heartbeat: 0, requests: [] };
  }
  return { heartbeat: Number(r.heartbeat) || 0, requests: Array.isArray(r.requests) ? r.requests : [] };
}

function writeRequests(r) {
  return withLock(FILES.requests, () => {
    const list = Array.isArray(r && r.requests) ? r.requests : [];
    const keep = list.filter((x) => x.status === "pending" || Date.now() - (x.updatedAt || x.createdAt || 0) < 3600000).slice(-30);
    writeJson(FILES.requests, { heartbeat: Number(r && r.heartbeat) || 0, requests: keep });
  });
}

function updateRequests(fn) {
  return withLock(FILES.requests, () => {
    const r = readRequests();
    const result = fn(r);
    writeRequests(r);
    return result;
  });
}

function touchHeartbeat() {
  return updateRequests((r) => {
    r.heartbeat = Date.now();
  });
}

module.exports = {
  DIR,
  FILES,
  COLS,
  withLock,
  readJson,
  writeJson,
  uid,
  readData,
  writeData,
  updateData,
  dataMtime,
  readRequests,
  writeRequests,
  updateRequests,
  touchHeartbeat
};
