import { OIDC_DEVICE_VERIFICATION_URL } from '../constants/api';

/**
 * The Sinkplane TV ↔ phone protocol on the local network. Native-free on purpose: each app brings its
 * own sockets and Bonjour (the TV serves and advertises, the phone browses and connects).
 *
 * - Discovery: the TV advertises the Bonjour service `_sinkplane._tcp` (its name is the TV's name) with
 *   the TXT record `{ v: '1', id: <the TV's id> }`. The port comes from the advertisement.
 * - Transport: TCP, one exchange per connection. The phone writes one request line, the TV answers
 *   with one response line and closes. A line is a JSON object with `v` (the protocol version), ending
 *   in `\n`, at most `COMPANION_MAX_LINE_LENGTH` characters.
 * - Requests: `status` (the TV's name, whether it is signed in and, while it shows a sign-in code, that
 *   code), `play` (open a post on the TV; only when it is signed in) and `queue` (add a post to the end of
 *   the TV's play queue; only when it is signed in, and only to TVs whose status lists the `queue` feature).
 * - Features: what a TV can do beyond `status` and `play`, listed in its status. Requests are added this way
 *   without a new protocol version: a TV that doesn't list a feature answers its request with `bad-request`.
 * - Nothing secret crosses the network. A signed-out TV shares its OIDC device code, which it already
 *   shows on screen; the phone opens `deviceVerificationUrl(code)` and the user approves the TV's own
 *   sign-in on auth.floatplane.com. Never open a URL that came from the network.
 */

export const COMPANION_PROTOCOL_VERSION = 1;
/** Bonjour type and protocol: `_sinkplane._tcp`. */
export const COMPANION_SERVICE_TYPE = 'sinkplane';
export const COMPANION_SERVICE_PROTOCOL = 'tcp';
/** The port the TV tries first; phones use the advertised one. */
export const COMPANION_PORT = 52817;
export const COMPANION_MAX_LINE_LENGTH = 4096;
/** Longest TV name a phone shows. */
const MAX_NAME_LENGTH = 64;

/** TXT record keys. */
export const COMPANION_TXT_VERSION = 'v';
export const COMPANION_TXT_ID = 'id';

export type CompanionRequest =
  { readonly type: 'status' } | { readonly type: 'play'; readonly postId: string } | { readonly type: 'queue'; readonly postId: string };

/** Requests beyond `status` and `play` that a TV takes (0.3.0+; TVs before it list none). */
export type CompanionFeature = 'queue';

export const COMPANION_FEATURES: readonly CompanionFeature[] = ['queue'];

/** The code a signed-out TV shows (Floatplane's OIDC device flow) and how long it stays valid. */
export interface TvSignInCode {
  readonly userCode: string;
  readonly expiresInSeconds: number;
}

export interface TvStatus {
  readonly type: 'status';
  readonly name: string;
  readonly signedIn: boolean;
  /** The code on screen while the TV is signed out, `null` otherwise (or before it has one). */
  readonly signIn: TvSignInCode | null;
  /** The optional requests this TV takes (empty from TVs that predate features). */
  readonly features: readonly CompanionFeature[];
}

/** `unavailable`: the TV couldn't load that post (not found, not on the TV's account, or no answer). */
export type CompanionErrorCode = 'bad-request' | 'signed-out' | 'unsupported-version' | 'unavailable';

export type CompanionResponse = TvStatus | { readonly type: 'ok' } | { readonly type: 'error'; readonly code: CompanionErrorCode };

export type CompanionMessage = CompanionRequest | CompanionResponse;

export type DecodedRequest = { readonly request: CompanionRequest } | { readonly error: CompanionErrorCode };

type JsonObject = Readonly<Record<string, unknown>>;

const POST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const USER_CODE = /^[A-Z0-9]{4,10}(?:-[A-Z0-9]{4,10})?$/;

/** A Floatplane post id, safe to put in a route. */
export function isCompanionPostId(value: unknown): value is string {
  return typeof value === 'string' && POST_ID.test(value);
}

