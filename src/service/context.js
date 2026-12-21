import { createPlaidClient, describeError, plaidErrorCode } from "../plaid.js";
import { PlaidEnv, PLAID_ENVS } from "../plaid-env.js";
import { ActualError } from "../actual.js";
import { UserError, withDefaults, isPlaidConfigured, usageFor } from "./shared.js";

/**
 * What every service module shares: the dependencies, the per-process state (imports and bank links in progress) and the
 * helpers that read and update a user's record, unlock their secrets and turn outside failures into readable errors.
 */
export function createContext({ db, keys, actual, plaidFactory = createPlaidClient, clock = () => new Date(), plaidEnv = PlaidEnv.PRODUCTION, unlockKeyFile = () => ({ status: "missing" }) }) {
    // Always Production for users. Only tests pass PlaidEnv.SANDBOX (there is deliberately no setting or env var for it).
    if (!PLAID_ENVS.includes(plaidEnv)) throw new Error(`Unknown Plaid environment: ${plaidEnv}`);
    const running = new Set();
    const exchanges = new Map(); // userId → the last bank link (public token exchange) in progress

    const readUser = (userId) => withDefaults(structuredClone(db.read().data[userId]));
    const updateUser = (userId, fn) =>
        db.update((draft) => {
            draft.data[userId] = withDefaults(draft.data[userId]);
            return fn(draft.data[userId]);
        });

    /** The user's unlocked cipher. Stored secrets can only be read after the user has logged in since the last restart. */
    function keyFor(userId) {
        const cipher = keys.get(userId);
        if (!cipher) throw new UserError("Log in to unlock your saved credentials.", 423);
        return cipher;
    }

    function plaidFor(user, cipher) {
        if (!isPlaidConfigured(user)) throw new UserError("Set up your Plaid settings first.");
        return plaidFactory({ env: plaidEnv, clientId: user.plaid.clientId, secret: cipher.decrypt(user.plaid.secret) });
    }

    function actualCreds(user, cipher, { needBudget = true } = {}) {
        if (!user.actual.serverUrl || !user.actual.apiKey) throw new UserError("Set up your Actual settings first.");
        if (needBudget && !user.actual.budgetId) throw new UserError("Choose an Actual budget first.");
        return {
            serverUrl: user.actual.serverUrl,
            apiKey: cipher.decrypt(user.actual.apiKey),
            encryptionPassword: cipher.decrypt(user.actual.encryptionPassword),
            budgetId: user.actual.budgetId,
        };
    }

    /** Turn Plaid/Actual failures into UserErrors with a readable message. */
    function external(e, env) {
        if (e instanceof UserError) return e;
        if (e instanceof ActualError) return new UserError(e.message, 502);
        if (plaidErrorCode(e)) return new UserError(describeError(e, env), 502);
        return e;
    }

    return {
        db, keys, actual, clock, plaidEnv, unlockKeyFile,
        running, exchanges,
        readUser, updateUser, keyFor, plaidFor, actualCreds, external,
        connectionUsage: (user, state) => usageFor(user, state, plaidEnv),
    };
}
