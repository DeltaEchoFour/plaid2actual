import crypto from "node:crypto";
import { syncItemTransactions, describeError, plaidErrorCode } from "../plaid.js";
import { PlaidEnv } from "../plaid-env.js";
import { applyPlaidChanges, getBalance } from "../actual.js";
import { mappingsByItem, changesForAccount, plaidBalanceForActual, RELINK_ERROR_CODES } from "../helpers.js";
import { UserError, MAX_RUNS, own, envState, isPlaidConfigured, isActualConfigured, isReadyToSync } from "./shared.js";

/** Importing transactions, checking balances, and the overview. */
export function createImporting(ctx) {
    const { actual, clock, plaidEnv, running, readUser, updateUser, keyFor, plaidFor, actualCreds, external, connectionUsage } = ctx;

    /**
     * Import transactions for the user's mapped accounts.
     * Cursors only advance (and errors only clear) once Actual has synced, so a failed run is retried from the same point.
     *
     * @param {{actualAccountId?: string, trigger?: "manual" | "schedule"}} opts
     */
    async function importNow(userId, { actualAccountId, trigger = "manual" } = {}) {
        if (running.has(userId)) throw new UserError("An import is already running.", 409);
        running.add(userId);
        try {
            return await runImport(userId, { actualAccountId, trigger });
        } catch (e) {
            // Setup problems (UserError) are reported to the caller. Anything else (e.g. stored secrets that can't
            // be decrypted) is recorded as a failed run so it shows up in the app and the schedule moves on.
            if (!(e instanceof UserError)) {
                const at = clock().toISOString();
                const run = { id: crypto.randomUUID(), at, trigger, ok: false, accounts: [], errors: [e.message], notes: [] };
                await updateUser(userId, (u) => {
                    u.runs = [run, ...u.runs].slice(0, MAX_RUNS);
                    u.sync.lastRunAt = at;
                }).catch(() => {});
            }
            throw e;
        } finally {
            running.delete(userId);
        }
    }

    async function runImport(userId, { actualAccountId, trigger }) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        const plaid = plaidFor(user, cipher);
        const creds = actualCreds(user, cipher);
        const env = plaidEnv;
        const state = envState(user, env);

        let groups = [...mappingsByItem(state)];
        if (!groups.length) throw new UserError("Map at least one account first.");
        if (actualAccountId) {
            // Advancing an Item's cursor consumes updates for all its accounts, so siblings are imported together.
            groups = groups.filter(([, maps]) => maps.some((m) => m.actualId === actualAccountId));
            if (!groups.length) throw new UserError("That Actual account isn't mapped.", 404);
        }

        const run = { id: crypto.randomUUID(), at: clock().toISOString(), trigger, ok: true, accounts: [], errors: [], notes: [] };
        const itemResults = new Map(); // itemId → {updates} | {error}

        for (const [itemId] of groups) {
            const item = state.items[itemId];
            try {
                const updates = await syncItemTransactions(cipher.decrypt(item.token), item.cursor, plaid);
                if (!item.cursor && !updates.added.length && updates.status === "NOT_READY") {
                    run.notes.push(`${item.bank}: Plaid is still fetching history. Try again in a few minutes.`);
                    continue;
                }
                itemResults.set(itemId, { updates });
            } catch (e) {
                const code = plaidErrorCode(e) ?? null;
                itemResults.set(itemId, { error: { code, message: describeError(e, env), at: run.at } });
                run.errors.push(`${item.bank}: ${describeError(e, env)}`);
            }
        }

        // Each account only takes new transactions dated on or after its start date, on every import: Plaid can
        // deliver a new bank's older history over several syncs, and history already in Actual must not come back.
        const sinceFor = (actualId) => state.mappings[actualId]?.startDate || undefined;
        // The sync position each bank started from. If it changed meanwhile (Re-import history, a budget switch),
        // this run's position is stale and must not overwrite the reset.
        const startResets = Object.fromEntries(groups.map(([itemId]) => [itemId, state.items[itemId].resets ?? 0]));

        const okItems = new Set();
        const toApply = groups.filter(([itemId]) => itemResults.get(itemId)?.updates);
        if (toApply.length) {
            try {
                await actual.withBudget(userId, creds, async (api) => {
                    const actualAccounts = new Map((await api.getAccounts()).map((a) => [a.id, a]));
                    for (const [itemId, maps] of toApply) {
                        const { updates } = itemResults.get(itemId);
                        let itemOk = true;
                        for (const { actualId, plaidAccountId } of maps) {
                            const target = actualAccounts.get(actualId);
                            // Never import into an Actual account that was deleted or closed. The bank still moves on; this
                            // bank account's transactions aren't imported meanwhile. Getting them back is a manual step
                            // (change the mapping, then Re-import history), which the note explains.
                            if (!target || target.closed) {
                                const bankAccount = state.accounts[plaidAccountId]?.name ?? "A bank account";
                                run.notes.push(`Skipped ${bankAccount}: its Actual account ${target ? `"${target.name}" is closed` : "was deleted"}, so its transactions aren't imported. To get them: on Account mapping, set that account's row to Not imported and choose ${bankAccount} on an open account's row (check its start date: it's filled in with the old account's newest bank transaction date), save, then click Re-import history on the bank. Then delete any duplicates from that day. A pending transaction left in the old account can be deleted once its posted version shows up in the new one. Changing the mapping alone doesn't bring the transactions back, and transactions you deleted from the bank's other accounts can come back too.`);
                                continue;
                            }
                            const name = target.name;
                            try {
                                const result = await applyPlaidChanges(api, actualId, changesForAccount(updates, plaidAccountId), { since: sinceFor(actualId) });
                                run.accounts.push({ actualAccountId: actualId, name, added: result.added, updated: result.updated, removed: result.removed, skipped: result.skippedBeforeSince, skippedReconciled: result.skippedReconciled, skippedPending: result.skippedPending });
                                for (const err of result.errors) run.errors.push(`${name}: ${err.message}`);
                                // Don't advance past transactions Actual rejected; re-importing is safe (deduped by id).
                                if (result.errors.length) itemOk = false;
                            } catch (e) {
                                itemOk = false;
                                run.errors.push(`${name}: ${describeError(e, env)}`);
                            }
                        }
                        if (itemOk) okItems.add(itemId);
                    }
                });
            } catch (e) {
                okItems.clear();
                run.errors.push(external(e).message);
            }
        }
        run.ok = run.errors.length === 0;

        await updateUser(userId, (u) => {
            const s = envState(u, env);
            for (const [itemId, result] of itemResults) {
                const item = own(s.items, itemId);
                if (!item) continue; // unlinked meanwhile
                if ((item.resets ?? 0) !== startResets[itemId]) continue; // reset meanwhile: keep the reset
                if (result.error) item.lastError = result.error;
                else if (okItems.has(itemId)) {
                    item.cursor = result.updates.nextCursor;
                    item.lastError = null;
                }
            }
            u.runs = [run, ...u.runs].slice(0, MAX_RUNS);
            u.sync.lastRunAt = run.at;
        });
        return run;
    }

    /** Compare Actual balances with the balances Plaid reports (free, cached /accounts/get, so they may lag). */
    async function checkBalances(userId) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        const plaid = plaidFor(user, cipher);
        const creds = actualCreds(user, cipher);
        const env = plaidEnv;
        const state = envState(user, env);

        const plaidAccounts = new Map(); // itemId → accounts | Error
        for (const [itemId, maps] of mappingsByItem(state)) {
            if (!maps.length) continue;
            try {
                plaidAccounts.set(itemId, (await plaid.accounts.get({ access_token: cipher.decrypt(state.items[itemId].token) })).accounts);
            } catch (e) {
                plaidAccounts.set(itemId, new Error(describeError(e, env)));
            }
        }

        try {
            return await actual.withBudget(userId, creds, async (api) => {
                const names = Object.fromEntries((await api.getAccounts()).map((a) => [a.id, a.name]));
                const rows = [];
                for (const [actualId, { plaidAccountId }] of Object.entries(state.mappings)) {
                    const account = state.accounts[plaidAccountId];
                    if (!account) continue;
                    const row = { actualAccountId: actualId, name: names[actualId] ?? actualId, bank: state.items[account.itemId]?.bank, actual: null, plaid: null, diff: null, match: false, error: null };
                    const fetched = plaidAccounts.get(account.itemId);
                    try {
                        row.actual = await getBalance(api, actualId);
                        if (fetched instanceof Error) throw fetched;
                        row.plaid = plaidBalanceForActual(fetched?.find((a) => a.account_id === plaidAccountId));
                        if (row.plaid != null) {
                            row.diff = Math.round((row.actual - row.plaid) * 100) / 100;
                            row.match = Math.abs(row.diff) < 0.005;
                        }
                    } catch (e) {
                        row.error = e.message;
                    }
                    rows.push(row);
                }
                return rows;
            });
        } catch (e) {
            throw external(e);
        }
    }

    function listRuns(userId) {
        return readUser(userId).runs;
    }

    /** Summary for the overview page. */
    function status(userId) {
        const user = readUser(userId);
        const state = envState(user, plaidEnv);
        const lastRunAt = user.sync.lastRunAt;
        return {
            // Local test mode (Plaid Sandbox), so the UI can say so on every page.
            testMode: plaidEnv === PlaidEnv.SANDBOX,
            plaidConfigured: isPlaidConfigured(user),
            actualConfigured: isActualConfigured(user),
            banks: Object.keys(state.items).length,
            mappings: Object.keys(state.mappings).length,
            usage: connectionUsage(user, state),
            needsRelink: Object.entries(state.items)
                .filter(([, i]) => RELINK_ERROR_CODES.has(i.lastError?.code))
                .map(([itemId, i]) => ({ itemId, bank: i.bank })),
            lastRun: user.runs[0] ?? null,
            nextRunAt: isReadyToSync(user, plaidEnv)
                ? new Date((lastRunAt ? Date.parse(lastRunAt) : clock().getTime()) + (lastRunAt ? user.sync.intervalMinutes * 60_000 : 0)).toISOString()
                : null,
            running: running.has(userId),
        };
    }

    return {
        importNow,
        checkBalances,
        listRuns,
        status,
    };
}
