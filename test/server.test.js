import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as actual from "@actual-app/api";
import { PlaidError } from "plaid";
import { openDb } from "../src/db.js";
import crypto from "node:crypto";
import { createCipher, createKeyring } from "../src/secrets.js";
import { createService } from "../src/service.js";
import { buildApp } from "../src/server.js";
import { ActualError } from "../src/actual.js";

/** Wait until `check()` is true, for up to 10 seconds: a busy machine can take far longer than a few event-loop turns. */
async function until(check, what) {
    for (let i = 0; i < 1000; i++) {
        if (check()) return;
        await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`timed out waiting for: ${what}`);
}

const PLAID_SECRET = "plaid-secret-value-123";
const ACTUAL_API_KEY = "actual-api-key-value-456";
const ACCESS_TOKEN = "access-sandbox-token-789";

// --- A real, throwaway Actual budget, used through a fake runner --------------------------------

let actualDir;
let checking;
let card;
let actualFails = false;
/** Optional wrapper around the Actual API, to simulate Actual-side errors. */
let wrapApi = (api) => api;
const runnerCalls = [];
let budgetsGate = null; // while set, listing budgets waits for it
const runner = {
    async listBudgets(userId, creds) {
        runnerCalls.push({ op: "budgets", creds });
        if (budgetsGate) await budgetsGate;
        if (actualFails) throw new ActualError("Could not connect to the Actual server: unreachable");
        return [{ name: "Test budget", value: "g1" }];
    },
    async withBudget(userId, creds, fn) {
        runnerCalls.push({ op: "budget", creds });
        if (actualFails) throw new ActualError("Could not connect to the Actual server: unreachable");
        return fn(wrapApi(actual));
    },
};

before(async () => {
    actualDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2a-server-actual-"));
    await actual.init({ dataDir: actualDir, verbose: false });
    let budgetId;
    await actual.runImport("p2a-server-test", async () => {
        checking = await actual.createAccount({ name: "Checking", offbudget: false }, 0);
        card = await actual.createAccount({ name: "Card", offbudget: false }, 0);
        budgetId = (await actual.getBudgets()).find((b) => b.name === "p2a-server-test")?.id;
    });
    await actual.loadBudget(budgetId);
});

after(async () => {
    await actual.shutdown();
    fs.rmSync(actualDir, { recursive: true, force: true });
});

// --- Fake Plaid ---------------------------------------------------------------------------------

const plaidError = (code, message = code) =>
    new PlaidError({ message, statusCode: 400, body: { error_code: code, error_message: message, request_id: "req1" } });

function fakePlaid() {
    const p = {
        calls: [],
        settings: [],
        /** cursor ("" for the first sync) → page, or an Error to throw */
        syncPages: {},
        accounts: [
            { account_id: "acc-chk", name: "Plaid Checking", mask: "1111", type: "depository", subtype: "checking", balances: { current: 0 } },
            { account_id: "acc-card", name: "Plaid Card", mask: "2222", type: "credit", subtype: "credit card", balances: { current: 0 } },
        ],
        removeFails: false,
        linkError: null,
        accountsError: null,
        /** If set, accounts.get waits for this promise (to simulate a stalled request). */
        accountsGate: null,
        nextItem: 1,
    };
    const client = {
        link: {
            createToken: async (req) => {
                p.calls.push({ op: "link", req });
                if (p.linkError) throw p.linkError;
                return { link_token: "link-token-1" };
            },
        },
        item: {
            exchangePublicToken: async ({ public_token }, options) => {
                p.calls.push({ op: "exchange", public_token, options });
                if (p.exchangeError) throw p.exchangeError;
                const n = p.nextItem++;
                return { access_token: n === 1 ? ACCESS_TOKEN : `${ACCESS_TOKEN}-${n}`, item_id: `item-${n}` };
            },
            remove: async (req) => {
                p.calls.push({ op: "remove", req });
                if (p.removeFails) throw plaidError("ITEM_NOT_FOUND");
                return {};
            },
        },
        accounts: {
            get: async (req) => {
                p.calls.push({ op: "accounts", req });
                if (p.accountsGate) await p.accountsGate;
                if (p.accountsError) throw p.accountsError;
                return { item: { institution_id: "ins_1", ...(p.noInstitutionName ? {} : { institution_name: "Test Bank" }) }, accounts: p.accounts };
            },
        },
        institutions: {
            getById: async () => {
                if (p.institutionError) throw p.institutionError;
                return { institution: { name: "Looked-up Bank" } };
            },
        },
        transactions: {
            sync: async (req) => {
                p.calls.push({ op: "sync", req });
                const page = p.syncPages[req.cursor ?? ""];
                if (page instanceof Error) throw page;
                return { added: [], modified: [], removed: [], has_more: false, next_cursor: req.cursor ?? "c0", accounts: [], transactions_update_status: "HISTORICAL_UPDATE_COMPLETE", ...page };
            },
        },
    };
    p.factory = (settings) => {
        p.settings.push(settings);
        return client;
    };
    return p;
}

const tx = (id, account_id, date, amount, extra = {}) => ({
    transaction_id: id, account_id, date, amount, name: `RAW ${id}`, merchant_name: `Shop ${id}`, pending: false, pending_transaction_id: null, ...extra,
});

// --- App helpers --------------------------------------------------------------------------------

async function makeApp({ plaidEnv = "production", daysBackToSync, logStream } = {}) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "p2a-server-")), "db.json");
    const db = await openDb(file);
    const plaid = fakePlaid();
    let now = Date.parse("2025-07-01T12:00:00Z");
    let unlockFile = { status: "missing" }; // what readUnlockKeyFile would say
    const clock = () => new Date(now);
    // A "process": its own keyring and session key, like one run of the container.
    const boot = async () => {
        const keys = createKeyring();
        const service = createService({ db, keys, actual: runner, plaidFactory: plaid.factory, clock, plaidEnv, unlockKeyFile: () => unlockFile, ...(daysBackToSync ? { daysBackToSync } : {}) });
        service.unlockAtStartup();
        const app = buildApp({ db, keys, service, clock, ...(logStream ? { logStream } : {}) });
        await app.ready();
        return { keys, service, app };
    };
    let { keys, service, app } = await boot();

    const ctx = {
        db, file, plaid,
        get app() { return app; },
        get keys() { return keys; },
        get service() { return service; },
        /** Simulate a container restart: same database, fresh memory. */
        async restart() {
            ({ keys, service, app } = await boot());
        },
        advance: (ms) => (now += ms),
        setUnlockFile: (f) => (unlockFile = f),
        cookie: null,
        async call(method, url, payload, { cookie = ctx.cookie, headers = {} } = {}) {
            const res = await app.inject({ method, url, payload, headers: { ...(cookie ? { cookie } : {}), ...headers } });
            let body;
            try {
                body = res.json();
            } catch {
                body = res.body;
            }
            return { status: res.statusCode, body, res };
        },
        raw: () => fs.readFileSync(file, "utf8"),
    };
    return ctx;
}

const sessionCookie = (res) => {
    const c = res.cookies.find((c) => c.name === "p2a_session");
    return c && `${c.name}=${c.value}`;
};

async function signUp(ctx, password = "correct horse battery") {
    const r = await ctx.call("POST", "/api/setup", { password });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    ctx.cookie = sessionCookie(r.res);
    return r;
}

async function configure(ctx) {
    await signUp(ctx);
    let r = await ctx.call("PUT", "/api/settings/plaid", { clientId: "client-1", secret: PLAID_SECRET, countryCodes: "US, CA" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006/", apiKey: ACTUAL_API_KEY });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
}

/** The accounts Plaid Link reports for the fake bank (matching fakePlaid's accounts). */
const LINK_ACCOUNTS = [{ name: "Plaid Checking", mask: "1111" }, { name: "Plaid Card", mask: "2222" }];

async function linkBank(ctx) {
    const r = await ctx.call("POST", "/api/plaid/exchange", { publicToken: "public-1", institutionId: "ins_1", accounts: LINK_ACCOUNTS });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
}

// --- Tests --------------------------------------------------------------------------------------

describe("account setup and login", () => {
    test("first visit asks for a password, creates the only account and signs in", async () => {
        const ctx = await makeApp();
        assert.deepEqual((await ctx.call("GET", "/api/session")).body, { setupRequired: true, locked: false, user: null });

        const r = await signUp(ctx);
        assert.deepEqual(Object.keys(r.body.user), ["id"], "no username");
        assert.ok(ctx.cookie);
        const cookie = r.res.cookies.find((c) => c.name === "p2a_session");
        assert.equal(cookie.httpOnly, true);
        assert.equal(cookie.sameSite, "Strict");

        const session = await ctx.call("GET", "/api/session");
        assert.equal(session.body.setupRequired, false);
        assert.equal(session.body.user.id, r.body.user.id);

        // Only one account, ever: the password can't be replaced through setup.
        const again = await ctx.call("POST", "/api/setup", { password: "another long password" }, { cookie: null });
        assert.equal(again.status, 409);
        assert.equal(ctx.db.read().users.length, 1);

        // Neither the password nor a hash of it is stored: only the data key, wrapped with a key derived from it.
        assert.ok(!ctx.raw().includes("correct horse battery"));
        assert.deepEqual(Object.keys(ctx.db.read().users[0].keys).sort(), ["kdf", "salt", "wrappedKey"]);
        assert.equal(ctx.db.read().users[0].passwordHash, undefined);
    });

    for (const [name, body, pattern] of [
        ["a short password", { password: "short" }, /at least 10/],
        ["a missing password", {}, /at least 10/],
        ["a huge password", { password: "x".repeat(1025) }, /too long/],
    ]) {
        test(`setup rejects ${name}`, async () => {
            const ctx = await makeApp();
            const r = await ctx.call("POST", "/api/setup", body);
            assert.equal(r.status, 400);
            assert.match(r.body.error, pattern);
            assert.equal(ctx.db.read().users.length, 0);
        });
    }

    test("login takes just the password", async () => {
        const ctx = await makeApp();
        const early = await ctx.call("POST", "/api/login", { password: "correct horse battery" });
        assert.equal(early.status, 409, "no password has been created yet");
        await signUp(ctx);
        const bad = await ctx.call("POST", "/api/login", { password: "wrong password" }, { cookie: null });
        assert.equal(bad.status, 401);
        assert.equal(bad.body.error, "Wrong password.");
        assert.equal(sessionCookie(bad.res), undefined);

        const ok = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null });
        assert.equal(ok.status, 200);
        assert.ok(sessionCookie(ok.res));
    });

    test("too many failed logins lock the address out for a minute", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        for (let i = 0; i < 5; i++) {
            assert.equal((await ctx.call("POST", "/api/login", { password: "nope nope nope" }, { cookie: null })).status, 401);
        }
        const locked = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null });
        assert.equal(locked.status, 429);
        assert.ok(Number(locked.res.headers["retry-after"]) > 0);

        ctx.advance(61_000);
        assert.equal((await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null })).status, 200);
    });

    test("logout clears the session cookie", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const r = await ctx.call("POST", "/api/logout");
        const cleared = r.res.cookies.find((c) => c.name === "p2a_session");
        assert.equal(cleared.value, "");
    });

    test("only JSON bodies are accepted", async () => {
        const ctx = await makeApp();
        const r = await ctx.call("POST", "/api/setup", "password=bbbbbbbbbbbb", { headers: { "content-type": "text/plain" } });
        assert.equal(r.status, 415);
    });
});

