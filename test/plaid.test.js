import { test } from "node:test";
import assert from "node:assert/strict";
import { PlaidError } from "plaid";
import { syncItemTransactions, plaidErrorCode, describeError } from "../src/plaid.js";

const plaidError = (error_code, error_message = "boom") =>
    new PlaidError({ message: error_message, statusCode: 400, body: { error_code, error_message, request_id: "req123" } });

/** Fake PlaidClient whose transactions.sync returns/throws the given steps in order. */
function fakeClient(steps) {
    const calls = [];
    return {
        calls,
        transactions: {
            sync: async (req) => {
                calls.push(req);
                const step = steps.shift();
                if (!step) throw new Error("unexpected extra call");
                if (step instanceof Error) throw step;
                return { accounts: [], transactions_update_status: "HISTORICAL_UPDATE_COMPLETE", ...step };
            },
        },
    };
}

const page = (added, has_more, next_cursor, extra = {}) => ({ added, modified: [], removed: [], has_more, next_cursor, ...extra });

test("follows pagination and returns the final cursor", async () => {
    const client = fakeClient([page([{ transaction_id: "a" }], true, "c1"), page([{ transaction_id: "b" }], false, "c2")]);
    const result = await syncItemTransactions("tok", "c0", client);

    assert.deepEqual(result.added.map((t) => t.transaction_id), ["a", "b"]);
    assert.equal(result.nextCursor, "c2");
    assert.deepEqual(client.calls.map((c) => c.cursor), ["c0", "c1"]);
    assert.ok(client.calls.every((c) => c.access_token === "tok"));
});

test("asks Plaid for the bank's own description on every page", async () => {
    const client = fakeClient([page([], true, "c1"), page([], false, "c2")]);
    await syncItemTransactions("tok", "c0", client);
    assert.equal(client.calls.length, 2);
    assert.ok(client.calls.every((c) => c.options?.include_original_description === true));
});

test("first sync sends no cursor", async () => {
    const client = fakeClient([page([], false, "c1", { transactions_update_status: "NOT_READY" })]);
    const result = await syncItemTransactions("tok", undefined, client);
    assert.equal(client.calls[0].cursor, undefined);
    assert.equal(result.status, "NOT_READY");
});

test("restarts from the original cursor when data changes mid-pagination", async () => {
    const client = fakeClient([
        page([{ transaction_id: "stale" }], true, "c1"),
        plaidError("TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION"),
        page([{ transaction_id: "fresh" }], false, "c9"),
    ]);
    const result = await syncItemTransactions("tok", "c0", client);

    assert.deepEqual(client.calls.map((c) => c.cursor), ["c0", "c1", "c0"]);
    assert.deepEqual(result.added.map((t) => t.transaction_id), ["fresh"], "results from the abandoned loop are discarded");
    assert.equal(result.nextCursor, "c9");
});

test("gives up after repeated mutation errors", async () => {
    const mutation = () => plaidError("TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION");
    const client = fakeClient([mutation(), mutation(), mutation()]);
    await assert.rejects(syncItemTransactions("tok", "c0", client), (e) => plaidErrorCode(e) === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION");
    assert.equal(client.calls.length, 3);
});

test("other errors are not retried", async () => {
    const client = fakeClient([plaidError("ITEM_LOGIN_REQUIRED")]);
    await assert.rejects(syncItemTransactions("tok", "c0", client), (e) => plaidErrorCode(e) === "ITEM_LOGIN_REQUIRED");
    assert.equal(client.calls.length, 1);
});

test("describeError formats Plaid errors and plain errors", () => {
    assert.equal(describeError(plaidError("ITEM_LOGIN_REQUIRED", "login needed")), "ITEM_LOGIN_REQUIRED: login needed (request_id req123)");
    assert.equal(describeError(new Error("plain")), "plain");
    // A secret that doesn't match the selected environment gets a hint.
    const keys = plaidError("INVALID_API_KEYS", "invalid client_id or secret provided");
    assert.match(describeError(keys, "production"), /your Production secret, matching the selected environment/);
    assert.match(describeError(keys, "sandbox"), /your Sandbox secret/);
    assert.doesNotMatch(describeError(keys), /secret, matching/);
    assert.equal(plaidErrorCode(new Error("plain")), undefined);
});

test("the Plaid client refuses an unknown environment instead of falling back to the Sandbox", async () => {
    const { createPlaidClient } = await import("../src/plaid.js");
    for (const env of [undefined, "", "prod", "Production", "development"]) {
        assert.throws(() => createPlaidClient({ env, clientId: "id", secret: "secret" }), /Unknown Plaid environment/, String(env));
    }
});

test("the Plaid client times out stalled requests", async () => {
    const { createPlaidClient } = await import("../src/plaid.js");
    const client = createPlaidClient({ env: "sandbox", clientId: "id", secret: "secret" });
    assert.equal(client._options.timeoutInSeconds, 60);
});
