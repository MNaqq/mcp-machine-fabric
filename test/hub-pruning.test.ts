import { afterEach, expect, test, vi } from "vitest";
import { HubStore, type RequestState } from "../src/hub/store.js";

const NOW = Date.UTC(2026, 11, 3, 15, 0);
const RETENTION = 30 * 24 * 3600 * 1000;
const stores: HubStore[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
});

function fixture() {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  const store = new HubStore(":memory:");
  stores.push(store);
  // This additional production index is useful for status queries, but can
  // make SQLite scan recent wide receipts during a no-op retention pass.
  store.db.exec("CREATE INDEX requests_by_state ON requests(state)");
  return store;
}

function add(store: HubStore, id: string, state: RequestState, created: number, payload = "") {
  store.db.prepare(`INSERT INTO requests
    (request_id,machine,tool,effect,principal,idempotency_key,args_summary,state,created_at,updated_at,outcome_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id,"fixture-machine","run_command","exec","fixture-owner",id,"{}",state,created,created,payload);
}

test("no-op retention uses the age range despite the competing state index", () => {
  const store = fixture();
  const payload = JSON.stringify({ ok: true, text: "x".repeat(8192) });
  for (let i = 0; i < 500; i++) add(store, `recent-${i}`, "completed", NOW - i, payload);
  const statements: string[] = [];
  const prepare = store.db.prepare.bind(store.db);
  vi.spyOn(store.db, "prepare").mockImplementation((sql: string) => {
    statements.push(sql);
    return prepare(sql);
  });
  expect(store.pruneRequests(RETENTION)).toBe(0);
  const deletion = statements.find((sql) => /^DELETE FROM requests\b/.test(sql));
  expect(deletion).toBeDefined();
  const plan = prepare("EXPLAIN QUERY PLAN " + deletion).all(NOW - RETENTION);
  const details = plan.map((row) => String(row.detail)).join("\n");
  expect(details).toMatch(/requests_by_time.*created_at</);
  expect(details).not.toContain("requests_by_state");
  expect(store.db.prepare("SELECT count(*) AS n FROM requests").get()?.n).toBe(500);
});

test("retention preserves unresolved and boundary receipts and cleans only orphan routes", () => {
  const store = fixture();
  const terminal: RequestState[] = ["completed", "failed", "not_dispatched"];
  const unresolved: RequestState[] = ["dispatched", "accepted", "dispatched_unknown"];
  for (const state of [...terminal, ...unresolved]) {
    add(store, `old-${state}`, state, NOW - RETENTION - 1);
    store.db.prepare("INSERT INTO request_routes VALUES (?,?)").run(`old-${state}`, "fixture-state");
  }
  add(store, "boundary", "completed", NOW - RETENTION);
  add(store, "recent", "completed", NOW - RETENTION + 1);
  store.db.prepare("INSERT INTO request_routes VALUES (?,?)").run("orphan", "fixture-state");
  expect(store.pruneRequests(RETENTION)).toBe(3);
  const ids = store.db.prepare("SELECT request_id FROM requests ORDER BY request_id").all().map((row) => row.request_id);
  expect(ids).toEqual(["boundary", "old-accepted", "old-dispatched", "old-dispatched_unknown", "recent"]);
  const routes = store.db.prepare("SELECT request_id FROM request_routes ORDER BY request_id").all().map((row) => row.request_id);
  expect(routes).toEqual(["old-accepted", "old-dispatched", "old-dispatched_unknown"]);
  expect(store.pruneRequests(RETENTION)).toBe(0);
});
