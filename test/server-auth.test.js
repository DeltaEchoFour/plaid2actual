import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { weakKeys } from "./support/weak-keys.js";
import { makeApp, sessionCookie, signUp } from "./support/server-harness.js";

describe("account setup and login", () => {
    test("first visit asks for a password, creates the only account and signs in", async () => {
        const ctx = await makeApp();
        assert.deepEqual((await ctx.call("GET", "/api/session")).body, { setupRequired: true, locked: false, user: null });

        const r = await signUp(ctx);
        assert.deepEqual(Object.keys(r.body.user), ["id"], "no username");
        assert.ok(ctx.cookie);
        const cookie = r.res.cookies.find((c) => c.name === "p2a_session");
        assert.equal(cookie.httpOnly, true);
        assert.equal(cookie.sameSite, "Strict");

        const session = await ctx.call("GET", "/api/session");
        assert.equal(session.body.setupRequired, false);
        assert.equal(session.body.user.id, r.body.user.id);

        // Only one account, ever: the password can't be replaced through setup.
        const again = await ctx.call("POST", "/api/setup", { password: "another long password" }, { cookie: null });
        assert.equal(again.status, 409);
        assert.equal(ctx.db.read().users.length, 1);

        // Neither the password nor a hash of it is stored: only the data key, wrapped with a key derived from it.
        assert.ok(!ctx.raw().includes("correct horse battery"));
        assert.deepEqual(Object.keys(ctx.db.read().users[0].keys).sort(), ["kdf", "salt", "wrappedKey"]);
        assert.equal(ctx.db.read().users[0].passwordHash, undefined);
    });

    for (const [name, body, pattern] of [
        ["a short password", { password: "short" }, /at least 10/],
        ["a missing password", {}, /at least 10/],
        ["a huge password", { password: "x".repeat(1025) }, /too long/],
    ]) {
        test(`setup rejects ${name}`, async () => {
            const ctx = await makeApp();
            const r = await ctx.call("POST", "/api/setup", body);
            assert.equal(r.status, 400);
            assert.match(r.body.error, pattern);
            assert.equal(ctx.db.read().users.length, 0);
        });
    }

    test("login takes just the password", async () => {
        const ctx = await makeApp();
        const early = await ctx.call("POST", "/api/login", { password: "correct horse battery" });
        assert.equal(early.status, 409, "no password has been created yet");
        await signUp(ctx);
        const bad = await ctx.call("POST", "/api/login", { password: "wrong password" }, { cookie: null });
        assert.equal(bad.status, 401);
        assert.equal(bad.body.error, "Wrong password.");
        assert.equal(sessionCookie(bad.res), undefined);

        const ok = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null });
        assert.equal(ok.status, 200);
        assert.ok(sessionCookie(ok.res));
    });

    test("too many failed logins lock the address out for a minute", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        for (let i = 0; i < 5; i++) {
            assert.equal((await ctx.call("POST", "/api/login", { password: "nope nope nope" }, { cookie: null })).status, 401);
        }
        const locked = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null });
        assert.equal(locked.status, 429);
        assert.ok(Number(locked.res.headers["retry-after"]) > 0);

        ctx.advance(61_000);
        assert.equal((await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null })).status, 200);
    });

    test("logout clears the session cookie", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const r = await ctx.call("POST", "/api/logout");
        const cleared = r.res.cookies.find((c) => c.name === "p2a_session");
        assert.equal(cleared.value, "");
    });

    test("only JSON bodies are accepted", async () => {
        const ctx = await makeApp();
        const r = await ctx.call("POST", "/api/setup", "password=bbbbbbbbbbbb", { headers: { "content-type": "text/plain" } });
        assert.equal(r.status, 415);
    });
});

describe("accounts made with a weaker password cost", () => {
    test("logging in upgrades them, and a wrong password changes nothing", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        await ctx.db.update((d) => (d.users[0].keys = weakKeys("correct horse battery")));
        await ctx.restart();
        const before = ctx.db.read().users[0].keys;

        assert.equal((await ctx.call("POST", "/api/login", { password: "wrong password!" }, { cookie: null })).status, 401);
        assert.deepEqual(ctx.db.read().users[0].keys, before, "not touched by a wrong password");

        assert.equal((await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null })).status, 200);
        const after = ctx.db.read().users[0].keys;
        assert.ok(after.kdf.N > 32768);
        assert.notEqual(after.wrappedKey, before.wrappedKey);

        // The upgraded record still works for the next login, and the old password rules still apply.
        await ctx.restart();
        assert.equal((await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null })).status, 200);
        assert.deepEqual(ctx.db.read().users[0].keys, after, "already current: left alone");
    });
});

