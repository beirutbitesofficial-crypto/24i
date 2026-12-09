import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "./db";
import { invoiceState, money } from "./money";
import { notify } from "./notifications";

// The agency's standard monthly packages. They are created on first use and can be edited
// or extended from Finance afterwards; existing packages with the same name are left alone.
export const DEFAULT_PACKAGES = [
  { name: "Basic", price: "300", entitlements: { reels: 5, posts: 5 } },
  { name: "Standard", price: "500", entitlements: { reels: 10, posts: 10 } },
  { name: "Premium", price: "700", entitlements: { reels: 12, posts: 14 } },
];

let packagesReady: Promise<void> | null = null;

export function ensureDefaultPackages() {
  packagesReady ??= (async () => {
    const existing = new Set((await db.package.findMany({ select: { name: true } })).map((p) => p.name.toLowerCase()));
    for (const p of DEFAULT_PACKAGES) {
      if (existing.has(p.name.toLowerCase())) continue;
      await db.package.create({ data: { name: p.name, price: money(p.price), interval: "MONTHLY", entitlements: p.entitlements, active: true } });
    }
  })().catch((error) => {
    packagesReady = null;
    throw error;
  });
  return packagesReady;
}

export type PackageOption = { id: string; name: string; price: string; reels: number; posts: number };

export async function packageOptions(): Promise<PackageOption[]> {
  await ensureDefaultPackages();
  const rows = await db.package.findMany({ where: { active: true }, orderBy: { price: "asc" } });
  return rows.map((p) => {
    const e = (p.entitlements || {}) as { reels?: unknown; posts?: unknown };
    return { id: p.id, name: p.name, price: p.price.toFixed(0), reels: Number(e.reels) || 0, posts: Number(e.posts) || 0 };
  });
}

const amount = z.string().trim().regex(/^\d+(\.\d{1,2})?$/, "Enter an amount such as 250 or 250.50");

// What the forms send: a listed package or a custom one, plus how much was paid.
export const billingInput = z.object({
  packageId: z.string().min(1).optional(),
  custom: z.object({
    reels: z.coerce.number().int().min(0).max(1000),
    posts: z.coerce.number().int().min(0).max(1000),
    price: amount.refine((v) => Number(v) > 0, "Price must be greater than zero"),
  }).optional(),
  payment: z.enum(["UNPAID", "PAID", "PARTIAL"]).default("UNPAID"),
  amount: amount.optional(),
});
export type BillingInput = z.infer<typeof billingInput>;

export const wantsPackage = (b: Partial<BillingInput>) => Boolean(b.packageId || b.custom);

const monthLabel = (d: Date) => d.toLocaleDateString("en", { month: "long", year: "numeric" });

const isPackageLine = (description: string) => / package · /.test(description);

// Packages are monthly: each ClientPackage row covers one month from its start date.
export const GRACE_DAYS = 7; // after the month ends without renewal, the client becomes Inactive
export const REMIND_DAYS = 3; // managers are reminded this many days before the month ends
const DAY = 24 * 60 * 60 * 1000;

export function addMonths(date: Date, months: number) {
  const d = new Date(date);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return d;
}

