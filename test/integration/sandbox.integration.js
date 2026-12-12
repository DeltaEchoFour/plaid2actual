/**
 * End-to-end tests against real services: Plaid's Sandbox and a real Actual server.
 * Run by .github/workflows/integration.yml; skipped unless these are set:
 *   PLAID_CLIENT_ID, PLAID_SANDBOX_SECRET  Plaid Sandbox keys (from the PLAID_CLIENT_ID and PLAID_CLIENT_SECRET
 *                                                   secrets of the "sandbox" GitHub environment)
 *   ACTUAL_TEST_SERVER_URL, ACTUAL_TEST_PASSWORD    a throwaway Actual server started by the workflow
 *
 * Never log secrets, access tokens or raw Plaid errors here: CI logs are visible to everyone with read access.
 */
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as actualApi from "@actual-app/api";
import { openDb } from "../../src/db.js";
import { createKeyring } from "../../src/secrets.js";
import { createActualRunner } from "../../src/actual.js";
import { createService } from "../../src/service.js";
import { buildApp } from "../../src/server.js";
import { createPlaidClient, describeError } from "../../src/plaid.js";

const env = process.env;
const configured = ["PLAID_CLIENT_ID", "PLAID_SANDBOX_SECRET", "ACTUAL_TEST_SERVER_URL", "ACTUAL_TEST_PASSWORD"].every((k) => env[k]);
const skip = configured ? false : "integration settings not provided";

const PASSWORD = "integration test password";
const INSTITUTION = "ins_109508"; // First Platypus Bank (Sandbox)
const BUDGET_NAME = `plaid2actual-ci-${Date.now()}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ctx;

/** Call the app like the browser does. */
async function call(method, url, payload, { cookie = ctx.cookie } = {}) {
    const res = await ctx.app.inject({ method, url, payload, headers: cookie ? { cookie } : {} });
    let body;
    try {
        body = res.json();
    } catch {
        body = res.body;
    }
    return { status: res.statusCode, body, res };
}

const ok = (r, what) => {
    assert.ok(r.status >= 200 && r.status < 300, `${what}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
};

function boot() {
    const keys = createKeyring();
    // Sandbox is a test-only option of the service; the app itself always uses Production.
    const service = createService({ db: ctx.db, keys, actual: ctx.runner, plaidEnv: "sandbox" });
    const app = buildApp({ db: ctx.db, keys, service });
    Object.assign(ctx, { keys, service, app, cookie: null });
}

/** Set the throwaway Actual server's password if it's brand new (only the test setup uses it; the app is given a token). */
async function bootstrapActualServer() {
    const base = env.ACTUAL_TEST_SERVER_URL.replace(/\/+$/, "");
    const needs = await (await fetch(`${base}/account/needs-bootstrap`)).json();
    if (!needs.data?.bootstrapped) {
        const res = await fetch(`${base}/account/bootstrap`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ password: env.ACTUAL_TEST_PASSWORD }),
        });
        assert.equal(res.status, 200, "Actual server bootstrap");
    }
}

/**
 * A session token for the throwaway server, which the app takes as its API key (the app passes it to Actual as
 * the same `sessionToken`). Never printed. Caveat: this is a login token, not a key made under Settings → Security →
 * API keys, so it proves the `sessionToken` path works but not that the server accepts those keys.
 */
