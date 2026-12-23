import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as actual from "@actual-app/api";
import { applyPlaidChanges, mapTransaction, budgetChoices, describeImportError, getBalance } from "../src/actual.js";

/** Plaid-shaped transaction for Plaid account "pa1". Plaid amounts are positive for money out. */
const T = (id, date, amount, extra = {}) => ({
    transaction_id: id,
    account_id: "pa1",
    date,
    amount,
    name: `RAW ${id}`,
    merchant_name: `Merchant ${id}`,
    pending: false,
    pending_transaction_id: null,
    ...extra,
});
const changes = ({ added = [], modified = [], removed = [] }) => ({ added, modified, removed });

// --- mapTransaction (pure) --------------------------------------------------

test("mapTransaction converts Plaid amounts to Actual's signed integer cents", () => {
    assert.equal(mapTransaction("a", T("t", "2025-01-01", 12.34)).amount, -1234);
    assert.equal(mapTransaction("a", T("t", "2025-01-01", -1000)).amount, 100000);
    assert.equal(mapTransaction("a", T("t", "2025-01-01", 0.1 + 0.2)).amount, -30);
});

test("mapTransaction uses the merchant name as payee and keeps the raw name as imported payee", () => {
    const m = mapTransaction("acct", T("t1", "2025-01-02", 5, { pending: true }));
    assert.deepEqual(m, {
        account: "acct",
        date: "2025-01-02",
        amount: -500,
        imported_id: "t1",
        cleared: false,
        payee_name: "Merchant t1",
        imported_payee: "RAW t1",
    });
    assert.equal(mapTransaction("acct", T("t2", "2025-01-02", 5, { merchant_name: null })).payee_name, "RAW t2");
});

test("mapTransaction puts the bank's own description in the notes when Plaid sends one", () => {
    const desc = "#486431 ZELLE DONALD EASTLAKE 1BE1JPVZC";
    assert.equal(mapTransaction("acct", T("t1", "2025-01-02", 5, { original_description: `  ${desc} ` })).notes, desc);
    for (const original_description of [undefined, null, "", "   "]) {
        assert.equal("notes" in mapTransaction("acct", T("t2", "2025-01-02", 5, { original_description })), false, String(original_description));
    }
});

test("budgetChoices lists each server budget once, by name", () => {
    assert.deepEqual(
        budgetChoices([
            { name: "Personal", id: "local-1", groupId: "g1" }, // local copy of a synced budget
            { name: "Personal", cloudFileId: "f1", groupId: "g1", state: "remote" },
            { name: "Business", cloudFileId: "f2", groupId: "g2", state: "remote" },
            { name: "Offline only", id: "local-2" }, // never synced: no sync id, can't be downloaded
        ]),
        [{ name: "Business", value: "g2" }, { name: "Personal", value: "g1" }]
    );
    assert.deepEqual(budgetChoices([]), []);
});

// --- applyPlaidChanges against a real (local, throwaway) Actual budget ------

let dataDir;
let acct;
let category;

const all = async () =>
    (await actual.getTransactions(acct, "2000-01-01", "2100-01-01")).sort((a, b) => a.imported_id.localeCompare(b.imported_id));
const byImportedId = async (id) => (await all()).find((t) => t.imported_id === id);

before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid2actual-test-"));
    await actual.init({ dataDir, verbose: false });
    // runImport creates a local budget and keeps it loaded for the callback only, so build it here
    // and then reopen it for the tests.
    let budgetId;
    await actual.runImport("plaid2actual-test", async () => {
        acct = await actual.createAccount({ name: "Checking", offbudget: false }, 0);
        const group = await actual.createCategoryGroup({ name: "Group" });
        category = await actual.createCategory({ name: "Food", group_id: group });
        budgetId = (await actual.getBudgets()).find((b) => b.name === "plaid2actual-test")?.id;
    });
    await actual.loadBudget(budgetId);
});

