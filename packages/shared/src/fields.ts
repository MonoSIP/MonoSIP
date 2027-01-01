import { z } from "zod";

/**
 * Text kept on one line: names, numbers, hosts. A line break in one of these
 * ends a config or CSV line, and Postgres refuses a NUL in any text value.
 */
export const lineText = (max: number, min = 0) => {
  const text = z
    .string()
    .min(min)
    .max(max)
    .regex(/^[^\x00-\x1f\x7f]*$/, "Control characters and line breaks are not allowed");
  // A required value made of spaces alone shows as an empty row in every list.
  return min > 0 ? text.regex(/\S/, "Must not be blank") : text;
};

/** Free text that may span lines (notes): tab and line breaks only. */
export const freeText = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/, "Control characters are not allowed");

/** Whole number in a range; every integer column is int32. */
export const intRange = (min: number, max: number) => z.number().int().min(min).max(max);

/** Row id (uuid column). */
export const IdSchema = z.guid();

/** True when a JSON value holds a NUL anywhere: jsonb cannot store one. */
export function hasNul(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) return value.some(hasNul);
  if (value && typeof value === "object") {
    return Object.entries(value).some(([k, v]) => k.includes("\u0000") || hasNul(v));
  }
  return false;
}

/**
 * An IPv4 or IPv6 address, or a network in CIDR form (10.0.0.0/8, 2001:db8::/32):
 * what an address allowlist entry may be.
 */
export function isIpOrCidr(value: string): boolean {
  return [z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()].some((s) => s.safeParse(value).success);
}
