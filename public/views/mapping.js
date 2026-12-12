/** Account mapping: which bank account imports into which Actual account, and from which date. */
import { h, mount } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { pageHeader, emptyState, errorSlot, busy, toast, Kind } from "../lib/ui.js";
import { mask, date } from "../lib/format.js";

/**
 * The start date for a bank account moving from a closed or deleted Actual account (`from`) to an open one: the date
 * of the old account's newest bank transaction (manual entries, like the transfer Actual adds on closing, don't
 * count), that day included so late transactions from it aren't lost. Nothing is guessed for a deleted account (its
 * transactions are gone); saving then requires a date. The open account's own dates are only reported
 * (`newerHere`): they may be unrelated, and using them could skip the missed transactions.
 */
export function movedStartDate(from, target) {
    const startDate = from.missing ? "" : (from.lastImportedDate ?? "");
    return { startDate, newerHere: Boolean(target.lastTransactionDate && target.lastTransactionDate > startDate) };
}

/**
 * Banks that already imported, among those of bank accounts this save newly maps (or moves): those accounts only get
 * new transactions until the bank's history is imported again.
 */
export function banksNeedingReimport(previous, next, banks) {
    const before = new Set(Object.values(previous).map((m) => m.plaidAccountId));
    const names = new Set();
    for (const m of Object.values(next)) {
        if (!m || before.has(m.plaidAccountId)) continue;
        const bank = banks.find((b) => b.accounts.some((a) => a.id === m.plaidAccountId));
        if (bank?.imported) names.add(bank.bank);
    }
    return [...names];
}

