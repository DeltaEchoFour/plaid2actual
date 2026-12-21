import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as actual from "@actual-app/api";
import crypto from "node:crypto";
import { createCipher } from "../src/secrets.js";
import { useActualBudget, state, checking, card, plaidError, tx, makeApp, signUp, configure, LINK_ACCOUNTS, linkBank } from "./support/server-harness.js";

useActualBudget();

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

    test("mappings with odd Actual account ids are rejected", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        const r = await ctx.call("PUT", "/api/mappings", JSON.parse('{"__proto__": "acc-chk"}'));
        assert.equal(r.status, 400);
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
        state.actualFails = true;
        try {
            r = await ctx.call("POST", "/api/import", {});
        } finally {
            state.actualFails = false;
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
        state.wrapApi = (api) => ({ ...api, importTransactions: async () => { throw new Error("database is locked"); } });
        let r;
        try {
            r = await ctx.call("POST", "/api/import", {});
        } finally {
            state.wrapApi = (api) => api;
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
        state.actualFails = true;
        try {
            for (const [method, url] of [["POST", "/api/check"], ["GET", "/api/actual/accounts"]]) {
                const r = await ctx.call(method, url, method === "POST" ? {} : undefined);
                assert.equal(r.status, 502, url);
                assert.match(r.body.error, /Could not connect to the Actual server/);
            }
        } finally {
            state.actualFails = false;
        }
    });

    test("an unexpected error is a plain 500 that doesn't leak details", async () => {
        const { ctx } = await ready();
        state.wrapApi = (api) => ({ ...api, getAccounts: async () => { throw new Error("secret internal detail"); } });
        let r;
        try {
            r = await ctx.call("GET", "/api/actual/accounts");
        } finally {
            state.wrapApi = (api) => api;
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

    test("transactions Actual rejects are fetched again next time", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        ctx.plaid.syncPages[""] = { added: [tx("rej-1", "acc-chk", "2025-06-10", 1)], next_cursor: "cur-r" };
        state.wrapApi = (api) => ({ ...api, importTransactions: async () => ({ errors: [{ message: "invalid transaction" }], added: [], updated: [] }) });
        let r;
        try {
            r = await ctx.call("POST", "/api/import", {});
        } finally {
            state.wrapApi = (api) => api;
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
});
