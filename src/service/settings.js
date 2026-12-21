import { UserError, MIN_SYNC_INTERVAL, readable, resetForNewBudget, isHttpUrl } from "./shared.js";

/** Plaid, Actual and sync settings, and choosing the Actual budget. */
export function createSettings(ctx) {
    const { actual, running, readUser, updateUser, keyFor, actualCreds, external } = ctx;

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

    return {
        getPlaidSettings,
        updatePlaidSettings,
        getActualSettings,
        updateActualSettings,
        listBudgets,
        selectBudget,
        getSyncSettings,
        updateSyncSettings,
    };
}
