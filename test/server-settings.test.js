import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { useActualBudget, until, PLAID_SECRET, ACTUAL_API_KEY, ACCESS_TOKEN, state, runnerCalls, checking, makeApp, sessionCookie, signUp, configure, linkBank } from "./support/server-harness.js";

useActualBudget();

describe("settings", () => {
    test("Plaid settings: validated, and the secret is write-only and encrypted", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.deepEqual((await ctx.call("GET", "/api/settings/plaid")).body, {
            clientId: "", hasSecret: false, countryCodes: ["US"], itemLimit: 10, redirectUri: "",
        });

        for (const [body, pattern] of [
            [{ clientId: "", secret: "s" }, /Client ID/],
            [{ clientId: "c" }, /Secret is required/],
            [{ clientId: "c", secret: "s", countryCodes: "USA" }, /two-letter/],
            [{ clientId: "c", secret: "s", itemLimit: 0 }, /-1 for unlimited/],
            [{ clientId: "c", secret: "s", redirectUri: "http://x" }, /https/],
        ]) {
            const r = await ctx.call("PUT", "/api/settings/plaid", body);
            assert.equal(r.status, 400, JSON.stringify(body));
            assert.match(r.body.error, pattern);
        }

        const r = await ctx.call("PUT", "/api/settings/plaid", { clientId: "client-1", secret: PLAID_SECRET, countryCodes: ["us", "ca"], itemLimit: -1 });
        assert.equal(r.status, 200);
        assert.deepEqual(r.body, { clientId: "client-1", hasSecret: true, countryCodes: ["US", "CA"], itemLimit: -1, redirectUri: "" });
        assert.ok(!ctx.raw().includes(PLAID_SECRET), "secret is encrypted on disk");

        // An empty secret keeps the stored one.
        assert.equal((await ctx.call("PUT", "/api/settings/plaid", { clientId: "client-2", secret: "" })).status, 200);
        await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.deepEqual(ctx.plaid.settings.at(-1), { env: "production", clientId: "client-2", secret: PLAID_SECRET });

        // Users can't pick an environment: an env field is ignored and Plaid is always Production.
        await ctx.call("PUT", "/api/settings/plaid", { env: "sandbox", clientId: "client-3", secret: "" });
        assert.equal((await ctx.call("GET", "/api/settings/plaid")).body.env, undefined);
        await ctx.call("POST", "/api/plaid/link-token", { mode: "new" });
        assert.equal(ctx.plaid.settings.at(-1).env, "production");
        assert.equal((await ctx.call("GET", "/api/status")).body.testMode, false);
    });

    test("Actual settings: validated, secrets write-only, and a new address or key clears the budget", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.equal((await ctx.call("PUT", "/api/settings/actual", { serverUrl: "ftp://x", apiKey: "p" })).status, 400);
        assert.equal((await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006" })).status, 400);

        let r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006/", apiKey: ACTUAL_API_KEY, encryptionPassword: "e2e-secret" });
        assert.deepEqual(r.body, { serverUrl: "http://actual:5006", hasApiKey: true, hasEncryptionPassword: true, budgetId: "", budgetName: "", previousBudgetId: "", previousBudgetName: "" });
        assert.ok(!ctx.raw().includes(ACTUAL_API_KEY) && !ctx.raw().includes("e2e-secret"));

        assert.deepEqual((await ctx.call("GET", "/api/actual/budgets")).body, [{ name: "Test budget", value: "g1" }]);
        assert.deepEqual(runnerCalls.at(-1).creds, { serverUrl: "http://actual:5006", apiKey: ACTUAL_API_KEY, encryptionPassword: "e2e-secret", budgetId: "" });

        assert.equal((await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "nope" })).status, 400);
        r = await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.equal(r.body.budgetName, "Test budget");

        // Same server, no key: keeps the key and budget; encryption password can be cleared.
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", clearEncryptionPassword: true });
        assert.deepEqual(r.body, { serverUrl: "http://actual:5006", hasApiKey: true, hasEncryptionPassword: false, budgetId: "g1", budgetName: "Test budget", previousBudgetId: "", previousBudgetName: "" });

        // Saving the same key again changes nothing.
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", apiKey: ACTUAL_API_KEY });
        assert.equal(r.body.budgetId, "g1");

        // A new key: the budget has to be chosen again.
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", apiKey: "another key", encryptionPassword: "e2e-secret" });
        assert.deepEqual([r.body.budgetId, r.body.previousBudgetId, r.body.previousBudgetName], ["", "g1", "Test budget"]);
        assert.equal((await ctx.call("GET", "/api/status")).body.actualConfigured, false);

        // A new address: saved secrets are never sent there, so a key is required and the old password is dropped.
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006" });
        assert.equal(r.status, 400);
        assert.match(r.body.error, /new server address/);
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006", apiKey: "other key" });
        assert.equal(r.status, 400, "a saved encryption password isn't silently dropped");
        assert.match(r.body.error, /encryption password again/);
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006", apiKey: "other key", encryptionPassword: "new-e2e" });
        assert.deepEqual([r.body.budgetId, r.body.previousBudgetId, r.body.hasEncryptionPassword], ["", "g1", true]);
        await ctx.call("GET", "/api/actual/budgets");
        assert.deepEqual(runnerCalls.at(-1).creds, { serverUrl: "http://other:5006", apiKey: "other key", encryptionPassword: "new-e2e", budgetId: "" });
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://third:5006", apiKey: "other key", clearEncryptionPassword: true });
        assert.deepEqual([r.status, r.body.hasEncryptionPassword], [200, false]);

        // A password typed along with "Remove" is kept: "Remove" is about the old one.
        r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://third:5006", encryptionPassword: "typed", clearEncryptionPassword: true });
        assert.equal(r.body.hasEncryptionPassword, true);

        // A stored key that can't be read is simply replaced.
        const userId = ctx.db.read().users[0].id;
        await ctx.db.update((d) => { d.data[userId].actual.apiKey = "v1:broken"; });
        assert.equal((await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://third:5006", apiKey: "fresh key" })).status, 200);
    });

    test("choosing a budget is refused if the server settings change while the budgets are loading", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        let release;
        state.budgetsGate = new Promise((resolve) => { release = resolve; });
        try {
            const before = runnerCalls.length;
            const choosing = ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
            await until(() => runnerCalls.length > before, "the budgets to be listed");
            await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006", apiKey: "other key" });
            release();
            const r = await choosing;
            assert.equal(r.status, 412, "told apart from an import that's running (409)");
            assert.equal((await ctx.call("GET", "/api/settings/actual")).body.budgetId, "", "the old server's budget isn't saved");
        } finally {
            state.budgetsGate = null;
        }
    });

    test("mappings listed from another budget aren't saved", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        for (const budgetId of ["an-old-budget", ""]) {
            const r = await ctx.call("PUT", `/api/mappings?budgetId=${budgetId}`, { [checking]: "acc-chk" });
            assert.equal(r.status, 409, budgetId);
        }
        assert.deepEqual((await ctx.call("GET", "/api/mappings")).body, {});
        assert.equal((await ctx.call("PUT", "/api/mappings?budgetId=g1", { [checking]: "acc-chk" })).status, 200);
    });

    test("the budget can only be chosen through its own route", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const r = await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", budgetId: "sneaky", budgetName: "Sneaky" });
        assert.equal(r.body.budgetId, "g1");
    });

    test("Actual connection problems come back as readable errors", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://actual:5006", apiKey: "p" });
        state.actualFails = true;
        try {
            const r = await ctx.call("GET", "/api/actual/budgets");
            assert.equal(r.status, 502);
            assert.match(r.body.error, /Could not connect/);
        } finally {
            state.actualFails = false;
        }
    });

    test("sync interval has a minimum", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        assert.deepEqual((await ctx.call("GET", "/api/settings/sync")).body, { intervalMinutes: 360 });
        assert.equal((await ctx.call("PUT", "/api/settings/sync", { intervalMinutes: 5 })).status, 400);
        assert.equal((await ctx.call("PUT", "/api/settings/sync", { intervalMinutes: 1.5 })).status, 400);
        assert.deepEqual((await ctx.call("PUT", "/api/settings/sync", { intervalMinutes: 60 })).body, { intervalMinutes: 60 });
    });
});

