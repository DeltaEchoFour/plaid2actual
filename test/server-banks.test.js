import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as actual from "@actual-app/api";
import { useActualBudget, until, ACCESS_TOKEN, checking, card, plaidError, tx, makeApp, signUp, configure, LINK_ACCOUNTS, linkBank } from "./support/server-harness.js";

useActualBudget();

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

describe("bank link failures and relinking", () => {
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
