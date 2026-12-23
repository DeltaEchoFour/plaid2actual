import { PlaidClient, PlaidEnvironment, PlaidError } from "plaid";
import { PlaidEnv, PLAID_ENVS } from "./plaid-env.js";

/**
 * A Plaid client for one user's Plaid keys.
 * @param {{env: "sandbox" | "production", clientId: string, secret: string}} settings
 */
export function createPlaidClient({ env, clientId, secret }) {
    // A typo must never quietly select the Sandbox.
    if (!PLAID_ENVS.includes(env)) throw new Error(`Unknown Plaid environment: ${env}`);
    return new PlaidClient({
        environment: env === PlaidEnv.PRODUCTION ? PlaidEnvironment.Production : PlaidEnvironment.Sandbox,
        clientId,
        secret,
        maxRetries: 2,
        // Without a timeout a stalled request would never settle, and bank links (which run one at a time) would
        // wait behind it until a restart.
        timeoutInSeconds: 60,
    });
}

/** Plaid error code (e.g. ITEM_LOGIN_REQUIRED) if `e` is a Plaid API error. */
export function plaidErrorCode(e) {
    return e instanceof PlaidError ? e.body?.error_code : undefined;
}

/**
 * Human-readable description of an error, without leaking request headers/secrets.
 * @param {unknown} e
 * @param {string} [env] the Plaid environment in use, for a hint when the secret doesn't match it
 */
export function describeError(e, env) {
    if (e instanceof PlaidError && e.body) {
        const { error_code, error_message, request_id } = e.body;
        // Most often a Sandbox secret used with the Production environment, or the other way around.
        const hint = error_code === "INVALID_API_KEYS" && env
            ? ` Check that the Plaid secret is your ${env === PlaidEnv.PRODUCTION ? "Production" : "Sandbox"} secret, matching the selected environment.`
            : "";
        return `${error_code || "PLAID_ERROR"}: ${error_message || e.message}${request_id ? ` (request_id ${request_id})` : ""}${hint}`;
    }
    return e?.message || String(e);
}

/**
 * Pull every update for an Item since `cursor` via /transactions/sync.
 * Per Plaid's guidance, if the data changes mid-pagination the whole loop restarts from the original cursor.
 *
 * @param {string} accessToken
 * @param {string | undefined} cursor saved `next_cursor` from the previous run; empty for the first sync
 * @param {import("plaid").PlaidClient} plaid the user's Plaid client
 * @returns {Promise<{added: any[], modified: any[], removed: any[], nextCursor: string, accounts: any[], status?: string}>}
 */
export async function syncItemTransactions(accessToken, cursor, plaid) {
    const MAX_ATTEMPTS = 3;

    for (let attempt = 1; ; attempt++) {
        const added = [];
        const modified = [];
        const removed = [];
        let accounts = [];
        let status;
        let next = cursor || undefined;

        try {
            let hasMore = true;
            while (hasMore) {
                const page = await plaid.transactions.sync({
                    access_token: accessToken,
                    cursor: next,
                    count: 500,
                    // The bank's own description (e.g. a Zelle memo or a check number), imported as the notes.
                    options: { include_original_description: true },
                });
                added.push(...page.added);
                modified.push(...page.modified);
                removed.push(...page.removed);
                accounts = page.accounts || accounts;
                status = page.transactions_update_status;
                hasMore = page.has_more;
                next = page.next_cursor;
            }
            return { added, modified, removed, nextCursor: next, accounts, status };
        } catch (e) {
            if (plaidErrorCode(e) === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && attempt < MAX_ATTEMPTS) {
                continue;
            }
            throw e;
        }
    }
}
