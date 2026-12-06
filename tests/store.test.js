"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const REPO_DIR = path.resolve(__dirname, "..");

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "deskboard-test-"));
}

function loadModules(dir) {
  const prev = process.env.DESKBOARD_DIR;
  process.env.DESKBOARD_DIR = dir;
  delete require.cache[require.resolve(path.join(REPO_DIR, "store.js"))];
  delete require.cache[require.resolve(path.join(REPO_DIR, "mcp-server.js"))];
  const store = require(path.join(REPO_DIR, "store.js"));
  const mcp = require(path.join(REPO_DIR, "mcp-server.js"));
  if (prev === undefined) delete process.env.DESKBOARD_DIR;
  else process.env.DESKBOARD_DIR = prev;
  return { store, mcp };
}

function runWorker(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], {
      cwd: REPO_DIR,
      env: Object.assign({}, process.env, env),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ out, err });
      else reject(new Error("Worker exited " + code + ": " + err + out));
    });
  });
}

function httpReq(port, method, urlPath, headers, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const reqHeaders = Object.assign(
      { Host: "127.0.0.1:" + port, "X-Deskboard": "1" },
      payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {},
      headers || {}
    );
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers: reqHeaders }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (e) { /* non-json */ }
        resolve({ status: res.statusCode, body: parsed, raw });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("readData returns empty collections when data.json does not exist", () => {
  const dir = makeTmpDir();
  try {
    const { store } = loadModules(dir);
    const d = store.readData();
    store.COLS.forEach((c) => assert.deepEqual(d[c], []));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readData throws on corrupt/empty/non-object data.json and never overwrites it", () => {
  const cases = [
    ["truncated JSON", '{"todos": [{"id": "1", "title": "keep"'],
    ["empty file", ""],
    ["JSON array", "[]"],
    ["JSON null", "null"]
  ];

  for (const [label, content] of cases) {
    const dir = makeTmpDir();
    try {
      const { store, mcp } = loadModules(dir);
      fs.writeFileSync(store.FILES.data, content, "utf8");

      assert.throws(() => store.readData(), (err) => err && err.code === "EJSONPARSE", label);
      assert.throws(
        () => mcp.call("deskboard_add", { collection: "todos", item: { title: "should not wipe" } }),
        (err) => err && err.code === "EJSONPARSE",
        "mcp deskboard_add must fail on " + label
      );
      assert.equal(fs.readFileSync(store.FILES.data, "utf8"), content, "corrupt data.json must stay untouched for " + label);

      if (content.trim()) {
        const backups = fs.readdirSync(path.join(dir, "backups")).filter((f) => f.startsWith("data-unreadable-"));
        assert.ok(backups.length >= 1, "unreadable backup should be saved for " + label);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("writeJson retries renameSync on transient EPERM/EBUSY without falling back to in-place writeFileSync", () => {
  const dir = makeTmpDir();
  const origRename = fs.renameSync;
  const origWriteFile = fs.writeFileSync;
  try {
    const { store } = loadModules(dir);
    const target = store.FILES.data;
    origWriteFile.call(fs, target, JSON.stringify({ todos: [{ id: "orig", title: "keep" }] }), "utf8");

    let renameCalls = 0;
    let directTargetWrites = 0;
    fs.writeFileSync = function patchedWriteFile(file, ...rest) {
      if (path.resolve(String(file)) === path.resolve(target)) directTargetWrites++;
      return origWriteFile.call(fs, file, ...rest);
    };
    fs.renameSync = function patchedRename(src, dst) {
      if (path.resolve(String(dst)) === path.resolve(target)) {
        renameCalls++;
        if (renameCalls <= 3) {
          const err = new Error("transient lock");
          err.code = renameCalls % 2 === 0 ? "EBUSY" : "EPERM";
          throw err;
        }
      }
      return origRename.call(fs, src, dst);
    };

    store.writeJson(target, { todos: [{ id: "new", title: "updated" }] }, { initialDelayMs: 2, maxDelayMs: 5 });
    assert.equal(renameCalls, 4);
    assert.equal(directTargetWrites, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { todos: [{ id: "new", title: "updated" }] });
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0);
  } finally {
    fs.renameSync = origRename;
    fs.writeFileSync = origWriteFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeJson rethrows and preserves original file when renameSync permanently fails", () => {
  const dir = makeTmpDir();
  const origRename = fs.renameSync;
  try {
    const { store } = loadModules(dir);
    const target = store.FILES.data;
    const initial = JSON.stringify({ todos: [{ id: "orig", title: "must survive" }] });
    fs.writeFileSync(target, initial, "utf8");

    fs.renameSync = function failingRename(src, dst) {
      if (path.resolve(String(dst)) === path.resolve(target)) {
        const err = new Error("persistent EPERM");
        err.code = "EPERM";
        throw err;
      }
      return origRename.call(fs, src, dst);
    };

    assert.throws(
      () => store.writeJson(target, { todos: [] }, { maxRetries: 2, initialDelayMs: 2, maxDelayMs: 5 }),
      (err) => err && err.code === "EPERM"
    );
    assert.equal(fs.readFileSync(target, "utf8"), initial);
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0);
  } finally {
    fs.renameSync = origRename;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("withLock supports same-process re-entrancy, timeout on active lock, and stale lock recovery", () => {
  const dir = makeTmpDir();
  try {
    const { store } = loadModules(dir);
    const target = store.FILES.data;
    const lockFile = path.resolve(target) + ".lock";

    // Re-entrancy + release on throw
    const val = store.withLock(target, () => store.withLock(target, () => "nested-ok"));
    assert.equal(val, "nested-ok");
    assert.equal(fs.existsSync(lockFile), false);

    assert.throws(() => store.withLock(target, () => { throw new Error("boom"); }), /boom/);
    assert.equal(fs.existsSync(lockFile), false);

    // Active lock held by current live PID times out
    fs.writeFileSync(lockFile, process.pid + ":" + Date.now() + ":other", "utf8");
    assert.throws(
      () => store.withLock(target, () => {}, { timeoutMs: 80, staleMs: 60000 }),
      (err) => err && err.code === "ELOCKTIMEOUT"
    );

    // Aged stale lock is reclaimed automatically
    const past = new Date(Date.now() - 30000);
    fs.utimesSync(lockFile, past, past);
    const recovered = store.withLock(target, () => "recovered", { timeoutMs: 500, staleMs: 1000 });
    assert.equal(recovered, "recovered");
    assert.equal(fs.existsSync(lockFile), false);

    // Dead PID lock older than 500ms is reclaimed automatically
    fs.writeFileSync(lockFile, "99999999:" + (Date.now() - 1000) + ":dead", "utf8");
    const slightlyPast = new Date(Date.now() - 1000);
    fs.utimesSync(lockFile, slightlyPast, slightlyPast);
    const deadRecovered = store.withLock(target, () => "dead-recovered", { timeoutMs: 500, staleMs: 60000 });
    assert.equal(deadRecovered, "dead-recovered");
    assert.equal(fs.existsSync(lockFile), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent multi-process mcp-server writes to data.json lose zero items", async () => {
  const dir = makeTmpDir();
  try {
    const { store } = loadModules(dir);
    store.writeData({ todos: [{ id: "seed", title: "seed task" }] });

    const workers = 6;
    const perWorker = 8;
    const tasks = [];
    for (let w = 0; w < workers; w++) {
      const script = `
        const mcp = require("./mcp-server");
        for (let i = 0; i < ${perWorker}; i++) {
          mcp.call("deskboard_add", {
            collection: "todos",
            item: { id: "w${w}-" + i, title: "Worker ${w} task " + i }
          });
        }
      `;
      tasks.push(runWorker(script, { DESKBOARD_DIR: dir }));
    }
    await Promise.all(tasks);

    const final = store.readData();
    assert.equal(final.todos.length, 1 + workers * perWorker);
    const ids = new Set(final.todos.map((t) => t.id));
    assert.equal(ids.size, 1 + workers * perWorker);
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".lock") || f.endsWith(".tmp")).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent multi-process requests.json updates preserve all pending requests and answers", async () => {
  const dir = makeTmpDir();
  try {
    const { store } = loadModules(dir);
    store.writeRequests({ heartbeat: 0, requests: [] });

    const enqueueWorkers = [];
    for (let w = 0; w < 4; w++) {
      const script = `
        const store = require("./store");
        for (let i = 0; i < 5; i++) {
          store.updateRequests((r) => {
            r.requests.push({ id: "req-${w}-" + i, kind: "ask", prompt: "p", status: "pending", createdAt: Date.now() });
          });
        }
      `;
      enqueueWorkers.push(runWorker(script, { DESKBOARD_DIR: dir }));
    }
    const heartbeatWorker = runWorker(`
      const store = require("./store");
      for (let i = 0; i < 20; i++) store.touchHeartbeat();
    `, { DESKBOARD_DIR: dir });

    await Promise.all([...enqueueWorkers, heartbeatWorker]);

    const after = store.readRequests();
    assert.equal(after.requests.length, 20);
    assert.ok(after.heartbeat > 0);

    // Concurrently answer requests while another process touches heartbeat
    const answerWorkers = [0, 1, 2, 3].map((w) => runWorker(`
      const mcp = require("./mcp-server");
      for (let i = 0; i < 5; i++) {
        mcp.call("deskboard_answer", { id: "req-${w}-" + i, text: "ans-${w}-" + i });
      }
    `, { DESKBOARD_DIR: dir }));
    await Promise.all(answerWorkers);

    const answered = store.readRequests();
    assert.equal(answered.requests.length, 20);
    assert.ok(answered.requests.every((r) => r.status === "answered" && r.answer === "ans-" + r.id.slice(4)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("server.js locks /api/data mtime checks and returns 500 without wiping on corrupt data.json", async () => {
  const dir = makeTmpDir();
  const port = 43000 + Math.floor(Math.random() * 10000);
  const srv = spawn(process.execPath, [path.join(REPO_DIR, "server.js")], {
    cwd: REPO_DIR,
    env: Object.assign({}, process.env, { DESKBOARD_DIR: dir, DESKBOARD_PORT: String(port) }),
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server did not start")), 5000);
      srv.stdout.on("data", (d) => {
        if (String(d).includes("Desk Board running")) {
          clearTimeout(timer);
          resolve();
        }
      });
      srv.on("exit", (code) => { clearTimeout(timer); reject(new Error("server exited early: " + code)); });
    });

    const get1 = await httpReq(port, "GET", "/api/data");
    assert.equal(get1.status, 200);
    assert.deepEqual(get1.body.data.todos, []);

    // Valid PUT succeeds
    const put1 = await httpReq(port, "PUT", "/api/data", { "X-Base-Mtime": String(get1.body.mtime) }, {
      todos: [{ id: "t1", title: "from http" }]
    });
    assert.equal(put1.status, 200);

    // Concurrent MCP edit updates data.json; stale PUT must get 409 with the new item
    await runWorker(`
      const mcp = require("./mcp-server");
      mcp.call("deskboard_add", { collection: "todos", item: { id: "t2", title: "from mcp" } });
    `, { DESKBOARD_DIR: dir });

    const stalePut = await httpReq(port, "PUT", "/api/data", { "X-Base-Mtime": "1" }, {
      todos: [{ id: "stale", title: "should reject" }]
    });
    assert.equal(stalePut.status, 409);
    assert.equal(stalePut.body.data.todos.length, 2);

    // Corrupt data.json: GET must return 500 (never 200 with empty arrays), and server stays alive
    const corrupt = '{"todos": [broken';
    fs.writeFileSync(path.join(dir, "data.json"), corrupt, "utf8");
    const corruptGet = await httpReq(port, "GET", "/api/data");
    assert.equal(corruptGet.status, 500);
    assert.equal(fs.readFileSync(path.join(dir, "data.json"), "utf8"), corrupt);

    // Restoring valid data.json lets the still-running server respond 200 again
    fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify({ todos: [{ id: "ok", title: "restored" }] }), "utf8");
    const recoveredGet = await httpReq(port, "GET", "/api/data");
    assert.equal(recoveredGet.status, 200);
    assert.equal(recoveredGet.body.data.todos[0].id, "ok");

    // Issue #2: non-object JSON payloads must return 400 without crashing the server
    for (const [method, endpoint] of [
      ["POST", "/api/open"],
      ["POST", "/api/app/start"],
      ["PUT", "/api/ai/config"],
      ["POST", "/api/ai/chat"],
      ["PUT", "/api/data"],
    ]) {
      for (const badBody of [null, [], "str", 42]) {
        const resp = await httpReq(port, method, endpoint, {}, badBody);
        assert.equal(resp.status, 400, `${method} ${endpoint} with ${JSON.stringify(badBody)} should return 400`);
      }
    }

    // Issue #2: PUT /api/data rejects malformed collection shapes and non-object items
    const badColPut = await httpReq(port, "PUT", "/api/data", { "X-Base-Mtime": String(recoveredGet.body.mtime) }, {
      todos: "not-an-array"
    });
    assert.equal(badColPut.status, 400);
    const badItemPut = await httpReq(port, "PUT", "/api/data", { "X-Base-Mtime": String(recoveredGet.body.mtime) }, {
      apps: [null, 123]
    });
    assert.equal(badItemPut.status, 400);

    // Issue #2: out-of-range / non-integer app ports must not crash /api/apps/status
    fs.writeFileSync(
      path.join(dir, "data.json"),
      JSON.stringify({
        apps: [
          { id: "huge", port: 99999 },
          { id: "float", port: 3000.5 },
          { id: "neg", port: -1 },
          { id: "nan", port: "abc" },
          { id: "badurl", url: "http://127.0.0.1:99999" },
        ]
      }),
      "utf8"
    );
    const statusRes = await httpReq(port, "GET", "/api/apps/status");
    assert.equal(statusRes.status, 200);
    assert.deepEqual(statusRes.body, { huge: null, float: null, neg: null, nan: null, badurl: null });
  } finally {
    srv.kill();
    await new Promise((res) => srv.on("close", res));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("index.html Undo callbacks re-lookup current state and refocus avoids unescaped selector interpolation", () => {
  const html = fs.readFileSync(path.join(REPO_DIR, "index.html"), "utf8");

  // Issue #3: toggleTodo Undo must look up current todo in S.todos rather than mutating closed-over `o`
  assert.doesNotMatch(html, /o\.done\s*=\s*false;\s*o\.doneAt\s*=\s*null;/);
  assert.match(html, /var cur = S\.todos\.filter\(function \(x\) \{ return x\.id === t\.id; \}\)\[0\];\s*if \(cur\) \{ cur\.done = false; cur\.doneAt = null; \}/);

  // Issue #3: removeItem Undo must look up current checklist via clById(clId) rather than mutating closed-over `cl`
  assert.doesNotMatch(html, /toast\("Removed item",\s*"Undo",\s*function \(\) \{\s*cl\.items\.push/);
  assert.match(html, /toast\("Removed item",\s*"Undo",\s*function \(\) \{\s*var cur = clById\(clId\);/);

  // Issue #3: UI.refocus must not interpolate UI.refocus into document.querySelector
  assert.doesNotMatch(html, /document\.querySelector\('input\[data-cl="' \+ UI\.refocus/);
  assert.match(html, /document\.querySelectorAll\("input\[data-cl\]"\)/);
});


