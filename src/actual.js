import * as actual from "@actual-app/api";
import fs from "node:fs";
import path from "node:path";

/**
 * Budgets on the Actual server as choices ({name, value: sync id}), one per budget.
 * getBudgets() lists local copies and server files, so the same budget can appear twice.
 * @param {Array<{name: string, groupId?: string}>} budgets
 */
export function budgetChoices(budgets) {
    const byGroup = new Map();
    for (const b of budgets) {
        if (b.groupId && !byGroup.has(b.groupId)) byGroup.set(b.groupId, { name: b.name, value: b.groupId });
    }
    return [...byGroup.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Raised for Actual server problems (unreachable, wrong or revoked API key, budget not found). */
export class ActualError extends Error {
    name = "ActualError";
}

/**
 * Runs work against Actual servers. @actual-app/api is a process-wide singleton, so every use goes through
 * one queue: two users, or a scheduled import and a UI request, never touch it at the same time.
 *
 * @param {{dataRoot: string, api?: typeof actual}} opts `dataRoot` holds one budget cache folder per user
 */
export function createActualRunner({ dataRoot, api = actual }) {
    // Actual's local data (a plain copy of the budget, the server's login token, the budget's encryption keys)
    // is deleted after every session, and anything left by a crash is deleted now. Only the user's password
    // can unlock what stays in /config.
    fs.rmSync(dataRoot, { recursive: true, force: true });
    let queue = Promise.resolve();
    const exclusive = (fn) => {
        const run = queue.then(fn);
        queue = run.catch(() => {});
        return run;
    };

    const dataDirFor = (userId) => path.join(dataRoot, userId);

    async function disconnect(userId) {
        await api.shutdown().catch(() => {});
        fs.rmSync(dataDirFor(userId), { recursive: true, force: true });
    }

    async function connect(userId, settings) {
        const dataDir = dataDirFor(userId);
        fs.mkdirSync(dataDir, { recursive: true });
        try {
            await api.init({
                serverURL: settings.serverUrl,
                // An Actual API key: it's used as is and never signs in, so nothing is created on (or revoked from) the server.
                sessionToken: settings.apiKey,
                dataDir,
                // Actual's API logs internal debug output by default; set DEBUG=1 to see it.
                verbose: Boolean(process.env.DEBUG),
            });
        } catch (e) {
            fs.rmSync(dataDir, { recursive: true, force: true });
            throw new ActualError(`Could not connect to the Actual server: ${e.message}`, { cause: e });
        }
    }

    return {
        /** Budgets on the server, as {name, value: sync id}. */
        listBudgets(userId, settings) {
            return exclusive(async () => {
                await connect(userId, settings);
                try {
                    return budgetChoices(await api.getBudgets());
                } finally {
                    await disconnect(userId);
                }
            });
        },

        /**
         * Open the user's budget, run `fn(api)`, then sync changes back to the server.
         * @template T
         * @param {string} userId
         * @param {{serverUrl: string, apiKey: string, encryptionPassword?: string, budgetId: string}} settings
         * @param {(api: typeof actual) => Promise<T>} fn
         * @returns {Promise<T>}
         */
        withBudget(userId, settings, fn) {
            return exclusive(async () => {
                await connect(userId, settings);
                try {
                    try {
                        await api.downloadBudget(
                            settings.budgetId,
                            settings.encryptionPassword ? { password: settings.encryptionPassword } : undefined
                        );
                    } catch (e) {
                        // Budgets are found by their sync id, which a deleted and recreated budget doesn't keep.
                        throw new ActualError(
                            e?.code === "budget-not-found"
                                ? "Your Actual budget wasn't found on the server (it was deleted, or this API key can't see it). If you deleted it and made a new one, choose the new budget on Actual settings; otherwise check the API key."
                                : `Could not open the Actual budget: ${e.message}`,
                            { cause: e }
                        );
                    }
                    const result = await fn(api);
                    await api.sync();
                    return result;
                } finally {
                    await disconnect(userId);
                }
            });
        },
    };
}

/**
 * Cleared balance of an Actual account, in currency units (e.g. dollars): transactions up to today that are marked
 * cleared. Uncleared ones (pending at the bank, or entered by hand and not matched yet) aren't counted.
 */
export async function getBalance(actualInstance, accountId) {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const { data } = await actualInstance.aqlQuery(
        actualInstance.q("transactions").filter({ account: accountId, cleared: true, date: { $lte: today } }).calculate({ $sum: "$amount" })
    );
    return actualInstance.utils.integerToAmount(data ?? 0);
}

// ---------------------------------------------------------------------------
// Plaid → Actual transaction mapping
// ---------------------------------------------------------------------------

/** Map a Plaid transaction to an Actual import entity. */
export function mapTransaction(accountId, t) {
    // Plaid: positive = money leaving the account. Actual: negative = outflow, in integer cents.
    const amount = actual.utils.amountToInteger(-t.amount);
    const base = {
        account: accountId,
        date: t.date,
        amount,
        imported_id: t.transaction_id,
        cleared: !t.pending,
    };

    const payee = t.merchant_name || t.name;
    const mapped = { ...base, payee_name: payee, imported_payee: t.name || payee };
    // The bank's raw description, which Plaid's cleaned-up name can drop (memos, confirmation and check numbers).
    const description = typeof t.original_description === "string" ? t.original_description.trim() : "";
    if (description) mapped.notes = description;
    return mapped;
}

/**
 * Make an Actual import error readable. Actual names the failing transaction only by its bank id, so swap the id
 * for the transaction's payee, date and amount (keeping the id), and keep Actual's own wording as the error type.
 * @param {unknown} message Actual's error message
 * @param {{imported_id?: string, payee_name?: string, date: string, amount: number}[]} transactions the ones being imported
 */
export function describeImportError(message, transactions) {
    const text = String(message ?? "Unknown error");
    let out = text;
    for (const t of transactions) {
        if (!t.imported_id || !out.includes(t.imported_id)) continue;
        out = out.split(t.imported_id).join(`${t.payee_name || "unnamed transaction"}, ${t.date}, ${(t.amount / 100).toFixed(2)} (id ${t.imported_id})`);
    }
    return out;
}

/** Look up Actual transactions in `accountId` by imported_id. Returns Map<imported_id, row>. */
async function findByImportedIds(actualInstance, accountId, importedIds) {
    const ids = [...new Set(importedIds.filter(Boolean))];
    if (!ids.length) return new Map();
    const { data } = await actualInstance.aqlQuery(
        actualInstance.q("transactions")
            .filter({ account: accountId, imported_id: { $oneof: ids } })
            .select(["id", "imported_id", "is_parent", "reconciled"])
    );
    return new Map(data.map((row) => [row.imported_id, row]));
}

/**
 * Apply one batch of /transactions/sync updates for a single Actual account.
 *
 * Only posted transactions are imported: a pending one never reaches Actual (it arrives later, once posted, as a
 * normal cleared transaction). A pending one we imported before this rule is still tracked, so it follows its
 * posted version or goes away with it.
 *
 * - added, pending: skipped.
 * - added (posted, replacing a pending txn we already imported): re-key the existing Actual txn so the
 *   user's category/notes survive the pending → posted transition.
 * - added (new, posted): imported via importTransactions (dedupes on imported_id, honours Actual rules).
 * - modified: amount/date/cleared updated in place (or imported, if posted and not there yet).
 * - removed: deleted from Actual.
 *
 * @param {{added: any[], modified: any[], removed: {transaction_id: string}[]}} changes already filtered to this account
 * @param {{since?: string, dryRun?: boolean}} opts `since` (yyyy-MM-dd) skips *new* transactions dated before it
 */
export async function applyPlaidChanges(actualInstance, accountId, changes, opts = {}) {
    const { since, dryRun } = opts;
    const stats = { added: 0, updated: 0, removed: 0, skippedBeforeSince: 0, skippedReconciled: 0, skippedPending: 0 };

    const existing = await findByImportedIds(actualInstance, accountId, [
        ...changes.added.flatMap((t) => [t.pending_transaction_id, t.transaction_id]),
        ...changes.modified.flatMap((t) => [t.transaction_id, t.pending_transaction_id]),
        ...changes.removed.map((t) => t.transaction_id),
    ]);

    const toImport = [];
    const updates = [];

    for (const t of changes.added) {
        if (t.pending) {
            // Never imported now, but one imported by an earlier version is still kept current (a re-import sends it again).
            const row = existing.get(t.transaction_id);
            if (row) updates.push([row, t]);
            else stats.skippedPending++;
            continue;
        }
        const pendingRow = t.pending_transaction_id && existing.get(t.pending_transaction_id);
        if (pendingRow) {
            updates.push([pendingRow, t]);
            // The pending id is now gone from Actual, so a matching "removed" entry is a no-op.
            existing.delete(t.pending_transaction_id);
        } else if (since && t.date < since) {
            stats.skippedBeforeSince++;
        } else {
            toImport.push(mapTransaction(accountId, t));
        }
    }

    for (const t of changes.modified) {
        // Its posted version may arrive as "modified" too: then the row is found by the pending id and re-keyed.
        const pendingId = t.pending_transaction_id;
        const row = existing.get(t.transaction_id) ?? (pendingId ? existing.get(pendingId) : undefined);
        if (row) {
            updates.push([row, t]);
            if (pendingId) existing.delete(pendingId);
        } else if (t.pending) {
            stats.skippedPending++;
        } else if (!since || t.date >= since) {
            toImport.push(mapTransaction(accountId, t));
        }
    }

    const toRemove = changes.removed
        .map((t) => existing.get(t.transaction_id))
        .filter(Boolean);

    if (dryRun) {
        return { ...stats, added: toImport.length, updated: updates.length, removed: toRemove.length, errors: [] };
    }

    for (const [row, t] of updates) {
        const mapped = mapTransaction(accountId, t);
        if (row.reconciled) {
            // Reconciled (locked) in Actual: never change its amount, date or cleared state. Only follow a
            // pending → posted id change, so the bank's later updates still find it.
            if (row.imported_id !== mapped.imported_id) await actualInstance.updateTransaction(row.id, { imported_id: mapped.imported_id });
            stats.skippedReconciled++;
            continue;
        }
        const fields = { imported_id: mapped.imported_id, date: mapped.date, cleared: mapped.cleared };
        // Changing a split parent's amount would unbalance its children; leave those for the user.
        if (!row.is_parent) fields.amount = mapped.amount;
        await actualInstance.updateTransaction(row.id, fields);
        stats.updated++;
    }

    let errors = [];
    if (toImport.length) {
        const result = await actualInstance.importTransactions(accountId, toImport);
        errors = (result.errors || []).map((err) => ({ ...err, message: describeImportError(err.message, toImport) }));
        stats.added = result.added?.length ?? 0;
        stats.updated += result.updated?.length ?? 0;
    }

    for (const row of toRemove) {
        // Never delete a transaction the user reconciled (locked) in Actual.
        if (row.reconciled) {
            stats.skippedReconciled++;
            continue;
        }
        await actualInstance.deleteTransaction(row.id);
        stats.removed++;
    }

    return { ...stats, errors };
}
