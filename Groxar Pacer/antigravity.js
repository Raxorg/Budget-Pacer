const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const https = require("node:https");
const http = require("node:http");
const run = require("node:util").promisify(require("node:child_process").execFile);

// Ask Windows only for Antigravity language servers in this user's session.
// Keep the per-process request header in memory, out of saved data and API responses.
async function desktopServers() {
  if (process.platform !== "win32") throw Error("Windows required");
  const script = [
    "$ErrorActionPreference='Stop'",
    "$session=(Get-Process -Id $PID).SessionId",
    "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$servers=Get-CimInstance Win32_Process -Filter \"SessionId=$session AND (Name LIKE 'language_server%' OR Name LIKE 'language-server%')\"",
    "foreach($s in $servers){",
    " if($s.ExecutablePath -notmatch 'antigravity' -and $s.CommandLine -notmatch '--app_data_dir[ =]+antigravity'){continue}",
    " if((Invoke-CimMethod -InputObject $s -MethodName GetOwnerSid).Sid -ne $sid){continue}",
    " $token=$null",
    " if($s.CommandLine -match '--csrf_token[ =]+\"?([a-zA-Z0-9._-]+)'){$token=$Matches[1]}",
    " $ports=@(Get-NetTCPConnection -State Listen -OwningProcess $s.ProcessId -ErrorAction SilentlyContinue | Where-Object {$_.LocalAddress -in '127.0.0.1','0.0.0.0','::'} | Select-Object -ExpandProperty LocalPort -Unique)",
    " if($ports.Count){[pscustomobject]@{pid=$s.ProcessId;token=$token;ports=$ports} | ConvertTo-Json -Compress}",
    "}"
  ].join("\n");
  const { stdout } = await run(path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 12000 });
  return stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

// Standalone desktop publishes connection details per instance. Old files can
// survive restarts, so only use the current process's own listening port.
function endpoints({ pid, ports, token }, dir = path.join(os.homedir(), ".gemini", "antigravity", "daemon")) {
  for (const port of ports) {
    try {
      const hub = JSON.parse(fs.readFileSync(path.join(dir, "hub_" + port + ".json"), "utf8"));
      if (hub.pid !== pid || !hub.csrfToken) continue;
      if (hub.httpsPort === port || hub.httpPort === port)
        return [{ port, token: hub.csrfToken, secure: hub.httpsPort === port }];
    } catch { /* Older builds use the launch flag. */ }
  }
  return token ? ports.map(port => ({ port, token, secure: true })) : [];
}

