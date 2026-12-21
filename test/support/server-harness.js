import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as actual from "@actual-app/api";
import { PlaidError } from "plaid";
import { openDb } from "../../src/db.js";
import { createKeyring } from "../../src/secrets.js";
import { createService } from "../../src/service.js";
import { buildApp } from "../../src/server.js";
import { ActualError } from "../../src/actual.js";

// Shared setup for the server tests (test/server-*.test.js): a real, throwaway Actual budget behind a fake runner, a fake Plaid,
// and a full app per test. Test files that use Actual call useActualBudget().


/** Wait until `check()` is true, for up to 10 seconds: a busy machine can take far longer than a few event-loop turns. */
export async function until(check, what) {
    for (let i = 0; i < 1000; i++) {
        if (check()) return;
        await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`timed out waiting for: ${what}`);
}

export const PLAID_SECRET = "plaid-secret-value-123";
export const ACTUAL_API_KEY = "actual-api-key-value-456";
export const ACCESS_TOKEN = "access-sandbox-token-789";

// --- A real, throwaway Actual budget, used through a fake runner --------------------------------

let actualDir;
export let checking;
export let card;
/**
 * Knobs the tests turn to simulate Actual-side trouble (put back after each use): `actualFails` makes every call fail,
 * `wrapApi` wraps the Actual API, and while `budgetsGate` is set, listing budgets waits for it.
 */
export const state = { actualFails: false, wrapApi: (api) => api, budgetsGate: null };
export const runnerCalls = [];
const runner = {
    async listBudgets(userId, creds) {
        runnerCalls.push({ op: "budgets", creds });
        if (state.budgetsGate) await state.budgetsGate;
        if (state.actualFails) throw new ActualError("Could not connect to the Actual server: unreachable");
        return [{ name: "Test budget", value: "g1" }];
    },
    async withBudget(userId, creds, fn) {
        runnerCalls.push({ op: "budget", creds });
        if (state.actualFails) throw new ActualError("Could not connect to the Actual server: unreachable");
        return fn(state.wrapApi(actual));
    },
};

/** Start the throwaway Actual budget before this file's tests and remove it after. Call once at the top of a test file that uses Actual. */
export function useActualBudget() {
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
}

// --- Fake Plaid ---------------------------------------------------------------------------------

export const plaidError = (code, message = code) =>
    new PlaidError({ message, statusCode: 400, body: { error_code: code, error_message: message, request_id: "req1" } });

export function fakePlaid() {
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

export const tx = (id, account_id, date, amount, extra = {}) => ({
    transaction_id: id, account_id, date, amount, name: `RAW ${id}`, merchant_name: `Shop ${id}`, pending: false, pending_transaction_id: null, ...extra,
});

// --- App helpers --------------------------------------------------------------------------------

export async function makeApp({ plaidEnv = "production", logStream } = {}) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "p2a-server-")), "db.json");
    const db = await openDb(file);
    const plaid = fakePlaid();
    let now = Date.parse("2025-07-01T12:00:00Z");
    let unlockFile = { status: "missing" }; // what readUnlockKeyFile would say
    const clock = () => new Date(now);
    // A "process": its own keyring and session key, like one run of the container.
    const boot = async () => {
        const keys = createKeyring();
        const service = createService({ db, keys, actual: runner, plaidFactory: plaid.factory, clock, plaidEnv, unlockKeyFile: () => unlockFile });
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

export const sessionCookie = (res) => {
    const c = res.cookies.find((c) => c.name === "p2a_session");
    return c && `${c.name}=${c.value}`;
};

export async function signUp(ctx, password = "correct horse battery") {
    const r = await ctx.call("POST", "/api/setup", { password });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    ctx.cookie = sessionCookie(r.res);
    return r;
}

export async function configure(ctx) {
    await signUp(ctx);
    let r = await ctx.call("PUT", "/api/settings/plaid", { clientId: "client-1", secret: PLAID_SECRET, countryCodes: "US, CA" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006/", apiKey: ACTUAL_API_KEY });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
}

/** The accounts Plaid Link reports for the fake bank (matching fakePlaid's accounts). */
export const LINK_ACCOUNTS = [{ name: "Plaid Checking", mask: "1111" }, { name: "Plaid Card", mask: "2222" }];

export async function linkBank(ctx) {
    const r = await ctx.call("POST", "/api/plaid/exchange", { publicToken: "public-1", institutionId: "ins_1", accounts: LINK_ACCOUNTS });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
}