/** The stored keys of an account made by an older version, with the weaker scrypt cost (N=32768). */
function weakKeys(password) {
    const dataKey = crypto.randomBytes(32);
    const salt = crypto.randomBytes(16).toString("base64");
    const derived = crypto.scryptSync(password, Buffer.from(salt, "base64"), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", derived, iv);
    const ct = Buffer.concat([c.update(dataKey), c.final()]);
    return { kdf: { N: 32768, r: 8, p: 1 }, salt, wrappedKey: ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), ct.toString("base64")].join(":") };
}

describe("accounts made with a weaker password cost", () => {
    test("logging in upgrades them, and a wrong password changes nothing", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        await ctx.db.update((d) => (d.users[0].keys = weakKeys("correct horse battery")));
        await ctx.restart();
        const before = ctx.db.read().users[0].keys;

        assert.equal((await ctx.call("POST", "/api/login", { password: "wrong password!" }, { cookie: null })).status, 401);
        assert.deepEqual(ctx.db.read().users[0].keys, before, "not touched by a wrong password");

        assert.equal((await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null })).status, 200);
        const after = ctx.db.read().users[0].keys;
        assert.ok(after.kdf.N > 32768);
        assert.notEqual(after.wrappedKey, before.wrappedKey);

        // The upgraded record still works for the next login, and the old password rules still apply.
        await ctx.restart();
        assert.equal((await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null })).status, 200);
        assert.deepEqual(ctx.db.read().users[0].keys, after, "already current: left alone");
    });
});

describe("sessions", () => {
    const protectedRoutes = [
        ["GET", "/api/settings/auto-unlock"], ["PUT", "/api/settings/auto-unlock"],
        ["GET", "/api/status"], ["GET", "/api/settings/plaid"], ["PUT", "/api/settings/plaid"], ["GET", "/api/settings/actual"],
        ["PUT", "/api/settings/actual"], ["GET", "/api/actual/budgets"], ["PUT", "/api/settings/actual/budget"],
        ["GET", "/api/settings/sync"], ["PUT", "/api/settings/sync"], ["GET", "/api/banks"], ["POST", "/api/plaid/link-token"],
        ["POST", "/api/plaid/exchange"], ["POST", "/api/banks/x/relinked"], ["POST", "/api/banks/x/refresh"], ["POST", "/api/banks/x/reimport"], ["DELETE", "/api/banks/x"], ["GET", "/api/actual/accounts"],
        ["GET", "/api/mappings"], ["PUT", "/api/mappings"], ["POST", "/api/import"], ["GET", "/api/runs"], ["POST", "/api/check"],
    ];

    test("every API route except session/setup/login/logout/health requires a session", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        for (const [method, url] of protectedRoutes) {
            const r = await ctx.call(method, url, method === "GET" ? undefined : {}, { cookie: null });
            assert.equal(r.status, 401, `${method} ${url}`);
        }
    });

    test("a tampered or expired session is rejected", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.equal((await ctx.call("GET", "/api/status")).status, 200);

        const [name, value] = ctx.cookie.split("=");
        const forged = `${name}=${value.replace(/^[^.]+/, "someone-else")}`; // the signature no longer matches
        assert.equal((await ctx.call("GET", "/api/status", undefined, { cookie: forged })).status, 401);

        ctx.advance(8 * 24 * 60 * 60 * 1000);
        assert.equal((await ctx.call("GET", "/api/status")).status, 401);
    });

    test("an unexpected error is logged without anything it carries, such as a request or response", async () => {
        const lines = [];
        const ctx = await makeApp({ logStream: { write: (l) => lines.push(l) } });
        await signUp(ctx);
        ctx.service.status = () => {
            throw Object.assign(new Error("boom"), { config: { data: "client_secret=SECRET-IN-CONFIG" }, body: { access_token: "TOKEN-IN-BODY" } });
        };
        const r = await ctx.call("GET", "/api/status");
        assert.equal(r.status, 500);
        const log = lines.join("");
        assert.match(log, /boom/);
        assert.doesNotMatch(log, /SECRET-IN-CONFIG|TOKEN-IN-BODY/);
    });

    test("logging out ends the session even for a copy of its cookie", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const copy = ctx.cookie;
        assert.equal((await ctx.call("GET", "/api/status", undefined, { cookie: copy })).status, 200);
        assert.equal((await ctx.call("POST", "/api/logout", {})).status, 200);
        assert.equal((await ctx.call("GET", "/api/status", undefined, { cookie: copy })).status, 401, "a stolen cookie is dead after logout");
        // Another session of the same user is not affected.
        const other = await ctx.call("POST", "/api/login", { password: "correct horse battery" });
        const otherCookie = sessionCookie(other.res);
        assert.equal((await ctx.call("GET", "/api/status", undefined, { cookie: otherCookie })).status, 200);
    });

    test("/api/health stays 200 when nothing is waiting for a login", async () => {
        const ctx = await makeApp();
        const health = async () => (await ctx.call("GET", "/api/health", undefined, { cookie: null })).status;
        assert.equal(await health(), 200, "no account yet");
        await signUp(ctx);
        await ctx.restart();
        assert.equal(await health(), 200, "an account that isn't set up to import has nothing to pause");
    });

    test("a restart ends every session", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.equal((await ctx.call("GET", "/api/status")).status, 200);
        await ctx.restart();
        assert.equal((await ctx.call("GET", "/api/status")).status, 401);
    });
});

describe("settings", () => {
    test("Plaid settings: validated, and the secret is write-only and encrypted", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.deepEqual((await ctx.call("GET", "/api/settings/plaid")).body, {
            clientId: "", hasSecret: false, countryCodes: ["US"], itemLimit: 10, redirectUri: "",
        });

        for (const [body, pattern] of [
            [{ clientId: "", secret: "s" }, /Client ID/],
            [{ clientId: "c" }, /Secret is required/],
            [{ clientId: "c", secret: "s", countryCodes: "USA" }, /two-letter/],
            [{ clientId: "c", secret: "s", itemLimit: 0 }, /-1 for unlimited/],
            [{ clientId: "c", secret: "s", redirectUri: "http://x" }, /https/],
        ]) {
            const r = await ctx.call("PUT", "/api/settings/plaid", body);
            assert.equal(r.status, 400, JSON.stringify(body));
            assert.match(r.body.error, pattern);
        }

        const r = await ctx.call("PUT", "/api/settings/plaid", { clientId: "client-1", secret: PLAID_SECRET, countryCodes: ["us", "ca"], itemLimit: -1 });
        assert.equal(r.status, 200);
        assert.deepEqual(r.body, { clientId: "client-1", hasSecret: true, countryCodes: ["US", "CA"], itemLimit: -1, redirectUri: "" });
        assert.ok(!ctx.raw().includes(PLAID_SECRET), "secret is encrypted on disk");

        // An empty secret keeps the stored one.
        assert.equal((await ctx.call("PUT", "/api/settings/plaid", { clientId: "client-2", secret: "" })).status, 200);
        await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.deepEqual(ctx.plaid.settings.at(-1), { env: "production", clientId: "client-2", secret: PLAID_SECRET });

        // Users can't pick an environment: an env field is ignored and Plaid is always Production.
        await ctx.call("PUT", "/api/settings/plaid", { env: "sandbox", clientId: "client-3", secret: "" });
        assert.equal((await ctx.call("GET", "/api/settings/plaid")).body.env, undefined);
        await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.equal(ctx.plaid.settings.at(-1).env, "production");
        assert.equal((await ctx.call("GET", "/api/status")).body.testMode, false);
    });

    test("Actual settings: validated, secrets write-only, and a new address or key clears the budget", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.equal((await ctx.call("PUT", "/api/settings/actual", { serverUrl: "ftp://x", apiKey: "p" })).status, 400);
        assert.equal((await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006" })).status, 400);

        let r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006/", apiKey: ACTUAL_API_KEY, encryptionPassword: "e2e-secret" });
        assert.deepEqual(r.body, { serverUrl: "http://actual:5006", hasApiKey: true, hasEncryptionPassword: true, budgetId: "", budgetName: "", previousBudgetId: "", previousBudgetName: "" });
        assert.ok(!ctx.raw().includes(ACTUAL_API_KEY) && !ctx.raw().includes("e2e-secret"));

        assert.deepEqual((await ctx.call("GET", "/api/actual/budgets")).body, [{ name: "Test budget", value: "g1" }]);
        assert.deepEqual(runnerCalls.at(-1).creds, { serverUrl: "http://actual:5006", apiKey: ACTUAL_API_KEY, encryptionPassword: "e2e-secret", budgetId: "" });

        assert.equal((await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "nope" })).status, 400);
        r = await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.equal(r.body.budgetName, "Test budget");

        // Same server, no key: keeps the key and budget; encryption password can be cleared.
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", clearEncryptionPassword: true });
        assert.deepEqual(r.body, { serverUrl: "http://actual:5006", hasApiKey: true, hasEncryptionPassword: false, budgetId: "g1", budgetName: "Test budget", previousBudgetId: "", previousBudgetName: "" });

        // Saving the same key again changes nothing.
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", apiKey: ACTUAL_API_KEY });
        assert.equal(r.body.budgetId, "g1");

        // A new key: the budget has to be chosen again.
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", apiKey: "another key", encryptionPassword: "e2e-secret" });
        assert.deepEqual([r.body.budgetId, r.body.previousBudgetId, r.body.previousBudgetName], ["", "g1", "Test budget"]);
        assert.equal((await ctx.call("GET", "/api/status")).body.actualConfigured, false);

        // A new address: saved secrets are never sent there, so a key is required and the old password is dropped.
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006" });
        assert.equal(r.status, 400);
        assert.match(r.body.error, /new server address/);
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006", apiKey: "other key" });
        assert.equal(r.status, 400, "a saved encryption password isn't silently dropped");
        assert.match(r.body.error, /encryption password again/);
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006", apiKey: "other key", encryptionPassword: "new-e2e" });
        assert.deepEqual([r.body.budgetId, r.body.previousBudgetId, r.body.hasEncryptionPassword], ["", "g1", true]);
        await ctx.call("GET", "/api/actual/budgets");
        assert.deepEqual(runnerCalls.at(-1).creds, { serverUrl: "http://other:5006", apiKey: "other key", encryptionPassword: "new-e2e", budgetId: "" });
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://third:5006", apiKey: "other key", clearEncryptionPassword: true });
        assert.deepEqual([r.status, r.body.hasEncryptionPassword], [200, false]);

        // A password typed along with "Remove" is kept: "Remove" is about the old one.
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://third:5006", encryptionPassword: "typed", clearEncryptionPassword: true });
        assert.equal(r.body.hasEncryptionPassword, true);

        // A stored key that can't be read is simply replaced.
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => { d.data[userId].actual.apiKey = "v1:broken"; });
        assert.equal((await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://third:5006", apiKey: "fresh key" })).status, 200);
    });

    test("choosing a budget is refused if the server settings change while the budgets are loading", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        let release;
        budgetsGate = new Promise((resolve) => { release = resolve; });
        try {
            const before = runnerCalls.length;
            const choosing = ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
            await until(() => runnerCalls.length > before, "the budgets to be listed");
            await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006", apiKey: "other key" });
            release();
            const r = await choosing;
            assert.equal(r.status, 412, "told apart from an import that's running (409)");
            assert.equal((await ctx.call("GET", "/api/settings/actual")).body.budgetId, "", "the old server's budget isn't saved");
        } finally {
            budgetsGate = null;
        }
    });

    test("mappings listed from another budget aren't saved", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        for (const budgetId of ["an-old-budget", ""]) {
            const r = await ctx.call("PUT", `/api/mappings?budgetId=${budgetId}`, { [checking]: "acc-chk" });
            assert.equal(r.status, 409, budgetId);
        }
        assert.deepEqual((await ctx.call("GET", "/api/mappings")).body, {});
        assert.equal((await ctx.call("PUT", "/api/mappings?budgetId=g1", { [checking]: "acc-chk" })).status, 200);
    });

    test("the budget can only be chosen through its own route", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", budgetId: "sneaky", budgetName: "Sneaky" });
        assert.equal(r.body.budgetId, "g1");
    });

    test("Actual connection problems come back as readable errors", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", apiKey: "p" });
        actualFails = true;
        try {
            const r = await ctx.call("GET", "/api/actual/budgets");
            assert.equal(r.status, 502);
            assert.match(r.body.error, /Could not connect/);
        } finally {
            actualFails = false;
        }
    });

    test("sync interval has a minimum", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.deepEqual((await ctx.call("GET", "/api/settings/sync")).body, { intervalMinutes: 360 });
        assert.equal((await ctx.call("PUT", "/api/settings/sync", { intervalMinutes: 5 })).status, 400);
        assert.equal((await ctx.call("PUT", "/api/settings/sync", { intervalMinutes: 1.5 })).status, 400);
        assert.deepEqual((await ctx.call("PUT", "/api/settings/sync", { intervalMinutes: 60 })).body, { intervalMinutes: 60 });
    });
});