describe("password-protected credentials", () => {
    test("after a restart, credentials stay locked until the password unlocks them", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const userId = ctx.db.read().users[0].id;
        const health = async () => {
            const r = await ctx.call("GET", "/api/health", undefined, { cookie: null });
            return [r.status, r.body];
        };
        assert.deepEqual(await health(), [200, { status: "ok" }]);

        await ctx.restart();
        assert.equal(ctx.keys.has(userId), false);
        // An uptime monitor sees this: no session needed, and a failing status while imports are waiting for a login.
        assert.deepEqual(await health(), [503, { status: "locked" }]);
        assert.equal((await ctx.call("GET", "/api/session", undefined, { cookie: null })).body.locked, true, "the login page can say imports are paused");
        assert.equal(ctx.service.isUnlocked(userId), false);
        await assert.rejects(ctx.service.importNow(userId, { trigger: "schedule" }), (e) => e.status === 423 && /Log in to unlock/.test(e.message));

        // A wrong password doesn't unlock anything.
        assert.equal((await ctx.call("POST", "/api/login", { password: "not my password" }, { cookie: null })).status, 401);
        assert.equal(ctx.keys.has(userId), false);

        const ok = await ctx.call("POST", "/api/login", { password: "correct horse battery" }, { cookie: null });
        ctx.cookie = sessionCookie(ok.res);
        assert.equal(ctx.service.isUnlocked(userId), true);
        assert.equal((await ctx.call("GET", "/api/session")).body.locked, false);
        assert.deepEqual(await health(), [200, { status: "ok" }]);
        // The saved Plaid secret and bank token are readable again.
        await ctx.call("POST", "/api/plaid/link-token", { mode: "update", itemId: "item-1" });
        assert.equal(ctx.plaid.settings.at(-1).secret, PLAID_SECRET);
        assert.equal(ctx.plaid.calls.at(-1).req.access_token, ACCESS_TOKEN);
    });

    test("logging out keeps credentials unlocked so scheduled imports continue", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const userId = ctx.db.read().users[0].id;
        await ctx.call("POST", "/api/logout");
        assert.equal(ctx.service.isUnlocked(userId), true);
    });

    test("nothing in the database can decrypt the saved credentials without the password", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        const raw = ctx.raw();
        for (const secret of [PLAID_SECRET, ACTUAL_API_KEY, ACCESS_TOKEN, "correct horse battery"]) {
            assert.ok(!raw.includes(secret), secret);
        }
    });

    test("parallel login guesses can't get past the limit", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
            ctx.call("POST", "/api/login", { password: `wrong guess ${i}` }, { cookie: null })));
        const statuses = results.map((r) => r.status);
        assert.ok(statuses.filter((s) => s === 401).length <= 5, statuses.join(","));
        assert.ok(statuses.includes(429));
    });

    test("setup refuses before deriving keys once an account exists", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        const started = Date.now();
        const r = await ctx.call("POST", "/api/setup", { password: "another long password" }, { cookie: null });
        assert.equal(r.status, 409);
        assert.ok(Date.now() - started < 50, "no key derivation");
    });

    test("the paused-imports notice only shows when imports are set up", async () => {
        const ctx = await makeApp();
        await signUp(ctx);
        await ctx.restart();
        assert.equal((await ctx.call("GET", "/api/session", undefined, { cookie: null })).body.locked, false);
    });

    test("an account from an older build gets a clear message instead of an error", async () => {
        const ctx = await makeApp();
        await ctx.db.update((d) => { d.users.push({ id: "old", passwordHash: "scrypt$x", createdAt: "2025-01-01" }); });
        const r = await ctx.call("POST", "/api/login", { password: "whatever password" });
        assert.equal(r.status, 409);
        assert.match(r.body.error, /older version.*db\.json/);
    });
});

