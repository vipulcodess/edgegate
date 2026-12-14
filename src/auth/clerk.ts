import type { ClerkAuthContext, PlanTier, WorkerEnv } from "../types";
import { normalizePlanTier } from "./plans";

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

interface ClerkOrgClaim {
  id?: string;
  rol?: string;
  slg?: string;
  per?: string;
}

interface JwtClaims {
  sub?: string;
  iss?: string;
  azp?: string;
  sid?: string;
  exp?: number;
  nbf?: number;
  iat?: number;
  org_id?: string;
  org_role?: string;
  org_slug?: string;
  org_plan?: string;
  plan?: string;
  pla?: string;
  o?: ClerkOrgClaim;
  public_metadata?: Record<string, unknown>;
  org_public_metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

interface JwkKey {
  kid?: string;
  kty: string;
  n?: string;
  e?: string;
  alg?: string;
  use?: string;
}

interface CachedJwks {
  keys: JwkKey[];
  expiresAtMs: number;
}

const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const jwksCache = new Map<string, CachedJwks>();

export function clearJwksCache(): void {
  jwksCache.clear();
}

export function isJwtFormat(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((part) => part.length > 0);
}

function decodeBase64UrlBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padding = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padding);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeBase64UrlJson<T>(input: string): T {
  const bytes = decodeBase64UrlBytes(input);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text) as T;
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function importPemPublicKey(pem: string): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    "spki",
    pemToArrayBuffer(pem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
}

async function importJwkPublicKey(jwk: JwkKey): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    "jwk",
    jwk as JsonWebKey,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
}

async function fetchJwksKeys(jwksUrl: string): Promise<JwkKey[]> {
  const now = Date.now();
  const cached = jwksCache.get(jwksUrl);
  if (cached && cached.expiresAtMs > now) {
    return cached.keys;
  }

  const response = await fetch(jwksUrl, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch Clerk JWKS (${response.status})`);
  }
  const body = (await response.json()) as { keys?: JwkKey[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(jwksUrl, { keys, expiresAtMs: now + JWKS_CACHE_TTL_MS });
  return keys;
}

async function resolveVerificationKey(header: JwtHeader, env: WorkerEnv): Promise<CryptoKey> {
  if (env.CLERK_JWT_KEY?.trim()) {
    return await importPemPublicKey(env.CLERK_JWT_KEY.trim());
  }

  const jwksUrl = env.CLERK_JWKS_URL?.trim();
  if (!jwksUrl) {
    throw new Error("Clerk verification not configured (missing CLERK_JWT_KEY or CLERK_JWKS_URL)");
  }

  const keys = await fetchJwksKeys(jwksUrl);
  const matching =
    (header.kid ? keys.find((key) => key.kid === header.kid) : undefined) ??
    keys.find((key) => key.kty === "RSA");
  if (!matching) {
    throw new Error("No matching RSA key found in Clerk JWKS");
  }
  return await importJwkPublicKey(matching);
}

function extractPlanFromClaims(claims: JwtClaims): PlanTier | null {
  const candidates: unknown[] = [
    claims.org_plan,
    claims.plan,
    claims.org_public_metadata?.plan,
    claims.public_metadata?.plan,
  ];
  if (typeof claims.pla === "string") {
    // Clerk Billing "pla" claim can be formatted as "o:pro" or "u:pro"
    const [, suffix] = claims.pla.split(":");
    candidates.push(suffix ?? claims.pla);
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      const normalized = candidate.trim().toLowerCase();
      if (
        normalized === "free" ||
        normalized === "pro" ||
        normalized === "enterprise" ||
        normalized === "starter" ||
        normalized === "growth" ||
        normalized === "team" ||
        normalized === "scale"
      ) {
        return normalizePlanTier(normalized);
      }
    }
  }
  return null;
}

export function isClerkConfigured(env: WorkerEnv): boolean {
  return Boolean(env.CLERK_JWT_KEY?.trim() || env.CLERK_JWKS_URL?.trim());
}

export async function verifyClerkJwt(
  token: string,
  env: WorkerEnv,
  nowMs = Date.now(),
): Promise<ClerkAuthContext> {
  if (!isJwtFormat(token)) {
    throw new Error("Invalid JWT format");
  }

  const [headerPart, payloadPart, signaturePart] = token.split(".");
  let header: JwtHeader;
  let claims: JwtClaims;
  try {
    header = decodeBase64UrlJson<JwtHeader>(headerPart);
    claims = decodeBase64UrlJson<JwtClaims>(payloadPart);
  } catch {
    throw new Error("Malformed JWT header or payload");
  }

  if (header.alg !== "RS256") {
    throw new Error(`Unsupported JWT algorithm: ${header.alg ?? "none"}`);
  }

  const publicKey = await resolveVerificationKey(header, env);
  const signingInput = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  const signatureBytes = decodeBase64UrlBytes(signaturePart);

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    signatureBytes,
    signingInput,
  );
  if (!valid) {
    throw new Error("Invalid Clerk JWT signature");
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  const clockSkewSeconds = 5;

  if (typeof claims.exp !== "number" || nowSeconds >= claims.exp + clockSkewSeconds) {
    throw new Error("Clerk JWT has expired");
  }
  if (typeof claims.nbf === "number" && nowSeconds + clockSkewSeconds < claims.nbf) {
    throw new Error("Clerk JWT is not yet valid");
  }

  const expectedIssuer = env.CLERK_ISSUER?.trim();
  if (expectedIssuer && claims.iss !== expectedIssuer) {
    throw new Error("Clerk JWT issuer mismatch");
  }

  const authorizedPartiesRaw = env.CLERK_AUTHORIZED_PARTIES?.trim();
  if (authorizedPartiesRaw) {
    const allowedParties = authorizedPartiesRaw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (allowedParties.length > 0 && (!claims.azp || !allowedParties.includes(claims.azp))) {
      throw new Error("Clerk JWT authorized party (azp) mismatch");
    }
  }

  if (typeof claims.sub !== "string" || claims.sub.trim().length === 0) {
    throw new Error("Clerk JWT missing sub claim");
  }

  const orgId = claims.org_id?.trim() || claims.o?.id?.trim() || null;
  const orgRole = claims.org_role?.trim() || claims.o?.rol?.trim() || null;
  const orgSlug = claims.org_slug?.trim() || claims.o?.slg?.trim() || null;

  return {
    userId: claims.sub.trim(),
    orgId,
    orgRole,
    orgSlug,
    planTier: extractPlanFromClaims(claims),
    sessionId: typeof claims.sid === "string" ? claims.sid : null,
  };
}

export function extractBearerToken(request: Request): string | null {
  const authHeader = request.headers.get("Authorization")?.trim();
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    const token = match?.[1]?.trim();
    if (token) {
      return token;
    }
  }
  const edgeGateKey = request.headers.get("X-EdgeGate-Api-Key")?.trim();
  return edgeGateKey && edgeGateKey.length > 0 ? edgeGateKey : null;
}

export function deriveTenantIdFromClerk(auth: ClerkAuthContext): string {
  return auth.orgId ? `org:${auth.orgId}` : `user:${auth.userId}`;
}

export function isOrgAdmin(auth: ClerkAuthContext): boolean {
  if (!auth.orgId) {
    return true;
  }
  if (!auth.orgRole) {
    return false;
  }
  const normalized = auth.orgRole.toLowerCase();
  return normalized === "org:admin" || normalized === "admin";
}