// Puts a client on a package and makes sure this month has exactly one package invoice.
// - First package this month: the current package is closed, the new one opens and this
//   month's invoice is issued.
// - Already billed this month (e.g. fixing a wrong choice): the package and this month's
//   invoice are corrected in place. Extra package invoices from this month are cancelled and
//   their payments moved onto the one that stays, so nothing is billed twice.
// Payment: "PAID" settles the invoice, "PARTIAL" means the client has paid `amount` in total
// for this month, "UNPAID" leaves recorded payments as they are.
// A custom package is saved as its own hidden package so it never shows up in the lists.
export async function assignClientPackage(
  tx: Prisma.TransactionClient,
  { clientId, billing, actorId, method = "Cash" }: { clientId: string; billing: BillingInput; actorId: string; method?: string },
) {
  const pkg = billing.custom
    ? await tx.package.create({ data: { name: "Custom", price: money(billing.custom.price), interval: "MONTHLY", entitlements: { reels: billing.custom.reels, posts: billing.custom.posts }, active: false } })
    : billing.packageId ? await tx.package.findUnique({ where: { id: billing.packageId } }) : null;
  if (!pkg || (!billing.custom && !pkg.active)) throw new BillingError("Package not found", 404);
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const description = `${pkg.name} package · ${monthLabel(now)}`;
  // "This month" is the current package month when it has one, otherwise the calendar month.
  const period = await tx.clientPackage.findFirst({ where: { clientId, startsAt: { lte: now }, endsAt: { gt: now } }, orderBy: { startsAt: "desc" } });

  const thisMonth = (await tx.invoice.findMany({
    where: { clientId, voidedAt: null, issuedAt: period ? { gte: period.startsAt, lt: period.endsAt! } : { gte: monthStart } },
    include: { revenueItems: true, payments: { where: { reversedAt: null } } },
    orderBy: { issuedAt: "desc" },
  })).filter((inv) => inv.revenueItems.some((r) => isPackageLine(r.description)));

  let invoice: { id: string; number: string };
  let assignedId: string;
  let corrected = false;

  if (thisMonth.length) {
    corrected = true;
    const [keep, ...extra] = thisMonth;
    const paidSoFar = thisMonth.reduce((sum, inv) => sum.plus(inv.payments.reduce((s2, p) => s2.plus(p.amount), money(0))), money(0));
    if (paidSoFar.gt(pkg.price)) throw new BillingError(`The client already paid $${paidSoFar.toFixed(2)} this month, more than the new price ($${pkg.price.toFixed(2)}).`, 409);

    for (const inv of extra) {
      await tx.payment.updateMany({ where: { invoiceId: inv.id }, data: { invoiceId: keep.id } });
      await tx.financialTransaction.updateMany({ where: { invoiceId: inv.id, type: "PAYMENT" }, data: { invoiceId: keep.id } });
      await tx.invoice.update({ where: { id: inv.id }, data: { voidedAt: now } });
      await tx.financialTransaction.create({ data: { type: "REVERSAL", amount: inv.total.negated(), invoiceId: inv.id, createdById: actorId, metadata: { reason: "Duplicate package invoice cancelled", mergedInto: keep.number } } });
    }
    const packageLines = keep.revenueItems.filter((r) => isPackageLine(r.description));
    const others = keep.revenueItems.filter((r) => !isPackageLine(r.description)).reduce((sum, r) => sum.plus(r.amount), money(0));
    await tx.revenueItem.deleteMany({ where: { id: { in: packageLines.map((r) => r.id) } } });
    await tx.revenueItem.create({ data: { invoiceId: keep.id, description, amount: pkg.price, kind: "SERVICE" } });
    const total = others.plus(pkg.price);
    if (!total.eq(keep.total)) {
      await tx.financialTransaction.create({ data: { type: "INVOICE", amount: total.minus(keep.total), invoiceId: keep.id, createdById: actorId, metadata: { adjustment: true, reason: "Package changed" } } });
    }
    await tx.invoice.update({ where: { id: keep.id }, data: { total, status: invoiceState(total, paidSoFar).status } });
    invoice = keep;

    const current = await tx.clientPackage.findFirst({ where: { clientId, OR: [{ endsAt: null }, { endsAt: { gt: now } }] }, orderBy: { startsAt: "desc" } });
    if (current) {
      await tx.clientPackage.update({ where: { id: current.id }, data: { packageId: pkg.id, price: pkg.price } });
      await tx.clientPackage.updateMany({ where: { clientId, id: { not: current.id }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] }, data: { endsAt: now } });
      assignedId = current.id;
    } else {
      assignedId = (await tx.clientPackage.create({ data: { clientId, packageId: pkg.id, startsAt: now, endsAt: addMonths(now, 1), price: pkg.price, usage: {} } })).id;
    }
  } else {
    await tx.clientPackage.updateMany({ where: { clientId, OR: [{ endsAt: null }, { endsAt: { gt: now } }] }, data: { endsAt: now } });
    assignedId = (await tx.clientPackage.create({ data: { clientId, packageId: pkg.id, startsAt: now, endsAt: addMonths(now, 1), price: pkg.price, usage: {} } })).id;
    await tx.client.updateMany({ where: { id: clientId, status: "INACTIVE" }, data: { status: "ACTIVE" } });
    const number = `INV-${now.toISOString().slice(0, 10).replaceAll("-", "")}-${randomBytes(4).toString("hex").toUpperCase()}`;
    invoice = await tx.invoice.create({
      data: { clientId, number, total: pkg.price, dueDate: now, status: "UNPAID", revenueItems: { create: { description, amount: pkg.price, kind: "SERVICE" } } },
    });
    await tx.financialTransaction.create({ data: { type: "INVOICE", amount: pkg.price, invoiceId: invoice.id, createdById: actorId } });
  }

  // Bring what is recorded as paid for this month's invoice up to what the user said.
  const fresh = await tx.invoice.findUniqueOrThrow({ where: { id: invoice.id }, include: { payments: { where: { reversedAt: null } } } });
  const alreadyPaid = fresh.payments.reduce((sum, p) => sum.plus(p.amount), money(0));
  const target = billing.payment === "PAID" ? fresh.total : billing.payment === "PARTIAL" ? money(billing.amount || "0") : alreadyPaid;
  if (billing.payment === "PARTIAL" && (target.lte(0) || target.gte(fresh.total))) throw new BillingError(`A partial payment must be more than 0 and less than $${fresh.total.toFixed(0)}`, 400);
  if (target.lt(alreadyPaid)) throw new BillingError(`$${alreadyPaid.toFixed(2)} is already recorded as paid for this month. Enter at least that amount.`, 409);
  const extraPayment = target.minus(alreadyPaid);
  if (extraPayment.gt(0)) await recordPayment(tx, fresh.id, extraPayment, invoiceState(fresh.total, target).status === "PAID" ? "PAID" : "PARTIALLY_PAID", actorId, method);

  await tx.auditLog.create({
    data: {
      userId: actorId,
      action: corrected ? "CLIENT_PACKAGE_CORRECTED" : "CLIENT_PACKAGE_ASSIGNED",
      entityType: "ClientPackage",
      entityId: assignedId,
      newValue: { clientId, package: pkg.name, price: pkg.price.toString(), invoice: invoice.number, payment: billing.payment, paidThisMonth: target.toString(), cancelledInvoices: corrected ? thisMonth.slice(1).map((x) => x.number) : [] },
    },
  });
  return { invoice };
}

