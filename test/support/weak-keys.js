import crypto from "node:crypto";

/** The stored keys of an account made by an older version, with the weaker scrypt cost (N=32768). */
export function weakKeys(password) {
    const dataKey = crypto.randomBytes(32);
    const salt = crypto.randomBytes(16).toString("base64");
    const derived = crypto.scryptSync(password, Buffer.from(salt, "base64"), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", derived, iv);
    const ct = Buffer.concat([c.update(dataKey), c.final()]);
    return { kdf: { N: 32768, r: 8, p: 1 }, salt, wrappedKey: ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), ct.toString("base64")].join(":") };
}