describe("banks", () => {
    test("Plaid must be set up before linking", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const r = await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.equal(r.status, 400);
        assert.match(r.body.error, /Plaid settings/);
    });

    test("link tokens: new banks request transactions; update mode reuses the bank's access token", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        let r = await ctx.call("POST", "/api/plaid/link-token", { mode: "new", languages: ["nl-NL"] });
        assert.deepEqual(r.body, { linkToken: "link-token-1" });
        let req = ctx.plaid.calls.at(-1).req;
        assert.deepEqual(req.products, ["transactions"]);
        assert.deepEqual(req.transactions, { days_requested: 730 });
        assert.deepEqual(req.country_codes, ["US", "CA"]);
        assert.equal(req.language, "nl");
        assert.equal(req.access_token, undefined);

        const { itemId } = await linkBank(ctx);
        r = await ctx.call("POST", "/api/plaid/link-token", { mode: "update", itemId });
        req = ctx.plaid.calls.at(-1).req;
        assert.equal(req.access_token, ACCESS_TOKEN);
        assert.equal(req.products, undefined);

        assert.equal((await ctx.call("POST", "/api/plaid/link-token", { mode: "update", itemId: "nope" })).status, 404);
        assert.equal((await ctx.call("POST", "/api/plaid/link-token", { mode: "weird" })).status, 400);
    });

    test("Plaid API errors are readable and hint at a mismatched secret", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        ctx.plaid.linkError = plaidError("INVALID_API_KEYS", "invalid secret");
        const r = await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.equal(r.status, 502);
        assert.match(r.body.error, /INVALID_API_KEYS: invalid secret .*your Production secret/);
    });

    test("linking stores the bank with an encrypted token, counts the connection, and blocks duplicates", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await ctx.call("PUT", "/api/settings/plaid", { clientId: "client-1", itemLimit: 2 });

        assert.deepEqual(await linkBank(ctx), { linked: true, itemId: "item-1", bank: "Test Bank", accounts: 2 });
        assert.ok(!ctx.raw().includes(ACCESS_TOKEN), "access token is encrypted on disk");

        const banks = (await ctx.call("GET", "/api/banks")).body;
        assert.deepEqual(banks.usage, { used: 1, limit: 2, remaining: 1, level: "ok" });
        assert.equal(banks.banks.length, 1);
        assert.deepEqual(banks.banks[0].accounts.map((a) => [a.id, a.name, a.mask, a.mappedTo]), [["acc-chk", "Plaid Checking", "1111", null], ["acc-card", "Plaid Card", "2222", null]]);

        const dup = await ctx.call("POST", "/api/plaid/exchange", { publicToken: "public-2", institutionId: "ins_1", accounts: [{ name: "Plaid Checking", mask: "1111" }] });
        assert.equal(dup.body.linked, false);
        assert.equal(dup.body.duplicate, true);
        assert.equal(dup.body.reason, "same-account");
        assert.match(dup.body.message, /Test Bank is already linked \(it shares "Plaid Checking"\), so it wasn't linked again and no connection was used/);
        assert.equal(ctx.plaid.calls.filter((c) => c.op === "exchange").length, 1, "no new Item was created");
    });

    test("Sandbox banks (tests only) don't count against the connection limit", async () => {
        const ctx = await makeApp({ plaidEnv: "sandbox" });
        await configure(ctx);
        await linkBank(ctx);
        assert.equal((await ctx.call("GET", "/api/banks")).body.usage, null);
        assert.equal((await ctx.call("GET", "/api/status")).body.testMode, true, "the UI shows its test-mode banner");
    });

    test("unlinking needs explicit confirmation, removes mappings, and still counts the connection", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });

        const refused = await ctx.call("DELETE", `/api/banks/${itemId}`, {});
        assert.equal(refused.status, 400);
        assert.match(refused.body.error, /doesn't free up a connection/);
        assert.equal(ctx.plaid.calls.filter((c) => c.op === "remove").length, 0);

        const r = await ctx.call("DELETE", `/api/banks/${itemId}`, { confirmNoRefund: true });
        assert.deepEqual(r.body, { unlinked: true, warning: null });
        assert.equal(ctx.plaid.calls.find((c) => c.op === "remove").req.access_token, ACCESS_TOKEN);

        const banks = (await ctx.call("GET", "/api/banks")).body;
        assert.deepEqual(banks.banks, []);
        assert.equal(banks.usage.used, 1, "the unlinked Item still counts");
        assert.deepEqual((await ctx.call("GET", "/api/mappings")).body, {});
        assert.equal((await ctx.call("DELETE", `/api/banks/${itemId}`, { confirmNoRefund: true })).status, 404);
    });

    test("unlinking still cleans up locally when Plaid can't remove the bank", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        ctx.plaid.removeFails = true;
        const r = await ctx.call("DELETE", `/api/banks/${itemId}`, { confirmNoRefund: true });
        assert.equal(r.status, 200);
        assert.match(r.body.warning, /ITEM_NOT_FOUND/);
        assert.deepEqual((await ctx.call("GET", "/api/banks")).body.banks, []);
    });
});

describe("mappings", () => {
    test("map Actual accounts to Plaid accounts, one to one", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);

        const accounts = (await ctx.call("GET", "/api/actual/accounts")).body;
        assert.deepEqual(accounts.map((a) => a.name).sort(), ["Card", "Checking"]);

        assert.equal((await ctx.call("PUT", "/api/mappings", { [checking]: "unknown" })).status, 400);
        const dup = await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [card]: "acc-chk" });
        assert.equal(dup.status, 400);
        assert.match(dup.body.error, /only be mapped to one/);
        assert.equal((await ctx.call("PUT", "/api/mappings", [])).status, 400);

        const r = await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [card]: null });
        assert.deepEqual(r.body, { [checking]: { plaidAccountId: "acc-chk", startDate: null } });
        assert.equal((await ctx.call("GET", "/api/banks")).body.banks[0].accounts[0].mappedTo, checking);
    });
});

