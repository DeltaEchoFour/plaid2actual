import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import { createUserKeys, unlockUserKeys, needsRewrap, rewrapUserKeys, SecretError } from "./secrets.js";
import { createSessions, createThrottle } from "./auth.js";
import { UserError } from "./service.js";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const MIN_PASSWORD = 10;
const LOGIN_THROTTLE_KEY = "login";

/** Plaid Link runs in an iframe from cdn.plaid.com and talks to Plaid's API. */
const CSP = [
    "default-src 'self'",
    "script-src 'self' https://cdn.plaid.com",
    "frame-src https://cdn.plaid.com",
    "connect-src 'self' https://*.plaid.com",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
].join("; ");

/** An error as it is logged: name, message, stack and status only, along with its cause. Never the request or response it carries. */
function safeError(e, depth = 0) {
    if (!(e instanceof Error)) return e;
    const out = { type: e.name, message: e.message, stack: e.stack, code: e.code, statusCode: e.statusCode };
    if (e.cause !== undefined && depth < 3) out.cause = safeError(e.cause, depth + 1);
    return out;
}

/**
 * The web app: JSON API under /api plus the static UI.
 *
 * @param {{
 *   db: Awaited<ReturnType<typeof import("./db.js").openDb>>,
 *   keys: ReturnType<typeof import("./secrets.js").createKeyring>,
 *   sessionSecret?: string,
 *   service: ReturnType<typeof import("./service.js").createService>,
 *   clock?: () => Date,
 *   logLevel?: string,
 *   logStream?: {write: (line: string) => void},
 * }} deps
 */
