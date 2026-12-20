const IPV6_HEXTETS = 8;
const IPV6_PREFIX_HEXTETS = 4;

/**
 * Address used for rate limiting. IPv4 is kept whole. IPv6 is cut to its /64 prefix, since one
 * client normally holds a whole /64 and could otherwise rotate addresses to dodge limits.
 * IPv4-mapped IPv6 (`::ffff:1.2.3.4`) counts as the IPv4 address. Anything that does not parse
 * as an IP is returned unchanged.
 */
export function rateLimitAddress(ip: string): string {
    const trimmed = ip.trim().toLowerCase();
    if (!trimmed.includes(":")) {
        return trimmed;
    }

    // Drop a zone index (`fe80::1%eth0`).
    const address = trimmed.split("%")[0];
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
    if (mapped) {
        return mapped[1];
    }

    const hextets = expandIpv6(address);
    if (!hextets) {
        return trimmed;
    }
    return `${hextets.slice(0, IPV6_PREFIX_HEXTETS).join(":")}::/64`;
}

/** Expands an IPv6 address to eight 4-digit hextets, or `undefined` when it is not valid. */
function expandIpv6(address: string): string[] | undefined {
    const halves = address.split("::");
    if (halves.length > 2) {
        return undefined;
    }
    const compressed = halves.length === 2;
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = compressed && halves[1] ? halves[1].split(":") : [];

    // An embedded IPv4 tail (`64:ff9b::1.2.3.4`) fills two hextets. Only the prefix is kept, so
    // its value does not matter.
    const last = tail.length > 0 ? tail : head;
    if (last.length > 0 && last[last.length - 1].includes(".")) {
        last.splice(last.length - 1, 1, "0", "0");
    }

    const missing = IPV6_HEXTETS - head.length - tail.length;
    if (compressed ? missing < 1 : missing !== 0) {
        return undefined;
    }
    const all = [...head, ...Array<string>(compressed ? missing : 0).fill("0"), ...tail];
    if (!all.every((part) => /^[0-9a-f]{1,4}$/.test(part))) {
        return undefined;
    }
    return all.map((part) => part.padStart(4, "0"));
}
