import { api } from "@/lib/http";
import { NextResponse } from "next/server";
import { enforceRenewals } from "@/lib/client-billing";

// Daily job (optional): renewal reminders and making non-renewed clients Inactive. The same
// check also runs, at most every 10 minutes, whenever someone opens Clients, Finance or Home.
async function handlePOST(req: Request) {
  const expected = process.env.CRON_SECRET;
  if (!expected || req.headers.get("authorization") !== `Bearer ${expected}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json(await enforceRenewals({ force: true }));
}

export const POST = api(handlePOST);