after(async () => {
    await actual.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
});

test("imports new transactions, honouring --since", async () => {
    const result = await applyPlaidChanges(actual, acct, changes({
        added: [T("t1", "2025-06-01", 12.34), T("t2", "2025-06-02", -1000), T("old", "2024-01-01", 1)],
    }), { since: "2025-01-01" });

    assert.equal(result.added, 2);
    assert.equal(result.skippedBeforeSince, 1);
    assert.deepEqual((await all()).map((t) => [t.imported_id, t.amount, t.cleared]), [["t1", -1234, true], ["t2", 100000, true]]);
});

test("re-importing the same transaction doesn't duplicate it", async () => {
    const result = await applyPlaidChanges(actual, acct, changes({ added: [T("t1", "2025-06-01", 12.34)] }));
    assert.equal(result.added, 0);
    assert.equal((await all()).filter((t) => t.imported_id === "t1").length, 1);
});

/** A pending transaction already in Actual, as an earlier version of the app left it (pending ones aren't imported any more). */
const insertPending = (id, date, amount) => actual.importTransactions(acct, [mapTransaction(acct, T(id, date, amount, { pending: true }))]);

test("pending → posted updates the existing transaction and keeps the user's category", async () => {
    await insertPending("p3", "2025-06-03", 5.5);
    const pending = await byImportedId("p3");
    assert.equal(pending.cleared, false);
    await actual.updateTransaction(pending.id, { category });

    // Plaid sends the posted transaction (new id, final amount incl. tip) and removes the pending one.
    const result = await applyPlaidChanges(actual, acct, changes({
        added: [T("t3", "2025-06-04", 6.6, { pending_transaction_id: "p3" })],
        removed: [{ transaction_id: "p3", account_id: "pa1" }],
    }));

    assert.equal(await byImportedId("p3"), undefined);
    const posted = await byImportedId("t3");
    assert.equal(posted.id, pending.id, "same Actual transaction");
    assert.equal(posted.category, category);
    assert.equal(posted.amount, -660);
    assert.equal(posted.date, "2025-06-04");
    assert.equal(posted.cleared, true);
    assert.deepEqual([result.added, result.updated, result.removed], [0, 1, 0]);
});

test("modified transactions are updated in place", async () => {
    const before = await byImportedId("t1");
    const result = await applyPlaidChanges(actual, acct, changes({ modified: [T("t1", "2025-06-05", 13)] }));
    const after = await byImportedId("t1");
    assert.equal(after.id, before.id);
    assert.equal(after.amount, -1300);
    assert.equal(after.date, "2025-06-05");
    assert.equal(result.updated, 1);
});

test("a modified transaction we never imported is imported", async () => {
    await applyPlaidChanges(actual, acct, changes({ modified: [T("t4", "2025-06-06", 1)] }));
    assert.equal((await byImportedId("t4")).amount, -100);
});

test("removed transactions are deleted; unknown removals are ignored", async () => {
    const result = await applyPlaidChanges(actual, acct, changes({
        removed: [{ transaction_id: "t2", account_id: "pa1" }, { transaction_id: "never-seen", account_id: "pa1" }],
    }));
    assert.equal(result.removed, 1);
    assert.equal(await byImportedId("t2"), undefined);
    assert.deepEqual((await all()).map((t) => t.imported_id), ["t1", "t3", "t4"]);
});

test("imports never change or delete a transaction the user reconciled", async () => {
    await applyPlaidChanges(actual, acct, changes({ added: [T("rec-1", "2025-07-01", 10), T("rec-2", "2025-07-02", 20)] }));
    for (const id of ["rec-1", "rec-2"]) await actual.updateTransaction((await byImportedId(id)).id, { reconciled: true, cleared: true });

    const result = await applyPlaidChanges(actual, acct, changes({
        modified: [T("rec-1", "2025-07-05", 99)],
        removed: [{ transaction_id: "rec-2", account_id: "pa1" }],
    }));

    const rec1 = await byImportedId("rec-1");
    assert.equal(rec1.amount, -1000, "amount unchanged");
    assert.equal(rec1.date, "2025-07-01", "date unchanged");
    assert.ok(await byImportedId("rec-2"), "not deleted");
    assert.equal(result.skippedReconciled, 2);
    assert.deepEqual([result.updated, result.removed], [0, 0]);
});

