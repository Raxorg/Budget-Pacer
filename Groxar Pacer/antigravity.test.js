const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { createTracker, readAccount } = require("./antigravity");

const status = email => ({ userStatus: { email, cascadeModelConfigData: { clientModelConfigs: [
  { label: "Gemini", quotaInfo: { remainingFraction: .25, resetTime: "2030-01-01T00:00:00Z" } }
] } } });
const summary = { response: { groups: [{ displayName: "Gemini", buckets: [
  { bucketId: "gemini-5h", remaining: { remainingFraction: 0 }, description: "Resets in 1 hour" },
  { bucketId: "gemini-weekly", remaining: { remainingFraction: .5 } },
  { bucketId: "unknown", remaining: {} }
] }] } };

test("desktop quotas include zero, skip unknown values and fall back to model usage", async () => {
  const a = await readAccount(async method => method === "GetUserStatus" ? status("A@example.org") : summary);
  assert.equal(a.name, "a@example.org");
  assert.deepEqual(a.windows.map(w => [w.minutes,w.used]), [[300,100],[10080,50]]);
  assert.equal(a.windows[0].description, "Resets in 1 hour");
  const b = await readAccount(async method => {
    if (method === "GetUserStatus") return status("b@example.org");
    throw Error("no summary");
  });
  assert.equal(b.windows[0].used, 75);
  assert.equal(b.windows[0].resetsAt, 1893456000);
});

test("rejects unknown identities and switches during quota lookup", async () => {
  const responses = [status("a@example.org"), summary, status("b@example.org")];
  assert.equal(await readAccount(async () => responses.shift()), null);
  assert.equal(await readAccount(async () => status("")), null);
});

test("registered accounts survive switching, restart, offline use and removal", async t => {
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "pacer-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = { name: "a@example.org", windows: [{ used: 75 }] };
  const b = { name: "b@example.org", windows: [{ used: 25 }] };
  let current = [a];
  const scan = async () => current;
  let handle = createTracker(root, scan);
  const server = http.createServer((req, res) => handle(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port + "/api/antigravity";
  async function request(change, status = 200) {
    const r = await fetch(url, { headers: { "X-Pacer": "1" }, method: change ? "POST" : "GET", body: JSON.stringify(change) });
    assert.equal(r.status, status);
    return r.json();
  }
  assert.equal((await fetch(url)).status, 403);
  assert.deepEqual((await request()).available, [a.name]);
  await request({ action: "add", name: b.name }, 404);
  await request({ action: "add", name: a.name });
  await request({ action: "add", name: a.name });
  current = [b];
  await request({ action: "refresh" });
  const list = (await request({ action: "add", name: b.name })).accounts;
  assert.deepEqual(list.map(x => [x.live,x.windows[0].used]), [[false,75],[true,25]]);
  current = [];
  handle = createTracker(root, scan);
  assert.deepEqual((await request()).accounts.map(x => x.live), [false,false]);
  current = [a,b];
  assert.deepEqual((await request({ action: "refresh" })).accounts.map(x => x.live), [true,true]);
  await request({ action: "remove", name: a.name });
  handle = createTracker(root, scan);
  assert.deepEqual((await request()).accounts.map(x => x.name), [b.name]);
});

test("standalone daemon must match the running process and listener", t => {
  const { endpoints } = require("./antigravity");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "pacer-hub-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = { pid: 42, ports: [12345] };
  const write = (pid,httpPort) => fs.writeFileSync(path.join(dir,"hub_12345.json"),
    JSON.stringify({pid,httpPort,httpsPort:0,csrfToken:"fixture"}));
  write(40,12345);
  assert.deepEqual(endpoints(server,dir),[]);
  write(42,12346);
  assert.deepEqual(endpoints(server,dir),[]);
  write(42,12345);
  assert.deepEqual(endpoints(server,dir),[{port:12345,token:"fixture",secure:false}]);
});

test("one weekly desktop bucket supersedes eight stale variants, including at zero", async () => {
  const user = status("test@example.org");
  const models = user.userStatus.cascadeModelConfigData.clientModelConfigs;
  models.length = 0;
  for (const family of ["Helium","Hydrogen"]) for (const level of ["High","Low","Medium","XHigh"])
    models.push({label:"Gemini "+family+" ("+level+")",quotaInfo:{remainingFraction:1}});
  for (const left of [.6132712, 0, 1]) {
    const bucket = { bucketId:"gemini-weekly",window:"weekly",remainingFraction:left,resetTime:"2030-01-01T00:00:00Z" };
    const result = await readAccount(async method => method === "GetUserStatus" ? user :
      { response:{ groups:[{ displayName:"Gemini Models",buckets:[bucket] }] } });
    assert.equal(result.windows.length,1);
    assert.equal(result.windows[0].label,"Gemini Models · Weekly");
    assert.equal(Math.round(100-result.windows[0].used),Math.round(100*left));
  }
  const fallback = () => readAccount(async method => method === "GetUserStatus" ? user : null);
  assert.equal((await fallback()).windows.length,1);
  models.push({label:"Claude",quotaInfo:{remainingFraction:1}});
  assert.equal((await fallback()).windows.length,2);
  models[0].quotaInfo.remainingFraction = .5;
  assert.equal((await fallback()).windows.length,3);
});
