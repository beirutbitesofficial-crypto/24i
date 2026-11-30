import { randomInt } from "node:crypto";
import { db } from "./db";
import { ensureTeleprompterRemoteTables } from "./db-upgrades";

export const REMOTE_COMMANDS = ["toggle", "play", "pause", "faster", "slower", "forward", "back", "restart", "bigger", "smaller", "mirror", "speed"] as const;
export type RemoteCommand = (typeof REMOTE_COMMANDS)[number];

// No look-alike characters (0/O, 1/I/L) so a code read off a screen is typed right.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_PATTERN = /^[A-HJ-KM-NP-Z2-9]{6}$/;
const LIFETIME_HOURS = 12;

export const normalizeCode = (code: string) => code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");

export async function createRemote(ownerId: string) {
  await ensureTeleprompterRemoteTables();
  await db.$executeRaw`DELETE FROM "TeleprompterCommand" WHERE "createdAt" < now() - interval '1 day'`;
  await db.$executeRaw`DELETE FROM "TeleprompterRemote" WHERE "createdAt" < now() - interval '1 day'`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    const inserted = await db.$executeRaw`INSERT INTO "TeleprompterRemote" ("code", "ownerId") VALUES (${code}, ${ownerId}) ON CONFLICT DO NOTHING`;
    if (inserted) return code;
  }
  throw new Error("Could not create a remote code");
}


type HostPoll = { ownerId: string; remoteAt: Date | null; offer: string | null; offerId: string | null; answerFor: string | null; commands: { id: number; command: string; value: number | null }[] };

// Everything the teleprompter needs on each poll, in a single round trip to the database.
export async function hostPoll(code: string, after: number) {
  await ensureTeleprompterRemoteTables();
  const rows = await db.$queryRaw<HostPoll[]>`
    SELECT r."ownerId", r."remoteAt", r."offer", r."offerId", r."answerFor",
      COALESCE((SELECT json_agg(json_build_object('id', c."id", 'command', c."command", 'value', c."value") ORDER BY c."id")
                FROM (SELECT * FROM "TeleprompterCommand" WHERE "code" = r."code" AND "id" > ${after} ORDER BY "id" LIMIT 50) c), '[]'::json) AS "commands"
    FROM "TeleprompterRemote" r
    WHERE r."code" = ${code} AND r."createdAt" > now() - make_interval(hours => ${LIFETIME_HOURS}::int)`;
  return rows[0] ?? null;
}

type PhoneView = { state: unknown; stateAt: Date | null; answer: string | null; answerFor: string | null };

// The phone's view (playback state and, while pairing, the WebRTC answer). Also marks the
// phone as seen. One round trip.
export async function phoneView(code: string) {
  await ensureTeleprompterRemoteTables();
  const rows = await db.$queryRaw<PhoneView[]>`
    UPDATE "TeleprompterRemote" SET "remoteAt" = now()
    WHERE "code" = ${code} AND "createdAt" > now() - make_interval(hours => ${LIFETIME_HOURS}::int)
    RETURNING "state", "stateAt", "answer", "answerFor"`;
  return rows[0] ?? null;
}

// Queues a command from the phone. One round trip; null when the code is unknown or expired.
export async function queueCommand(code: string, command: string, value: number | null) {
  await ensureTeleprompterRemoteTables();
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    WITH r AS (
      UPDATE "TeleprompterRemote" SET "remoteAt" = now()
      WHERE "code" = ${code} AND "createdAt" > now() - make_interval(hours => ${LIFETIME_HOURS}::int)
      RETURNING "code")
    INSERT INTO "TeleprompterCommand" ("code", "command", "value") SELECT "code", ${command}, ${value} FROM r RETURNING "id"`;
  return rows[0] ? Number(rows[0].id) : null;
}

// The phone's WebRTC offer; the teleprompter picks it up on its next poll.
export async function saveOffer(code: string, offerId: string, offer: string) {
  await ensureTeleprompterRemoteTables();
  const n = await db.$executeRaw`
    UPDATE "TeleprompterRemote" SET "offer" = ${offer}, "offerId" = ${offerId}, "answer" = NULL, "answerFor" = NULL, "remoteAt" = now()
    WHERE "code" = ${code} AND "createdAt" > now() - make_interval(hours => ${LIFETIME_HOURS}::int)`;
  return n > 0;
}

// Best-effort brake on a phone stuck sending commands (per server process).
const recent = new Map<string, number[]>();
export function allowCommand(code: string) {
  const now = Date.now();
  const list = (recent.get(code) || []).filter((t) => now - t < 10_000);
  if (list.length >= 60) return false;
  list.push(now);
  recent.set(code, list);
  return true;
}
