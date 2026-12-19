/** Sync & history: how often to import, import now, past runs, and the balance check. */
import { h } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { pageHeader, section, card, chip, field, errorSlot, busy, toast, callout, infoTip, button, Kind } from "../lib/ui.js";
import { dateTime, relativeTime, duration, money } from "../lib/format.js";

const PRESETS = [60, 180, 360, 720, 1440];
const UNLOCK_FILE_PROBLEMS = { missing: "not mounted", unreadable: "not readable", weak: "not random enough" };

/** What changed in one account: "Checking: 3 new, 1 updated", or "Checking: no changes". Zeros are left out, and pending charges (not imported until they post) are counted so a missing one is explained. */
export function accountChanges(a) {
    const parts = [[a.added, "new"], [a.updated, "updated"], [a.removed, "removed"], [a.skippedPending, "pending (waiting to post)"]]
        .filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`);
    return `${a.name}: ${parts.length ? parts.join(", ") : "no changes"}`;
}

/** "3 new transactions across 2 accounts." for a run. */
export function runSummary(run) {
    const notes = run.notes?.length ? ` ${run.notes.join(" ")}` : "";
    if (!run.accounts?.length) return notes ? notes.trim() : "Nothing imported.";
    const total = run.accounts.reduce((n, a) => n + a.added, 0);
    // Notes (e.g. a skipped mapping) always show, even when other accounts imported.
    return `${total} new transaction${total === 1 ? "" : "s"} across ${run.accounts.length} account${run.accounts.length === 1 ? "" : "s"}.${notes}`;
}

export async function render(ctx) {
    const [settings, runs, status, unlock] = await Promise.all([api("GET", "/api/settings/sync"), api("GET", "/api/runs"), api("GET", "/api/status"), api("GET", "/api/settings/auto-unlock")]);
    const ready = status.plaidConfigured && status.actualConfigured && status.mappings > 0;

    return h("div", { style: "display:grid;gap:var(--s6)" },
        pageHeader("Sync & history", "plaid2actual imports new transactions on a schedule. You can also import right away."),
        section("Schedule", "Plaid checks your banks for new transactions one to four times a day, so importing more often than every few hours rarely finds more.", card(scheduleForm(ctx, settings, status))),
        section("After a restart", "Imports normally wait for you to log in after plaid2actual restarts, because your password is the only thing that unlocks your saved credentials.", card(autoUnlockForm(ctx, unlock))),
        section("Import now", null, card(importForm(ctx, ready))),
        section("Recent imports", "The last 20 imports, newest first.", runsTable(runs)),
        section("Balance check", [
            "Compares each account's cleared balance in Actual with what your bank reports through Plaid. Plaid's balances can be a few hours old.",
            infoTip("Only cleared transactions in Actual are counted, so uncleared ones (including a starting balance you haven't cleared) are left out. Plaid's current balance normally leaves out pending transactions, but some banks include pending charges for credit cards and loans. Those accounts can show a small mismatch until the charge posts."),
        ], card(balanceCheck(ready))));
}

function scheduleForm(ctx, settings, status) {
    const error = errorSlot();
    const custom = !PRESETS.includes(settings.intervalMinutes);
    const select = h("select", {},
        PRESETS.map((m) => h("option", { value: String(m), selected: m === settings.intervalMinutes }, `Every ${duration(m)}`)),
        h("option", { value: "custom", selected: custom }, "Custom…"));
    const minutes = h("input", { type: "number", min: "15", step: "1", value: String(settings.intervalMinutes), inputmode: "numeric" });
    const minutesField = field({ id: "sync-minutes", label: "Minutes between imports", hint: "At least 15.", control: minutes });
    minutesField.hidden = !custom;
    select.addEventListener("change", () => {
        minutesField.hidden = select.value !== "custom";
        if (select.value !== "custom") minutes.value = select.value;
    });
    const save = h("button", { class: "btn btn--primary", type: "submit" }, "Save schedule");
    const form = h("form", { class: "form" },
        field({ id: "sync-interval", label: "Import", control: select }),
        minutesField,
        status.nextRunAt && h("p", { class: "muted" }, `Next import ${relativeTime(status.nextRunAt)} (${dateTime(status.nextRunAt)}).`),
        error.el,
        h("div", { class: "form__actions" }, save));
    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.clear();
        await busy(save, "Saving…", async () => {
            try {
                const res = await api("PUT", "/api/settings/sync", { intervalMinutes: Number(minutes.value) });
                toast(`Importing every ${duration(res.intervalMinutes)}.`);
                ctx.rerender();
            } catch (err) {
                error.show(err.message);
            }
        });
    });
    return form;
}

/** The opt-in to keep importing after a restart, using an unlock key file you mount in Docker. */
function autoUnlockForm(ctx, unlock) {
    const error = errorSlot();
    const risk = callout(Kind.WARN, h("p", {}, h("strong", {}, "Read this first: "),
        "plaid2actual stores a copy of its encryption key that the unlock key file can open. Anyone who gets both that file and your ",
        h("code", {}, "/config"), " folder can read your Plaid and Actual credentials and bank access tokens. Keep the file out of backups, and out of the same place as ", h("code", {}, "/config"), ". The README explains how."));
    if (unlock.enabled) {
        const off = button("Turn off", async () => {
            error.clear();
            try {
                await api("PUT", "/api/settings/auto-unlock", { enabled: false });
                toast("Imports will wait for a login after a restart again.");
                ctx.rerender();
            } catch (err) {
                error.show(err.message);
            }
        });
        return h("div", { class: "form form--wide" },
            unlock.working
                ? callout(Kind.OK, h("p", {}, "On. After a restart, imports continue without a login. Changing settings still needs your password."))
                : callout(Kind.WARN, h("p", {}, unlock.keyFile === "ok"
                    ? "On, but the unlock key file no longer matches, so after a restart imports will wait for a login. Turn it off and on again to use the new file."
                    : `On, but the unlock key file is ${UNLOCK_FILE_PROBLEMS[unlock.keyFile]}, so after a restart imports will wait for a login.`)),
            error.el,
            h("div", { class: "form__actions" }, off));
    }
    if (unlock.keyFile !== "ok") {
        return h("div", { class: "form form--wide" },
            h("p", { class: "muted" }, unlock.keyFile === "missing"
                ? "Off. To use this, mount an unlock key file in the container as a Docker secret named unlock_key, then restart plaid2actual. The README has the steps."
                : unlock.keyFile === "unreadable"
                    ? "Off. The unlock key file is mounted but plaid2actual can't read it. Check its permissions on the host."
                    : "Off. The unlock key file isn't random enough: replace it with the output of openssl rand -hex 32."));
    }
    const password = h("input", { type: "password", autocomplete: "current-password" });
    const on = h("button", { class: "btn btn--primary", type: "submit" }, "Turn on");
    // The warning above spans the card; the password box stays a normal width.
    const passwordField = field({ id: "unlock-password", label: "Your password", hint: "To confirm it's you.", control: password });
    passwordField.style.maxWidth = "560px";
    const form = h("form", { class: "form form--wide" },
        h("p", { class: "muted" }, "Off. The unlock key file is mounted."),
        risk,
        passwordField,
        error.el,
        h("div", { class: "form__actions" }, on));
    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.clear();
        await busy(on, "Turning on…", async () => {
            try {
                await api("PUT", "/api/settings/auto-unlock", { enabled: true, password: password.value });
                toast("Imports will continue after a restart.");
                ctx.rerender();
            } catch (err) {
                error.show(err.message);
            }
        });
    });
    return form;
}

function importForm(ctx, ready) {
    const error = errorSlot();
    const run = h("button", { class: "btn btn--primary", type: "submit", disabled: !ready }, "Import now");
    const form = h("form", { class: "form form--wide" },
        !ready && callout(Kind.INFO, h("p", {}, "Finish setting up (Plaid, Actual, a linked bank and at least one mapped account) to import.")),
        h("p", { class: "muted" }, "Imports everything new since the last import. Where a bank account's history starts is set by its start date on ", h("a", { href: "#mapping" }, "Account mapping"), "."),
        error.el,
        h("div", { class: "form__actions" }, run));
    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.clear();
        await busy(run, "Importing…", async () => {
            try {
                const result = await api("POST", "/api/import", {});
                toast(result.ok ? `Import finished: ${runSummary(result)}` : "Import finished with errors.", result.ok ? Kind.OK : Kind.DANGER);
                ctx.rerender();
            } catch (err) {
                error.show(err.message);
            }
        });
    });
    return form;
}

function runsTable(runs) {
    if (!runs.length) return card(h("p", { class: "muted" }, "No imports yet."));
    return h("div", { class: "card card--flush" }, h("div", { class: "table-wrap" },
        h("table", {},
            h("thead", {}, h("tr", {}, h("th", {}, "When"), h("th", {}, "Result"), h("th", {}, "Details"))),
            h("tbody", {}, runs.map((run) =>
                h("tr", {},
                    h("td", { title: dateTime(run.at) }, h("div", {}, relativeTime(run.at)), h("div", { class: "muted", style: "font-size:0.82rem" }, run.trigger === "schedule" ? "Scheduled" : "Manual")),
                    h("td", {}, chip(run.ok ? Kind.OK : Kind.DANGER, run.ok ? "Succeeded" : "Errors")),
                    h("td", {},
                        h("div", {}, runSummary(run)),
                        run.accounts?.length > 0 && h("div", { class: "muted num", style: "font-size:0.85rem" },
                            run.accounts.map(accountChanges).join(" · ")),
                        run.errors?.length > 0 && h("ul", { class: "run-errors" }, run.errors.map((e) => h("li", {}, e))))))))));
}

function balanceCheck(ready) {
    const out = h("div", {});
    const btn = h("button", { class: "btn btn--secondary", type: "button", disabled: !ready }, "Check balances");
    btn.addEventListener("click", () =>
        busy(btn, "Checking…", async () => {
            try {
                const rows = await api("POST", "/api/check", {});
                out.replaceChildren(rows.length ? balanceTable(rows) : h("p", { class: "muted" }, "No mapped accounts to check."));
            } catch (err) {
                out.replaceChildren(callout(Kind.DANGER, h("p", {}, err.message)));
            }
        }));
    return h("div", { style: "display:grid;gap:var(--s4)" }, h("div", {}, btn), out);
}

function balanceTable(rows) {
    return h("div", { class: "table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, h("th", {}, "Account"), h("th", { class: "num" }, "Actual"), h("th", { class: "num" }, "Bank (Plaid)"), h("th", { class: "num" }, "Difference"), h("th", {}, ""))),
        h("tbody", {}, rows.map((r) =>
            h("tr", {},
                h("td", {}, h("div", { class: "account__name" }, r.name), h("div", { class: "muted", style: "font-size:0.85rem" }, r.bank)),
                h("td", { class: "num" }, money(r.actual)),
                h("td", { class: "num" }, money(r.plaid)),
                h("td", { class: "num" }, r.diff == null ? "—" : money(r.diff)),
                h("td", {}, r.error ? chip(Kind.DANGER, r.error) : r.match ? chip(Kind.OK, "Matches") : chip(Kind.WARN, "Differs")))))));
}