describe("sessions", () => {
    const protectedRoutes = [
        ["GET", "/api/settings/auto-unlock"], ["PUT", "/api/settings/auto-unlock"],
        ["GET", "/api/status"], ["GET", "/api/settings/plaid"], ["PUT", "/api/settings/plaid"], ["GET", "/api/settings/actual"],
        ["PUT", "/api/settings/actual"], ["GET", "/api/actual/budgets"], ["PUT", "/api/settings/actual/budget"],
        ["GET", "/api/settings/sync"], ["PUT", "/api/settings/sync"], ["GET", "/api/banks"], ["POST", "/api/plaid/link-token"],
        ["POST", "/api/plaid/exchange"], ["POST", "/api/banks/x/relinked"], ["POST", "/api/banks/x/refresh"], ["POST", "/api/banks/x/reimport"], ["DELETE", "/api/banks/x"], ["GET", "/api/actual/accounts"],
        ["GET", "/api/mappings"], ["PUT", "/api/mappings"], ["POST", "/api/import"], ["GET", "/api/runs"], ["POST", "/api/check"],
    ];

    test("every API route except session/setup/login/logout/health requires a session", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        for (const [method, url] of protectedRoutes) {
            const r = await ctx.call(method, url, method === "GET" ? undefined : {}, { cookie: null });
            assert.equal(r.status, 401, `${method} ${url}`);
        }
    });

    test("a tampered or expired session is rejected", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.equal((await ctx.call("GET", "/api/status")).status, 200);

        const [name, value] = ctx.cookie.split("=");
        const forged = `${name}=${value.replace(/^[^.]+/, "someone-else")}`; // the signature no longer matches
        assert.equal((await ctx.call("GET", "/api/status", undefined, { cookie: forged })).status, 401);

        ctx.advance(8 * 24 * 60 * 60 * 1000);
        assert.equal((await ctx.call("GET", "/api/status")).status, 401);
    });

    test("an unexpected error is logged without anything it carries, such as a request or response", async () => {
        const lines = [];
        const ctx = await makeApp({ logStream: { write: (l) => lines.push(l) } });
        await signUp(ctx);
        ctx.service.status = () => {
            throw Object.assign(new Error("boom"), { config: { data: "client_secret=SECRET-IN-CONFIG" }, body: { access_token: "TOKEN-IN-BODY" } });
        };
        const r = await ctx.call("GET", "/api/status");
        assert.equal(r.status, 500);
        const log = lines.join("");
        assert.match(log, /boom/);
        assert.doesNotMatch(log, /SECRET-IN-CONFIG|TOKEN-IN-BODY/);
    });

    test("logging out ends the session even for a copy of its cookie", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const copy = ctx.cookie;
        assert.equal((await ctx.call("GET", "/api/status", undefined, { cookie: copy })).status, 200);
        assert.equal((await ctx.call("POST", "/api/logout", {})).status, 200);
        assert.equal((await ctx.call("GET", "/api/status", undefined, { cookie: copy })).status, 401, "a stolen cookie is dead after logout");
        // Another session of the same user is not affected.
        const other = await ctx.call("POST", "/api/login", { password: "correct horse battery" });
        const otherCookie = sessionCookie(other.res);
        assert.equal((await ctx.call("GET", "/api/status", undefined, { cookie: otherCookie })).status, 200);
    });

    test("/api/health stays 200 when nothing is waiting for a login", async () => {
        const ctx = await makeApp();
        const health = async () => (await ctx.call("GET", "/api/health", undefined, { cookie: null })).status;
        assert.equal(await health(), 200, "no account yet");
        await signUp(ctx);
        await ctx.restart();
        assert.equal(await health(), 200, "an account that isn't set up to import has nothing to pause");
    });

    test("a restart ends every session", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.equal((await ctx.call("GET", "/api/status")).status, 200);
        await ctx.restart();
        assert.equal((await ctx.call("GET", "/api/status")).status, 401);
    });
});

describe("login throttling", () => {
    test("login throttling can't be dodged by spoofing X-Forwarded-For", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        for (let i = 0; i < 5; i++) {
            await ctx.call("POST", "/api/login", { password: "nope nope nope" }, { cookie: null, headers: { "x-forwarded-for": `10.0.0.${i}` } });
        }
        const r = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null, headers: { "x-forwarded-for": "10.9.9.9" } });
        assert.equal(r.status, 429);
    });
});