async function recordPayment(tx: Prisma.TransactionClient, invoiceId: string, amount: Prisma.Decimal, status: "PAID" | "PARTIALLY_PAID", actorId: string, method: string) {
  await tx.payment.create({ data: { invoiceId, amount, paidAt: new Date(), method, recordedById: actorId } });
  await tx.invoice.update({ where: { id: invoiceId }, data: { status } });
  await tx.financialTransaction.create({ data: { type: "PAYMENT", amount, invoiceId, createdById: actorId } });
}

// Records a payment from the client, oldest open invoice first. Without an amount it
// settles everything that is due.
export async function recordClientPayment(tx: Prisma.TransactionClient, clientId: string, actorId: string, amountText?: string, method = "Cash") {
  const invoices = await tx.invoice.findMany({
    where: { clientId, voidedAt: null, status: { not: "PAID" } },
    include: { payments: { where: { reversedAt: null } } },
    orderBy: { issuedAt: "asc" },
  });
  const open = invoices.map((invoice) => ({ invoice, ...invoiceState(invoice.total, invoice.payments.reduce((s, p) => s.plus(p.amount), money(0))) }));
  const due = open.reduce((s, x) => s.plus(x.remaining), money(0));
  if (due.eq(0)) throw new BillingError("Nothing is due for this client", 409);
  let left = amountText ? money(amountText) : due;
  if (left.lte(0)) throw new BillingError("Enter an amount greater than zero", 400);
  if (left.gt(due)) throw new BillingError(`That is more than the $${due.toFixed(2)} due`, 409);

  const settled = left;
  for (const x of open) {
    if (left.lte(0)) break;
    if (x.remaining.eq(0)) { await tx.invoice.update({ where: { id: x.invoice.id }, data: { status: "PAID" } }); continue; }
    const part = left.gte(x.remaining) ? x.remaining : left;
    await recordPayment(tx, x.invoice.id, part, part.eq(x.remaining) ? "PAID" : "PARTIALLY_PAID", actorId, method);
    left = left.minus(part);
  }
  await tx.auditLog.create({ data: { userId: actorId, action: "PAYMENT_RECORDED", entityType: "Client", entityId: clientId, newValue: { amount: settled.toString(), dueBefore: due.toString() } } });
  return settled;
}

export class BillingError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export type BillingSummary = {
  packageName: string | null;
  reels: number;
  posts: number;
  price: string | null;
  status: "PAID" | "PARTIALLY_PAID" | "UNPAID" | null;
  due: string;
  // Monthly renewal
  periodEnd: string | null; // end of the latest paid-for month (ISO)
  renewal: "none" | "active" | "due" | "expired" | "renewed";
  removeOn: string | null; // when the client becomes Inactive if not renewed (ISO)
};

