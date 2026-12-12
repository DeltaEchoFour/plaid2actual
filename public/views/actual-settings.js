/** Actual settings: server connection, then the budget to import into. */
import { h, mount } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { pageHeader, section, card, field, errorSlot, busy, toast, callout, confirmDialog, loading, Kind } from "../lib/ui.js";

/**
 * Names for the budget picker. Budgets with the same name get the end of their sync id added, so a deleted and
 * recreated budget can be told apart from the old one.
 * @param {{name: string, value: string}[]} budgets
 * @returns {string[]} one label per budget, in order
 */
export function budgetLabels(budgets) {
    const count = new Map();
    for (const b of budgets) count.set(b.name, (count.get(b.name) ?? 0) + 1);
    return budgets.map((b) => (count.get(b.name) > 1 ? `${b.name} (id ending ${b.value.slice(-6)})` : b.name));
}

/** Whether the saved budget is no longer on the server (an empty list counts: the only budget may be deleted). */
export function budgetGone(savedId, budgets) {
    return Boolean(savedId) && !budgets.some((b) => b.value === savedId);
}

/** Whether the URL typed differs from the saved one (trailing slashes don't count). */
export function serverMoved(saved, typed) {
    return Boolean(saved) && typed.trim().replace(/\/+$/, "") !== saved;
}

export async function render(ctx) {
    const s = await api("GET", "/api/settings/actual");

    return h("div", { style: "display:grid;gap:var(--s6)" },
        pageHeader("Actual settings", "The Actual Budget server and budget that transactions are imported into."),
        section("Server", null, card(serverForm(ctx, s))),
        section("Budget", "Imports go into one budget on your server.", card(s.serverUrl && s.hasApiKey ? budgetPicker(ctx, s) : h("p", { class: "muted" }, "Save your server details first."))));
}

function serverForm(ctx, s) {
    const error = errorSlot();
    const url = h("input", { type: "url", value: s.serverUrl, placeholder: "http://actual_server:5006", autocomplete: "off", spellcheck: "false" });
    const apiKey = h("input", { type: "password", autocomplete: "new-password", spellcheck: "false", placeholder: s.hasApiKey ? "Saved. Leave blank to keep it." : "" });
    const e2e = h("input", { type: "password", autocomplete: "new-password", placeholder: s.hasEncryptionPassword ? "Saved. Leave blank to keep it." : "Only if your budget is end-to-end encrypted" });
    const clearE2e = s.hasEncryptionPassword && h("input", { type: "checkbox", id: "actual-e2e-clear" });

    const clearE2eLabel = clearE2e && h("label", { class: "check", for: "actual-e2e-clear" }, clearE2e, h("span", {}, "Remove the saved encryption password"));
    const note = h("div", {});
    note.hidden = true;
    const save = h("button", { class: "btn btn--primary", type: "submit" }, "Save server");
    const form = h("form", { class: "form" },
        field({ id: "actual-url", label: "Server URL", hint: "As reachable from the plaid2actual container. On the same Docker network, use the service name, e.g. http://actual_server:5006.", control: url }),
        field({ id: "actual-api-key", label: "API key", hint: "In Actual: Settings → General → Security → API keys → Add key. It is shown only once, so paste it here right away. Stored encrypted.", control: apiKey }),
        field({ id: "actual-e2e", label: "End-to-end encryption password", hint: "Leave empty unless you turned on end-to-end encryption in Actual.", control: e2e }),
        clearE2eLabel,
        note,
        error.el,
        h("div", { class: "form__actions" }, save));

    // At a new address the saved secrets don't apply, and a new address or key means choosing the budget again.
    const update = () => {
        const moved = serverMoved(s.serverUrl, url.value);
        apiKey.placeholder = s.hasApiKey && !moved ? "Saved. Leave blank to keep it." : moved ? "Enter a key for the new address" : "";
        e2e.placeholder = !s.hasEncryptionPassword ? "Only if your budget is end-to-end encrypted"
            : moved ? "Enter it again for the new address" : "Saved. Leave blank to keep it.";
        const show = Boolean((moved || apiKey.value) && (s.budgetId || s.previousBudgetId));
        note.hidden = !show; // an empty box would still take a gap in the form
        mount(note, show && callout(Kind.INFO, h("p", {},
            "With a new address or key, you'll choose your budget again after saving. If it's the same budget, your account mappings and import history are kept.")));
    };
    url.addEventListener("input", update);
    apiKey.addEventListener("input", update);

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.clear();
        await busy(save, "Saving…", async () => {
            try {
                const res = await api("PUT", "/api/settings/actual", {
                    serverUrl: url.value,
                    apiKey: apiKey.value,
                    encryptionPassword: e2e.value,
                    clearEncryptionPassword: clearE2e?.checked ?? false,
                });
                toast(res.budgetId ? "Actual server saved." : "Actual server saved. Now choose the budget below.");
                ctx.rerender();
            } catch (err) {
                error.show(err.message);
            }
        });
    });
    return form;
}

