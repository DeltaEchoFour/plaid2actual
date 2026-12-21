import { UserError, isDate, dayAfter, own, envState } from "./shared.js";

/** Which Actual account each bank account imports into. */
export function createMappings(ctx) {
    const { actual, clock, plaidEnv, readUser, updateUser, keyFor, actualCreds, external } = ctx;

    async function listActualAccounts(userId) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        try {
            return await actual.withBudget(userId, actualCreds(user, cipher), async (api) => {
                // Closed accounts are included (marked), so mappings to them can be seen and removed.
                const accounts = await api.getAccounts();
                const tomorrow = dayAfter(clock().toISOString().slice(0, 10));
                const result = [];
                for (const a of accounts) {
                    // The account's newest transaction: importing should start the day after it, to avoid duplicates.
                    // Future-dated entries (planned by hand) are ignored: a start date after them would drop real
                    // bank transactions. Tomorrow allows for time zones.
                    const { data } = await api.aqlQuery(
                        api.q("transactions").filter({ account: a.id, date: { $lte: tomorrow } }).select(["date"]).orderBy({ date: "desc" }).limit(1)
                    );
                    const lastTransactionDate = data[0]?.date ?? null;
                    // The newest transaction that came from a bank (has a bank ID), ignoring manual entries such as the
                    // transfer Actual adds when an account is closed. A bank account moving off a closed account
                    // starts from here. Split transactions keep the bank ID on the parent, which the default query
                    // leaves out, hence `splits: "none"`.
                    const imported = await api.aqlQuery(
                        api.q("transactions").filter({ account: a.id, imported_id: { $ne: null }, date: { $lte: tomorrow } }).options({ splits: "none" }).select(["date"]).orderBy({ date: "desc" }).limit(1)
                    );
                    result.push({
                        id: a.id,
                        name: a.name,
                        offbudget: Boolean(a.offbudget),
                        closed: Boolean(a.closed),
                        lastTransactionDate,
                        lastImportedDate: imported.data[0]?.date ?? null,
                        suggestedStartDate: lastTransactionDate ? dayAfter(lastTransactionDate) : null,
                    });
                }
                return result;
            });
        } catch (e) {
            throw external(e);
        }
    }

    /** `{ [actualAccountId]: { plaidAccountId, startDate } }`. startDate (yyyy-MM-dd or null) limits the account's first import. */
    function getMappings(userId) {
        const user = readUser(userId);
        return Object.fromEntries(
            Object.entries(envState(user, plaidEnv).mappings).map(([actualId, m]) => [actualId, { plaidAccountId: m.plaidAccountId, startDate: m.startDate ?? null }])
        );
    }

    /**
     * Replace all mappings: `{ [actualAccountId]: { plaidAccountId, startDate } | plaidAccountId | null }`.
     * Each Plaid account maps to one Actual account at most. startDate is optional: transactions dated before it
     * are skipped on that account's first import (later imports aren't limited).
     * `budgetId` is the budget whose accounts the caller listed: if another one is chosen by now, nothing is saved.
     */
    async function setMappings(userId, mappings = {}, { budgetId } = {}) {
        if (typeof mappings !== "object" || Array.isArray(mappings) || mappings === null) {
            throw new UserError("Mappings must be an object of Actual account id → bank account.");
        }
        await updateUser(userId, (user) => {
            if (budgetId !== undefined && budgetId !== user.actual.budgetId) {
                throw new UserError("The Actual budget changed while this page was open. Reload it and choose the accounts again.", 409);
            }
            const state = envState(user, plaidEnv);
            const next = {};
            const used = new Set();
            for (const [actualId, value] of Object.entries(mappings)) {
                if (!value) continue;
                if (!/^[\w-]{1,100}$/.test(actualId) || actualId === "__proto__") throw new UserError("Unknown Actual account in mappings.");
                const { plaidAccountId, startDate = null } = typeof value === "string" ? { plaidAccountId: value } : value;
                if (!plaidAccountId) continue;
                if (!own(state.accounts, plaidAccountId)) throw new UserError("Unknown Plaid account in mappings.");
                if (used.has(plaidAccountId)) throw new UserError("Each bank account can only be mapped to one Actual account.");
                if (startDate !== null && startDate !== "" && !isDate(startDate)) throw new UserError("Start dates must be real dates (yyyy-MM-dd).");
                used.add(plaidAccountId);
                next[actualId] = { plaidAccountId, startDate: startDate || null };
            }
            state.mappings = next;
        });
        return getMappings(userId);
    }

    return {
        listActualAccounts,
        getMappings,
        setMappings,
    };
}
