import { NextResponse } from "next/server";
import { z } from "zod";
import { api } from "@/lib/http";
import { allowCommand, CODE_PATTERN, normalizeCode, phoneView, queueCommand, REMOTE_COMMANDS, saveOffer } from "@/lib/teleprompter-remote";

// Used by the phone remote, which does not need to be signed in: knowing the code shown on
// the teleprompter is the permission. It can only send playback commands, read the playback
// state and exchange the WebRTC handshake, never read the script itself.
type Ctx = { params: Promise<{ code: string }> };

async function codeOf(ctx: Ctx) {
  const code = normalizeCode((await ctx.params).code);
  return CODE_PATTERN.test(code) ? code : null;
}
const NOT_FOUND = { error: "This code is not valid or has expired." };

async function handleGET(req: Request, ctx: Ctx) {
  const code = await codeOf(ctx);
  const row = code ? await phoneView(code) : null;
  if (!row) return NextResponse.json(NOT_FOUND, { status: 404 });
  const state = (row.state || {}) as Record<string, unknown>;
  const offerId = new URL(req.url).searchParams.get("offer");
  return NextResponse.json({
    connected: Boolean(row.stateAt && Date.now() - new Date(row.stateAt).getTime() < 6000),
    playing: !!state.playing, open: !!state.open, speed: state.speed ?? null, fontSize: state.fontSize ?? null,
    mirror: !!state.mirror, progress: state.progress ?? 0, title: state.title ?? null,
    answer: offerId && row.answerFor === offerId ? row.answer : null,
  }, { headers: { "cache-control": "no-store" } });
}

const commandSchema = z.object({ command: z.enum(REMOTE_COMMANDS), value: z.number().min(5).max(300).optional() });
const offerSchema = z.object({ offer: z.string().min(10).max(20000), offerId: z.string().regex(/^[a-z0-9]{6,64}$/) });

async function handlePOST(req: Request, ctx: Ctx) {
  const code = await codeOf(ctx);
  if (!code) return NextResponse.json(NOT_FOUND, { status: 404 });
  const body = await req.json();
  const offer = offerSchema.safeParse(body);
  if (offer.success) {
    if (!allowCommand(`offer:${code}`)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    return (await saveOffer(code, offer.data.offerId, offer.data.offer)) ? NextResponse.json({ ok: true }) : NextResponse.json(NOT_FOUND, { status: 404 });
  }
  const parsed = commandSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Unknown command" }, { status: 400 });
  if (!allowCommand(code)) return NextResponse.json({ error: "Too many taps, slow down." }, { status: 429 });
  const id = await queueCommand(code, parsed.data.command, parsed.data.value ?? null);
  return id ? NextResponse.json({ ok: true }) : NextResponse.json(NOT_FOUND, { status: 404 });
}

export const GET = api(handleGET);
export const POST = api(handlePOST);
