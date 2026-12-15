import { z } from "zod";

export const CHAT_BATCH = 12;
export const CHAT_PAGE = 32;
export const CHAT_TARGETS = 8;
export const CHAT_CANDIDATE_LIMIT = 160;
export const CHAT_TTL = 30_000;

const id = z.string().min(1).max(128);
const uuid = z.string().uuid();
const path = z.string().max(4096);
const name = path.min(1);
export const chatLocation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("line"), line: z.number().int().positive(), column: z.number().int().positive().nullable() }),
  z.object({ kind: z.literal("range"), startLine: z.number().int().positive(), endLine: z.number().int().positive() }),
]).nullable();
export type ChatLocation = z.infer<typeof chatLocation>;

export const chatCandidate = z.object({ text: name, href: name.optional(), hrefLocation: chatLocation.optional() }).strict();
export type ChatCandidate = z.infer<typeof chatCandidate>;
export type ScanCandidate = ChatCandidate & { scope?: string; cursor?: string };

export function splitLocation(raw: string): { file: string; location: ChatLocation } {
  const hash = /#L([1-9]\d*)(?:-L?([1-9]\d*))?$/u.exec(raw);
  const colon = hash ? null : /:([1-9]\d*)(?::([1-9]\d*))?$/u.exec(raw);
  const suffix = hash ?? colon;
  const first = Number(suffix?.[1]);
  const second = suffix?.[2] === undefined ? null : Number(suffix[2]);
  if (!suffix || (suffix.index === 1 && /^[a-z]:/iu.test(raw)) || !Number.isSafeInteger(first) || (second !== null && !Number.isSafeInteger(second))) {
    return { file: raw.trim(), location: null };
  }
  return {
    file: raw.slice(0, suffix.index).trim(),
    location: hash && second !== null && second >= first
      ? { kind: "range", startLine: first, endLine: second }
      : { kind: "line", line: first, column: colon ? second : null },
  };
}


export const chatTarget = z.object({
  rootId: id, hostId: id, rootPath: name, relativePath: path,
  label: name, isDirectory: z.boolean(), location: chatLocation, context: name.optional(),
});
export type ChatTarget = z.infer<typeof chatTarget>;

const scope = z.object({ id, label: name, hostId: id, rootPath: name });
export const confirmation = z.enum(["found", "missing", "expired", "busy", "unavailable", "error"]);
export type ChatConfirmation = z.infer<typeof confirmation>;

const status = z.enum(["busy", "found", "missing", "native", "partial", "deferred", "unavailable", "error", "expired"]);
export const chatAnswer = z.object({
  status, context: name.optional(), targets: z.array(chatTarget).max(CHAT_TARGETS),
  scopes: z.array(scope).max(64).optional(),
  cursor: uuid.optional(), scopeCursor: uuid.optional(), repair: z.boolean().optional(),
});
export type ChatAnswer = z.infer<typeof chatAnswer>;

const client = z.object({ threadId: id, clientId: uuid, requestId: uuid });
export const chatContract = {
  chatPathContext: { input: z.object({ threadId: id }).strict(), output: z.string().nullable() },
  checkChatPaths: {
    input: client.extend({ candidates: z.array(chatCandidate).min(1).max(CHAT_BATCH) }).strict(),
    output: z.object({ answers: z.array(chatAnswer).max(CHAT_BATCH) }),
  },
  continueChatPath: {
    input: client.extend({ candidate: chatCandidate, scope: id, cursor: uuid.optional() }).strict(),
    output: chatAnswer,
  },
  releaseChatPaths: {
    input: client.strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  confirmChatTarget: {
    input: client.extend({ target: chatTarget }).strict(),
    output: confirmation,
  },
};

export const hostDirEntry = z.object({ name, kind: z.enum(["directory", "file", "other"]) });
export type HostDirEntry = z.infer<typeof hostDirEntry>;
export const hostChatInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("home") }).strict(),
  z.object({ kind: z.literal("stat"), rootPath: name, relativePath: path }).strict(),
  z.object({ kind: z.literal("directory"), rootPath: name, relativePath: path, cursor: uuid.optional(), oneShot: z.literal(true).optional() }).strict(),
]);
export type HostChatInput = z.infer<typeof hostChatInput>;
export const hostChatOutput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("home"), path: name }),
  z.object({ kind: z.literal("stat"), isDirectory: z.boolean().nullable() }),
  z.object({ kind: z.literal("directory"), entries: z.array(hostDirEntry).max(CHAT_PAGE), cursor: uuid.optional() }),
  z.object({ kind: z.enum(["error", "expired"]) }),
]);
export type HostChatOutput = z.infer<typeof hostChatOutput>;