/** An OIDC device user code as Floatplane's Keycloak issues them (`MKCB-YRWE`). */
export function isDeviceUserCode(value: unknown): value is string {
  return typeof value === 'string' && USER_CODE.test(value);
}

/** Floatplane's device sign-in page with `userCode` filled in. */
export function deviceVerificationUrl(userCode: string): string {
  return `${OIDC_DEVICE_VERIFICATION_URL}?user_code=${encodeURIComponent(userCode)}`;
}

/** One message as a protocol line (JSON plus `\n`). */
export function encodeCompanionMessage(message: CompanionMessage): string {
  return `${JSON.stringify({ v: COMPANION_PROTOCOL_VERSION, ...message })}\n`;
}

function parseObject(line: string): JsonObject | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
  } catch {
    return null;
  }
}

function requestOf(message: JsonObject): CompanionRequest | null {
  if (message.type === 'status') return { type: 'status' };
  if ((message.type === 'play' || message.type === 'queue') && isCompanionPostId(message.postId)) {
    return { type: message.type, postId: message.postId };
  }
  return null;
}

/** A request line as the TV reads it: the request, or the error to answer with. */
export function decodeCompanionRequest(line: string): DecodedRequest {
  const message = parseObject(line);
  if (message === null) return { error: 'bad-request' };
  if (message.v !== COMPANION_PROTOCOL_VERSION) return { error: 'unsupported-version' };
  const request = requestOf(message);
  return request === null ? { error: 'bad-request' } : { request };
}

function signInCodeOf(value: unknown): TvSignInCode | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || value === undefined) return undefined;
  const { userCode, expiresInSeconds } = value as JsonObject;
  if (!isDeviceUserCode(userCode) || typeof expiresInSeconds !== 'number' || !(expiresInSeconds >= 0)) return undefined;
  return { userCode, expiresInSeconds };
}

/** The known features a status lists, once each; unknown ones (from newer TVs) are left out. */
function featuresOf(value: unknown): readonly CompanionFeature[] {
  return Array.isArray(value) ? COMPANION_FEATURES.filter(feature => value.some(item => item === feature)) : [];
}

function statusOf(message: JsonObject): TvStatus | null {
  const { name, signedIn } = message;
  const signIn = signInCodeOf(message.signIn);
  if (typeof name !== 'string' || typeof signedIn !== 'boolean' || signIn === undefined) return null;
  return {
    type: 'status',
    name: name.slice(0, MAX_NAME_LENGTH),
    signedIn,
    signIn: signedIn ? null : signIn,
    features: featuresOf(message.features),
  };
}

const ERROR_CODES: readonly CompanionErrorCode[] = ['bad-request', 'signed-out', 'unsupported-version', 'unavailable'];

function isErrorCode(value: unknown): value is CompanionErrorCode {
  return ERROR_CODES.some(code => code === value);
}

/** A response line as the phone reads it; `null` when it isn't a valid response. */
export function decodeCompanionResponse(line: string): CompanionResponse | null {
  const message = parseObject(line);
  if (message === null || message.v !== COMPANION_PROTOCOL_VERSION) return null;
  if (message.type === 'status') return statusOf(message);
  if (message.type === 'ok') return { type: 'ok' };
  if (message.type === 'error' && isErrorCode(message.code)) return { type: 'error', code: message.code };
  return null;
}

/**
 * Splits a TCP stream into lines: feed it each chunk, it calls `onLine` for every complete line.
 * Returns `false` (and drops what it holds) once a line, complete or not, grows past `maxLength`:
 * close the connection.
 */
export function createLineReader(onLine: (line: string) => void, maxLength = COMPANION_MAX_LINE_LENGTH): (chunk: string) => boolean {
  let pending = '';
  return chunk => {
    pending += chunk;
    let end = pending.indexOf('\n');
    while (end !== -1) {
      if (end > maxLength) {
        pending = '';
        return false;
      }
      const line = pending.slice(0, end).replace(/\r$/, '');
      pending = pending.slice(end + 1);
      onLine(line);
      end = pending.indexOf('\n');
    }
    if (pending.length > maxLength) {
      pending = '';
      return false;
    }
    return true;
  };
}