test("a reconciled pending transaction still follows its posted id, without other changes", async () => {
    await insertPending("rp-pend", "2025-07-10", 5);
    const pending = await byImportedId("rp-pend");
    await actual.updateTransaction(pending.id, { reconciled: true });
    await applyPlaidChanges(actual, acct, changes({ added: [T("rp-post", "2025-07-11", 6, { pending_transaction_id: "rp-pend" })] }));
    const posted = await byImportedId("rp-post");
    assert.equal(posted.id, pending.id);
    assert.equal(posted.amount, -500, "amount unchanged");
    assert.equal(posted.date, "2025-07-10", "date unchanged");
});

test("import errors name the transaction instead of only its bank id", () => {
    const txs = [
        { imported_id: "abc-123", payee_name: "Coffee Shop", date: "2026-12-01", amount: -450 },
        { imported_id: "xyz-789", payee_name: "Rent", date: "2026-12-02", amount: -100000 },
    ];
    for (const [message, expected] of [
        ["Error importing xyz-789: bad amount", "Error importing Rent, 2026-12-02, -1000.00 (id xyz-789): bad amount"],
        ["Error importing abc-123", "Error importing Coffee Shop, 2026-12-01, -4.50 (id abc-123)"],
        ["Duplicate abc-123 and xyz-789", "Duplicate Coffee Shop, 2026-12-01, -4.50 (id abc-123) and Rent, 2026-12-02, -1000.00 (id xyz-789)"],
        ["Something unrelated", "Something unrelated"],
        [undefined, "Unknown error"],
    ]) assert.equal(describeImportError(message, txs), expected);
});

test("a dry run counts what would happen without touching Actual", async () => {
    const before = (await all()).length;
    const result = await applyPlaidChanges(actual, acct, changes({ added: [T("dry-1", "2025-06-20", 5), T("dry-2", "2025-06-21", 6), T("dry-3", "2025-06-22", 7, { pending: true })] }), { dryRun: true });
    assert.deepEqual([result.added, result.updated, result.removed, result.errors], [2, 0, 0, []], "a pending one isn't counted");
    assert.equal((await all()).length, before);
});

test("the balance only counts cleared transactions up to today", async () => {
    const account = await actual.createAccount({ name: "Balance test", offbudget: false }, 0);
    assert.equal(await getBalance(actual, account), 0, "empty account");
    await actual.addTransactions(account, [
        { date: "2025-01-01", amount: 10000, cleared: true },
        { date: "2025-01-02", amount: -2550, cleared: true },
        { date: "2025-01-03", amount: 99900, cleared: false },
        { date: "2999-01-01", amount: 5000, cleared: true },
    ]);
    assert.equal(await getBalance(actual, account), 74.5);
});