describe("import", () => {
    test("imports into Actual, records the run, and only advances the cursor on success", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        // Checking already has history in Actual up to 2024-12-31: start its first import after that.
        await ctx.call("PUT", "/api/mappings", { [checking]: { plaidAccountId: "acc-chk", startDate: "2025-01-01" }, [card]: "acc-card" });

        ctx.plaid.syncPages[""] = {
            added: [tx("srv-1", "acc-chk", "2025-06-01", 12.5), tx("srv-2", "acc-card", "2025-06-02", 40), tx("srv-old", "acc-chk", "2024-01-01", 1)],
            next_cursor: "cur-1",
        };
        let r = await ctx.call("POST", "/api/import", {});
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.ok, true);
        assert.equal(r.body.trigger, "manual");
        assert.deepEqual(r.body.accounts.map((a) => [a.name, a.added, a.skipped]).sort(), [["Card", 1, 0], ["Checking", 1, 1]]);

        const imported = await actual.getTransactions(checking, "2000-01-01", "2100-01-01");
        assert.ok(imported.some((t) => t.imported_id === "srv-1" && t.amount === -1250));

        let status = (await ctx.call("GET", "/api/status")).body;
        assert.equal(status.lastRun.id, r.body.id);
        assert.equal(ctx.db.read().data[ctx.db.read().users[0].id].envs.production.items[itemId].cursor, "cur-1");

        // Next run: the bank needs a new login. Nothing imported, cursor unchanged, flagged for relink.
        ctx.plaid.syncPages["cur-1"] = plaidError("ITEM_LOGIN_REQUIRED", "login required");
        r = await ctx.call("POST", "/api/import", {});
        assert.equal(r.body.ok, false);
        assert.match(r.body.errors[0], /Test Bank: ITEM_LOGIN_REQUIRED/);
        const item = () => ctx.db.read().data[ctx.db.read().users[0].id].envs.production.items[itemId];
        assert.equal(item().cursor, "cur-1");
        status = (await ctx.call("GET", "/api/status")).body;
        assert.deepEqual(status.needsRelink, [{ itemId, bank: "Test Bank" }]);
        assert.equal((await ctx.call("GET", "/api/banks")).body.banks[0].needsRelink, true);

        // After relinking the error is cleared.
        await ctx.call("POST", `/api/banks/${itemId}/relinked`, {});
        assert.equal(item().lastError, null);

        // Actual unreachable: the Plaid data isn't lost, the cursor stays put for the next run.
        ctx.plaid.syncPages["cur-1"] = { added: [tx("srv-3", "acc-chk", "2025-06-03", 3)], next_cursor: "cur-2" };
        actualFails = true;
        try {
            r = await ctx.call("POST", "/api/import", {});
        } finally {
            actualFails = false;
        }
        assert.equal(r.body.ok, false);
        assert.match(r.body.errors.join(), /Could not connect/);
        assert.equal(item().cursor, "cur-1");

        // And the retry picks it up.
        r = await ctx.call("POST", "/api/import", {});
        assert.equal(r.body.ok, true);
        assert.equal(item().cursor, "cur-2");

        const runs = (await ctx.call("GET", "/api/runs")).body;
        assert.equal(runs.length, 4);
        assert.equal(runs[0].id, r.body.id, "newest first");
    });

    test("import requires setup and mappings, and only one import runs at a time", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.match((await ctx.call("POST", "/api/import", {})).body.error, /Plaid settings/);
        await ctx.call("PUT", "/api/settings/plaid", { clientId: "c", secret: "s" });
        assert.match((await ctx.call("POST", "/api/import", {})).body.error, /Actual settings/);
        await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", apiKey: "p" });
        assert.match((await ctx.call("POST", "/api/import", {})).body.error, /budget/);
        await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.match((await ctx.call("POST", "/api/import", {})).body.error, /Map at least one account/);

        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const first = ctx.service.importNow(ctx.db.read().users[0].id, {});
        // While the first import is still in progress, a second one is refused.
        const second = await ctx.call("POST", "/api/import", {});
        assert.equal(second.status, 409);
        assert.match(second.body.error, /already running/);
        assert.equal((await first).ok, true);
        assert.equal((await ctx.call("POST", "/api/import", {})).status, 200, "allowed again afterwards");
    });

    test("balance check compares Actual's cleared balance with Plaid in Actual's sign convention", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [card]: "acc-card" });
        // The expected values are worked out from cleared transactions only, independently of the code under test.
        const clearedBalance = async (account) => {
            const { data } = await actual.aqlQuery(actual.q("transactions").filter({ account, cleared: true, date: { $lte: new Date().toISOString().slice(0, 10) } }).calculate({ $sum: "$amount" }));
            return (data ?? 0) / 100;
        };
        const actualChecking = await clearedBalance(checking);
        const actualCard = await clearedBalance(card);
        ctx.plaid.accounts[0].balances.current = actualChecking; // matches
        ctx.plaid.accounts[1].balances.current = -actualCard + 5; // credit: Plaid shows the amount owed

        // An uncleared transaction in Actual (such as a pending one) must not change the result.
        await actual.addTransactions(checking, [{ date: "2025-06-30", amount: 123456, cleared: false, imported_id: "uncleared-fixture" }]);
        let rows;
        try {
            rows = (await ctx.call("POST", "/api/check", {})).body;
        } finally {
            const { data } = await actual.aqlQuery(actual.q("transactions").filter({ imported_id: "uncleared-fixture" }).select("id"));
            for (const row of data) await actual.deleteTransaction(row.id);
        }
        const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
        assert.equal(byName.Checking.match, true);
        assert.equal(byName.Checking.actual, actualChecking);
        assert.equal(byName.Card.match, false);
        assert.equal(byName.Card.diff, 5);
        assert.equal(byName.Card.bank, "Test Bank");
    });

});

describe("review fixes", () => {
    test("login throttling can't be dodged by spoofing X-Forwarded-For", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        for (let i = 0; i < 5; i++) {
            await ctx.call("POST", "/api/login", { password: "nope nope nope" }, { cookie: null, headers: { "x-forwarded-for": `10.0.0.${i}` } });
        }
        const r = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null, headers: { "x-forwarded-for": "10.9.9.9" } });
        assert.equal(r.status, 429);
    });

    test("choosing a different budget or server clears mappings and restarts sync", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const userId = ctx.db.read().users[0].id;
        const state = () => ctx.db.read().data[userId].envs.production;
        await ctx.db.update((d) => { d.data[userId].envs.production.items[itemId].cursor = "cur-9"; });

        // Re-selecting the same budget changes nothing.
        await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.deepEqual(Object.keys(state().mappings), [checking]);
        assert.equal(state().items[itemId].cursor, "cur-9");

        // A new address with the same budget: everything imported so far is kept.
        await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006", apiKey: "other key" });
        assert.deepEqual(Object.keys(state().mappings), [checking]);
        assert.equal(state().items[itemId].cursor, "cur-9");
        await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.deepEqual(Object.keys(state().mappings), [checking]);
        assert.equal(state().items[itemId].cursor, "cur-9");

        // A different budget: mappings are gone and the bank syncs from the start. Also when the address changed first.
        await ctx.db.update((d) => { d.data[userId].actual.budgetId = "an-older-budget"; });
        await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://third:5006", apiKey: "third key" });
        await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.deepEqual(state().mappings, {});
        assert.equal(state().items[itemId].cursor, null);
    });

    test("if loading accounts fails after linking, the bank is kept (with its token) and can be refreshed", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        ctx.plaid.accountsError = plaidError("INTERNAL_SERVER_ERROR", "try again");
        const r = await ctx.call("POST", "/api/plaid/exchange", { publicToken: "p", institutionId: "ins_1", institutionName: "Test Bank", accounts: [{ name: "Plaid Checking", mask: "1111" }] });
        assert.equal(r.status, 200);
        assert.equal(r.body.linked, true);
        assert.match(r.body.warning, /Refresh accounts/);

        let banks = (await ctx.call("GET", "/api/banks")).body;
        assert.equal(banks.usage.used, 1);
        assert.equal(banks.banks[0].bank, "Test Bank");
        assert.equal(banks.banks[0].accountsFetched, false);
        assert.match(banks.banks[0].lastError.message, /INTERNAL_SERVER_ERROR/);

        ctx.plaid.accountsError = null;
        const refreshed = await ctx.call("POST", `/api/banks/${r.body.itemId}/refresh`, {});
        assert.deepEqual(refreshed.body, { bank: "Test Bank", accounts: 2 });
        banks = (await ctx.call("GET", "/api/banks")).body;
        assert.equal(banks.banks[0].accountsFetched, true);
        assert.equal(banks.banks[0].accounts.length, 2);
        assert.equal(ctx.plaid.calls.filter((c) => c.op === "exchange").length, 1, "no second Item");
    });

    test("relinking clears the error and reloads the bank's accounts", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [card]: "acc-card" });
        ctx.plaid.accounts = ctx.plaid.accounts.slice(0, 1); // the card is no longer shared
        const r = await ctx.call("POST", `/api/banks/${itemId}/relinked`, {});
        assert.deepEqual(r.body, { bank: "Test Bank", accounts: 1 });
        assert.deepEqual((await ctx.call("GET", "/api/mappings")).body, { [checking]: { plaidAccountId: "acc-chk", startDate: null } });
    });

    for (const [name, accounts] of [
        ["missing", undefined], ["null", null], ["an object", { a: 1 }], ["masks as numbers", [{ name: "x", mask: 1111 }]],
        ["plain strings", ["1111"]], ["null entries", [null]], ["over 100", Array.from({ length: 101 }, () => ({ name: "x", mask: "1" }))],
    ]) {
        test(`exchange rejects accounts that are ${name}, before creating anything`, async () => {
            const ctx = await makeApp();
            await configure(ctx);
            const r = await ctx.call("POST", "/api/plaid/exchange", { publicToken: "p", institutionId: "ins_1", accounts });
            assert.equal(r.status, 400);
            assert.equal(ctx.plaid.calls.filter((c) => c.op === "exchange").length, 0);
        });
    }

    test("transactions Actual rejects are fetched again next time", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        ctx.plaid.syncPages[""] = { added: [tx("rej-1", "acc-chk", "2025-06-10", 1)], next_cursor: "cur-r" };
        wrapApi = (api) => ({ ...api, importTransactions: async () => ({ errors: [{ message: "invalid transaction" }], added: [], updated: [] }) });
        let r;
        try {
            r = await ctx.call("POST", "/api/import", {});
        } finally {
            wrapApi = (api) => api;
        }
        assert.equal(r.body.ok, false);
        assert.match(r.body.errors.join(), /invalid transaction/);
        assert.equal(ctx.db.read().data[ctx.db.read().users[0].id].envs.production.items[itemId].cursor, null, "cursor not advanced");
    });

    test("an import that fails unexpectedly is recorded as a failed run", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        // Simulate a corrupted stored secret: it can't be decrypted with the user's key.
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => { d.data[userId].plaid.secret = createCipher(crypto.randomBytes(32)).encrypt("x"); });
        const r = await ctx.call("POST", "/api/import", {});
        assert.equal(r.status, 500);
        assert.match(r.body.error, /Could not decrypt/);
        const runs = (await ctx.call("GET", "/api/runs")).body;
        assert.equal(runs[0].ok, false);
        assert.match(runs[0].errors[0], /Could not decrypt/);
        assert.ok(ctx.db.read().data[userId].sync.lastRunAt, "the schedule moves on");
    });

    test("a relink whose account refresh fails keeps the bank's error", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => { d.data[userId].envs.production.items[itemId].lastError = { code: "ITEM_LOGIN_REQUIRED", message: "login", at: "x" }; });
        ctx.plaid.accountsError = plaidError("RATE_LIMIT_EXCEEDED", "slow down");
        const r = await ctx.call("POST", `/api/banks/${itemId}/relinked`, {});
        assert.equal(r.status, 502);
        const bank = (await ctx.call("GET", "/api/banks")).body.banks[0];
        assert.equal(bank.needsRelink, true, "still flagged");
        ctx.plaid.accountsError = null;
        assert.equal((await ctx.call("POST", `/api/banks/${itemId}/relinked`, {})).status, 200);
        assert.equal((await ctx.call("GET", "/api/banks")).body.banks[0].needsRelink, false);
    });

});

