import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.js";
import { createKeyring } from "../src/secrets.js";
import { createService } from "../src/service.js";
import { buildApp } from "../src/server.js";

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const uiScripts = files(PUBLIC).filter((f) => f.endsWith(".js"));

async function app() {
    const db = await openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "p2a-ui-")), "db.json"));
    const keys = createKeyring();
    return buildApp({ db, keys, service: createService({ db, keys, actual: {} }) });
}

test("the page is served with a CSP that allows only our own scripts and Plaid Link", async () => {
    const res = await (await app()).inject({ method: "GET", url: "/" });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers["content-type"], /text\/html/);
    const csp = res.headers["content-security-policy"];
    assert.match(csp, /script-src 'self' https:\/\/cdn\.plaid\.com(;|$)/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
});

test("index.html has no inline scripts and every local file it references exists", () => {
    const html = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8");
    for (const [, attrs, body] of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
        assert.match(attrs, /\bsrc=/, "inline scripts are blocked by the CSP");
        assert.equal(body.trim(), "");
    }
    for (const [, ref] of html.matchAll(/(?:src|href)="(\/[^"]+)"/g)) {
        assert.ok(fs.existsSync(path.join(PUBLIC, ref)), `${ref} exists`);
    }
});

test("every UI script is served as JavaScript", async () => {
    const server = await app();
    for (const file of uiScripts) {
        const url = `/${path.relative(PUBLIC, file).split(path.sep).join("/")}`;
        const res = await server.inject({ method: "GET", url });
        assert.equal(res.statusCode, 200, url);
        assert.match(res.headers["content-type"], /javascript/, url);
    }
});

test("every UI script parses", () => {
    assert.ok(uiScripts.length >= 10);
    for (const file of uiScripts) {
        const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
        assert.equal(r.status, 0, `${path.relative(PUBLIC, file)}: ${r.stderr}`);
    }
});

