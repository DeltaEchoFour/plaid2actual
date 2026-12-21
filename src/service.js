import { createContext } from "./service/context.js";
import { createSettings } from "./service/settings.js";
import { createAutoUnlock } from "./service/autounlock.js";
import { createBanks } from "./service/banks.js";
import { createMappings } from "./service/mappings.js";
import { createImporting } from "./service/importing.js";
import { isReadyToSync } from "./service/shared.js";

// What the rest of the app imports from here.
export { UserError, LinkMode, MIN_SYNC_INTERVAL, DEFAULT_SYNC_INTERVAL, withDefaults, isPlaidConfigured, isActualConfigured, isReadyToSync } from "./service/shared.js";

/**
 * Everything a signed-in user can do. Each method takes the user's id first. The work is split by topic into src/service/.
 *
 * @param {{
 *   db: Awaited<ReturnType<typeof import("./db.js").openDb>>,
 *   keys: ReturnType<typeof import("./secrets.js").createKeyring>,
 *   actual: ReturnType<typeof import("./actual.js").createActualRunner>,
 *   plaidFactory?: typeof import("./plaid.js").createPlaidClient,
 *   clock?: () => Date,
 *   plaidEnv?: "production" | "sandbox",
 *   unlockKeyFile?: () => {status: string},
 * }} deps
 */
export function createService(deps) {
    const ctx = createContext(deps);
    return {
        ...createSettings(ctx),
        ...createAutoUnlock(ctx),
        ...createBanks(ctx),
        ...createMappings(ctx),
        ...createImporting(ctx),
        isRunning: (userId) => ctx.running.has(userId),
        isUnlocked: (userId) => ctx.keys.has(userId),
        isReadyToSync: (userId) => isReadyToSync(ctx.readUser(userId), ctx.plaidEnv),
    };
}