describe("password-protected credentials", () => {
    test("after a restart, credentials stay locked until the password unlocks them", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const userId = ctx.db.read().users[0].id;
        const health = async () => {
            const r = await ctx.call("GET", "/api/health", undefined, { cookie: null });
            return [r.status, r.body];
        };
        assert.deepEqual(await health(), [200, { status: "ok" }]);

        await ctx.restart();
        assert.equal(ctx.keys.has(userId), false);
        // An uptime monitor sees this: no session needed, and a failing status while imports are waiting for a login.
        assert.deepEqual(await health(), [503, { status: "locked" }]);
        assert.equal((await ctx.call("GET", "/api/session", undefined, { cookie: null })).body.locked, true, "the login page can say imports are paused");
        assert.equal(ctx.service.isUnlocked(userId), false);
        await assert.rejects(ctx.service.importNow(userId, { trigger: "schedule" }), (e) => e.status === 423 && /Log in to unlock/.test(e.message));

        // A wrong password doesn't unlock anything.
        assert.equal((await ctx.call("POST", "/api/login", { password: "not my password" }, { cookie: null })).status, 401);
        assert.equal(ctx.keys.has(userId), false);

        const ok = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null });
        ctx.cookie = sessionCookie(ok.res);
        assert.equal(ctx.service.isUnlocked(userId), true);
        assert.equal((await ctx.call("GET", "/api/session")).body.locked, false);
        assert.deepEqual(await health(), [200, { status: "ok" }]);
        // The saved Plaid secret and bank token are readable again.
        await ctx.call("POST", "/api/plaid/link-token", { mode: "update", itemId: "item-1" });
        assert.equal(ctx.plaid.settings.at(-1).secret, PLAID_SECRET);
        assert.equal(ctx.plaid.calls.at(-1).req.access_token, ACCESS_TOKEN);
    });

    test("logging out keeps credentials unlocked so scheduled imports continue", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const userId = ctx.db.read().users[0].id;
        await ctx.call("POST", "/api/logout");
        assert.equal(ctx.service.isUnlocked(userId), true);
    });

    test("nothing in the database can decrypt the saved credentials without the password", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        const raw = ctx.raw();
        for (const secret of [PLAID_SECRET, ACTUAL_API_KEY, ACCESS_TOKEN, "correct horse battery"]) {
            assert.ok(!raw.includes(secret), secret);
        }
    });

    test("parallel login guesses can't get past the limit", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
            ctx.call("POST", "/api/login", { password: `wrong guess ${i}` }, { cookie: null })));
        const statuses = results.map((r) => r.status);
        assert.ok(statuses.filter((s) => s === 401).length <= 5, statuses.join(","));
        assert.ok(statuses.includes(429));
    });

    test("setup refuses before deriving keys once an account exists", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const started = Date.now();
        const r = await ctx.call("POST", "/api/setup", { password: "another long password" }, { cookie: null });
        assert.equal(r.status, 409);
        assert.ok(Date.now() - started < 50, "no key derivation");
    });

    test("the paused-imports notice only shows when imports are set up", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        await ctx.restart();
        assert.equal((await ctx.call("GET", "/api/session", undefined, { cookie: null })).body.locked, false);
    });

    test("an account from an older build gets a clear message instead of an error", async () => {
        const ctx = await makeApp();
        await ctx.db.update((d) => { d.users.push({ id: "old", passwordHash: "scrypt$x", createdAt: "2025-01-01" }); });
        const r = await ctx.call("POST", "/api/login", { password: "whatever password" });
        assert.equal(r.status, 409);
        assert.match(r.body.error, /older version.*db\.json/);
    });

});

describe("start dates", () => {
    test("each Actual account's newest transaction suggests its start date", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        // Give the card account a known newest transaction.
        await actual.importTransactions(card, [{ date: "2025-03-14", amount: -100, payee_name: "Existing", imported_id: "manual-card-1" }]);
        const accounts = (await ctx.call("GET", "/api/actual/accounts")).body;
        const cardRow = accounts.find((a) => a.id === card);
        assert.ok(cardRow.lastTransactionDate >= "2025-03-14");
        const next = new Date(Date.parse(`${cardRow.lastTransactionDate}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
        assert.equal(cardRow.suggestedStartDate, next, "the day after the newest transaction");
    });

    test("every import skips new transactions before each account's start date", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", {
            [checking]: { plaidAccountId: "acc-chk", startDate: "2025-06-01" },
            [card]: { plaidAccountId: "acc-card", startDate: null },
        });

        // First sync: Plaid has only recent history ready (INITIAL_UPDATE_COMPLETE).
        ctx.plaid.syncPages[""] = {
            added: [
                tx("sd-chk-new", "acc-chk", "2025-06-15", 1), tx("sd-chk-old", "acc-chk", "2025-04-01", 2),
                tx("sd-card-old", "acc-card", "2025-04-01", 3),
            ],
            next_cursor: "sd-1",
            transactions_update_status: "INITIAL_UPDATE_COMPLETE",
        };
        let run = (await ctx.call("POST", "/api/import", {})).body;
        const by = (r) => Object.fromEntries(r.accounts.map((a) => [a.name, [a.added, a.skipped]]));
        assert.deepEqual(by(run), { Checking: [1, 1], Card: [1, 0] }, "each account uses its own start date; none means all history");

        // Hours later Plaid delivers the older history, plus a new transaction. Old history must still be skipped.
        ctx.plaid.syncPages["sd-1"] = {
            added: [tx("sd-chk-hist", "acc-chk", "2025-03-02", 4), tx("sd-chk-newer", "acc-chk", "2025-06-20", 5)],
            next_cursor: "sd-2",
        };
        run = (await ctx.call("POST", "/api/import", {})).body;
        assert.deepEqual(by(run).Checking, [1, 1]);

        const ids = (await actual.getTransactions(checking, "2000-01-01", "2100-01-01")).map((t) => t.imported_id);
        assert.ok(ids.includes("sd-chk-new") && ids.includes("sd-chk-newer"));
        assert.ok(!ids.includes("sd-chk-old") && !ids.includes("sd-chk-hist"), "nothing before the start date, on any import");
    });

    for (const [name, startDate] of [["not a date", "06/01/2025"], ["an impossible date", "2025-02-30"], ["a number", 20250601]]) {
        test(`a start date that's ${name} is rejected`, async () => {
            const ctx = await makeApp();
            await configure(ctx);
            await linkBank(ctx);
            const r = await ctx.call("PUT", "/api/mappings", { [checking]: { plaidAccountId: "acc-chk", startDate } });
            assert.equal(r.status, 400);
            assert.match(r.body.error, /real dates/);
        });
    }

    test("linking always asks Plaid for the most history; start dates trim it", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.deepEqual(ctx.plaid.calls.at(-1).req.transactions, { days_requested: 730 });
    });
});

describe("re-import history", () => {
    test("brings back transactions deleted in Actual without duplicating the rest, and keeps mappings", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: { plaidAccountId: "acc-chk", startDate: "2025-05-01" } });
        const history = [tx("ri-1", "acc-chk", "2025-05-10", 1), tx("ri-2", "acc-chk", "2025-05-11", 2), tx("ri-old", "acc-chk", "2025-04-01", 3)];
        ctx.plaid.syncPages[""] = { added: history, next_cursor: "ri-c1" };
        await ctx.call("POST", "/api/import", {});

        const mine = async () => (await actual.getTransactions(checking, "2000-01-01", "2100-01-01")).filter((t) => t.imported_id?.startsWith("ri-"));
        // The user clears a transaction in Actual.
        await actual.deleteTransaction((await mine()).find((t) => t.imported_id === "ri-1").id);
        assert.deepEqual((await mine()).map((t) => t.imported_id), ["ri-2"]);

        const r = await ctx.call("POST", `/api/banks/${itemId}/reimport`, {});
        assert.deepEqual(r.body, { reset: true });
        const userId = ctx.db.read().users[0].id;
        assert.equal(ctx.db.read().data[userId].envs.production.items[itemId].cursor, null);
        assert.equal((await ctx.call("GET", "/api/banks")).body.banks[0].imported, false, "Account mapping shows the start date again");

        const run = (await ctx.call("POST", "/api/import", {})).body;
        assert.equal(run.ok, true, run.errors.join("; "));
        assert.deepEqual((await mine()).map((t) => t.imported_id).sort(), ["ri-1", "ri-2"], "deleted one back, no duplicates, start date applied again");
        assert.deepEqual((await ctx.call("GET", "/api/mappings")).body, { [checking]: { plaidAccountId: "acc-chk", startDate: "2025-05-01" } });
        assert.equal(ctx.plaid.calls.filter((c) => c.op === "exchange").length, 1, "no new connection");
    });

    test("refuses unknown banks and imports in progress", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        assert.equal((await ctx.call("POST", "/api/banks/nope/reimport", {})).status, 404);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const running = ctx.service.importNow(ctx.db.read().users[0].id, {});
        assert.equal((await ctx.call("POST", `/api/banks/${itemId}/reimport`, {})).status, 409);
        await running;
    });
});