export async function render(ctx) {
    const status = await api("GET", "/api/status");
    if (!status.plaidConfigured || !status.actualConfigured) {
        return h("div", { style: "display:grid;gap:var(--s6)" },
            pageHeader("Account mapping", "Choose which Actual account each bank account imports into."),
            emptyState("Finish your settings first", "Mapping needs both your Plaid keys and your Actual budget.",
                h("a", { class: "btn btn--primary", href: status.plaidConfigured ? "#actual" : "#plaid" }, status.plaidConfigured ? "Go to Actual settings" : "Go to Plaid settings")));
    }

    // Loading Actual accounts downloads the budget, so it can take a few seconds.
    // The budget these accounts belong to is asked for first, and sent back on save.
    const { budgetId } = await api("GET", "/api/settings/actual");
    const [banks, actualAccounts, mappings] = await Promise.all([
        api("GET", "/api/banks"),
        api("GET", "/api/actual/accounts"),
        api("GET", "/api/mappings"),
    ]);
    const plaidAccounts = banks.banks.flatMap((b) => b.accounts.map((a) => ({ ...a, bank: b.bank })));
    const plaidById = new Map(plaidAccounts.map((a) => [a.id, a]));

    if (!plaidAccounts.length) {
        return h("div", { style: "display:grid;gap:var(--s6)" },
            pageHeader("Account mapping", "Choose which Actual account each bank account imports into."),
            emptyState("No bank accounts yet", "Link a bank first; its accounts will show up here.", h("a", { class: "btn btn--primary", href: "#banks" }, "Go to Banks")));
    }
    // Open accounts, plus closed or deleted ones that are still mapped, so those mappings can be seen and removed.
    const knownIds = new Set(actualAccounts.map((a) => a.id));
    const listed = [
        ...actualAccounts.filter((a) => !a.closed || mappings[a.id]),
        ...Object.keys(mappings).filter((id) => !knownIds.has(id)).map((id) => ({ id, name: "Deleted Actual account", missing: true })),
    ];

    // Only when there's nothing to show at all: closed or deleted mappings still need to be listed so they can be removed.
    if (!listed.length) {
        return h("div", { style: "display:grid;gap:var(--s6)" },
            pageHeader("Account mapping", "Choose which Actual account each bank account imports into."),
            emptyState("No open accounts in this Actual budget", "Create the accounts in Actual (on or off budget), then come back."));
    }

    const error = errorSlot();
    const rows = new Map(); // actual account id → { select, dateInput }

    const tableRows = listed.map((acct) => {
        const saved = mappings[acct.id] ?? null;
        const select = h("select", { "aria-label": `Bank account for ${acct.name}` },
            h("option", { value: "" }, "Not imported"),
            banks.banks.map((b) => b.accounts.length > 0 && h("optgroup", { label: b.bank },
                b.accounts.map((a) => h("option", { value: a.id, selected: saved?.plaidAccountId === a.id }, `${a.name} ${mask(a.mask)}`)))));
        const dateInput = h("input", { type: "date", "aria-label": `Import ${acct.name} from` });
        const startCell = h("td", {});
        rows.set(acct.id, { select, dateInput });

        const latest = acct.lastTransactionDate
            ? `Newest in Actual: ${date(`${acct.lastTransactionDate}T12:00:00`)}`
            : "No transactions in Actual yet";

        /** Show the start date for the bank account currently selected. */
        function renderStart() {
            const chosen = plaidById.get(select.value);
            if (!chosen) {
                mount(startCell, h("span", { class: "muted" }, "—"));
                return;
            }
            if (acct.missing || acct.closed) {
                // Imports skip closed or deleted accounts; the only useful action here is removing the mapping.
                mount(startCell, h("span", { class: "muted" }, "Skipped while the account is " + (acct.missing ? "deleted" : "closed") + ". To import this bank account elsewhere: set this row to Not imported, choose the bank account on an open account's row and check its start date, save, then click Re-import history on the bank."));
                return;
            }
            // Keep the saved date for the same bank account; a new choice starts from the suggestion.
            const keep = saved?.plaidAccountId === chosen.id;
            // Moving a bank account away from a closed or deleted account (see movedStartDate).
            const from = keep ? null : listed.find((a) => (a.closed || a.missing) && mappings[a.id]?.plaidAccountId === chosen.id);
            if (from) {
                const { startDate, newerHere } = movedStartDate(from, acct);
                dateInput.value = startDate;
                dateInput.required = true;
                const old = from.missing ? "the deleted account" : `"${from.name}"`;
                mount(startCell, dateInput, h("div", { class: "field__hint" },
                    from.missing || !startDate
                        ? `Moving from ${old}: enter the date of the last transaction from this bank account that you still have (required). `
                        : `Moving from ${old}: filled in with the date of its newest bank transaction. `,
                    newerHere ? `This account already has transactions up to ${date(`${acct.lastTransactionDate}T12:00:00`)}: if some came from this bank account, a later date avoids duplicating them. ` : "",
                    `After Re-import history, delete any duplicates from that day. A pending transaction left in ${old} can be deleted once its posted version shows up here.`));
                return;
            }
            dateInput.required = false;
            dateInput.value = keep ? (saved.startDate ?? "") : (acct.suggestedStartDate ?? "");
            mount(startCell, dateInput, h("div", { class: "field__hint" }, latest, ". Empty imports all history."));
        }
        select.addEventListener("change", () => {
            renderStart();
            markDuplicates();
        });
        renderStart();

        return h("tr", {},
            h("td", { class: "cell--label" },
                h("span", { class: "account__name" }, acct.name),
                acct.offbudget && h("span", { class: "muted" }, " · off budget"),
                acct.closed && h("span", { class: "muted" }, " · closed")),
            h("td", {}, select),
            startCell);
    });

    function markDuplicates() {
        const counts = new Map();
        for (const { select } of rows.values()) if (select.value) counts.set(select.value, (counts.get(select.value) ?? 0) + 1);
        let dup = false;
        for (const { select } of rows.values()) {
            const isDup = select.value && counts.get(select.value) > 1;
            select.setAttribute("aria-invalid", isDup ? "true" : "false");
            select.style.borderColor = isDup ? "var(--danger)" : "";
            dup ||= isDup;
        }
        error.show(dup ? "Each bank account can import into only one Actual account." : "");
        return !dup;
    }

    const save = h("button", { class: "btn btn--primary", type: "submit" }, "Save mapping");
    const form = h("form", { style: "display:grid;gap:var(--s4)" },
        h("div", { class: "card card--flush" }, h("div", { class: "table-wrap" },
            h("table", { class: "table--top" },
                h("thead", {}, h("tr", {}, h("th", {}, "Actual account"), h("th", {}, "Imports from"), h("th", {}, "Start date"))),
                h("tbody", {}, tableRows)))),
        error.el,
        h("div", { class: "form__actions" }, save));

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!markDuplicates()) return;
        // Every mapped account is listed (closed and deleted ones included), so this is the complete set.
        const body = Object.fromEntries([...rows].map(([id, { select, dateInput }]) => {
            if (!select.value) return [id, null];
            const saved = mappings[id];
            const startDate = dateInput.isConnected ? (dateInput.value || null) : (saved?.startDate ?? null);
            return [id, { plaidAccountId: select.value, startDate }];
        }));
        await busy(save, "Saving…", async () => {
            try {
                await api("PUT", `/api/mappings?budgetId=${encodeURIComponent(budgetId)}`, body);
                const reimport = banksNeedingReimport(mappings, body, banks.banks);
                toast(reimport.length
                    ? `Mapping saved. Newly chosen bank accounts only get new transactions: for their earlier ones, use Re-import history on ${reimport.join(", ")}.`
                    : "Mapping saved. New transactions import on the next run.", reimport.length ? Kind.INFO : Kind.OK);
                ctx.refreshShell();
                ctx.rerender();
            } catch (err) {
                error.show(err.message);
            }
        });
    });

    const mappedIds = new Set(Object.values(mappings).map((m) => m.plaidAccountId));
    const unmapped = plaidAccounts.filter((a) => !mappedIds.has(a.id)).length;
    return h("div", { style: "display:grid;gap:var(--s6)" },
        pageHeader("Account mapping", "Choose which Actual account each bank account imports into, and from which date. Bank accounts that aren't chosen are not imported."),
        h("p", { class: "muted", style: "max-width:70ch" },
            "Only transactions dated on or after the start date are imported, so history you already have isn't imported twice. It's suggested as the day after the account's newest transaction in Actual."),
        unmapped > 0 && h("p", { class: "muted" }, `${unmapped} bank account${unmapped === 1 ? " isn't" : "s aren't"} imported yet.`),
        form);
}