describe("changing the budget or server", () => {
    test("choosing a different budget or server clears mappings and restarts sync", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        const { itemId } = await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const userId = ctx.db.read().users[0].id;
        const state = () => ctx.db.read().data[userId].envs.production;
        await ctx.db.update((d) => { d.data[userId].envs.production.items[itemId].cursor = "cur-9"; });

        // Re-selecting the same budget changes nothing.
        await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.deepEqual(Object.keys(state().mappings), [checking]);
        assert.equal(state().items[itemId].cursor, "cur-9");

        // A new address with the same budget: everything imported so far is kept.
        await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006", apiKey: "other key" });
        assert.deepEqual(Object.keys(state().mappings), [checking]);
        assert.equal(state().items[itemId].cursor, "cur-9");
        await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.deepEqual(Object.keys(state().mappings), [checking]);
        assert.equal(state().items[itemId].cursor, "cur-9");

        // A different budget: mappings are gone and the bank syncs from the start. Also when the address changed first.
        await ctx.db.update((d) => { d.data[userId].actual.budgetId = "an-older-budget"; });
        await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://third:5006", apiKey: "third key" });
        await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" });
        assert.deepEqual(state().mappings, {});
        assert.equal(state().items[itemId].cursor, null);
    });

    test("changing the budget or server is refused while an import runs", async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        const running = ctx.service.importNow(ctx.db.read().users[0].id, {});
        assert.equal((await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" })).status, 409);
        assert.equal((await ctx.call("PUT", "/api/settings/actual", { serverUrl: "http://other:5006", apiKey: "p" })).status, 409);
        await running;
        assert.equal((await ctx.call("PUT", "/api/settings/actual/budget", { budgetId: "g1" })).status, 200, "fine afterwards");
    });
});