describe("review fixes (2)", () => {
    test("an import that was running can't undo Re-import history", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => { d.data[userId].envs.production.items[itemId].cursor = "rf-old"; });
        ctx.plaid.syncPages["rf-old"] = { added: [tx("rf-1", "acc-chk", "2025-06-01", 1)], next_cursor: "rf-new" };

        // The import is in flight when the bank's sync position is reset.
        const running = ctx.service.importNow(userId, {});
        // What Re-import history does (it refuses while an import runs, so simulate one that slipped in).
        await ctx.db.update((d) => {
            const item = d.data[userId].envs.production.items[itemId];
            item.cursor = null;
            item.resets = (item.resets ?? 0) + 1;
        });
        await running;
        assert.equal(ctx.db.read().data[userId].envs.production.items[itemId].cursor, null, "the reset wins");
    });

    test("a reset during a bank's first import isn't lost, even though the position was empty before too", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const userId = ctx.db.read().users[0].id;
        ctx.plaid.syncPages[""] = { added: [tx("fr-1", "acc-chk", "2025-06-01", 1)], next_cursor: "fr-next" };

        const running = ctx.service.importNow(userId, {});
        // Like a budget switch that slipped in during the import: position emptied, reset counted.
        await ctx.db.update((d) => {
            const item = d.data[userId].envs.production.items[itemId];
            item.cursor = null;
            item.resets = (item.resets ?? 0) + 1;
        });
        await running;
        assert.equal(ctx.db.read().data[userId].envs.production.items[itemId].cursor, null, "the reset wins");
    });

    test("changing the budget or server is refused while an import runs", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const running = ctx.service.importNow(ctx.db.read().users[0].id, {});
        assert.equal((await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" })).status, 409);
        assert.equal((await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006", apiKey: "p" })).status, 409);
        await running;
        assert.equal((await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" })).status, 200, "fine afterwards");
    });

    for (const id of ["__proto__", "constructor", "toString"]) {
        test(`a bank id of "${id}" is treated as unknown`, async () => {
            const ctx = await makeApp();
            await configure(ctx);
            for (const [method, url] of [["POST", `/api/banks/${id}/reimport`], ["POST", `/api/banks/${id}/refresh`], ["DELETE", `/api/banks/${id}`]]) {
                const r = await ctx.call(method, url, method === "DELETE" ? { confirmNoRefund: true } : {});
                assert.equal(r.status, 404, `${method} ${url}`);
            }
            assert.equal((await ctx.call("POST", "/api/plaid/link-token", { mode: "update", itemId: id })).status, 404);
            assert.equal({}.cursor, undefined, "Object.prototype untouched");
        });
    }

    test("mappings with odd Actual account ids are rejected", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        const r = await ctx.call("PUT", "/api/mappings", JSON.parse('{"__proto__": "acc-chk"}'));
        assert.equal(r.status, 400);
    });
});

describe("bank accounts mapped to closed or deleted Actual accounts", () => {
    let closedCount = 0;
    /** A closed Actual account. Actual deletes an empty account on close, so it gets a zero-sum pair first. */
    async function closedAccount(name) {
        const id = await actual.createAccount({ name: `${name} ${++closedCount}`, offbudget: false }, 0);
        await actual.importTransactions(id, [
            { date: "2025-01-01", amount: 500, imported_id: `seed-${id}-1` },
            { date: "2025-01-02", amount: -500, imported_id: `seed-${id}-2` },
        ]);
        await actual.closeAccount(id);
        return id;
    }
    const idsIn = async (account) => (await actual.getTransactions(account, "2000-01-01", "2100-01-01")).map((t) => t.imported_id);
    const itemOf = (ctx) => ctx.db.read().data[ctx.db.read().users[0].id].envs.production.items["item-1"];

    async function setUp(prefix, target) {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        const skippedTarget = target ?? await closedAccount("Old Card");
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [skippedTarget]: "acc-card" });
        ctx.plaid.syncPages[""] = {
            added: [tx(`${prefix}-chk-1`, "acc-chk", "2025-06-01", 1), tx(`${prefix}-card-1`, "acc-card", "2025-06-02", 2)],
            next_cursor: `${prefix}-1`,
        };
        return { ctx, skippedTarget };
    }

    test("is skipped with a note saying how to get its transactions, while the bank moves on and its old error clears", async () => {
        const { ctx } = await setUp("sk");
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => { d.data[userId].envs.production.items["item-1"].lastError = { code: "INSTITUTION_DOWN", message: "down", at: "x" }; });

        const run = (await ctx.call("POST", "/api/import", {})).body;
        assert.deepEqual(run.accounts.map((a) => [a.name, a.added]), [["Checking", 1]]);
        const note = run.notes.join(" ");
        assert.match(note, /Skipped Plaid Card: its Actual account "Old Card \d+" is closed, so its transactions aren't imported\./);
        assert.match(note, /set that account's row to Not imported and choose Plaid Card on an open account's row/);
        assert.match(note, /then click Re-import history on the bank\. Then delete any duplicates from that day\. A pending transaction left in the old account can be deleted once its posted version shows up in the new one\./);
        assert.match(note, /Changing the mapping alone doesn't bring the transactions back/);
        assert.match(note, /deleted from the bank's other accounts can come back/);
        assert.equal(itemOf(ctx).cursor, "sk-1", "the bank moved on");
        assert.equal(itemOf(ctx).lastError, null, "old error cleared");
    });

    test("the bank's other accounts aren't re-processed: a transaction deleted from one doesn't come back", async () => {
        const { ctx } = await setUp("np");
        await ctx.call("POST", "/api/import", {});
        await actual.deleteTransaction((await actual.getTransactions(checking, "2000-01-01", "2100-01-01")).find((t) => t.imported_id === "np-chk-1").id);
        ctx.plaid.syncPages["np-1"] = { next_cursor: "np-2" };
        await ctx.call("POST", "/api/import", {});
        await ctx.call("POST", "/api/import", {});
        assert.ok(!(await idsIn(checking)).includes("np-chk-1"));
    });

    test("a mapping to a deleted Actual account is skipped the same way", async () => {
        const { ctx } = await setUp("da", "deleted-acct-id");
        const run = (await ctx.call("POST", "/api/import", {})).body;
        assert.match(run.notes.join(" "), /Skipped Plaid Card: its Actual account was deleted/);
        assert.equal(itemOf(ctx).cursor, "da-1");
    });

    test("the manual fix brings back what was missed: point it at an open account, then Re-import history", async () => {
        const { ctx } = await setUp("mf");
        await ctx.call("POST", "/api/import", {});
        assert.ok(!(await idsIn(card)).includes("mf-card-1"), "skipped meanwhile");

        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk", [card]: "acc-card" });
        await ctx.call("POST", "/api/banks/item-1/reimport", {});
        const run = (await ctx.call("POST", "/api/import", {})).body;
        assert.equal(run.ok, true, run.errors.join("; "));
        assert.ok((await idsIn(card)).includes("mf-card-1"), "the missed transaction arrived");
        assert.equal((await idsIn(checking)).filter((id) => id === "mf-chk-1").length, 1, "nothing duplicated in the other account");
    });

    test("the accounts list includes closed accounts, so their mappings can be shown and removed", async () => {
        const { ctx, skippedTarget } = await setUp("ls");
        const listed = (await ctx.call("GET", "/api/actual/accounts")).body.find((a) => a.id === skippedTarget);
        assert.equal(listed.closed, true);
        assert.equal(listed.lastImportedDate, "2025-01-02", "the mapping page prefills a moved bank account's start date from it");
    });

    test("an account's newest dates ignore future-dated entries, and the newest bank transaction ignores manual ones", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const acct = await actual.createAccount({ name: `Future ${Date.now()}`, offbudget: false }, 0);
        await actual.importTransactions(acct, [
            { date: "2025-02-01", amount: 100, imported_id: `fut-${acct}-1` },
            { date: "2099-12-31", amount: -100, imported_id: `fut-${acct}-2` },
            { date: "2025-03-01", amount: 50, notes: "entered by hand" },
        ]);
        // A bank transaction split into categories still counts (the bank ID is on the split's parent).
        await actual.importTransactions(acct, [
            { date: "2025-02-10", amount: 100, imported_id: `fut-${acct}-split`, subtransactions: [{ amount: 60 }, { amount: 40 }] },
        ]);
        const listed = (await ctx.call("GET", "/api/actual/accounts")).body.find((a) => a.id === acct);
        assert.equal(listed.lastTransactionDate, "2025-03-01");
        assert.equal(listed.suggestedStartDate, "2025-03-02");
        assert.equal(listed.lastImportedDate, "2025-02-10");
    });
});

describe("never linking the same bank login twice", () => {
    const exchanges = (ctx) => ctx.plaid.calls.filter((c) => c.op === "exchange").length;
    const exchange = (ctx, body) => ctx.call("POST", "/api/plaid/exchange", { publicToken: `p-${Math.random()}`, institutionId: "ins_1", institutionName: "Test Bank", ...body });
    const usage = async (ctx) => (await ctx.call("GET", "/api/banks")).body.usage.used;

    async function linked() {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        return ctx;
    }

    // Each case: what Link reports for a second login at the same bank, and whether it's refused (and why).
    const cases = [
        ["the same accounts", LINK_ACCOUNTS, "same-account"],
        ["one of the same accounts", [{ name: "Plaid Card", mask: "2222" }], "same-account"],
        ["a known account among new ones", [{ name: "Savings", mask: "9999" }, { name: "Plaid Checking", mask: "1111" }], "same-account"],
        ["the same mask under another name (Plaid renamed it)", [{ name: "Everyday Checking", mask: "1111" }], "same-account"],
        ["the same name, no mask", [{ name: "plaid checking ", mask: null }], "same-account"],
        ["an account with neither name nor mask", [{ name: "Savings", mask: "9999" }, { name: null, mask: null }], "unverifiable"],
        ["no accounts at all", [], "unverifiable"],
        ["only new accounts (another login at the same bank)", [{ name: "Savings", mask: "9999" }], null],
    ];
    for (const [name, accounts, reason] of cases) {
        test(`a second login reporting ${name}: ${reason ? `refused (${reason})` : "allowed"}`, async () => {
            const ctx = await linked();
            const r = await exchange(ctx, { accounts });
            assert.equal(r.status, 200, JSON.stringify(r.body));
            if (reason) {
                assert.equal(r.body.duplicate, true);
                assert.equal(r.body.reason, reason);
                assert.match(r.body.message, /no connection was used/);
                assert.equal(exchanges(ctx), 1, "the public token was never exchanged");
                assert.equal(await usage(ctx), 1, "no connection counted");
            } else {
                assert.equal(r.body.linked, true);
                assert.equal(exchanges(ctx), 2);
                assert.equal(await usage(ctx), 2);
            }
        });
    }

    test("a login at a different bank is allowed, even with the same masks", async () => {
        const ctx = await linked();
        const r = await exchange(ctx, { institutionId: "ins_2", accounts: LINK_ACCOUNTS });
        assert.equal(r.body.linked, true);
        assert.equal(exchanges(ctx), 2);
    });

    test("without an institution nothing is linked, since nothing can be compared", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        for (const institutionId of [undefined, null, "", 5]) {
            const r = await exchange(ctx, { institutionId, accounts: LINK_ACCOUNTS });
            assert.equal(r.status, 400);
            assert.match(r.body.error, /didn't say which bank/);
        }
        assert.equal(exchanges(ctx), 0);
    });

    test("if the linked bank's accounts never loaded, another login there is refused until they do", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        ctx.plaid.accountsError = plaidError("INTERNAL_SERVER_ERROR");
        const first = await exchange(ctx, { accounts: LINK_ACCOUNTS });
        assert.equal(first.body.linked, true);
        ctx.plaid.accountsError = null;

        let r = await exchange(ctx, { accounts: [{ name: "Savings", mask: "9999" }] });
        assert.equal(r.body.reason, "accounts-unknown");
        assert.match(r.body.message, /Refresh accounts/);
        assert.equal(exchanges(ctx), 1);

        await ctx.call("POST", `/api/banks/${first.body.itemId}/refresh`, {});
        r = await exchange(ctx, { accounts: [{ name: "Savings", mask: "9999" }] });
        assert.equal(r.body.linked, true, "a different login, now that it can be checked");
    });

    test("an account the bank stopped sharing (through Relink) can't be linked again as a new bank", async () => {
        const ctx = await linked();
        const { itemId } = (await ctx.call("GET", "/api/banks")).body.banks[0];
        ctx.plaid.accounts = ctx.plaid.accounts.slice(0, 1); // Relink, keeping only checking
        await ctx.call("POST", `/api/banks/${itemId}/relinked`, {});
        assert.deepEqual((await ctx.call("GET", "/api/banks")).body.banks[0].accounts.map((a) => a.id), ["acc-chk"]);

        const r = await exchange(ctx, { accounts: [{ name: "Plaid Card", mask: "2222" }] });
        assert.equal(r.body.reason, "same-account");
        assert.equal(exchanges(ctx), 1);
        assert.match(r.body.message, /already shared "Plaid Card" through an earlier link and then stopped sharing it.*use Relink on Test Bank and share it again.*unlink Test Bank first\. That doesn't give its connection back/);
    });

    const COST = /unlink Test Bank first\. That doesn't give its connection back, so linking the other login afterwards uses one more of your plan's connections\./;
    // [what's stored on the linked bank, what Link reports for the second login, reason, message pattern(s)]
    const messageCases = [
        ["it shares the account now", {}, [{ name: "Plaid Checking", mask: "1111" }], "same-account", [/already linked \(it shares "Plaid Checking"\).*use Relink on it\./, COST]],
        ["it shared the account before", { accounts: {}, knownAccounts: [{ name: "Plaid Card", mask: "2222" }] }, [{ name: "Plaid Card", mask: "2222" }], "same-account", [/already shared "Plaid Card" through an earlier link.*Relink on Test Bank and share it again\./, COST]],
        ["it shared a nameless account before", { accounts: {}, knownAccounts: [{ name: "", mask: "4444" }] }, [{ name: "Anything", mask: "4444" }], "same-account", [/already shared "4444" through an earlier link/, COST]],
        ["its accounts haven't loaded", { accountsFetched: false }, [{ name: "Savings", mask: "9999" }], "accounts-unknown", [/Use Refresh accounts on each Test Bank login on Banks first \(it's free\), then link again\..*If it's the same login, use Relink instead\. Don't unlink before refreshing\. If it's still refused after that, there is one more option\. To link a different login instead .*unlink Test Bank first/, COST]],
        ["it shares no accounts", { accounts: {}, knownAccounts: [] }, [{ name: "Savings", mask: "9999" }], "no-accounts", [/Relink on Test Bank to share its accounts\./, COST]],
        ["it shares no accounts and what it shared earlier had no details", { accounts: {}, knownAccounts: [{ name: null, mask: null }] }, [{ name: "Savings", mask: "9999" }], "no-accounts", [/Relink on Test Bank to share its accounts\./, COST]],
        ["Plaid shares no details", {}, [], "unverifiable", [/Plaid didn't share enough.*Relink on it\./, COST]],
    ];
    for (const [name, stored, accounts, reason, patterns] of messageCases) {
        test(`the refusal when ${name} says what to do and what unlinking costs`, async () => {
            const ctx = await linked();
            const userId = ctx.db.read().users[0].id;
            await ctx.db.update((d) => {
                const env = d.data[userId].envs.production;
                if ("accounts" in stored) env.accounts = stored.accounts;
                const item = env.items["item-1"];
                if ("accountsFetched" in stored) item.accountsFetched = stored.accountsFetched;
                if ("knownAccounts" in stored) item.knownAccounts = stored.knownAccounts;
            });
            const r = await exchange(ctx, { accounts });
            assert.equal(r.body.reason, reason);
            assert.match(r.body.message, /no connection was used/);
            for (const pattern of patterns) assert.match(r.body.message, pattern);
            assert.equal(exchanges(ctx), 1);
        });
    }

    test("when another login at the bank hasn't loaded its accounts, the refusal also says to refresh each login", async () => {
        const ctx = await linked();
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => {
            const env = d.data[userId].envs.production;
            env.accounts = {};
            env.items["item-1"].knownAccounts = [{ name: "Plaid Card", mask: "2222" }];
            env.items["item-9"] = { institutionId: "ins_1", bank: "Test Bank", token: env.items["item-1"].token, accountsFetched: false, cursor: null, lastError: null };
        });
        const r = await exchange(ctx, { accounts: [{ name: "Plaid Card", mask: "2222" }] });
        assert.equal(r.body.reason, "same-account");
        assert.match(r.body.message, /already shared "Plaid Card" through an earlier link/);
        assert.match(r.body.message, /may instead belong to another login at Test Bank whose accounts haven't loaded yet: use Refresh accounts on each Test Bank login on Banks, then try again\./);
        assert.equal(exchanges(ctx), 1);
    });

    test("a linked bank that shares no accounts: another login there is refused, pointing to Relink", async () => {
        const ctx = await linked();
        const { itemId } = (await ctx.call("GET", "/api/banks")).body.banks[0];
        ctx.plaid.accounts = [];
        await ctx.call("POST", `/api/banks/${itemId}/relinked`, {});
        // Its earlier accounts are still recognized...
        assert.equal((await exchange(ctx, { accounts: [{ name: "Plaid Checking", mask: "1111" }] })).body.reason, "same-account");
        // ...but nothing it shares now can rule out that another login is this one.
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => { delete d.data[userId].envs.production.items[itemId].knownAccounts; });
        const r = await exchange(ctx, { accounts: [{ name: "Savings", mask: "9999" }] });
        assert.equal(r.body.reason, "no-accounts");
        assert.match(r.body.message, /use Relink on Test Bank to share its accounts\..*unlink Test Bank first/);
        assert.equal(exchanges(ctx), 1);
    });

    test("a bank whose accounts are still loading doesn't hold up other links, and blocks another login there meanwhile", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        let release;
        ctx.plaid.accountsGate = new Promise((resolve) => { release = resolve; });
        const first = exchange(ctx, { accounts: LINK_ACCOUNTS }); // stalls loading its accounts
        await until(() => exchanges(ctx) >= 1, "the first bank to be exchanged");

        // Another bank: its own account loading stalls too, but it gets through the queue and is exchanged.
        const other = exchange(ctx, { institutionId: "ins_2", accounts: [{ name: "Other", mask: "7777" }] });
        await until(() => exchanges(ctx) >= 2, "the other bank to be exchanged");
        assert.equal(exchanges(ctx), 2, "a different bank was linked while the first was still loading");
        const sameBank = await exchange(ctx, { accounts: [{ name: "Savings", mask: "9999" }] });
        assert.equal(sameBank.body.reason, "accounts-unknown", "same bank refused until its accounts are known");
        assert.equal(exchanges(ctx), 2);

        release();
        assert.equal((await first).body.linked, true);
        assert.equal((await other).body.linked, true);
    });

    test("two links of the same bank at once (double click, two tabs) create only one connection", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const results = await Promise.all([1, 2, 3].map(() => exchange(ctx, { accounts: LINK_ACCOUNTS })));
        assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
        assert.equal(results.filter((r) => r.body.linked).length, 1);
        assert.equal(results.filter((r) => r.body.duplicate).length, 2);
        assert.equal(exchanges(ctx), 1);
        assert.equal(await usage(ctx), 1);
        const userId = ctx.db.read().users[0].id;
        assert.equal(Object.keys(ctx.db.read().data[userId].envs.production.items).length, 1);
    });

    test("the exchange waits long, and a timeout says a connection may have been used without saving anything", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { PlaidTimeoutError } = await import("plaid");
        ctx.plaid.exchangeError = new PlaidTimeoutError("Timeout exceeded when calling POST /item/public_token/exchange.");
        const r = await exchange(ctx, { accounts: LINK_ACCOUNTS });
        assert.equal(r.status, 502);
        assert.match(r.body.error, /may have been linked on Plaid's side anyway.*check the Items in your Plaid dashboard/);
        assert.equal(ctx.plaid.calls.find((c) => c.op === "exchange").options.timeoutInSeconds, 300);
        assert.equal((await ctx.call("GET", "/api/banks")).body.banks.length, 0);
    });

    test("a failed link doesn't block the next one", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        assert.equal((await exchange(ctx, { accounts: "nope" })).status, 400);
        assert.equal((await exchange(ctx, { accounts: LINK_ACCOUNTS })).body.linked, true);
    });

    test("logging in to a linked bank again goes through Relink, which never creates a connection", async () => {
        const ctx = await linked();
        const { itemId } = (await ctx.call("GET", "/api/banks")).body.banks[0];
        const token = await ctx.call("POST", "/api/plaid/link-token", { mode: "update", itemId });
        assert.equal(token.status, 200);
        const req = ctx.plaid.calls.filter((c) => c.op === "link").at(-1).req;
        assert.ok(req.access_token, "update mode uses the existing login");
        assert.equal(req.products, undefined);
        assert.deepEqual(req.update, { account_selection_enabled: true }, "so Relink can change which accounts are shared");
        await ctx.call("POST", `/api/banks/${itemId}/relinked`, {});
        assert.equal(exchanges(ctx), 1);
        assert.equal(await usage(ctx), 1);
    });

    test("Sandbox (tests only) checks duplicates the same way", async () => {
        const ctx = await makeApp({ plaidEnv: "sandbox" });
        await configure(ctx);
        await linkBank(ctx);
        const r = await exchange(ctx, { accounts: LINK_ACCOUNTS });
        assert.equal(r.body.reason, "same-account");
        assert.equal(exchanges(ctx), 1);
    });
});