test("UI modules only import files that exist", () => {
    for (const file of uiScripts) {
        const src = fs.readFileSync(file, "utf8");
        for (const [, spec] of src.matchAll(/(?:from|import\()\s*["'](\.[^"']+)["']/g)) {
            assert.ok(fs.existsSync(path.resolve(path.dirname(file), spec)), `${path.relative(PUBLIC, file)} imports ${spec}`);
        }
    }
});

test("the UI never renders server text as HTML", () => {
    for (const file of uiScripts) {
        assert.doesNotMatch(fs.readFileSync(file, "utf8"), /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML/, path.relative(PUBLIC, file));
    }
});

test("the import summary always includes notes, such as a skipped mapping", async () => {
    const { runSummary } = await import("../public/views/sync.js");
    const note = 'Skipped a mapping to the closed account "Savings". Remove or change it on Account mapping; its transactions will import then.';
    const one = { name: "Checking", added: 3, updated: 0, removed: 0 };
    assert.equal(runSummary({ accounts: [one], notes: [note] }), `3 new transactions across 1 account. ${note}`);
    assert.equal(runSummary({ accounts: [one], notes: [] }), "3 new transactions across 1 account.");
    assert.equal(runSummary({ accounts: [], notes: [note] }), note);
    assert.equal(runSummary({ accounts: [], notes: [] }), "Nothing imported.");
});

test("a changed server address is noticed, ignoring trailing slashes", async () => {
    const { serverMoved } = await import("../public/views/actual-settings.js");
    const cases = [["http://a:5006", "http://a:5006/", false], ["http://a:5006", " http://a:5006 ", false], ["http://a:5006", "http://b:5006", true], ["", "http://b:5006", false]];
    for (const [saved, typed, moved] of cases) assert.equal(serverMoved(saved, typed), moved, `${saved} -> ${typed}`);
});

test("the Plaid plan is Trial (10) or Full (unlimited), and any other saved limit reads as Trial", async () => {
    const { PLANS, planFor } = await import("../public/views/plaid-settings.js");
    assert.deepEqual(PLANS.map((p) => p.limit), [10, -1]);
    for (const [saved, expected] of [[10, "trial"], [-1, "full"], [5, "trial"], [0, "trial"], [undefined, "trial"]]) {
        assert.equal(planFor(saved).id, expected, String(saved));
    }
});

test("an account's changes in a run leave out the zeros", async () => {
    const { accountChanges } = await import("../public/views/sync.js");
    const cases = [
        [{ name: "Checking", added: 3, updated: 0, removed: 0 }, "Checking: 3 new"],
        [{ name: "Card", added: 0, updated: 2, removed: 1 }, "Card: 2 updated, 1 removed"],
        [{ name: "Savings", added: 1, updated: 1, removed: 1 }, "Savings: 1 new, 1 updated, 1 removed"],
        [{ name: "Empty", added: 0, updated: 0, removed: 0 }, "Empty: no changes"],
        [{ name: "Held", added: 0, updated: 0, removed: 0, skippedPending: 2 }, "Held: 2 pending (waiting to post)"],
        [{ name: "Mixed", added: 1, updated: 0, removed: 0, skippedPending: 1 }, "Mixed: 1 new, 1 pending (waiting to post)"],
    ];
    for (const [account, expected] of cases) assert.equal(accountChanges(account), expected);
});

test("moving a bank account off a closed or deleted account: the start date comes from the old account only", async () => {
    const { movedStartDate } = await import("../public/views/mapping.js");
    const cases = [
        // [old account, open account, expected]
        [{ lastImportedDate: "2025-01-10", lastTransactionDate: "2025-02-01" }, { lastTransactionDate: null }, { startDate: "2025-01-10", newerHere: false }],
        [{ lastImportedDate: "2025-01-10" }, { lastTransactionDate: "2025-06-01" }, { startDate: "2025-01-10", newerHere: true }],
        [{ lastImportedDate: "2025-01-10" }, { lastTransactionDate: "2024-12-01" }, { startDate: "2025-01-10", newerHere: false }],
        [{ lastImportedDate: null, lastTransactionDate: "2025-02-01" }, { lastTransactionDate: null }, { startDate: "", newerHere: false }],
        [{ missing: true }, { lastTransactionDate: "2025-06-01" }, { startDate: "", newerHere: true }],
        [{ missing: true }, { lastTransactionDate: null }, { startDate: "", newerHere: false }],
    ];
    for (const [from, target, expected] of cases) assert.deepEqual(movedStartDate(from, target), expected, JSON.stringify([from, target]));
});

test("saving a mapping names the already imported banks whose newly chosen accounts need Re-import history", async () => {
    const { banksNeedingReimport } = await import("../public/views/mapping.js");
    const banks = [
        { bank: "Old Bank", imported: true, accounts: [{ id: "chk" }, { id: "sav" }] },
        { bank: "New Bank", imported: false, accounts: [{ id: "card" }] },
    ];
    const previous = { a1: { plaidAccountId: "chk", startDate: null } };
    const cases = [
        [{ a1: { plaidAccountId: "chk" } }, []],
        [{ a1: { plaidAccountId: "chk" }, a2: { plaidAccountId: "sav" } }, ["Old Bank"]],
        [{ a1: { plaidAccountId: "chk" }, a2: { plaidAccountId: "card" } }, []],
        [{ a1: null, a2: { plaidAccountId: "chk" } }, []], // moved between Actual accounts: was already imported from
        [{ a1: { plaidAccountId: "sav" } }, ["Old Bank"]],
    ];
    for (const [next, expected] of cases) assert.deepEqual(banksNeedingReimport(previous, next, banks), expected, JSON.stringify(next));
});

test("budgets with the same name are told apart in the picker", async () => {
    const { budgetLabels } = await import("../public/views/actual-settings.js");
    assert.deepEqual(budgetLabels([{ name: "Home", value: "aaa-111111" }, { name: "Work", value: "bbb-222222" }]), ["Home", "Work"]);
    assert.deepEqual(
        budgetLabels([{ name: "Xyz", value: "old-abc123" }, { name: "Xyz", value: "new-def456" }, { name: "Other", value: "zzz-999999" }]),
        ["Xyz (id ending abc123)", "Xyz (id ending def456)", "Other"]
    );
});

test("the saved budget counts as gone when it isn't on the server, even if the server has none left", async () => {
    const { budgetGone } = await import("../public/views/actual-settings.js");
    for (const [saved, budgets, expected] of [
        ["", [{ value: "a" }], false],
        ["a", [{ value: "a" }, { value: "b" }], false],
        ["a", [{ value: "b" }], true],
        ["a", [], true],
        ["", [], false],
    ]) assert.equal(budgetGone(saved, budgets), expected, JSON.stringify([saved, budgets]));
});

test("the browser's Link modes match the server's", async () => {
    const { LinkMode: server } = await import("../src/service.js");
    const { LinkMode: browser } = await import("../public/lib/plaid-link.js");
    assert.deepEqual({ ...browser }, { ...server });
});
