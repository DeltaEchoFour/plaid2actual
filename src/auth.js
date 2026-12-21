/** Login sessions (a signed cookie naming a session the server remembers) and login throttling. */

import crypto from "node:crypto";

export const SESSION_COOKIE = "p2a_session";
export const SESSION_DAYS = 7;

/**
 * @param {{clock?: () => Date}} [opts]
 */
export function createSessions({ clock = () => new Date() } = {}) {
    /** session id → {userId, expires}. In memory only, so a restart ends every session, and logging out ends one for real. */
    const live = new Map();
    const sweep = () => {
        const now = clock().getTime();
        for (const [sid, s] of live) if (s.expires <= now) live.delete(sid);
    };
    const sidOf = (request) => {
        const raw = request.cookies?.[SESSION_COOKIE];
        if (!raw) return null;
        const { valid, value } = request.unsignCookie(raw);
        return valid && value ? value : null;
    };

    return {
        /** Sign the user in: a random session id, remembered here and HMAC-signed into the cookie by @fastify/cookie (per-process key). */
        issue(request, reply, userId) {
            const maxAge = SESSION_DAYS * 24 * 60 * 60;
            const expires = clock().getTime() + maxAge * 1000;
            sweep();
            const sid = crypto.randomBytes(24).toString("hex");
            live.set(sid, { userId, expires });
            reply.setCookie(SESSION_COOKIE, sid, {
                signed: true,
                httpOnly: true,
                sameSite: "strict",
                // Behind an HTTPS reverse proxy (trustProxy), mark the cookie Secure.
                secure: request.protocol === "https",
                path: "/",
                maxAge,
            });
        },

        /** Log out: forget the session, so a copy of its cookie stops working too. */
        clear(request, reply) {
            const sid = sidOf(request);
            if (sid) live.delete(sid);
            reply.clearCookie(SESSION_COOKIE, { path: "/" });
        },

        /** The signed-in user's id, or null when there's no valid, unexpired session. */
        userId(request) {
            const sid = sidOf(request);
            const s = sid && live.get(sid);
            if (!s) return null;
            if (s.expires <= clock().getTime()) {
                live.delete(sid);
                return null;
            }
            return s.userId;
        },
    };
}

/**
 * Slows down password guessing: after `max` failures for a key, refuse logins for `lockMs`.
 * In memory, so a restart resets it, which is fine for a self-hosted single-user app.
 */
export function createThrottle({ max = 5, lockMs = 60_000, clock = () => new Date() } = {}) {
    const entries = new Map(); // key → {failures, lockedUntil}

    return {
        /** Seconds until `key` may try again, or 0. */
        retryAfter(key) {
            const entry = entries.get(key);
            if (!entry?.lockedUntil) return 0;
            const ms = entry.lockedUntil - clock().getTime();
            if (ms <= 0) {
                entries.delete(key);
                return 0;
            }
            return Math.ceil(ms / 1000);
        },
        fail(key) {
            const entry = entries.get(key) ?? { failures: 0, lockedUntil: 0 };
            entry.failures++;
            if (entry.failures >= max) {
                entry.failures = 0;
                entry.lockedUntil = clock().getTime() + lockMs;
            }
            entries.set(key, entry);
        },
        succeed(key) {
            entries.delete(key);
        },
        /** Take back one counted failure (an attempt that turned out not to be a wrong guess). Other failures stay. */
        forgive(key) {
            const entry = entries.get(key);
            if (!entry) return;
            if (entry.lockedUntil) {
                // Callers check retryAfter first, so a lock here came from the failure being taken back.
                entry.lockedUntil = 0;
                entry.failures = max - 1;
            } else if (entry.failures > 0) {
                entry.failures--;
            }
            if (entry.failures === 0 && !entry.lockedUntil) entries.delete(key);
        },
    };
}
