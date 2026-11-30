import { NextResponse } from "next/server";
import { z } from "zod";
import { api } from "@/lib/http";
import { AuthError, requireUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { hostPoll, normalizeCode } from "@/lib/teleprompter-remote";

type Ctx = { params: Promise<{ code: string }> };

// The teleprompter polls for new commands from the phone (and a pending WebRTC offer).
async function handleGET(req: Request, ctx: Ctx) {
  const user = await requireUser();
  const code = normalizeCode((await ctx.params).code);
  const after = Number(new URL(req.url).searchParams.get("after") || 0) || 0;
  const row = await hostPoll(code, after);
  if (!row) return NextResponse.json({ error: "Expired" }, { status: 404 });
  if (row.ownerId !== user.id) throw new AuthError(403);
  return NextResponse.json({
    commands: row.commands,
    remoteConnected: Boolean(row.remoteAt && Date.now() - new Date(row.remoteAt).getTime() < 6000),
    offer: row.offer && row.offerId && row.offerId !== row.answerFor ? { id: row.offerId, sdp: row.offer } : null,
  }, { headers: { "cache-control": "no-store" } });
}

const stateSchema = z.object({
  playing: z.boolean(),
  open: z.boolean(),
  speed: z.number(),
  fontSize: z.number(),
  mirror: z.boolean(),
  progress: z.number().min(0).max(1),
  title: z.string().max(200).optional(),
});
const answerSchema = z.object({ answer: z.string().min(10).max(20000), answerFor: z.string().min(6).max(64) });

// The teleprompter reports its state (for the phone), or its WebRTC answer. One round trip.
async function handlePUT(req: Request, ctx: Ctx) {
  const user = await requireUser();
  const code = normalizeCode((await ctx.params).code);
  const body = await req.json();
  const answer = answerSchema.safeParse(body);
  let updated: number;
  if (answer.success) {
    updated = await db.$executeRaw`UPDATE "TeleprompterRemote" SET "answer" = ${answer.data.answer}, "answerFor" = ${answer.data.answerFor} WHERE "code" = ${code} AND "ownerId" = ${user.id}`;
  } else {
    const parsed = stateSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json({ error: "Invalid state" }, { status: 400 });
    updated = await db.$executeRaw`UPDATE "TeleprompterRemote" SET "state" = ${JSON.stringify(parsed.data)}::jsonb, "stateAt" = now() WHERE "code" = ${code} AND "ownerId" = ${user.id}`;
  }
  if (!updated) return NextResponse.json({ error: "Expired" }, { status: 404 });
  return NextResponse.json({ ok: true });
}

export const GET = api(handleGET);
export const PUT = api(handlePUT);