let cachedActualToken;
async function actualToken() {
    // One token for the whole run, so the "nothing readable on disk" check looks for exactly what the app saved.
    if (cachedActualToken) return cachedActualToken;
    const res = await fetch(`${env.ACTUAL_TEST_SERVER_URL.replace(/\/+$/, "")}/account/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: env.ACTUAL_TEST_PASSWORD }),
    });
    assert.equal(res.status, 200, "Actual server login");
    const token = (await res.json()).data?.token;
    assert.ok(token, "Actual session token");
    cachedActualToken = token;
    return token;
}

/** Create a budget with two accounts on the Actual server. */
async function createBudgetOnServer(dataDir) {
    // Actual creates the budget's folder inside dataDir, but not dataDir itself.
    fs.mkdirSync(dataDir, { recursive: true });
    await actualApi.init({ serverURL: env.ACTUAL_TEST_SERVER_URL, password: env.ACTUAL_TEST_PASSWORD, dataDir, verbose: false });
    try {
        await actualApi.runImport(BUDGET_NAME, async () => {
            await actualApi.createAccount({ name: "CI Checking", offbudget: false }, 0);
            await actualApi.createAccount({ name: "CI Savings", offbudget: false }, 0);
        });
        const budget = (await actualApi.getBudgets()).find((b) => b.name === BUDGET_NAME && b.groupId);
        assert.ok(budget, "budget was uploaded to the Actual server");
        return budget.groupId;
    } finally {
        await actualApi.shutdown();
    }
}

/** Import until Plaid has the data ready (fresh Sandbox Items can take a few seconds). */
async function importUntil(predicate, what, attempts = 12) {
    let run;
    for (let i = 0; i < attempts; i++) {
        run = ok(await call("POST", "/api/import", {}), "import");
        if (predicate(run)) return run;
        await sleep(5000);
    }
    assert.fail(`${what}: last run ${JSON.stringify(run)}`);
}

const transactionsIn = (actualAccountId) =>
    ctx.runner.withBudget("verify", ctx.actualCreds, (api) => api.getTransactions(actualAccountId, "2000-01-01", "2100-01-01"));

describe("Plaid Sandbox + Actual server", { skip, timeout: 10 * 60_000, concurrency: false }, () => {
    before(async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p2a-integration-"));
        ctx = {
            dir,
            db: await openDb(path.join(dir, "db.json")),
            runner: createActualRunner({ dataRoot: path.join(dir, "actual-data") }),
            plaid: createPlaidClient({ env: "sandbox", clientId: env.PLAID_CLIENT_ID, secret: env.PLAID_SANDBOX_SECRET }),
            accessTokens: [],
        };
        await bootstrapActualServer();
        ctx.budgetId = await createBudgetOnServer(path.join(dir, "setup-actual"));
        ctx.actualCreds = { serverUrl: env.ACTUAL_TEST_SERVER_URL, apiKey: await actualToken(), encryptionPassword: "", budgetId: ctx.budgetId };
        boot();
    });

    after(async () => {
        // Remove every Sandbox Item this run created (Sandbox Items don't count against any limit, but keep it tidy).
        for (const access_token of ctx?.accessTokens ?? []) {
            await ctx.plaid.item.remove({ access_token }).catch(() => {});
        }
        if (ctx?.dir) fs.rmSync(ctx.dir, { recursive: true, force: true });
    });

    /** A Sandbox Item with realistic, changing transactions, created without Plaid Link. */
    async function sandboxPublicToken() {
        try {
            const { public_token } = await ctx.plaid.sandbox.createPublicToken({
                institution_id: INSTITUTION,
                initial_products: ["transactions"],
                options: { override_username: "user_transactions_dynamic", override_password: "pass_good", transactions: { days_requested: 60 } },
            });
            return public_token;
        } catch (e) {
            assert.fail(`sandbox/public_token/create failed: ${describeError(e, "sandbox")}`);
        }
    }

    test("first visit: create the password", async () => {
        const r = await call("POST", "/api/setup", { password: PASSWORD });
        ok(r, "setup");
        ctx.userId = r.body.user.id;
        ctx.cookie = `p2a_session=${r.res.cookies.find((c) => c.name === "p2a_session").value}`;
    });

    test("Plaid settings are checked against the real Sandbox", async () => {
        ok(await call("PUT", "/api/settings/plaid", { clientId: env.PLAID_CLIENT_ID, secret: env.PLAID_SANDBOX_SECRET, countryCodes: "US" }), "plaid settings");
        const link = ok(await call("POST", "/api/plaid/link-token", { mode: "new", languages: ["en-US"] }), "link token");
        assert.match(link.linkToken, /^link-sandbox-/);
    });

    test("a wrong Plaid secret gives a readable error with the environment hint", async () => {
        ok(await call("PUT", "/api/settings/plaid", { clientId: env.PLAID_CLIENT_ID, secret: "definitely-not-the-secret" }), "save wrong secret");
        const r = await call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.equal(r.status, 502);
        assert.match(r.body.error, /INVALID_API_KEYS|INVALID_FIELD/);
        assert.ok(!JSON.stringify(r.body).includes(env.PLAID_SANDBOX_SECRET));
        ok(await call("PUT", "/api/settings/plaid", { clientId: env.PLAID_CLIENT_ID, secret: env.PLAID_SANDBOX_SECRET }), "restore secret");
    });

    test("Actual settings connect to the real server and pick the budget", async () => {
        ok(await call("PUT", "/api/settings/actual", { serverUrl: env.ACTUAL_TEST_SERVER_URL, apiKey: await actualToken() }), "actual settings");
        const budgets = ok(await call("GET", "/api/actual/budgets"), "budgets");
        assert.ok(budgets.some((b) => b.value === ctx.budgetId), "our budget is listed");
        const s = ok(await call("PUT", "/api/settings/actual/budget", { budgetId: ctx.budgetId }), "select budget");
        assert.equal(s.budgetName, BUDGET_NAME);

        const wrong = await call("PUT", "/api/settings/actual", { serverUrl: env.ACTUAL_TEST_SERVER_URL, apiKey: "wrong actual api key" });
        ok(wrong, "save wrong key");
        const r = await call("GET", "/api/actual/budgets");
        assert.equal(r.status, 502);
        ok(await call("PUT", "/api/settings/actual", { serverUrl: env.ACTUAL_TEST_SERVER_URL, apiKey: await actualToken() }), "restore key");
        // A new key clears the choice of budget.
        ok(await call("PUT", "/api/settings/actual/budget", { budgetId: ctx.budgetId }), "select budget again");
    });

    test("link a Sandbox bank and load its accounts", async () => {
        const res = ok(await call("POST", "/api/plaid/exchange", { publicToken: await sandboxPublicToken(), institutionId: INSTITUTION, accounts: [] }), "exchange");
        assert.equal(res.linked, true, JSON.stringify(res));
        assert.ok(res.accounts > 0);
        ctx.itemId = res.itemId;

        // Keep the decrypted token only in memory, for cleanup and Sandbox helpers. Done first, so later tests
        // and cleanup still work if an assertion below fails.
        const cipher = ctx.keys.get(ctx.userId);
        ctx.accessToken = cipher.decrypt(ctx.db.read().data[ctx.userId].envs.sandbox.items[ctx.itemId].token);
        ctx.accessTokens.push(ctx.accessToken);

        const banks = ok(await call("GET", "/api/banks"), "banks");
        const bank = banks.banks.find((b) => b.itemId === ctx.itemId);
        assert.equal(bank.accountsFetched, true);
        // The main account: checking if there is one, otherwise any deposit account (Sandbox transactions go there).
        const kinds = bank.accounts.map((a) => `${a.type}/${a.subtype}`).join(", ");
        ctx.plaidChecking = bank.accounts.find((a) => a.subtype === "checking") ?? bank.accounts.find((a) => a.type === "depository");
        assert.ok(ctx.plaidChecking, `Sandbox bank has a deposit account (found: ${kinds})`);
        // A second account, whatever its type, if the bank has one.
        ctx.plaidSecond = bank.accounts.find((a) => a.id !== ctx.plaidChecking.id) ?? null;
    });

    test("linking the same accounts again is refused before a new Item is created", async () => {
        const dup = ok(await call("POST", "/api/plaid/exchange", {
            publicToken: await sandboxPublicToken(),
            institutionId: INSTITUTION,
            accounts: [{ name: ctx.plaidChecking.name, mask: ctx.plaidChecking.mask }],
        }), "duplicate exchange");
        assert.equal(dup.duplicate, true);
        assert.equal(dup.reason, "same-account");
    });

    test("map Actual accounts to the bank's accounts", async () => {
        const accounts = ok(await call("GET", "/api/actual/accounts"), "actual accounts");
        ctx.actualChecking = accounts.find((a) => a.name === "CI Checking").id;
        ctx.actualSavings = accounts.find((a) => a.name === "CI Savings").id;
        const mappings = { [ctx.actualChecking]: ctx.plaidChecking.id };
        if (ctx.plaidSecond) mappings[ctx.actualSavings] = ctx.plaidSecond.id;
        const m = ok(await call("PUT", "/api/mappings", mappings), "mappings");
        assert.equal(m[ctx.actualChecking].plaidAccountId, ctx.plaidChecking.id);
        if (ctx.plaidSecond) assert.equal(m[ctx.actualSavings].plaidAccountId, ctx.plaidSecond.id);
    });

    test("the first import brings the bank's history into Actual", async () => {
        const run = await importUntil((r) => r.ok && r.accounts.some((a) => a.added > 0), "initial history");
        assert.equal(run.errors.length, 0, run.errors.join("; "));
        const txs = await transactionsIn(ctx.actualChecking);
        assert.ok(txs.length > 0);
        assert.ok(txs.every((t) => t.imported_id), "every transaction carries Plaid's id");
        ctx.checkingCount = txs.length;
    });

    test("importing again doesn't duplicate anything", async () => {
        const run = ok(await call("POST", "/api/import", {}), "re-import");
        assert.equal(run.ok, true, run.errors.join("; "));
        const txs = await transactionsIn(ctx.actualChecking);
        const ids = txs.map((t) => t.imported_id);
        assert.equal(new Set(ids).size, ids.length, "no duplicate imported ids");
        assert.ok(txs.length >= ctx.checkingCount);
    });

    test("a new transaction at the bank arrives on the next import", async () => {
        const description = `plaid2actual CI ${Date.now()}`;
        const today = new Date().toISOString().slice(0, 10);
        await ctx.plaid.sandbox.createTransactions({
            access_token: ctx.accessToken,
            transactions: [{ date_transacted: today, date_posted: today, amount: 12.34, description, account_id: ctx.plaidChecking.id }],
        });
        // Sandbox only: ask Plaid to check the bank now instead of on its own schedule.
        await ctx.plaid.transactions.refresh({ access_token: ctx.accessToken }).catch(() => {});
        let found;
        for (let i = 0; i < 12 && !found; i++) {
            ok(await call("POST", "/api/import", {}), "import");
            const txs = await transactionsIn(ctx.actualChecking);
            found = txs.find((t) => t.imported_payee === description || (t.amount === -1234 && t.date === today));
            if (!found) await sleep(5000);
        }
        assert.ok(found, "the Sandbox transaction reached Actual");
        assert.equal(found.amount, -1234, "money out is negative in Actual");
    });

    test("the balance check compares real balances", async () => {
        const rows = ok(await call("POST", "/api/check", {}), "check");
        const checking = rows.find((r) => r.actualAccountId === ctx.actualChecking);
        assert.ok(checking, JSON.stringify(rows));
        assert.equal(checking.error, null);
        assert.equal(typeof checking.actual, "number");
        assert.equal(typeof checking.plaid, "number");
    });

    test("a bank that needs a new login is flagged, and relinking uses update mode", async () => {
        await ctx.plaid.sandbox.resetItemLogin({ access_token: ctx.accessToken });
        const run = ok(await call("POST", "/api/import", {}), "import after reset");
        assert.equal(run.ok, false);
        assert.match(run.errors.join(" "), /ITEM_LOGIN_REQUIRED/);
        const status = ok(await call("GET", "/api/status"), "status");
        assert.deepEqual(status.needsRelink.map((b) => b.itemId), [ctx.itemId]);

        const link = ok(await call("POST", "/api/plaid/link-token", { mode: "update", itemId: ctx.itemId }), "update-mode link token");
        assert.match(link.linkToken, /^link-sandbox-/);
    });

    test("after a restart, credentials stay locked until the password unlocks them", async () => {
        boot(); // fresh process: empty keyring, new session key
        await assert.rejects(ctx.service.importNow(ctx.userId, { trigger: "schedule" }), (e) => e.status === 423);
        const res = await ctx.app.inject({ method: "POST", url: "/api/login", payload: { password: PASSWORD } });
        assert.equal(res.statusCode, 200);
        ctx.cookie = `p2a_session=${res.cookies.find((c) => c.name === "p2a_session").value}`;
        ok(await call("POST", "/api/plaid/link-token", { mode: "new" }), "Plaid works again after unlocking");
    });

    test("nothing readable is left on disk", async () => {
        const raw = fs.readFileSync(path.join(ctx.dir, "db.json"), "utf8");
        for (const secret of [env.PLAID_SANDBOX_SECRET, env.ACTUAL_TEST_PASSWORD, ctx.actualCreds.apiKey, ctx.accessToken, PASSWORD]) {
            assert.ok(!raw.includes(secret), "a secret was found in db.json");
        }
        const cache = path.join(ctx.dir, "actual-data");
        assert.ok(!fs.existsSync(cache) || fs.readdirSync(cache).length === 0, "Actual's local data was deleted");
    });

    test("unlinking removes the Item from Plaid", async () => {
        const r = ok(await call("DELETE", `/api/banks/${ctx.itemId}`, { confirmNoRefund: true }), "unlink");
        assert.equal(r.warning, null);
        await assert.rejects(ctx.plaid.accounts.get({ access_token: ctx.accessToken }));
        assert.deepEqual(ok(await call("GET", "/api/mappings"), "mappings"), {});
    });
});