describe("when things go wrong", () => {
    async function ready() {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const cursor = () => ctx.db.read().data[ctx.db.read().users[0].id].envs.production.items[itemId].cursor;
        return { ctx, itemId, cursor };
    }

    test("importing one Actual account that isn't mapped is refused", async () => {
        const { ctx } = await ready();
        const r = await ctx.call("POST", "/api/import", { actualAccountId: card });
        assert.equal(r.status, 404);
        assert.match(r.body.error, /isn't mapped/);
    });

    test("a bank whose history Plaid hasn't prepared yet is skipped with a note and tried again later", async () => {
        const { ctx, cursor } = await ready();
        ctx.plaid.syncPages[""] = { transactions_update_status: "NOT_READY", next_cursor: "c-early" };
        const r = await ctx.call("POST", "/api/import", {});
        assert.equal(r.status, 200);
        assert.match(r.body.notes.join(), /Test Bank: Plaid is still fetching history/);
        assert.equal(cursor(), null, "the sync starts over next time");
    });

    test("an Actual failure while saving transactions is reported for that account and the bank is fetched again", async () => {
        const { ctx, cursor } = await ready();
        ctx.plaid.syncPages[""] = { added: [tx("boom-1", "acc-chk", "2025-06-10", 1)], next_cursor: "cur-b" };
        wrapApi = (api) => ({ ...api, importTransactions: async () => { throw new Error("database is locked"); } });
        let r;
        try {
            r = await ctx.call("POST", "/api/import", {});
        } finally {
            wrapApi = (api) => api;
        }
        assert.equal(r.body.ok, false);
        assert.match(r.body.errors.join(), /Checking: .*database is locked/);
        assert.equal(cursor(), null, "cursor not advanced");
    });

    test("a failed Plaid request during the balance check shows on that row, not as a failed check", async () => {
        const { ctx } = await ready();
        ctx.plaid.accountsError = plaidError("ITEM_LOGIN_REQUIRED");
        const r = await ctx.call("POST", "/api/check", {});
        assert.equal(r.status, 200);
        const row = r.body.find((x) => x.name === "Checking");
        assert.equal(row.match, false);
        assert.ok(row.error, "the row says what went wrong");
    });

    test("when Actual can't be reached, the balance check and the account list say so", async () => {
        const { ctx } = await ready();
        actualFails = true;
        try {
            for (const [method, url] of [["POST", "/api/check"], ["GET", "/api/actual/accounts"]]) {
                const r = await ctx.call(method, url, method === "POST" ? {} : undefined);
                assert.equal(r.status, 502, url);
                assert.match(r.body.error, /Could not connect to the Actual server/);
            }
        } finally {
            actualFails = false;
        }
    });

    test("an unexpected error is a plain 500 that doesn't leak details", async () => {
        const { ctx } = await ready();
        wrapApi = (api) => ({ ...api, getAccounts: async () => { throw new Error("secret internal detail"); } });
        let r;
        try {
            r = await ctx.call("GET", "/api/actual/accounts");
        } finally {
            wrapApi = (api) => api;
        }
        assert.equal(r.status, 500);
        assert.equal(r.body.error, "Something went wrong. Check the container logs.");
        assert.ok(!JSON.stringify(r.body).includes("secret internal detail"));
    });

    test("Plaid refusing the public token is reported, and nothing is saved", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        ctx.plaid.exchangeError = plaidError("INVALID_PUBLIC_TOKEN");
        const r = await ctx.call("POST", "/api/plaid/exchange", { publicToken: "bad", institutionId: "ins_1", accounts: LINK_ACCOUNTS });
        assert.equal(r.status, 502);
        assert.deepEqual((await ctx.call("GET", "/api/banks")).body.banks, []);
    });

    test("the bank's name is looked up when Plaid doesn't include it, and linking still works if that fails", async () => {
        for (const [label, institutionError, bank] of [["found", null, "Looked-up Bank"], ["lookup fails", new Error("down"), "Bank"]]) {
            const ctx = await makeApp();
            await configure(ctx);
            ctx.plaid.noInstitutionName = true;
            ctx.plaid.institutionError = institutionError;
            await linkBank(ctx);
            const banks = (await ctx.call("GET", "/api/banks")).body.banks;
            assert.equal(banks.length, 1, label);
            assert.equal(banks[0].bank, bank, label);
        }
    });
});

