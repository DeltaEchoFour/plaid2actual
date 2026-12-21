import crypto from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(crypto.scrypt);

/** Raised when a stored secret can't be decrypted. */
export class SecretError extends Error {
    name = "SecretError";
}

// scrypt cost for new passwords (OWASP's current minimum for scrypt is N=2^17, r=8, p=1: about 128 MiB and a fraction of a second).
// A stored record keeps the cost it was made with, and is upgraded at the next login (needsRewrap).
const KDF = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

function seal(key, plaintext) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

function open(key, blob) {
    const [version, iv, tag, ct] = String(blob).split(":");
    if (version !== "v1" || !iv || !tag || ct === undefined) throw new SecretError("A stored secret is corrupted.");
    try {
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
        decipher.setAuthTag(Buffer.from(tag, "base64"));
        return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]);
    } catch {
        throw new SecretError("Could not decrypt a stored secret.");
    }
}

/**
 * Encrypts and decrypts one user's stored secrets (Plaid secret and access tokens, Actual API key and end-to-end encryption password)
 * with their data key. AES-256-GCM.
 * @param {Buffer} dataKey 32 bytes
 */
export function createCipher(dataKey) {
    const cipher = {
        /** Empty values stay empty so "not set" is visible without decrypting. */
        encrypt(plain) {
            if (plain == null || plain === "") return "";
            return seal(dataKey, Buffer.from(String(plain), "utf8"));
        },
        decrypt(blob) {
            if (!blob) return "";
            return open(dataKey, blob).toString("utf8");
        },
    };
    dataKeys.set(cipher, dataKey);
    return cipher;
}

// The raw data keys stay out of reach of everything but the two auto-unlock functions below.
const dataKeys = new WeakMap();

/** The shortest unlock key file we accept (`openssl rand -hex 32` makes 64 characters). */
export const MIN_UNLOCK_SECRET = 32;

const unlockKey = (secret) => Buffer.from(crypto.hkdfSync("sha256", secret, "plaid2actual", "auto-unlock v1", 32));

/**
 * Wrap a user's data key with the unlock key file's contents, for the opt-in "keep importing after a restart".
 * Whoever has both this blob and the key file can read the user's secrets, so they must live apart.
 */
export function wrapForAutoUnlock(cipher, secret) {
    return seal(unlockKey(secret), dataKeys.get(cipher));
}

/** The user's cipher from a wrapped data key and the unlock key file's contents, or null if they don't match. */
export function unwrapAutoUnlock(secret, blob) {
    try {
        return createCipher(open(unlockKey(secret), blob));
    } catch {
        return null;
    }
}

// One derivation at a time: each takes about 128 MiB, so parallel logins must not pile up in memory.
let derivations = Promise.resolve();
function passwordKey(password, salt, kdf) {
    const run = derivations.then(() => scrypt(password, Buffer.from(salt, "base64"), 32, kdf));
    derivations = run.catch(() => {});
    return run;
}

/**
 * Create a user's keys from their new password: a random data key, stored only wrapped (encrypted) with a
 * key derived from the password. Nothing stored can decrypt anything without the password.
 * @returns {Promise<{record: {kdf: object, salt: string, wrappedKey: string}, cipher: ReturnType<typeof createCipher>}>}
 */
export async function createUserKeys(password) {
    const dataKey = crypto.randomBytes(32);
    const salt = crypto.randomBytes(16).toString("base64");
    const wrappedKey = seal(await passwordKey(password, salt, KDF), dataKey);
    return { record: { kdf: { N: KDF.N, r: KDF.r, p: KDF.p }, salt, wrappedKey }, cipher: createCipher(dataKey) };
}

/** True when a stored record was made with a weaker scrypt cost than new ones get. */
export const needsRewrap = (record) => !(record?.kdf?.N >= KDF.N);

/**
 * The same data key wrapped again with the current scrypt cost and a fresh salt, for a user whose password was just verified.
 * @returns {Promise<{kdf: object, salt: string, wrappedKey: string}>} the new record
 */
export async function rewrapUserKeys(password, cipher) {
    const salt = crypto.randomBytes(16).toString("base64");
    const wrappedKey = seal(await passwordKey(password, salt, KDF), dataKeys.get(cipher));
    return { kdf: { N: KDF.N, r: KDF.r, p: KDF.p }, salt, wrappedKey };
}

/**
 * Unlock a user's data key with their password. Also verifies the password: a wrong one fails the
 * authenticated decryption. Resolves with the user's cipher, or null for a wrong password.
 */
export async function unlockUserKeys(password, { kdf, salt, wrappedKey }) {
    const key = await passwordKey(password, salt, { ...kdf, maxmem: KDF.maxmem });
    try {
        return createCipher(open(key, wrappedKey));
    } catch {
        return null;
    }
}

/**
 * Unlocked data keys, in memory only. A restart forgets them: imports wait until the user logs in again.
 */
export function createKeyring() {
    const keys = new Map();
    return {
        set: (userId, cipher) => keys.set(userId, cipher),
        get: (userId) => keys.get(userId) ?? null,
        has: (userId) => keys.has(userId),
    };
}
