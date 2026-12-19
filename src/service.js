import crypto from "node:crypto";
import { PlaidTimeoutError } from "plaid";
import { createPlaidClient, syncItemTransactions, describeError, plaidErrorCode } from "./plaid.js";
import { PlaidEnv, PLAID_ENVS } from "./plaid-env.js";
import { unlockUserKeys, wrapForAutoUnlock, unwrapAutoUnlock, MIN_UNLOCK_SECRET } from "./secrets.js";
import { applyPlaidChanges, getBalance, ActualError } from "./actual.js";
import { linkLanguage, mappingsByItem, changesForAccount, plaidBalanceForActual, itemUsage, findDuplicateItem, DuplicateReason, RELINK_ERROR_CODES } from "./helpers.js";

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
const DAYS_REQUESTED = 730;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (s) => typeof s === "string" && DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);
const dayAfter = (s) => new Date(Date.parse(`${s}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const MAX_RUNS = 20;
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
function readable(cipher, blob) {
    try {
        return cipher.decrypt(blob);
    } catch {
        return null;
    }
}

/** `obj[key]` only if it's the object's own entry, so ids like "__proto__" can't reach Object.prototype. */
const own = (obj, key) => (typeof key === "string" && Object.hasOwn(obj, key) ? obj[key] : undefined);

/** A user's linked banks, accounts and mappings for one Plaid environment (mutates and returns it). */
function envState(user, env) {
    user.envs[env] = { items: {}, accounts: {}, mappings: {}, itemsCreated: [], ...user.envs[env] };
    return user.envs[env];
}

/**
 * A different Actual budget has different account ids, and none of the history imported so far.
 * Clear the mappings and restart every bank's sync from the beginning (mutates `user`).
 */
function resetForNewBudget(user) {
    for (const state of Object.values(user.envs)) {
        state.mappings = {};
        for (const item of Object.values(state.items ?? {})) resetItem(item);
    }
}

/**
 * Restart a bank's sync from the beginning. The reset counter lets an import that was already running notice the
 * reset and not save its (now stale) position over it, even when the position was empty before too.
 */
function resetItem(item) {
    item.cursor = null;
    item.resets = (item.resets ?? 0) + 1;
}

export const isPlaidConfigured = (user) => Boolean(user.plaid.clientId && user.plaid.secret);
export const isActualConfigured = (user) => Boolean(user.actual.serverUrl && user.actual.apiKey && user.actual.budgetId);

/** Ready for scheduled imports: both services configured and at least one account mapped. */
export function isReadyToSync(user, plaidEnv = PlaidEnv.PRODUCTION) {
    return isPlaidConfigured(user) && isActualConfigured(user) && Object.keys(envState(user, plaidEnv).mappings).length > 0;
}

const isHttpUrl = (s) => {
    try {
        return ["http:", "https:"].includes(new URL(s).protocol);
    } catch {
        return false;
    }
};

/**
 * Everything a signed-in user can do. Each method takes the user's id first.
 *
 * @param {{
 *   db: Awaited<ReturnType<typeof import("./db.js").openDb>>,
 *   keys: ReturnType<typeof import("./secrets.js").createKeyring>,
 *   actual: ReturnType<typeof import("./actual.js").createActualRunner>,
 *   plaidFactory?: typeof createPlaidClient,
 *   clock?: () => Date,
 *   plaidEnv?: "production" | "sandbox",
 * }} deps
 */
/** How long to wait for Plaid to exchange a public token (see exchangePublicToken). */
const EXCHANGE_TIMEOUT_SECONDS = 300;

/**
 * Why a new bank login was refused as a possible duplicate, and what to do. Always says no connection was used, and
 * where unlinking is a way out, that it costs a connection: it doesn't free one, and linking the other login
 * afterwards uses one more of the plan's connections.
 */
function duplicateMessage({ reason, account, previously, alsoUnloaded }, bank) {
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

export function createService({ db, keys, actual, plaidFactory = createPlaidClient, clock = () => new Date(), plaidEnv = PlaidEnv.PRODUCTION, unlockKeyFile = () => ({ status: "missing" }) }) {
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

    // --- Settings -------------------------------------------------------------------------------

    function getPlaidSettings(userId) {
        const { plaid } = readUser(userId);
        return {
            clientId: plaid.clientId,
            hasSecret: Boolean(plaid.secret),
            countryCodes: plaid.countryCodes,
            itemLimit: plaid.itemLimit,
            redirectUri: plaid.redirectUri,
        };
    }

    async function updatePlaidSettings(userId, input = {}) {
        const cipher = keyFor(userId);
        const clientId = String(input.clientId ?? "").trim();
        if (!clientId) throw new UserError("Client ID is required.");
        const countryCodes = (Array.isArray(input.countryCodes) ? input.countryCodes : String(input.countryCodes ?? "US").split(","))
            .map((c) => String(c).trim().toUpperCase())
            .filter(Boolean);
        if (!countryCodes.length || countryCodes.some((c) => !/^[A-Z]{2}$/.test(c))) {
            throw new UserError("Country codes must be two-letter codes, e.g. US, CA.");
        }
        const itemLimit = Number(input.itemLimit ?? 10);
        if (!Number.isInteger(itemLimit) || (itemLimit < 1 && itemLimit !== -1)) {
            throw new UserError("Connection limit must be a positive whole number, or -1 for unlimited.");
        }
        const redirectUri = String(input.redirectUri ?? "").trim();
        if (redirectUri && !redirectUri.startsWith("https://")) throw new UserError("Redirect URI must start with https://.");

        await updateUser(userId, (user) => {
            const secret = String(input.secret ?? "");
            if (!secret && !user.plaid.secret) throw new UserError("Secret is required.");
            user.plaid = {
                clientId,
                // Write-only: an empty field keeps the stored secret.
                secret: secret ? cipher.encrypt(secret) : user.plaid.secret,
                countryCodes,
                itemLimit,
                redirectUri,
            };
        });
        return getPlaidSettings(userId);
    }

    function getActualSettings(userId) {
        const { actual: a } = readUser(userId);
        return {
            serverUrl: a.serverUrl,
            hasApiKey: Boolean(a.apiKey),
            hasEncryptionPassword: Boolean(a.encryptionPassword),
            budgetId: a.budgetId,
            budgetName: a.budgetName,
            previousBudgetId: a.previousBudgetId,
            previousBudgetName: a.previousBudgetName,
        };
    }

    /**
     * Save the server connection. A new address or API key clears the chosen budget, so it has to be picked again.
     * Mappings and sync progress are kept until a *different* budget is picked (see selectBudget): a new address may
     * well be the same server, and the same budget must not be imported from scratch.
     */
    async function updateActualSettings(userId, input = {}) {
        const cipher = keyFor(userId);
        const serverUrl = String(input.serverUrl ?? "").trim().replace(/\/+$/, "");
        if (!isHttpUrl(serverUrl)) throw new UserError("Server URL must be an http:// or https:// address.");

        await updateUser(userId, (user) => {
            const old = user.actual;
            const apiKey = String(input.apiKey ?? "").trim();
            const encryptionPassword = String(input.encryptionPassword ?? "");
            const serverChanged = serverUrl !== old.serverUrl;
            const keyChanged = Boolean(apiKey) && apiKey !== readable(cipher, old.apiKey);
            const connectionChanged = serverChanged || keyChanged;
            if (connectionChanged && running.has(userId)) throw new UserError("An import is running. Change the server when it's finished.", 409);
            // Saved secrets are never sent to an address they weren't entered for.
            if (!apiKey && (serverChanged || !old.apiKey)) {
                throw new UserError(old.apiKey ? "Enter an API key for the new server address." : "An Actual API key is required.");
            }
            // Nor is the encryption password, and it mustn't silently disappear: an encrypted budget would stop opening.
            if (serverChanged && old.encryptionPassword && !encryptionPassword && !input.clearEncryptionPassword) {
                throw new UserError("Enter the encryption password again for the new server address, or tick Remove if the budget isn't encrypted.");
            }
            user.actual = {
                serverUrl,
                // Write-only: an empty field keeps the stored value (for the same address).
                apiKey: keyChanged ? cipher.encrypt(apiKey) : old.apiKey,
                // A password typed now wins over "Remove", which is about the saved one.
                encryptionPassword: encryptionPassword
                    ? cipher.encrypt(encryptionPassword)
                    : input.clearEncryptionPassword ? "" : old.encryptionPassword,
                budgetId: connectionChanged ? "" : old.budgetId,
                budgetName: connectionChanged ? "" : old.budgetName,
                // The budget imported into before, to tell "the same one again" from a different one.
                previousBudgetId: connectionChanged ? old.budgetId || old.previousBudgetId : old.previousBudgetId,
                previousBudgetName: connectionChanged ? old.budgetName || old.previousBudgetName : old.previousBudgetName,
            };
        });
        return getActualSettings(userId);
    }

    async function listBudgets(userId) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        try {
            return await actual.listBudgets(userId, actualCreds(user, cipher, { needBudget: false }));
        } catch (e) {
            throw external(e);
        }
    }

    async function selectBudget(userId, budgetId) {
        if (running.has(userId)) throw new UserError("An import is running. Change the budget when it's finished.", 409);
        const connection = () => {
            const { actual: a } = readUser(userId);
            return `${a.serverUrl}\n${a.apiKey}`;
        };
        const listedFor = connection();
        const budgets = await listBudgets(userId);
        const budget = budgets.find((b) => b.value === budgetId);
        if (!budget) throw new UserError("That budget isn't on your Actual server.");
        await updateUser(userId, (user) => {
            // Checked again here: an import may have started while the budgets were being listed.
            if (running.has(userId)) throw new UserError("An import is running. Change the budget when it's finished.", 409);
            // The budgets listed must still be the ones on the saved server (another tab may have changed it).
            if (`${user.actual.serverUrl}\n${user.actual.apiKey}` !== listedFor) {
                // 412, not 409: the page reloads its list for this one, and must not for "an import is running".
                throw new UserError("The server settings changed while choosing the budget. Choose it again.", 412);
            }
            const before = user.actual.budgetId || user.actual.previousBudgetId;
            if (before && before !== budget.value) resetForNewBudget(user);
            user.actual.budgetId = budget.value;
            user.actual.budgetName = budget.name;
            user.actual.previousBudgetId = "";
            user.actual.previousBudgetName = "";
        });
        return getActualSettings(userId);
    }

    function getSyncSettings(userId) {
        return { intervalMinutes: readUser(userId).sync.intervalMinutes };
    }

    async function updateSyncSettings(userId, input = {}) {
        const intervalMinutes = Number(input.intervalMinutes);
        if (!Number.isInteger(intervalMinutes) || intervalMinutes < MIN_SYNC_INTERVAL) {
            throw new UserError(`Sync interval must be a whole number of minutes, at least ${MIN_SYNC_INTERVAL}.`);
        }
        await updateUser(userId, (user) => {
            user.sync.intervalMinutes = intervalMinutes;
        });
        return getSyncSettings(userId);
    }

    // --- Keep importing after a restart (opt-in) --------------------------------------------------

    /** Whether it's on, whether the unlock key file is there, and whether the two still match. */
    function getAutoUnlock(userId) {
        const user = readUser(userId);
        const file = unlockKeyFile();
        const enabled = Boolean(user.autoUnlock);
        const working = enabled && file.status === "ok" && unwrapAutoUnlock(file.secret, user.autoUnlock) !== null;
        return { enabled, keyFile: file.status, working };
    }

    /**
     * Turn it on (needs the password and the unlock key file) or off. Turning it on stores the user's data key
     * wrapped with the unlock key file, so a restart can unlock without a login. Turning it off deletes that.
     */
    async function setAutoUnlock(userId, body) {
        const { enabled, password } = body ?? {};
        if (typeof enabled !== "boolean") throw new UserError("Say whether to turn it on or off.");
        if (!enabled) {
            await updateUser(userId, (user) => {
                delete user.autoUnlock;
            });
            return getAutoUnlock(userId);
        }
        const file = unlockKeyFile();
        if (file.status === "missing") throw new UserError("The unlock key file isn't mounted in the container. See the README, then restart plaid2actual.", 409);
        if (file.status === "unreadable") throw new UserError("The unlock key file is there but plaid2actual can't read it. Check its permissions on the host.", 409);
        if (file.status === "weak") throw new UserError("The unlock key file isn't random enough: replace it with the output of openssl rand -hex 32.", 409);
        const cipher = await unlockUserKeys(String(password ?? ""), db.read().users.find((u) => u.id === userId).keys);
        if (!cipher) throw new UserError("That password isn't right.", 403);
        const wrapped = wrapForAutoUnlock(cipher, file.secret);
        await updateUser(userId, (user) => {
            user.autoUnlock = wrapped;
        });
        return getAutoUnlock(userId);
    }

    /**
     * At startup: unlock the users who turned this on, so their imports resume without a login.
     * @returns {Array<{userId: string, unlocked: boolean, reason?: string}>}
     */
    function unlockAtStartup() {
        const results = [];
        for (const { id } of db.read().users) {
            const wrapped = db.read().data[id]?.autoUnlock;
            if (!wrapped) continue;
            const file = unlockKeyFile();
            const cipher = file.status === "ok" ? unwrapAutoUnlock(file.secret, wrapped) : null;
            if (cipher) keys.set(id, cipher);
            results.push({ userId: id, unlocked: Boolean(cipher), ...(cipher ? {} : { reason: file.status === "ok" ? "the unlock key file doesn't match" : `the unlock key file is ${file.status}` }) });
        }
        return results;
    }

    // --- Banks ----------------------------------------------------------------------------------

    function usageFor(user, state) {
        return plaidEnv === PlaidEnv.PRODUCTION ? itemUsage(state.itemsCreated.length, user.plaid.itemLimit) : null;
    }

    function listBanks(userId) {
        const user = readUser(userId);
        const state = envState(user, plaidEnv);
        const mappedTo = Object.fromEntries(Object.entries(state.mappings).map(([actualId, m]) => [m.plaidAccountId, actualId]));
        return {
            usage: usageFor(user, state),
            banks: Object.entries(state.items).map(([itemId, item]) => ({
                itemId,
                bank: item.bank,
                linkedAt: item.linkedAt,
                lastError: item.lastError,
                needsRelink: RELINK_ERROR_CODES.has(item.lastError?.code),
                accountsFetched: item.accountsFetched !== false,
                // Has this bank imported yet? A bank account mapped after that only gets new transactions, unless
                // the bank's history is imported again.
                imported: Boolean(item.cursor),
                accounts: Object.entries(state.accounts)
                    .filter(([, a]) => a.itemId === itemId)
                    .map(([id, a]) => ({ id, name: a.name, mask: a.mask, type: a.type, subtype: a.subtype, mappedTo: mappedTo[id] ?? null })),
            })),
        };
    }

    /**
     * A Plaid Link token. "new" links another bank (a new Item); "update" re-authenticates an existing one
     * without using another connection.
     */
    async function linkToken(userId, { mode = LinkMode.NEW, itemId, languages } = {}) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        const plaid = plaidFor(user, cipher);
        const state = envState(user, plaidEnv);
        const request = {
            user: { client_user_id: userId },
            client_name: "plaid2actual",
            country_codes: user.plaid.countryCodes,
            language: linkLanguage(languages),
            ...(user.plaid.redirectUri ? { redirect_uri: user.plaid.redirectUri } : {}),
        };
        if (mode === LinkMode.UPDATE) {
            const item = own(state.items, itemId);
            if (!item) throw new UserError("That bank isn't linked.", 404);
            request.access_token = cipher.decrypt(item.token);
            // Let the user change which accounts the bank shares (it still never creates a new connection).
            request.update = { account_selection_enabled: true };
        } else if (mode === LinkMode.NEW) {
            request.products = ["transactions"];
            request.transactions = { days_requested: DAYS_REQUESTED };
        } else {
            throw new UserError('Mode must be "new" or "update".');
        }
        try {
            const { link_token } = await plaid.link.createToken(request);
            return { linkToken: link_token };
        } catch (e) {
            throw external(e, plaidEnv);
        }
    }

    /**
     * Fetch a linked bank's accounts (and its name) from Plaid and store them. Accounts that disappeared are
     * removed along with their mappings.
     */
    async function refreshItemAccounts(userId, itemId, { clearError = false } = {}) {
        const cipher = keyFor(userId);
        const user = readUser(userId);
        const plaid = plaidFor(user, cipher);
        const env = plaidEnv;
        const stored = own(envState(user, env).items, itemId);
        if (!stored) throw new UserError("That bank isn't linked.", 404);

        let accounts;
        let item;
        try {
            ({ accounts, item } = await plaid.accounts.get({ access_token: cipher.decrypt(stored.token) }));
        } catch (e) {
            throw external(e, env);
        }
        let bank = item.institution_name || stored.bank;
        if (!item.institution_name && item.institution_id) {
            try {
                const { institution } = await plaid.institutions.getById({ institution_id: item.institution_id, country_codes: user.plaid.countryCodes });
                bank = institution.name;
            } catch {
                // The name is cosmetic; keep what we have.
            }
        }

        await updateUser(userId, (u) => {
            const s = envState(u, env);
            const it = own(s.items, itemId);
            if (!it) return;
            it.bank = bank;
            it.institutionId = item.institution_id ?? it.institutionId;
            it.accountsFetched = true;
            if (clearError) it.lastError = null;
            const current = new Set(accounts.map((a) => a.account_id));
            for (const [accountId, a] of Object.entries(s.accounts)) {
                if (a.itemId !== itemId || current.has(accountId)) continue;
                delete s.accounts[accountId];
                for (const [actualId, m] of Object.entries(s.mappings)) if (m.plaidAccountId === accountId) delete s.mappings[actualId];
            }
            // Every account this login has ever shared, so it's still recognized after Relink stops sharing one
            // (linking that account again as a new bank would use another connection).
            const known = new Map((it.knownAccounts ?? []).map((k) => [`${k.mask}|${k.name}`, k]));
            for (const a of accounts) known.set(`${a.mask ?? null}|${a.name ?? null}`, { name: a.name ?? null, mask: a.mask ?? null });
            it.knownAccounts = [...known.values()];
            for (const a of accounts) {
                s.accounts[a.account_id] = { itemId, name: a.name, mask: a.mask ?? null, type: a.type, subtype: a.subtype ?? null };
            }
        });
        return { bank, accounts: accounts.length };
    }

    /** Finish linking a new bank. Refuses accounts that are already linked, so a duplicate doesn't use a connection. */
    /**
     * Link a new bank: exchange Link's public token for an access token. That exchange is what permanently uses a
     * connection, so a bank login that is (or may be) already linked is refused before it. The check and the
     * exchange run one at a time per user, so two at once (a double click, two tabs) can't both pass the check.
     * Loading the new bank's accounts happens after, outside that queue: until it's done, the bank's accounts are
     * unknown, so another login at the same bank is refused meanwhile.
     */
    async function exchangePublicToken(userId, input) {
        const previous = exchanges.get(userId) ?? Promise.resolve();
        const queued = previous.then(() => checkAndExchange(userId, input));
        exchanges.set(userId, queued.catch(() => {}));
        const result = await queued;
        if (!result.itemId) return result; // refused as a duplicate

        const itemId = result.itemId;
        try {
            const { bank, accounts } = await refreshItemAccounts(userId, itemId);
            return { linked: true, itemId, bank, accounts };
        } catch (e) {
            const message = e instanceof UserError ? e.message : describeError(e, plaidEnv);
            await updateUser(userId, (u) => {
                const it = envState(u, plaidEnv).items[itemId];
                if (it) it.lastError = { code: plaidErrorCode(e) ?? null, message, at: clock().toISOString() };
            });
            return { linked: true, itemId, bank: null, accounts: 0, warning: `The bank was linked, but its accounts couldn't be loaded yet (${message}). Try "Refresh accounts".` };
        }
    }

    /** The queued part of linking: the duplicate check, then the exchange and saving the new bank. */
    async function checkAndExchange(userId, { publicToken, institutionId, institutionName, accounts: linkAccounts } = {}) {
        const cipher = keyFor(userId);
        if (!publicToken || typeof publicToken !== "string") throw new UserError("publicToken is required.");
        const isText = (v) => v == null || typeof v === "string";
        if (!Array.isArray(linkAccounts) || linkAccounts.length > 100
            || linkAccounts.some((a) => !a || typeof a !== "object" || !isText(a.name) || !isText(a.mask))) {
            throw new UserError("accounts must be a list of {name, mask}.");
        }
        // Without the institution, nothing can be compared: refuse rather than risk using a connection twice.
        if (!institutionId || typeof institutionId !== "string") {
            throw new UserError("Plaid didn't say which bank this is, so it wasn't linked and no connection was used. Try again.");
        }
        const user = readUser(userId);
        const plaid = plaidFor(user, cipher);
        const env = plaidEnv;
        const state = envState(user, env);

        const duplicate = findDuplicateItem(state, institutionId, linkAccounts);
        if (duplicate) {
            const bank = state.items[duplicate.itemId].bank;
            return { linked: false, duplicate: true, reason: duplicate.reason, bank, message: duplicateMessage(duplicate, bank) };
        }

        let exchanged;
        try {
            // A long timeout here, unlike other requests: if Plaid completes the exchange after we stop waiting, the
            // connection is used but its access token is lost.
            exchanged = await plaid.item.exchangePublicToken({ public_token: publicToken }, { timeoutInSeconds: EXCHANGE_TIMEOUT_SECONDS });
        } catch (e) {
            if (e instanceof PlaidTimeoutError) {
                throw new UserError("Plaid didn't confirm the link in time. It may have been linked on Plaid's side anyway, using a connection plaid2actual couldn't save. Before linking this bank again, wait a few minutes and check the Items in your Plaid dashboard.", 502);
            }
            throw external(e, env);
        }
        const { access_token, item_id } = exchanged;
        // Save the Item and count it in one write, right away: it uses a connection from this moment on, and
        // keeping its access token means it can still be fixed or removed if anything below fails.
        await updateUser(userId, (u) => {
            const s = envState(u, env);
            if (!s.itemsCreated.includes(item_id)) s.itemsCreated.push(item_id);
            s.items[item_id] = {
                token: cipher.encrypt(access_token),
                bank: (typeof institutionName === "string" && institutionName.trim()) || "Bank",
                institutionId: typeof institutionId === "string" ? institutionId : null,
                cursor: null,
                lastError: null,
                accountsFetched: false,
                linkedAt: clock().toISOString(),
            };
        });
        return { itemId: item_id };
    }

    /**
     * Called after Link update mode succeeds: the bank may now share different accounts. The bank's error is
     * cleared only once Plaid confirms it works by returning its accounts.
     */
    /**
     * Start a bank's sync over: the next import fetches its history again, from each mapped account's start date.
     * Keeps the bank, its accounts and mappings, and uses no Plaid connection. Transactions still in Actual are
     * matched by their Plaid id, so only missing ones (e.g. deleted in Actual) come back.
     */
    async function resetItemSync(userId, itemId) {
        if (running.has(userId)) throw new UserError("An import is running. Try again when it's finished.", 409);
        await updateUser(userId, (user) => {
            if (running.has(userId)) throw new UserError("An import is running. Try again when it's finished.", 409);
            const item = own(envState(user, plaidEnv).items, itemId);
            if (!item) throw new UserError("That bank isn't linked.", 404);
            resetItem(item);
        });
        return { reset: true };
    }

    function markRelinked(userId, itemId) {
        return refreshItemAccounts(userId, itemId, { clearError: true });
    }

    /**
     * Remove a bank from Plaid and stop syncing it. This does NOT free up a connection on the plan, so the
     * caller must confirm that explicitly.
     */
    async function unlinkItem(userId, itemId, { confirmNoRefund } = {}) {
        const cipher = keyFor(userId);
        if (confirmNoRefund !== true) {
            throw new UserError("Unlinking doesn't free up a connection. Confirm with confirmNoRefund: true to unlink anyway.");
        }
        const user = readUser(userId);
        const env = plaidEnv;
        const item = own(envState(user, env).items, itemId);
        if (!item) throw new UserError("That bank isn't linked.", 404);

        let warning = null;
        try {
            await plaidFor(user, cipher).item.remove({ access_token: cipher.decrypt(item.token) });
        } catch (e) {
            // Already removed or invalid on Plaid's side: still clean up here.
            warning = `Plaid could not remove it (${describeError(e, env)}); it was removed here anyway.`;
        }

        await updateUser(userId, (u) => {
            const s = envState(u, env);
            for (const [accountId, a] of Object.entries(s.accounts)) {
                if (a.itemId !== itemId) continue;
                delete s.accounts[accountId];
                for (const [actualId, m] of Object.entries(s.mappings)) {
                    if (m.plaidAccountId === accountId) delete s.mappings[actualId];
                }
            }
            delete s.items[itemId];
            // itemsCreated is deliberately kept: the Item still counts against the plan's limit.
        });
        return { unlinked: true, warning };
    }

    // --- Accounts & mappings ----------------------------------------------------------------------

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

    // --- Import & balances ------------------------------------------------------------------------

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
            usage: usageFor(user, state),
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
        getPlaidSettings,
        updatePlaidSettings,
        getActualSettings,
        updateActualSettings,
        listBudgets,
        selectBudget,
        getSyncSettings,
        getAutoUnlock,
        setAutoUnlock,
        unlockAtStartup,
        updateSyncSettings,
        listBanks,
        linkToken,
        exchangePublicToken,
        markRelinked,
        refreshItemAccounts,
        resetItemSync,
        unlinkItem,
        listActualAccounts,
        getMappings,
        setMappings,
        importNow,
        checkBalances,
        listRuns,
        status,
        isRunning: (userId) => running.has(userId),
        isUnlocked: (userId) => keys.has(userId),
        isReadyToSync: (userId) => isReadyToSync(readUser(userId), plaidEnv),
    };
}
