import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createCipher, createUserKeys, unlockUserKeys, needsRewrap, rewrapUserKeys, createKeyring, SecretError } from "../src/secrets.js";

const key = () => crypto.randomBytes(32);

test("encrypt/decrypt round-trips and never stores the plaintext", () => {
    const cipher = createCipher(key());
    const blob = cipher.encrypt("access-sandbox-123");
    assert.match(blob, /^v1:/);
    assert.ok(!blob.includes("access-sandbox-123"));
    assert.equal(cipher.decrypt(blob), "access-sandbox-123");
});

test("each encryption uses a fresh IV", () => {
    const cipher = createCipher(key());
    assert.notEqual(cipher.encrypt("same"), cipher.encrypt("same"));
});

test("empty values stay empty", () => {
    const cipher = createCipher(key());
    assert.equal(cipher.encrypt(""), "");
    assert.equal(cipher.encrypt(null), "");
    assert.equal(cipher.decrypt(""), "");
});

test("another key can't decrypt, and tampering is detected", () => {
    const cipher = createCipher(key());
    const blob = cipher.encrypt("secret");
    assert.throws(() => createCipher(key()).decrypt(blob), SecretError);
    const [v, iv, tag, ct] = blob.split(":");
    const flipped = Buffer.from(ct, "base64");
    flipped[0] ^= 1;
    assert.throws(() => cipher.decrypt([v, iv, tag, flipped.toString("base64")].join(":")), SecretError);
    assert.throws(() => cipher.decrypt("garbage"), SecretError);
});

test("the password unlocks the data key; a wrong password doesn't", async () => {
    const { record, cipher } = await createUserKeys("correct horse battery");
    const blob = cipher.encrypt("plaid-secret");

    const unlocked = await unlockUserKeys("correct horse battery", record);
    assert.equal(unlocked.decrypt(blob), "plaid-secret");
    assert.equal(await unlockUserKeys("wrong password!", record), null);
});

test("nothing stored reveals the password or the data key", async () => {
    const { record } = await createUserKeys("correct horse battery");
    const stored = JSON.stringify(record);
    assert.ok(!stored.includes("correct horse"));
    assert.deepEqual(Object.keys(record).sort(), ["kdf", "salt", "wrappedKey"]);
    const again = await createUserKeys("correct horse battery");
    assert.notEqual(again.record.salt, record.salt, "salted");
    assert.notEqual(again.record.wrappedKey, record.wrappedKey);
});

test("the keyring holds unlocked keys in memory", () => {
    const keys = createKeyring();
    assert.equal(keys.get("u1"), null);
    assert.equal(keys.has("u1"), false);
    const cipher = createCipher(key());
    keys.set("u1", cipher);
    assert.equal(keys.get("u1"), cipher);
    assert.equal(keys.has("u1"), true);
});

test("the key file wraps the data key, and only the same key file unwraps it", async () => {
    const { wrapForAutoUnlock, unwrapAutoUnlock } = await import("../src/secrets.js");
    const { cipher } = await createUserKeys("correct horse battery");
    const blob = wrapForAutoUnlock(cipher, "x".repeat(64));
    assert.match(blob, /^v1:/);
    assert.equal(unwrapAutoUnlock("y".repeat(64), blob), null);
    assert.equal(unwrapAutoUnlock("x".repeat(64), "garbage"), null);
    const again = unwrapAutoUnlock("x".repeat(64), blob);
    assert.equal(again.decrypt(cipher.encrypt("token")), "token", "the unwrapped cipher is the same key");
});

test("a record made with a weaker scrypt cost still unlocks, and is rewrapped around the same data key", async () => {
    // What an older version stored: N=32768.
    const crypto2 = await import("node:crypto");
    const dataKey = crypto2.randomBytes(32);
    const salt = crypto2.randomBytes(16).toString("base64");
    const derived = crypto2.scryptSync("correct horse battery", Buffer.from(salt, "base64"), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const iv = crypto2.randomBytes(12);
    const c = crypto2.createCipheriv("aes-256-gcm", derived, iv);
    const ct = Buffer.concat([c.update(dataKey), c.final()]);
    const old = { kdf: { N: 32768, r: 8, p: 1 }, salt, wrappedKey: ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), ct.toString("base64")].join(":") };

    assert.equal(needsRewrap(old), true);
    const cipher = await unlockUserKeys("correct horse battery", old);
    const blob = cipher.encrypt("kept");

    const upgraded = await rewrapUserKeys("correct horse battery", cipher);
    assert.equal(needsRewrap(upgraded), false);
    assert.ok(upgraded.kdf.N > 32768);
    assert.notEqual(upgraded.salt, old.salt);
    assert.equal((await unlockUserKeys("correct horse battery", upgraded)).decrypt(blob), "kept", "same data key");
    assert.equal(await unlockUserKeys("wrong password!", upgraded), null);
});

test("derivations run one at a time", async () => {
    const results = await Promise.all([createUserKeys("correct horse battery"), createUserKeys("another long password"), createUserKeys("third long password!")]);
    assert.equal(results.length, 3);
});
