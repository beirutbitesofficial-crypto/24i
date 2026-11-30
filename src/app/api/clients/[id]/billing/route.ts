import { NextResponse } from "next/server";
import { z } from "zod";
import { api } from "@/lib/http";
import { AuthError, authorize, hasPermission } from "@/lib/auth";
import { db } from "@/lib/db";
import { assignClientPackage, billingInput, BillingError, recordClientPayment, renewClientPackage, wantsPackage } from "@/lib/client-billing";

type Ctx = { params: Promise<{ id: string }> };

const schema = z.discriminatedUnion("action", [
  billingInput.extend({ action: z.literal("assign") }),
  z.object({ action: z.literal("pay"), amount: z.string().trim().regex(/^\d+(\.\d{1,2})?$/).optional() }),
  z.object({ action: z.literal("renew"), payment: z.enum(["UNPAID", "PAID", "PARTIAL"]).default("UNPAID"), amount: z.string().trim().regex(/^\d+(\.\d{1,2})?$/).optional() }),
]);

async function handlePOST(req: Request, { params }: Ctx) {
  const parsed = schema.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid request" }, { status: 400 });
  if (parsed.data.action === "assign" && !wantsPackage(parsed.data)) return NextResponse.json({ error: "Choose a package" }, { status: 400 });
  const { id } = await params;
  const needsPayment = parsed.data.action === "pay" || parsed.data.payment !== "UNPAID";
  const user = await authorize(parsed.data.action === "pay" ? "finance.payments.write" : "packages.write");
  if (parsed.data.action !== "pay" && !hasPermission(user, "finance.invoices.write")) throw new AuthError(403);
  if (needsPayment && !hasPermission(user, "finance.payments.write")) throw new AuthError(403);

  const client = await db.client.findUnique({ where: { id }, select: { id: true } });
  if (!client) return NextResponse.json({ error: "Client not found" }, { status: 404 });

  try {
    const data = parsed.data;
    await db.$transaction(async (tx) => {
      if (data.action === "assign") await assignClientPackage(tx, { clientId: id, billing: data, actorId: user.id });
      else if (data.action === "renew") await renewClientPackage(tx, { clientId: id, payment: data.payment, amount: data.amount, actorId: user.id });
      else await recordClientPayment(tx, id, user.id, data.amount);
    });
  } catch (error) {
    if (error instanceof BillingError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
  return NextResponse.json({ ok: true });
}

export const POST = api(handlePOST);