// Last: these leave transactions behind that the tests above count.
test("pending transactions are never imported; they arrive once posted", async () => {
    const before = (await all()).length;
    const pendingOnly = await applyPlaidChanges(actual, acct, changes({
        added: [T("pe-1", "2025-08-01", 4, { pending: true })],
        modified: [T("pe-2", "2025-08-01", 5, { pending: true })], // a pending one we never imported
    }));
    assert.deepEqual([pendingOnly.added, pendingOnly.updated, pendingOnly.skippedPending], [0, 0, 2]);
    assert.equal((await all()).length, before, "nothing reached Actual");

    // Plaid then posts one of them under a new id, and removes the pending id (which we never had).
    const posted = await applyPlaidChanges(actual, acct, changes({
        added: [T("po-1", "2025-08-02", 4, { pending_transaction_id: "pe-1" })],
        removed: [{ transaction_id: "pe-1", account_id: "pa1" }],
    }));
    assert.deepEqual([posted.added, posted.updated, posted.removed], [1, 0, 0]);
    const row = await byImportedId("po-1");
    assert.deepEqual([row.amount, row.cleared], [-400, true]);

    // A modified entry that is already posted and unknown is still imported, but a pending one never is.
    const mixed = await applyPlaidChanges(actual, acct, changes({ modified: [T("po-2", "2025-08-03", 7), T("pe-3", "2025-08-03", 8, { pending: true })] }));
    assert.deepEqual([mixed.added, mixed.skippedPending], [1, 1]);
    assert.equal(await byImportedId("pe-3"), undefined);
});

test("a pending transaction imported earlier is still updated while it stays pending", async () => {
    await insertPending("old-pend", "2025-08-10", 3);
    const result = await applyPlaidChanges(actual, acct, changes({ modified: [T("old-pend", "2025-08-10", 3.5, { pending: true })] }));
    assert.deepEqual([result.updated, result.skippedPending], [1, 0]);
    assert.equal((await byImportedId("old-pend")).amount, -350);
    await applyPlaidChanges(actual, acct, changes({ removed: [{ transaction_id: "old-pend", account_id: "pa1" }] }));
    assert.equal(await byImportedId("old-pend"), undefined, "gone with the pending charge");
});

test("a pending transaction imported earlier is refreshed when Plaid sends it again, and its posted version re-keys it when sent as modified", async () => {
    await insertPending("again-1", "2025-09-01", 5);
    const again = await applyPlaidChanges(actual, acct, changes({ added: [T("again-1", "2025-09-01", 5.5, { pending: true })] }));
    assert.deepEqual([again.updated, again.skippedPending], [1, 0]);
    assert.equal((await byImportedId("again-1")).amount, -550);

    await insertPending("mod-1", "2025-09-02", 6);
    const before = await byImportedId("mod-1");
    const posted = await applyPlaidChanges(actual, acct, changes({ modified: [T("mod-2", "2025-09-03", 6, { pending_transaction_id: "mod-1" })] }));
    assert.deepEqual([posted.added, posted.updated], [0, 1], "no second copy");
    const row = await byImportedId("mod-2");
    assert.deepEqual([row.id, row.cleared], [before.id, true]);
    assert.equal(await byImportedId("mod-1"), undefined);
});

test("the bank's description fills in empty notes but never replaces notes already in Actual", async () => {
    const withDesc = (id, extra = {}) => T(id, "2025-07-01", 20, { original_description: `BANK TEXT ${id}`, ...extra });
    await applyPlaidChanges(actual, acct, changes({ added: [withDesc("n1")] }));
    assert.equal((await byImportedId("n1")).notes, "BANK TEXT n1");

    // Imported before notes were filled in, then the user wrote their own on one of them.
    await actual.importTransactions(acct, [mapTransaction(acct, T("n2", "2025-07-02", 20)), mapTransaction(acct, T("n3", "2025-07-03", 20))]);
    await actual.updateTransaction((await byImportedId("n3")).id, { notes: "my note" });

    // Re-import history sends them again as added; a later bank update sends them as modified.
    await applyPlaidChanges(actual, acct, changes({ added: [withDesc("n2", { date: "2025-07-02" }), withDesc("n3", { date: "2025-07-03" })] }));
    await applyPlaidChanges(actual, acct, changes({ modified: [withDesc("n3", { date: "2025-07-03", amount: 21 })] }));

    assert.equal((await all()).filter((t) => ["n2", "n3"].includes(t.imported_id)).length, 2);
    assert.equal((await byImportedId("n2")).notes, "BANK TEXT n2");
    assert.equal((await byImportedId("n3")).notes, "my note");
});