describe("keeping imports running after a restart (opt-in)", () => {
    const SECRET = "a".repeat(64);
    const PASSWORD = "correct horse battery";
    const setup = async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        return ctx;
    };
    const turnOn = (ctx, password = PASSWORD) => ctx.call("PUT", "/api/settings/auto-unlock", { enabled: true, password });
    const health = async (ctx) => (await ctx.call("GET", "/api/health", undefined, { cookie: null })).status;

    test("it is off by default, and a restart then waits for a login", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        assert.deepEqual((await ctx.call("GET", "/api/settings/auto-unlock")).body, { enabled: false, keyFile: "ok", working: false });
        await ctx.restart();
        assert.equal(await health(ctx), 503);
    });

    test("turned on, a restart unlocks the credentials without a login, but changes still need one", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        const on = await turnOn(ctx);
        assert.deepEqual([on.status, on.body], [200, { enabled: true, keyFile: "ok", working: true }]);

        await ctx.restart();
        const userId = ctx.db.read().users[0].id;
        assert.equal(ctx.keys.has(userId), true);
        assert.equal(await health(ctx), 200);
        await ctx.service.importNow(userId, { trigger: "schedule" }); // no login needed
        assert.equal((await ctx.call("GET", "/api/settings/plaid", undefined, { cookie: null })).status, 401);
        assert.equal((await ctx.call("PUT", "/api/mappings", {}, { cookie: null })).status, 401);
        // Logging in still works, and nothing else changed.
        const login = await ctx.call("POST", "/api/login", { password: PASSWORD }, { cookie: null });
        assert.equal(login.status, 200);
    });

    test("the stored copy can't be read without the key file, and doesn't hold the key", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        await turnOn(ctx);
        const wrapped = ctx.db.read().data[ctx.db.read().users[0].id].autoUnlock;
        assert.match(wrapped, /^v1:/);
        const { unwrapAutoUnlock } = await import("../src/secrets.js");
        assert.equal(unwrapAutoUnlock("b".repeat(64), wrapped), null);
        assert.ok(unwrapAutoUnlock(SECRET, wrapped));
        assert.ok(!ctx.raw().includes(SECRET), "the key file's contents are never stored");
    });

    test("a missing, changed or weak key file leaves it locked, and says why", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        await turnOn(ctx);
        for (const [file, keyFile] of [[{ status: "missing" }, "missing"], [{ status: "ok", secret: "c".repeat(64) }, "ok"], [{ status: "weak" }, "weak"]]) {
            ctx.setUnlockFile(file);
            await ctx.restart();
            assert.equal(await health(ctx), 503, keyFile);
            const login = await ctx.call("POST", "/api/login", { password: PASSWORD }, { cookie: null });
            ctx.cookie = sessionCookie(login.res);
            assert.deepEqual((await ctx.call("GET", "/api/settings/auto-unlock")).body, { enabled: true, keyFile, working: false }, keyFile);
        }
    });

    test("turning it on needs the right password and a usable key file", async () => {
        const ctx = await setup();
        let r = await turnOn(ctx);
        assert.equal(r.status, 409);
        assert.match(r.body.error, /isn't mounted/);
        ctx.setUnlockFile({ status: "weak" });
        assert.match((await turnOn(ctx)).body.error, /random enough/);
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        r = await turnOn(ctx, "not my password");
        assert.equal(r.status, 403, "a wrong password isn't a logged-out session (401)");
        assert.equal((await turnOn(ctx, "")).status, 403);
        assert.equal((await ctx.call("PUT", "/api/settings/auto-unlock", { password: PASSWORD })).status, 400);
        assert.equal((await ctx.call("GET", "/api/settings/auto-unlock")).body.enabled, false);
    });

    test("guessing the password to turn it on is limited like logging in, and a null body is a plain 400", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        for (let i = 0; i < 5; i++) assert.equal((await turnOn(ctx, `guess ${i}`)).status, 403);
        const blocked = await turnOn(ctx, PASSWORD);
        assert.equal(blocked.status, 429, "even the right password waits");
        assert.ok(Number(blocked.res.headers["retry-after"]) > 0);
        assert.equal((await ctx.call("POST", "/api/login", { password: PASSWORD }, { cookie: null })).status, 429, "and it's the same limit as the login");

        const mixed = await setup();
        mixed.setUnlockFile({ status: "ok", secret: SECRET });
        for (let i = 0; i < 4; i++) assert.equal((await mixed.call("POST", "/api/login", { password: "wrong" }, { cookie: null })).status, 401);
        assert.equal((await turnOn(mixed)).status, 200, "the right password works with 4 login failures on the books, and doesn't refill them");
        assert.equal((await mixed.call("POST", "/api/login", { password: "wrong" }, { cookie: null })).status, 401);
        assert.equal((await mixed.call("POST", "/api/login", { password: PASSWORD }, { cookie: null })).status, 429, "the 5th login failure still locks");

        const other = await setup();
        other.setUnlockFile({ status: "missing" });
        for (let i = 0; i < 8; i++) assert.equal((await turnOn(other)).status, 409, "refusals that never check the password don't count");
        assert.equal((await other.call("POST", "/api/login", { password: PASSWORD }, { cookie: null })).status, 200);
        assert.equal((await other.call("PUT", "/api/settings/auto-unlock", null, { headers: { "content-type": "application/json" } })).status, 400);
    });

    test("turning it off deletes the stored copy, and the next restart waits for a login again", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        await turnOn(ctx);
        const off = await ctx.call("PUT", "/api/settings/auto-unlock", { enabled: false });
        assert.deepEqual(off.body, { enabled: false, keyFile: "ok", working: false });
        assert.equal(ctx.db.read().data[ctx.db.read().users[0].id].autoUnlock, undefined);
        await ctx.restart();
        assert.equal(await health(ctx), 503);
    });
});
