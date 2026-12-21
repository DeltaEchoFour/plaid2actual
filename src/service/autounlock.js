import { unlockUserKeys, wrapForAutoUnlock, unwrapAutoUnlock } from "../secrets.js";
import { UserError } from "./shared.js";

/** The opt-in "keep importing after a restart" (see README). */
export function createAutoUnlock(ctx) {
    const { db, keys, unlockKeyFile, readUser, updateUser } = ctx;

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

    return {
        getAutoUnlock,
        setAutoUnlock,
        unlockAtStartup,
    };
}
