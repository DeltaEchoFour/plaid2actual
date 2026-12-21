import { PlaidEnv } from "../plaid-env.js";
import { itemUsage, DuplicateReason } from "../helpers.js";

/** Pure helpers and constants shared by the service modules in this folder. */

/** A problem with the request or the user's setup, shown to the user as-is. */
export class UserError extends Error {
    name = "UserError";
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

/** How a Plaid Link token is used: link another bank, or log in to an existing one again. The browser sends these. */
export const LinkMode = Object.freeze({ NEW: "new", UPDATE: "update" });

/** Days of history to request when a bank is linked: Plaid's maximum. Each account's start date trims it. */
export const DAYS_REQUESTED = 730;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const isDate = (s) => typeof s === "string" && DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);
export const dayAfter = (s) => new Date(Date.parse(`${s}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
export const MAX_RUNS = 20;
export const MIN_SYNC_INTERVAL = 15;
export const DEFAULT_SYNC_INTERVAL = 360;

/** Fill in defaults for a user's record in the database (mutates and returns it). */
export function withDefaults(user = {}) {
    user.plaid = { clientId: "", secret: "", countryCodes: ["US"], itemLimit: 10, redirectUri: "", ...user.plaid };
    user.actual = { serverUrl: "", apiKey: "", encryptionPassword: "", budgetId: "", budgetName: "", previousBudgetId: "", previousBudgetName: "", ...user.actual };
    user.sync = { intervalMinutes: DEFAULT_SYNC_INTERVAL, lastRunAt: null, ...user.sync };
    user.envs ??= {};
    user.runs ??= [];
    return user;
}

/** A stored secret, or null if it can't be decrypted (so entering it again replaces it). */
export function readable(cipher, blob) {
    try {
        return cipher.decrypt(blob);
    } catch {
        return null;
    }
}

/** `obj[key]` only if it's the object's own entry, so ids like "__proto__" can't reach Object.prototype. */
export const own = (obj, key) => (typeof key === "string" && Object.hasOwn(obj, key) ? obj[key] : undefined);

/** A user's linked banks, accounts and mappings for one Plaid environment (mutates and returns it). */
export function envState(user, env) {
    user.envs[env] = { items: {}, accounts: {}, mappings: {}, itemsCreated: [], ...user.envs[env] };
    return user.envs[env];
}

/**
 * A different Actual budget has different account ids, and none of the history imported so far.
 * Clear the mappings and restart every bank's sync from the beginning (mutates `user`).
 */
export function resetForNewBudget(user) {
    for (const state of Object.values(user.envs)) {
        state.mappings = {};
        for (const item of Object.values(state.items ?? {})) resetItem(item);
    }
}

/**
 * Restart a bank's sync from the beginning. The reset counter lets an import that was already running notice the
 * reset and not save its (now stale) position over it, even when the position was empty before too.
 */
export function resetItem(item) {
    item.cursor = null;
    item.resets = (item.resets ?? 0) + 1;
}

export const isPlaidConfigured = (user) => Boolean(user.plaid.clientId && user.plaid.secret);
export const isActualConfigured = (user) => Boolean(user.actual.serverUrl && user.actual.apiKey && user.actual.budgetId);

/** Ready for scheduled imports: both services configured and at least one account mapped. */
export function isReadyToSync(user, plaidEnv = PlaidEnv.PRODUCTION) {
    return isPlaidConfigured(user) && isActualConfigured(user) && Object.keys(envState(user, plaidEnv).mappings).length > 0;
}

export const isHttpUrl = (s) => {
    try {
        return ["http:", "https:"].includes(new URL(s).protocol);
    } catch {
        return false;
    }
};

/** How long to wait for Plaid to exchange a public token (see exchangePublicToken). */
export const EXCHANGE_TIMEOUT_SECONDS = 300;

/**
 * Why a new bank login was refused as a possible duplicate, and what to do. Always says no connection was used, and
 * where unlinking is a way out, that it costs a connection: it doesn't free one, and linking the other login
 * afterwards uses one more of the plan's connections.
 */
export function duplicateMessage({ reason, account, previously, alsoUnloaded }, bank) {
    const unlink = `To link a different login instead (for example a joint account under another name), unlink ${bank} first. That doesn't give its connection back, so linking the other login afterwards uses one more of your plan's connections.`;
    // Which login is meant can't be told apart on the page (same bank name), so say to do it for each.
    const unloaded = alsoUnloaded ? ` This account may instead belong to another login at ${bank} whose accounts haven't loaded yet: use Refresh accounts on each ${bank} login on Banks, then try again.` : "";
    const refused = "Nothing was linked and no connection was used.";
    switch (reason) {
        case DuplicateReason.SAME_ACCOUNT:
            return previously
                ? `${bank} already shared ${account ? `"${account}"` : "an account like this one"} through an earlier link and then stopped sharing it, so this login was refused and no connection was used. To import it, use Relink on ${bank} and share it again. ${unlink}${unloaded}`
                : `${bank} is already linked${account ? ` (it shares "${account}")` : ""}, so it wasn't linked again and no connection was used. If it needs a new login, use Relink on it. ${unlink}`;
        case DuplicateReason.ACCOUNTS_UNKNOWN:
            return `${bank} is already linked, but its accounts haven't loaded, so this login can't be checked against it. ${refused} Use Refresh accounts on each ${bank} login on Banks first (it's free), then link again. If it's the same login, use Relink instead. Don't unlink before refreshing. If it's still refused after that, there is one more option. ${unlink}`;
        case DuplicateReason.NO_ACCOUNTS:
            return `${bank} is already linked but shares no accounts, so this login can't be checked against it. ${refused} If it's the same login, use Relink on ${bank} to share its accounts. ${unlink}`;
        default: // DuplicateReason.UNVERIFIABLE
            return `This may be ${bank}, which is already linked: Plaid didn't share enough about the accounts to tell them apart. ${refused} To log in to ${bank} again, use Relink on it. ${unlink}`;
    }
}

/** How many of the plan's connections have been used, for Production only (null for the test Sandbox). */
export function usageFor(user, state, plaidEnv) {
    return plaidEnv === PlaidEnv.PRODUCTION ? itemUsage(state.itemsCreated.length, user.plaid.itemLimit) : null;
}
