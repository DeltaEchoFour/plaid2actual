/** Plaid settings: keys, countries, plan (connection limit), OAuth redirect URI. */
import { h } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { card, field, errorSlot, busy, toast, externalLink } from "../lib/ui.js";

/** The two Plaid plans we offer: how many bank logins (Items) each allows. -1 means no limit. */
export const PLANS = [
    { id: "trial", label: "Trial (10 connections)", limit: 10 },
    { id: "full", label: "Full (unlimited)", limit: -1 },
];

/** The plan for a saved connection limit: unlimited is Full, anything else is Trial. */
export const planFor = (limit) => (limit === -1 ? PLANS[1] : PLANS[0]);

export async function render(ctx) {
    const [s, status] = await Promise.all([api("GET", "/api/settings/plaid"), api("GET", "/api/status")]);
    const error = errorSlot();

    const clientId = h("input", { type: "text", value: s.clientId, autocomplete: "off", spellcheck: "false" });
    const secret = h("input", { type: "password", autocomplete: "new-password", placeholder: s.hasSecret ? "Saved. Leave blank to keep it." : "" });
    const countries = h("input", { type: "text", value: s.countryCodes.join(", "), autocomplete: "off", spellcheck: "false" });
    const plan = h("select", {}, PLANS.map((p) => h("option", { value: p.id, selected: p.id === planFor(s.itemLimit).id }, p.label)));
    const redirect = h("input", { type: "url", value: s.redirectUri, placeholder: "https://", autocomplete: "off" });

    const save = h("button", { class: "btn btn--primary", type: "submit" }, "Save Plaid settings");
    const form = h("form", { class: "form" },
        field({ id: "plaid-client-id", label: "Client ID", control: clientId }),
        field({ id: "plaid-secret", label: "Secret", hint: status.testMode
            ? "Test mode: your Sandbox secret. It's stored encrypted and never shown again."
            : "Your Production secret (not the Sandbox one). It's stored encrypted and never shown again.", control: secret }),
        field({ id: "plaid-countries", label: "Bank countries", hint: "Two-letter codes, separated by commas, e.g. US, CA.", control: countries }),
        field({ id: "plaid-limit", label: "Plaid plan", hint: "Trial allows 10 bank logins, ever. Full has no limit. Only used for warnings.", control: plan }),
        h("details", { class: "advanced", open: Boolean(s.redirectUri) },
            h("summary", {}, "OAuth on phones"),
            field({ id: "plaid-redirect", label: "Redirect URI", hint: "Only needed to link OAuth banks (like Chase) from a phone. Add the same address under Allowed redirect URIs in the Plaid Dashboard.", control: redirect })),
        error.el,
        h("div", { class: "form__actions" }, save));

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        error.clear();
        await busy(save, "Saving…", async () => {
            try {
                await api("PUT", "/api/settings/plaid", {
                    clientId: clientId.value,
                    secret: secret.value,
                    countryCodes: countries.value,
                    itemLimit: PLANS.find((p) => p.id === plan.value).limit,
                    redirectUri: redirect.value,
                });
                toast("Plaid settings saved.");
                ctx.rerender();
            } catch (err) {
                error.show(err.message);
            }
        });
    });

    return h("div", { style: "display:grid;gap:var(--s6)" },
        h("header", { class: "page-header" }, h("div", { class: "page-header__text" },
            h("h1", {}, "Plaid settings"),
            h("p", { class: "page-header__desc" }, "Your keys from ", externalLink("https://dashboard.plaid.com/developers/keys", "Plaid Dashboard → Developers → Keys"), ". plaid2actual uses your own Plaid account and your real banks."))),
        card(form));
}