// Current package and payment state for each client, for the Clients table.
export async function billingSummaries(clientIds: string[]) {
  const now = new Date();
  const [packages, invoices, latest] = await Promise.all([
    db.clientPackage.findMany({
      where: { clientId: { in: clientIds }, startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
      include: { package: true },
      orderBy: { startsAt: "desc" },
    }),
    db.invoice.findMany({ where: { clientId: { in: clientIds }, voidedAt: null }, include: { payments: { where: { reversedAt: null } } } }),
    db.clientPackage.findMany({ where: { clientId: { in: clientIds } }, include: { package: true }, orderBy: [{ endsAt: { sort: "desc", nulls: "first" } }] }),
  ]);
  const result = new Map<string, BillingSummary>();
  for (const id of clientIds) {
    const last = latest.find((p) => p.clientId === id);
    const current = packages.find((p) => p.clientId === id) ?? (last && last.endsAt && last.endsAt <= now ? last : undefined);
    const end = last?.endsAt ?? null;
    const renewal: BillingSummary["renewal"] = !last ? "none"
      : !end ? "active"
      : end <= now ? "expired"
      : last.startsAt > now ? "renewed"
      : end.getTime() - now.getTime() <= REMIND_DAYS * DAY ? "due" : "active";
    const e = (current?.package.entitlements || {}) as { reels?: unknown; posts?: unknown };
    const mine = invoices.filter((i) => i.clientId === id);
    let due = money(0);
    let partlyPaid = false;
    for (const i of mine) {
      const { remaining } = invoiceState(i.total, i.payments.reduce((s, p) => s.plus(p.amount), money(0)));
      due = due.plus(remaining);
      if (remaining.gt(0) && i.payments.length > 0) partlyPaid = true;
    }
    result.set(id, {
      packageName: current?.package.name ?? null,
      reels: Number(e.reels) || 0,
      posts: Number(e.posts) || 0,
      price: current ? current.price.toFixed(0) : null,
      status: !mine.length ? null : due.eq(0) ? "PAID" : partlyPaid ? "PARTIALLY_PAID" : "UNPAID",
      due: due.toFixed(2),
      periodEnd: end ? end.toISOString() : null,
      renewal,
      removeOn: end ? new Date(end.getTime() + GRACE_DAYS * DAY).toISOString() : null,
    });
  }
  return result;
}

// Adds the next month of the client's package (same package and price), issues its invoice and
// records what was paid. Renewing early starts the new month when the current one ends;
// renewing after it lapsed starts it today and brings an Inactive client back to Active.
export async function renewClientPackage(
  tx: Prisma.TransactionClient,
  { clientId, payment, amount, actorId, method = "Cash" }: { clientId: string; payment: BillingInput["payment"]; amount?: string; actorId: string; method?: string },
) {
  const now = new Date();
  const last = await tx.clientPackage.findFirst({ where: { clientId }, include: { package: true }, orderBy: [{ endsAt: { sort: "desc", nulls: "first" } }] });
  if (!last) throw new BillingError("This client has no package to renew. Set a package first.", 409);
  const lastEnd = last.endsAt ?? addMonths(last.startsAt, 1);
  if (last.startsAt > now) throw new BillingError("The next month is already renewed.", 409);
  const start = lastEnd > now ? lastEnd : now;
  const end = addMonths(start, 1);
  const price = last.price;
  const partial = payment === "PARTIAL" ? money(amount || "0") : null;
  if (partial && (partial.lte(0) || partial.gte(price))) throw new BillingError(`A partial payment must be more than 0 and less than $${price.toFixed(0)}`, 400);

  if (!last.endsAt) await tx.clientPackage.update({ where: { id: last.id }, data: { endsAt: lastEnd } });
  const row = await tx.clientPackage.create({ data: { clientId, packageId: last.packageId, startsAt: start, endsAt: end, price, usage: {} } });
  const number = `INV-${start.toISOString().slice(0, 10).replaceAll("-", "")}-${randomBytes(4).toString("hex").toUpperCase()}`;
  const invoice = await tx.invoice.create({
    data: { clientId, number, total: price, issuedAt: start, dueDate: start, status: "UNPAID", revenueItems: { create: { description: `${last.package.name} package · ${monthLabel(start)}`, amount: price, kind: "SERVICE" } } },
  });
  await tx.financialTransaction.create({ data: { type: "INVOICE", amount: price, invoiceId: invoice.id, createdById: actorId } });
  if (payment === "PAID") await recordPayment(tx, invoice.id, price, "PAID", actorId, method);
  else if (partial) await recordPayment(tx, invoice.id, partial, "PARTIALLY_PAID", actorId, method);
  const reactivated = (await tx.client.updateMany({ where: { id: clientId, status: "INACTIVE" }, data: { status: "ACTIVE" } })).count > 0;
  await tx.auditLog.create({
    data: { userId: actorId, action: "CLIENT_PACKAGE_RENEWED", entityType: "ClientPackage", entityId: row.id, newValue: { clientId, package: last.package.name, from: start.toISOString(), to: end.toISOString(), invoice: number, payment, reactivated } },
  });
  return { invoice, start, end, reactivated };
}

// Runs the monthly cycle: reminds managers before a month ends, warns when it has ended, and
// makes clients that did not renew Inactive after the grace period (they keep their login and
// data; renewing brings them back). Throttled per server process; also exposed as a cron job.
let lastCycle = 0;
export async function enforceRenewals({ force = false } = {}) {
  if (!force && Date.now() - lastCycle < 10 * 60 * 1000) return null;
  lastCycle = Date.now();
  const now = new Date();

  // Packages from before monthly renewals were open-ended: give them a month end, the next
  // anniversary of their start date, so nobody is made Inactive on the day this ships.
  const openEnded = await db.clientPackage.findMany({ where: { endsAt: null } });
  for (const p of openEnded) {
    let end = addMonths(p.startsAt, 1);
    for (let i = 2; end <= now && i < 240; i++) end = addMonths(p.startsAt, i);
    await db.clientPackage.update({ where: { id: p.id }, data: { endsAt: end } });
  }

  const rows = await db.clientPackage.findMany({ include: { client: { select: { id: true, brandName: true, status: true } } }, orderBy: { endsAt: "desc" } });
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latest.has(r.clientId)) latest.set(r.clientId, r);

  const staff = (await db.user.findMany({ where: { status: "ACTIVE", role: { key: { in: ["ADMIN", "MANAGER"] } } }, select: { id: true } })).map((u) => u.id);
  const fmt = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Beirut" });
  const once = async (action: string, entityId: string) => {
    if (await db.auditLog.findFirst({ where: { action, entityId }, select: { id: true } })) return false;
    await db.auditLog.create({ data: { action, entityType: "ClientPackage", entityId, newValue: {} } });
    return true;
  };
  let reminded = 0, expired = 0, deactivated = 0;

  for (const p of latest.values()) {
    if (!p.endsAt || p.client.status === "INACTIVE") continue;
    const end = p.endsAt;
    const removeOn = new Date(end.getTime() + GRACE_DAYS * DAY);
    if (now >= removeOn) {
      await db.$transaction([
        db.client.update({ where: { id: p.clientId }, data: { status: "INACTIVE" } }),
        db.auditLog.create({ data: { action: "CLIENT_NOT_RENEWED", entityType: "Client", entityId: p.clientId, newValue: { monthEnded: end.toISOString(), status: "INACTIVE" } } }),
      ]);
      deactivated++;
      if (staff.length) await notify(staff, { kind: "PAYMENT", title: `${p.client.brandName} moved to Inactive`, body: `Their month ended on ${fmt(end)} and was not renewed. Renew from Clients to bring them back.`, deepLink: "/system/clients?show=inactive" });
    } else if (now >= end) {
      if (await once("RENEWAL_EXPIRED", p.id)) {
        expired++;
        if (staff.length) await notify(staff, { kind: "PAYMENT", title: `${p.client.brandName}: month ended, not renewed`, body: `It ended on ${fmt(end)}. If it is not renewed, the client becomes Inactive on ${fmt(removeOn)}.`, deepLink: "/system/clients" });
      }
    } else if (end.getTime() - now.getTime() <= REMIND_DAYS * DAY) {
      if (await once("RENEWAL_REMINDER", p.id)) {
        reminded++;
        if (staff.length) await notify(staff, { kind: "PAYMENT", title: `${p.client.brandName}: renewal due ${fmt(end)}`, body: `Their ${p.price.toFixed(0)}$ month ends on ${fmt(end)}. Renew it from Clients.`, deepLink: "/system/clients" });
      }
    }
  }
  return { normalized: openEnded.length, reminded, expired, deactivated };
}
