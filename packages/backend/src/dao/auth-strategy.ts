/* eslint-disable class-methods-use-this */
import * as jwt from "@tsndr/cloudflare-worker-jwt";
import { User } from "@backend/types/schema";

/** Cloudflare Workers reject PBKDF2 with more than 100,000 iterations. */
export const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_PREFIX = "pbkdf2";
const PBKDF2_SALT_BYTES = 16;
const PBKDF2_HASH_BITS = 256;

/** Legacy format: 32 hex salt chars followed by hex SHA-256(salt + password). */
const LEGACY_SALT_LENGTH = 32;

export type PasswordCheck = {
    valid: boolean;
    /** True when the stored hash is valid but should be replaced with the current format. */
    needsRehash: boolean;
};

export class AuthStrategy {
    constructor(private readonly jwtSigningKey: string) {}

    /** Hashes as `pbkdf2$<iterations>$<saltHex>$<hashHex>` (PBKDF2-HMAC-SHA256). */
    async hashPassword(input: string): Promise<string> {
        const salt = new Uint8Array(PBKDF2_SALT_BYTES);
        crypto.getRandomValues(salt);

        const hash = await this.pbkdf2(input, salt, PBKDF2_ITERATIONS);
        return [
            PBKDF2_PREFIX,
            PBKDF2_ITERATIONS,
            this.toHexString(salt),
            this.toHexString(hash),
        ].join("$");
    }

    /** Verifies PBKDF2 and legacy SHA-256 hashes in constant time for the comparison. */
    async checkPassword(hashedPassword: string, password: string): Promise<PasswordCheck> {
        if (hashedPassword.startsWith(`${PBKDF2_PREFIX}$`)) {
            const [, iterationsStr, saltHex, hashHex] = hashedPassword.split("$");
            const iterations = Number(iterationsStr);
            const salt = this.fromHexString(saltHex ?? "");
            const expected = this.fromHexString(hashHex ?? "");
            if (
                !Number.isInteger(iterations) ||
                iterations < 1 ||
                iterations > PBKDF2_ITERATIONS ||
                !salt ||
                !expected ||
                expected.length === 0
            ) {
                return { valid: false, needsRehash: false };
            }
            const computed = await this.pbkdf2(password, salt, iterations, expected.length * 8);
            const valid = this.timingSafeEqual(computed, expected);
            return { valid, needsRehash: valid && iterations < PBKDF2_ITERATIONS };
        }

        // Anything else is read the way the old code read it, so no stored password stops working.
        const legacySalt = hashedPassword.slice(0, LEGACY_SALT_LENGTH);
        const legacyHash = hashedPassword.slice(LEGACY_SALT_LENGTH);
        const computedHash = await this.legacyDigest(legacySalt, password);
        const valid = this.timingSafeEqual(
            new TextEncoder().encode(computedHash),
            new TextEncoder().encode(legacyHash),
        );
        return { valid, needsRehash: valid };
    }

    async verify(authHeader: string | null): Promise<UserToken | undefined> {
        if (!authHeader) {
            return undefined;
        }

        // A malformed token must read as "not signed in", not as a 500.
        try {
            const token = authHeader.replace("Bearer ", "");
            const isValid = await jwt.verify(token, this.jwtSigningKey);
            if (!isValid) {
                return undefined;
            }

            // If token is valid payload should be as well
            const payload = jwt.decode(token);

            return payload.payload as UserToken;
        } catch {
            return undefined;
        }
    }

    async createToken(user: User) {
        const { username } = user;
        const payload: UserToken = {
            sub: username,
            username,
            exp: Math.floor(Date.now() / 1000) + 2 * (60 * 60), // Expires: Now + 2h
        };

        const secret = this.jwtSigningKey;
        return jwt.sign(payload, secret);
    }

    private async pbkdf2(
        password: string,
        salt: Uint8Array<ArrayBuffer>,
        iterations: number,
        bits = PBKDF2_HASH_BITS,
    ): Promise<Uint8Array> {
        const key = await crypto.subtle.importKey(
            "raw",
            new TextEncoder().encode(password),
            "PBKDF2",
            false,
            ["deriveBits"],
        );
        const derived = await crypto.subtle.deriveBits(
            { name: "PBKDF2", hash: "SHA-256", salt, iterations },
            key,
            bits,
        );
        return new Uint8Array(derived);
    }

    private async legacyDigest(salt: string, password: string): Promise<string> {
        const hash = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(salt + password),
        );
        return this.toHexString(new Uint8Array(hash));
    }

    private timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
        if (a.length !== b.length) {
            return false;
        }
        let diff = 0;
        for (let i = 0; i < a.length; i += 1) {
            diff |= a[i] ^ b[i];
        }
        return diff === 0;
    }

    // From: https://stackoverflow.com/questions/34309988/byte-array-to-hex-string-conversion-in-javascript
    private toHexString(byteArray: Uint8Array): string {
        return Array.from(byteArray, (byte) => `0${(byte & 0xff).toString(16)}`.slice(-2)).join("");
    }

    private fromHexString(hex: string): Uint8Array<ArrayBuffer> | undefined {
        if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
            return undefined;
        }
        const bytes = new Uint8Array(hex.length / 2);
        for (let i = 0; i < bytes.length; i += 1) {
            bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        }
        return bytes;
    }
}

export type UserToken = {
    sub: string;
    username: string;
    exp: number;
};