function requestLocal({port, token, secure}, method) {
  return new Promise((resolve, reject) => {
    // The app uses a self-signed certificate. Scope this to its own loopback listener.
    const req = (secure ? https : http).request({
      hostname: "127.0.0.1", port, method: "POST", rejectUnauthorized: false, agent: false,
      path: "/exa.language_server_pb.LanguageServerService/" + method,
      headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1",
        "X-Codeium-Csrf-Token": token },
      signal: AbortSignal.timeout(3000)
    }, res => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("error", reject);
      res.on("data", chunk => {
        raw += chunk;
        if (raw.length > 4 * 1024 * 1024) res.destroy(Error("Response too large"));
      });
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(Error("Unavailable"));
        try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify({ metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en", ideVersion: "unknown" } }));
  });
}

// Older responses and saved snapshots repeat a shared quota for each model
// and reasoning level. Merge matching readings only within a model family.
function groupModels(rows) {
  const groups = new Map();
  for (const row of rows) {
    const family = /^Gemini\b/i.test(row.label) ? "Gemini Models" :
      /^(Claude|GPT)\b/i.test(row.label) ? "Claude and GPT models" : row.label;
    const key = JSON.stringify([family, row.used, row.resetsAt]);
    if (!groups.has(key)) groups.set(key, { ...row, names: new Set(), family });
    groups.get(key).names.add(row.label?.replace(/ \((XHigh|High|Medium|Low)\)$/i, ""));
  }
  const values = [...groups.values()];
  return values.map(({names, family, ...w}) => ({
    ...w, label: values.some(v => v.family === family && v.names !== names) ? [...names].join(", ") : family
  }));
}

function quotaWindows(summary, status) {
  const windows = [];
  function add(label, left, time, minutes, description) {
    if (!Number.isFinite(left) || left < 0 || left > 1) return;
    const reset = Date.parse(time);
    windows.push({ label, used: (1 - left) * 100, minutes, resetsAt: reset > 0 ? reset / 1000 : null,
      description: typeof description === "string" ? description : "" });
  }
  for (const group of summary?.response?.groups || summary?.groups || []) {
    for (const b of group.buckets || []) {
      if (b.enabled === false) continue;
      const key = [b.bucketId, b.displayName, b.window].join(" ");
      const minutes = /weekly|7.day/i.test(key) ? 10080 : /5[ -]?h|session/i.test(key) ? 300 : null;
      const name = group.displayName || b.bucketId?.replace(/-(weekly|5h)$/i, "");
      const cadence = minutes === 300 ? "5-hour" : minutes ? "Weekly" : b.displayName;
      add([name, cadence].filter(Boolean).join(" · "), b.remainingFraction ?? b.remaining?.remainingFraction,
        b.resetTime || b.remaining?.resetTime || b.resetsAt, minutes, b.description);
    }
  }
  if (windows.length) return windows;
  for (const m of status.cascadeModelConfigData?.clientModelConfigs || []) {
    add(m.label || m.displayName || "Model", m.quotaInfo?.remainingFraction, m.quotaInfo?.resetTime, null);
  }
  return groupModels(windows);
}

async function readAccount(call) {
  const status = (await call("GetUserStatus")).userStatus;
  const name = status?.email?.trim().toLowerCase();
  if (!name || !name.includes("@")) return null;
  let summary;
  try { summary = await call("RetrieveUserQuotaSummary"); } catch { /* Older desktop builds */ }
  if (summary) {
    // An account can switch between the two requests. Never assign its quota to another email.
    const after = (await call("GetUserStatus")).userStatus;
    if (after?.email?.trim().toLowerCase() !== name) return null;
  }
  return { name, windows: quotaWindows(summary, status) };
}

async function scanDesktop() {
  const servers = await desktopServers();
  const results = await Promise.allSettled(servers.flatMap(server =>
    endpoints(server).map(endpoint => readAccount(method => requestLocal(endpoint, method)))));
  const found = new Map();
  for (const { value } of results) {
    if (!value) continue;
    const prev = found.get(value.name);
    if (!prev?.windows.length || value.windows.some(w => w.minutes)) found.set(value.name, value);
  }
  return [...found.values()];
}

function createTracker(root = path.join(os.homedir(), ".groxar-pacer"), scan = scanDesktop) {
  const file = path.join(root, "desktop-accounts.json");
  let saved = [], detected = [], pending, next = 0, error = "";
  try { saved = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") error = "Could not read saved accounts."; }
  for (const a of saved) {
    if (a.windows.every(w => !w.minutes && !w.label?.includes(" · "))) a.windows = groupModels(a.windows);
  }
  const unreadable = !!error;
  function save(list) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file + ".tmp", JSON.stringify(list), { mode: 0o600 });
    fs.renameSync(file + ".tmp", file);
    saved = list;
  }
  async function refresh() {
    if (pending) return pending;
    pending = scan().then(rows => {
      const updated = Date.now();
      detected = rows.map(row => ({ ...row, updated }));
      error = "";
      const list = saved.map(a => detected.find(d => d.name === a.name && d.windows.length) || a);
      if (list.some((a,i) => a !== saved[i])) save(list);
    }).catch(() => {
      detected = [];
      error = "Couldn’t check Antigravity. Open the Windows desktop app, sign in and try again.";
    }).finally(() => { next = Date.now() + 60000; pending = null; });
    return pending;
  }
  return async function handle(req, res) {
    const reply = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const host = req.headers.host;
    if (!["localhost", "127.0.0.1"].some(h => host === h + ":" + req.socket.localPort) ||
        req.headers["x-pacer"] !== "1" || (req.headers.origin && req.headers.origin !== "http://" + host))
      return reply(403, { error: "Open Pacer on localhost." });
    if (unreadable) return reply(500, { error });
    try {
      if (req.method === "POST") {
        let body = "";
        req.setEncoding("utf8");
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 1024) return reply(413, { error: "Request too large." });
        }
        const { action, name } = JSON.parse(body) || {};
        if (action === "refresh") await refresh();
        else if (action === "add") {
          const account = detected.find(a => a.name === name);
          if (!account) return reply(404, { error: "Account unavailable. Check again." });
          if (!saved.some(a => a.name === name)) save([...saved, account]);
        } else if (action === "remove") {
          save(saved.filter(a => a.name !== name));
        } else return reply(400, { error: "Unknown action." });
      } else if (req.method !== "GET") return reply(405, {});
      else if (Date.now() >= next) await refresh();
      reply(200, {
        error,
        available: detected.map(d => d.name).filter(name => !saved.some(a => a.name === name)),
        accounts: saved.map(a => {
          const current = detected.find(d => d.name === a.name);
          const live = !!current?.windows.length;
          return { ...a, live, message: live ? "" : current ? "Waiting for quota data" : "Saved · switch to this account in Antigravity to update" };
        })
      });
    } catch (e) {
      if (e instanceof SyntaxError) return reply(400, { error: "Invalid request." });
      reply(500, { error: "Could not update local Antigravity accounts." });
    }
  };
}

module.exports = { createTracker, readAccount, scanDesktop, endpoints };
