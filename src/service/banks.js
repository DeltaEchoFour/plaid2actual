import { PlaidTimeoutError } from "plaid";
import { describeError, plaidErrorCode } from "../plaid.js";
import { linkLanguage, findDuplicateItem, RELINK_ERROR_CODES } from "../helpers.js";
import { UserError, LinkMode, DAYS_REQUESTED, EXCHANGE_TIMEOUT_SECONDS, own, envState, resetItem, duplicateMessage } from "./shared.js";

/** Linking, relinking, refreshing and unlinking banks. */
export function createBanks(ctx) {
    const { clock, plaidEnv, running, exchanges, readUser, updateUser, keyFor, plaidFor, external, usageFor } = ctx;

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

    return {
        listBanks,
        linkToken,
        refreshItemAccounts,
        exchangePublicToken,
        resetItemSync,
        markRelinked,
        unlinkItem,
    };
}