describe("keeping imports running after a restart (opt-in)", () => {
    const SECRET = "a".repeat(64);
    const PASSWORD = "correct horse battery";
    const setup = async () => {
        const ctx = await makeApp();
        await configure(ctx);
        await linkBank(ctx);
        await ctx.call("PUT", "/api/mappings", { [checking]: "acc-chk" });
        return ctx;
    };
    const turnOn = (ctx, password = PASSWORD) => ctx.call("PUT", "/api/settings/auto-unlock", { enabled: true, password });
    const health = async (ctx) => (await ctx.call("GET", "/api/health", undefined, { cookie: null })).status;

    test("it is off by default, and a restart then waits for a login", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        assert.deepEqual((await ctx.call("GET", "/api/settings/auto-unlock")).body, { enabled: false, keyFile: "ok", working: false });
        await ctx.restart();
        assert.equal(await health(ctx), 503);
    });

    test("turned on, a restart unlocks the credentials without a login, but changes still need one", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        const on = await turnOn(ctx);
        assert.deepEqual([on.status, on.body], [200, { enabled: true, keyFile: "ok", working: true }]);

        await ctx.restart();
        const userId = ctx.db.read().users[0].id;
        assert.equal(ctx.keys.has(userId), true);
        assert.equal(await health(ctx), 200);
        await ctx.service.importNow(userId, { trigger: "schedule" }); // no login needed
        assert.equal((await ctx.call("GET", "/api/settings/plaid", undefined, { cookie: null })).status, 401);
        assert.equal((await ctx.call("PUT", "/api/mappings", {}, { cookie: null })).status, 401);
        // Logging in still works, and nothing else changed.
        const login = await ctx.call("POST", "/api/login", { password: PASSWORD }, { cookie: null });
        assert.equal(login.status, 200);
    });

    test("the stored copy can't be read without the key file, and doesn't hold the key", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        await turnOn(ctx);
        const wrapped = ctx.db.read().data[ctx.db.read().users[0].id].autoUnlock;
        assert.match(wrapped, /^v1:/);
        const { unwrapAutoUnlock } = await import("../src/secrets.js");
        assert.equal(unwrapAutoUnlock("b".repeat(64), wrapped), null);
        assert.ok(unwrapAutoUnlock(SECRET, wrapped));
        assert.ok(!ctx.raw().includes(SECRET), "the key file's contents are never stored");
    });

    test("a missing, changed or weak key file leaves it locked, and says why", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        await turnOn(ctx);
        for (const [file, keyFile] of [[{ status: "missing" }, "missing"], [{ status: "ok", secret: "c".repeat(64) }, "ok"], [{ status: "weak" }, "weak"]]) {
            ctx.setUnlockFile(file);
            await ctx.restart();
            assert.equal(await health(ctx), 503, keyFile);
            const login = await ctx.call("POST", "/api/login", { password: PASSWORD }, { cookie: null });
            ctx.cookie = sessionCookie(login.res);
            assert.deepEqual((await ctx.call("GET", "/api/settings/auto-unlock")).body, { enabled: true, keyFile, working: false }, keyFile);
        }
    });

    test("turning it on needs the right password and a usable key file", async () => {
        const ctx = await setup();
        let r = await turnOn(ctx);
        assert.equal(r.status, 409);
        assert.match(r.body.error, /isn't mounted/);
        ctx.setUnlockFile({ status: "weak" });
        assert.match((await turnOn(ctx)).body.error, /random enough/);
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        r = await turnOn(ctx, "not my password");
        assert.equal(r.status, 403, "a wrong password isn't a logged-out session (401)");
        assert.equal((await turnOn(ctx, "")).status, 403);
        assert.equal((await ctx.call("PUT", "/api/settings/auto-unlock", { password: PASSWORD })).status, 400);
        assert.equal((await ctx.call("GET", "/api/settings/auto-unlock")).body.enabled, false);
    });

    test("guessing the password to turn it on is limited like logging in, and a null body is a plain 400", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        for (let i = 0; i < 5; i++) assert.equal((await turnOn(ctx, `guess ${i}`)).status, 403);
        const blocked = await turnOn(ctx, PASSWORD);
        assert.equal(blocked.status, 429, "even the right password waits");
        assert.ok(Number(blocked.res.headers["retry-after"]) > 0);
        assert.equal((await ctx.call("POST", "/api/login", { password: PASSWORD }, { cookie: null })).status, 429, "and it's the same limit as the login");

        const mixed = await setup();
        mixed.setUnlockFile({ status: "ok", secret: SECRET });
        for (let i = 0; i < 4; i++) assert.equal((await mixed.call("POST", "/api/login", { password: "wrong" }, { cookie: null })).status, 401);
        assert.equal((await turnOn(mixed)).status, 200, "the right password works with 4 login failures on the books, and doesn't refill them");
        assert.equal((await mixed.call("POST", "/api/login", { password: "wrong" }, { cookie: null })).status, 401);
        assert.equal((await mixed.call("POST", "/api/login", { password: PASSWORD }, { cookie: null })).status, 429, "the 5th login failure still locks");

        const other = await setup();
        other.setUnlockFile({ status: "missing" });
        for (let i = 0; i < 8; i++) assert.equal((await turnOn(other)).status, 409, "refusals that never check the password don't count");
        assert.equal((await other.call("POST", "/api/login", { password: PASSWORD }, { cookie: null })).status, 200);
        assert.equal((await other.call("PUT", "/api/settings/auto-unlock", null, { headers: { "content-type": "application/json" } })).status, 400);
    });

    test("turning it off deletes the stored copy, and the next restart waits for a login again", async () => {
        const ctx = await setup();
        ctx.setUnlockFile({ status: "ok", secret: SECRET });
        await turnOn(ctx);
        const off = await ctx.call("PUT", "/api/settings/auto-unlock", { enabled: false });
        assert.deepEqual(off.body, { enabled: false, keyFile: "ok", working: false });
        assert.equal(ctx.db.read().data[ctx.db.read().users[0].id].autoUnlock, undefined);
        await ctx.restart();
        assert.equal(await health(ctx), 503);
    });
});
