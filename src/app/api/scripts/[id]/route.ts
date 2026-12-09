import { api } from "@/lib/http";
import { NextResponse } from "next/server";
import { z } from "zod";
import { authorize } from "@/lib/auth";
import { scriptTeamRecipients } from "@/lib/script-team";
import { db } from "@/lib/db";
import { notify } from "@/lib/notifications";

const schema = z.object({
  action: z.enum(["DECIDE", "RESEND"]),
  decision: z.enum(["APPROVED", "REVISION_REQUESTED"]).optional(),
  note: z.string().trim().max(3000).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  body: z.string().trim().min(1).max(20000).optional(),
});

const internalRoles = new Set(["ADMIN", "MANAGER", "SOCIAL_MEDIA_MANAGER"]);

async function handlePATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = schema.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });

  const script = await db.contentItem.findFirst({
    where: { id, platform: { has: "SCRIPT" } },
    include: {
      client: { include: { users: { include: { user: { include: { role: true } } } } } },
      captions: { orderBy: { version: "desc" }, take: 1 },
    },
  });
  if (!script) return NextResponse.json({ error: "Script not found" }, { status: 404 });

  if (parsed.data.action === "RESEND") {
    if (!parsed.data.title || !parsed.data.body) {
      return NextResponse.json({ error: "Title and script body are required" }, { status: 400 });
    }

    const reader = await authorize("content.read", script.clientId);
    if (reader.role.key === "CLIENT") {
      // Clients may edit scripts they wrote themselves; the team is told about the new version.
      if (script.ownerId !== reader.id) return NextResponse.json({ error: "You can only edit scripts you wrote" }, { status: 403 });
      const latest = script.captions[0]?.version || 0;
      await db.$transaction(async (tx) => {
        await tx.captionVersion.create({ data: { contentId: script.id, version: latest + 1, caption: parsed.data.body!, createdById: reader.id } });
        await tx.contentItem.update({ where: { id: script.id }, data: { title: parsed.data.title! } });
        await tx.auditLog.create({ data: { userId: reader.id, action: "SCRIPT_EDITED_BY_CLIENT", entityType: "ContentItem", entityId: script.id, newValue: { title: parsed.data.title!, version: latest + 1 } } });
      });
      const recipients = await scriptTeamRecipients(script.clientId, reader.id);
      if (recipients.length) {
        await notify(recipients, { kind: "TASK", title: "Client updated a script", body: `${script.client.brandName} updated “${parsed.data.title}”.`, deepLink: `/system/scripts#${script.id}` });
      }
      return NextResponse.json({ ok: true });
    }

    const user = await authorize("content.write", script.clientId);
    if (!internalRoles.has(user.role.key)) {
      return NextResponse.json({ error: "Only Admin, Manager or Social Media Manager can resend scripts" }, { status: 403 });
    }

    const latestVersion = script.captions[0]?.version || 0;
    await db.$transaction(async (tx) => {
      await tx.captionVersion.create({
        data: {
          contentId: script.id,
          version: latestVersion + 1,
          caption: parsed.data.body!,
          createdById: user.id,
        },
      });
      await tx.contentItem.update({
        where: { id: script.id },
        data: {
          title: parsed.data.title!,
          status: "WAITING_CLIENT_APPROVAL",
          visualStatus: "NOT_REQUIRED",
          captionStatus: "WAITING",
          ownerId: user.id,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "SCRIPT_REVISED_AND_RESENT",
          entityType: "ContentItem",
          entityId: script.id,
          newValue: { title: parsed.data.title!, version: latestVersion + 1 },
        },
      });
    });

    const clientUserIds = script.client.users
      .filter((link) => link.user.status === "ACTIVE" && link.user.role.key === "CLIENT")
      .map((link) => link.userId);
    if (clientUserIds.length) {
      await notify(clientUserIds, {
        kind: "APPROVAL",
        title: "Revised script ready",
        body: `${user.name} updated “${parsed.data.title}”. Review the new version.`,
        deepLink: `/system/scripts#${script.id}`,
      });
    }

    return NextResponse.json({ ok: true });
  }

  if (!parsed.data.decision) {
    return NextResponse.json({ error: "Decision is required" }, { status: 400 });
  }
  if (parsed.data.decision === "REVISION_REQUESTED" && !parsed.data.note) {
    return NextResponse.json({ error: "Revision note is required" }, { status: 400 });
  }

  const user = await authorize("content.approve", script.clientId);
  if (user.role.key !== "CLIENT") {
    return NextResponse.json({ error: "Only the client can approve or reject a script" }, { status: 403 });
  }
  if (script.status !== "WAITING_CLIENT_APPROVAL" || !script.captions[0]) {
    return NextResponse.json({ error: "This script is not waiting for client approval" }, { status: 409 });
  }

  const decision = parsed.data.decision;
  await db.$transaction(async (tx) => {
    await tx.approval.create({
      data: {
        contentId: script.id,
        captionVersionId: script.captions[0].id,
        reviewerId: user.id,
        scope: "CAPTION",
        state: decision,
        decidedAt: new Date(),
        notes: parsed.data.note
          ? { create: { authorId: user.id, body: parsed.data.note } }
          : undefined,
      },
    });
    await tx.contentItem.update({
      where: { id: script.id },
      data: {
        captionStatus: decision,
        visualStatus: "NOT_REQUIRED",
        status: decision === "APPROVED" ? "APPROVED" : "REVISION_REQUESTED",
      },
    });
    await tx.auditLog.create({
      data: {
        userId: user.id,
        action: decision === "APPROVED" ? "SCRIPT_APPROVED" : "SCRIPT_REVISION_REQUESTED",
        entityType: "ContentItem",
        entityId: script.id,
        newValue: parsed.data.note ? { decision, note: parsed.data.note } : { decision },
      },
    });
  });

  const recipients = [...new Set([
    script.ownerId,
    script.captions[0].createdById,
    ...(await scriptTeamRecipients(script.clientId, user.id)),
  ].filter((recipientId): recipientId is string => !!recipientId && recipientId !== user.id))];

  if (recipients.length) {
    await notify(recipients, {
      kind: decision === "APPROVED" ? "APPROVAL" : "REVISION",
      title: decision === "APPROVED" ? "Script approved by client" : "Client requested script changes",
      body: decision === "APPROVED"
        ? `${script.client.brandName} approved “${script.title}”.`
        : `${script.client.brandName} requested changes on “${script.title}”: ${parsed.data.note}`,
      deepLink: `/system/scripts#${script.id}`,
    });
  }

  return NextResponse.json({ ok: true });
}

export const PATCH = api(handlePATCH);