function budgetPicker(ctx, s) {
    const wrap = h("div", { style: "display:grid;gap:var(--s4)" });
    const error = errorSlot();

    // The budget chosen now or, after the connection changed, the one chosen before it.
    const lastId = s.budgetId || s.previousBudgetId;
    const lastName = s.budgetName || s.previousBudgetName || lastId;
    const current = s.budgetId
        ? h("p", {}, "Importing into ", h("strong", {}, s.budgetName || s.budgetId), ".")
        : callout(Kind.INFO, h("p", {}, lastId
            ? `Imports are paused until you choose a budget. Choose "${lastName}" again to keep your account mappings and import history.`
            : "Choose the budget to import into."));

    async function load() {
        mount(wrap, current, loading("Connecting to your Actual server…"));
        let budgets;
        try {
            budgets = await api("GET", "/api/actual/budgets");
        } catch (err) {
            mount(wrap, current, callout(Kind.DANGER, h("p", {}, err.message), h("button", { class: "btn btn--secondary", type: "button", onClick: load }, "Try again")));
            return;
        }
        if (!ctx.isCurrent()) return;
        const gone = budgetGone(lastId, budgets);
        if (!budgets.length) {
            mount(wrap, !gone && current,
                callout(Kind.WARN, h("p", {}, gone
                    ? `Your saved budget "${lastName}" wasn't found on the server (it was deleted, or this API key can't see it), and no other budgets are visible. Create one in Actual or check your API key, then try again.`
                    : "This server has no budgets yet. Create one in Actual, then try again.")), h("button", { class: "btn btn--secondary", type: "button", onClick: load }, "Try again"));
            return;
        }
        // The saved budget may be gone (deleted, or deleted and recreated under the same name, which makes a new one).
        const labels = budgetLabels(budgets);
        const select = h("select", {},
            gone && h("option", { value: "", selected: true }, "Choose a budget…"),
            budgets.map((b, i) => h("option", { value: b.value, selected: b.value === lastId }, labels[i])));
        const save = h("button", { class: "btn btn--primary", type: "submit" }, "Use this budget");
        const form = h("form", { class: "form" },
            gone
                ? callout(Kind.WARN, h("p", {}, `Your saved budget "${lastName}" wasn't found on the server (it was deleted, or this API key can't see it), so imports can't open it. If you deleted it and made a new one, choose the new budget; otherwise check your API key. Your account mappings will be cleared and each bank's full history imported into it.`))
                : callout(Kind.OK, h("p", {}, "Connected to your Actual server.")),
            field({ id: "actual-budget", label: "Budget", control: select }),
            error.el,
            h("div", { class: "form__actions" }, save));
        form.addEventListener("submit", async (e) => {
            e.preventDefault();
            error.clear();
            if (!select.value) {
                error.show("Choose a budget.");
                return;
            }
            if (lastId && select.value !== lastId) {
                const ok = await confirmDialog({
                    title: "Switch budget?",
                    body: h("p", {}, "Your account mappings will be cleared, and the next import brings each bank's full history into the new budget."),
                    confirmLabel: "Switch budget",
                });
                if (!ok) return;
            }
            await busy(save, "Saving…", async () => {
                try {
                    const res = await api("PUT", "/api/settings/actual/budget", { budgetId: select.value });
                    toast(`Importing into ${res.budgetName}.`);
                    if (ctx.isCurrent()) ctx.rerender(); // never re-draw another page the user has moved to
                } catch (err) {
                    // The settings changed elsewhere: this list may be the old server's, so load the page again.
                    if (err.status === 412) {
                        toast(err.message, Kind.DANGER);
                        if (ctx.isCurrent()) ctx.rerender();
                        return;
                    }
                    // Still say so if the user has moved on: this form is no longer on screen.
                    if (ctx.isCurrent()) error.show(err.message);
                    else toast(err.message, Kind.DANGER);
                }
            });
        });
        // A budget that's gone isn't being imported into; the warning in the form says so.
        mount(wrap, !gone && current, form);
    }

    load();
    return wrap;
}
