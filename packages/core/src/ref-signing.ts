import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ParseError } from "./errors.js";

let key: Uint8Array = randomBytes(32);

/** A key kept between runs lets one run's tokens be opened by the next (the CLI's list, then its download). */
export function setRefSigningKey(value: Uint8Array): void {
  key = value;
}

const mac = (body: string): Buffer => createHmac("sha256", key).update(body).digest();

/**
 * Ref tokens name a portal path that is then requested with the signed-in
 * session, and they pass through the model. The signature is what makes a
 * token one this client issued and not one a document's text talked the model into writing.
 */
export function signRef(json: string): string {
  const body = Buffer.from(json, "utf8").toString("base64url");
  return `${body}.${mac(body).toString("base64url")}`;
}

export function openRef(token: string): string {
  const [body, signature, ...rest] = token.split(".");
  const given = Buffer.from(signature ?? "", "base64url");
  if (!body || rest.length > 0 || given.length !== 32 || !timingSafeEqual(given, mac(body))) {
    throw new ParseError("INVALID_REF", "Ref token was not issued by this client.");
  }
  return Buffer.from(body, "base64url").toString("utf8");
}