export function buildApp({ db, keys, service, sessionSecret = crypto.randomBytes(32).toString("hex"), clock = () => new Date(), logLevel = "error", logStream }) {
    const app = Fastify({
        logger: {
            level: logLevel,
            stream: logStream,
            // Errors are logged by name, message and stack only. Library errors (Plaid's, for one) can carry the request or
            // response they came from, and those must never reach the logs.
            serializers: { err: safeError, error: safeError, cause: safeError },
        },
        trustProxy: true,
    });
    const sessions = createSessions({ clock });
    const throttle = createThrottle({ clock });

    // JSON only: together with SameSite=strict cookies this blocks cross-site form posts.
    app.removeContentTypeParser("text/plain");

    // Sessions are signed with a key that only lives in this process, so a restart logs everyone out. That's
    // deliberate: saved credentials are locked after a restart until the password unlocks them again.
    app.register(fastifyCookie, { secret: sessionSecret });
    app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: "/", index: "index.html" });

    app.addHook("onSend", async (request, reply, payload) => {
        reply.header("X-Content-Type-Options", "nosniff");
        reply.header("Referrer-Policy", "no-referrer");
        reply.header("Content-Security-Policy", CSP);
        if (request.url.startsWith("/api/")) reply.header("Cache-Control", "no-store");
        return payload;
    });

    app.setErrorHandler((error, request, reply) => {
        if (error instanceof UserError) return reply.code(error.status).send({ error: error.message });
        if (error instanceof SecretError) return reply.code(500).send({ error: error.message });
        if (error.statusCode && error.statusCode < 500) return reply.code(error.statusCode).send({ error: error.message });
        request.log.error(error);
        return reply.code(500).send({ error: "Something went wrong. Check the container logs." });
    });

    app.setNotFoundHandler((request, reply) => reply.code(404).send({ error: "Not found" }));

    // One account, with a password and no username. The users list leaves room for more later.
    const users = () => db.read().users;
    const publicUser = (u) => ({ id: u.id });

    /** preHandler: require a valid session for an existing user. */
    async function requireUser(request) {
        const userId = sessions.userId(request);
        const user = userId && users().find((u) => u.id === userId);
        if (!user) throw new UserError("Please log in.", 401);
        request.user = user;
    }

    // --- Session ------------------------------------------------------------------------------

    // Locked: saved credentials are still encrypted (after a restart) and imports wait for a login.
    const isLocked = () => {
        const owner = users()[0];
        return Boolean(owner) && !keys.has(owner.id) && service.isReadyToSync(owner.id);
    };

    app.get("/api/session", async (request) => {
        const all = users();
        const userId = sessions.userId(request);
        const user = all.find((u) => u.id === userId);
        const locked = isLocked();
        return { setupRequired: all.length === 0, locked, user: user ? publicUser(user) : null };
    });

    // For an uptime monitor (e.g. Uptime Kuma): 200 while imports can run, 503 while they're waiting for a login after
    // a restart. It says only that (the same as `locked` in /api/session), and the monitor sees "down" on its own when
    // the app is unreachable. Failing imports are not reported here.
    app.get("/api/health", async (request, reply) => {
        const locked = isLocked();
        return reply.code(locked ? 503 : 200).send({ status: locked ? "locked" : "ok" });
    });

    /** First visit: choose the password for the one and only account. There is no password reset. */
    app.post("/api/setup", async (request, reply) => {
        const password = String(request.body?.password ?? "");
        if (password.length < MIN_PASSWORD) throw new UserError(`Use a password of at least ${MIN_PASSWORD} characters.`);
        if (password.length > 1024) throw new UserError("That password is too long.");

        // Refuse before the (deliberately slow) key derivation, so this can't be used to load the server.
        if (users().length) throw new UserError("An account already exists. Log in instead.", 409);
        // The password is the only key to the saved credentials: no hash of it is stored, only the data key
        // wrapped with a key derived from it.
        const { record, cipher } = await createUserKeys(password);
        const user = await db.update((draft) => {
            if (draft.users.length) throw new UserError("An account already exists. Log in instead.", 409);
            const created = { id: crypto.randomUUID(), keys: record, createdAt: clock().toISOString() };
            draft.users.push(created);
            draft.data[created.id] = {};
            return created;
        });
        keys.set(user.id, cipher);
        sessions.issue(request, reply, user.id);
        return { user: publicUser(user) };
    });

    let rewrapFailed = false;
    app.post("/api/login", async (request, reply) => {
        // One account, so throttle all logins together. Keying on the client address could be dodged by
        // spoofing X-Forwarded-For, which trustProxy (needed for HTTPS detection behind a proxy) believes.
        const wait = throttle.retryAfter(LOGIN_THROTTLE_KEY);
        if (wait) {
            reply.header("Retry-After", String(wait));
            throw new UserError(`Too many failed attempts. Try again in ${wait} seconds.`, 429);
        }
        const user = users()[0];
        if (!user) throw new UserError("Create your password first.", 409);
        const password = String(request.body?.password ?? "");
        if (!user.keys) {
            throw new UserError("This account was created by an older version of plaid2actual. Delete /config/db.json and set it up again.", 409);
        }
        // Count the attempt before the slow check, so parallel guesses can't all slip past the limit.
        throttle.fail(LOGIN_THROTTLE_KEY);
        const cipher = await unlockUserKeys(password, user.keys);
        if (!cipher) throw new UserError("Wrong password.", 401);
        // Unlocked until the next restart, so scheduled imports keep running after logout.
        keys.set(user.id, cipher);
        throttle.succeed(LOGIN_THROTTLE_KEY);
        if (needsRewrap(user.keys) && !rewrapFailed) {
            // An account made with a weaker scrypt cost: upgrade it now that the password is known. The data key stays the same,
            // so everything stored (and the key file's wrapping, if used) keeps working. Failing here must not block the login.
            try {
                const upgraded = await rewrapUserKeys(password, cipher);
                await db.update((draft) => {
                    const u = draft.users.find((x) => x.id === user.id);
                    if (u) u.keys = upgraded;
                });
            } catch (e) {
                rewrapFailed = true; // don't repeat the slow derivation at every login
                request.log.warn({ err: e }, "Could not upgrade the password protection");
            }
        }
        sessions.issue(request, reply, user.id);
        return { user: publicUser(user) };
    });

    app.post("/api/logout", async (request, reply) => {
        sessions.clear(request, reply);
        return { ok: true };
    });

    // --- Everything below requires a session -----------------------------------------------------

    app.register(async (api) => {
        api.addHook("preHandler", requireUser);
        const id = (request) => request.user.id;

        api.get("/api/status", async (r) => service.status(id(r)));

        api.get("/api/settings/plaid", async (r) => service.getPlaidSettings(id(r)));
        api.put("/api/settings/plaid", async (r) => service.updatePlaidSettings(id(r), r.body));
        api.get("/api/settings/actual", async (r) => service.getActualSettings(id(r)));
        api.put("/api/settings/actual", async (r) => service.updateActualSettings(id(r), r.body));
        api.get("/api/actual/budgets", async (r) => service.listBudgets(id(r)));
        api.put("/api/settings/actual/budget", async (r) => service.selectBudget(id(r), r.body?.budgetId));
        api.get("/api/settings/auto-unlock", async (r) => service.getAutoUnlock(id(r)));
        api.put("/api/settings/auto-unlock", async (r, reply) => {
            // Turning it on checks the password, so those guesses share the login limit (the same slow check, and a
            // stolen session cookie mustn't be a way around it). Refusals that never reach the password don't count.
            if (r.body?.enabled !== true || service.getAutoUnlock(id(r)).keyFile !== "ok") return service.setAutoUnlock(id(r), r.body);
            const wait = throttle.retryAfter(LOGIN_THROTTLE_KEY);
            if (wait) {
                reply.header("Retry-After", String(wait));
                throw new UserError(`Too many failed attempts. Try again in ${wait} seconds.`, 429);
            }
            throttle.fail(LOGIN_THROTTLE_KEY); // counted first, so parallel guesses can't all slip past the limit
            try {
                const res = await service.setAutoUnlock(id(r), r.body);
                throttle.forgive(LOGIN_THROTTLE_KEY); // the right password isn't a failure, and doesn't reset the login's own count
                return res;
            } catch (e) {
                if (e.status !== 403) throttle.forgive(LOGIN_THROTTLE_KEY); // not a wrong password
                throw e;
            }
        });
        api.get("/api/settings/sync", async (r) => service.getSyncSettings(id(r)));
        api.put("/api/settings/sync", async (r) => service.updateSyncSettings(id(r), r.body));

        api.get("/api/banks", async (r) => service.listBanks(id(r)));
        api.post("/api/plaid/link-token", async (r) => service.linkToken(id(r), r.body));
        api.post("/api/plaid/exchange", async (r) => service.exchangePublicToken(id(r), r.body));
        api.post("/api/banks/:itemId/relinked", async (r) => service.markRelinked(id(r), r.params.itemId));
        api.post("/api/banks/:itemId/refresh", async (r) => service.refreshItemAccounts(id(r), r.params.itemId));
        api.post("/api/banks/:itemId/reimport", async (r) => service.resetItemSync(id(r), r.params.itemId));
        api.delete("/api/banks/:itemId", async (r) => service.unlinkItem(id(r), r.params.itemId, r.body ?? {}));

        api.get("/api/actual/accounts", async (r) => service.listActualAccounts(id(r)));
        api.get("/api/mappings", async (r) => service.getMappings(id(r)));
        api.put("/api/mappings", async (r) => service.setMappings(id(r), r.body, { budgetId: r.query.budgetId }));

        api.post("/api/import", async (r) => service.importNow(id(r), { actualAccountId: r.body?.actualAccountId || undefined }));
        api.get("/api/runs", async (r) => service.listRuns(id(r)));
        api.post("/api/check", async (r) => service.checkBalances(id(r)));
    });

    return app;
}
