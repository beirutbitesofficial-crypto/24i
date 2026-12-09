import { api } from "@/lib/http";
import { NextResponse } from "next/server";
import { z } from "zod";
import { authorize } from "@/lib/auth";
import { db } from "@/lib/db";
import { notify } from "@/lib/notifications";
import { checkFiles } from "@/lib/scope";
import { serializable } from "@/lib/tx";

const schema = z.object({
  fileId: z.string().optional(),
  thumbnailId: z.string().optional(),
  notes: z.string().max(2000).optional(),
  slides: z.array(z.object({ fileId: z.string(), position: z.number().int().min(0) })).max(20).optional(),
  caption: z.string().min(1).max(10000).optional(),
  hashtags: z.string().max(3000).optional(),
  cta: z.string().max(1000).optional(),
});

function assetLabel(type: string) {
  if (["REEL", "TIKTOK", "YOUTUBE_SHORT"].includes(type)) return "Video";
  if (type === "CAROUSEL") return "Carousel";
  if (["STATIC_POST", "FACEBOOK_POST", "LINKEDIN_POST"].includes(type)) return "Post";
  return "Visual";
}

async function handlePOST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = schema.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });

  const content = await db.contentItem.findUnique({
    where: { id },
    include: {
      client: {
        select: {
          brandName: true,
          users: { include: { user: { include: { role: true } } } },
        },
      },
      versions: { orderBy: { version: "desc" }, take: 1 },
      captions: { orderBy: { version: "desc" }, take: 1 },
    },
  });
  if (!content) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const user = await authorize("content.upload", content.clientId);
  if (user.role.key === "EDITOR" && content.ownerId && content.ownerId !== user.id) {
    return NextResponse.json({ error: "Editors can upload only content assigned to them" }, { status: 403 });
  }

  if (content.type === "CAROUSEL" && !parsed.data.slides?.length) {
    return NextResponse.json({ error: "Carousel slides are required" }, { status: 400 });
  }
  if (content.type !== "CAROUSEL" && !parsed.data.fileId) {
    return NextResponse.json({ error: "A visual file is required" }, { status: 400 });
  }

  const sendDirectlyToClient = user.role.key === "SOCIAL_MEDIA_MANAGER";
  if (sendDirectlyToClient && !parsed.data.caption?.trim()) {
    return NextResponse.json(
      { error: "Caption is required when a Social Media Manager uploads content" },
      { status: 400 }
    );
  }

  const positions = parsed.data.slides?.map((x) => x.position) || [];
  if (new Set(positions).size !== positions.length) {
    return NextResponse.json({ error: "Slide positions must be unique" }, { status: 400 });
  }

  const invalidFiles = await checkFiles(
    [parsed.data.fileId, parsed.data.thumbnailId, ...(parsed.data.slides ?? []).map((slide) => slide.fileId)],
    content.clientId,
  );
  if (invalidFiles) return NextResponse.json({ error: invalidFiles }, { status: 400 });

  const version = await serializable(async (tx) => {
    // Version numbers are computed inside the transaction so concurrent uploads cannot collide.
    const [latestVersion, latestCaption] = await Promise.all([
      tx.contentVersion.findFirst({ where: { contentId: id }, orderBy: { version: "desc" }, select: { version: true } }),
      tx.captionVersion.findFirst({ where: { contentId: id }, orderBy: { version: "desc" }, select: { version: true } }),
    ]);
    const row = await tx.contentVersion.create({
      data: {
        contentId: id,
        version: (latestVersion?.version ?? 0) + 1,
        fileId: parsed.data.fileId,
        thumbnailId: parsed.data.thumbnailId,
        notes: parsed.data.notes,
        uploadedById: user.id,
        slides: parsed.data.slides ? { create: parsed.data.slides } : undefined,
      },
    });

    if (sendDirectlyToClient) {
      const caption = await tx.captionVersion.create({
        data: {
          contentId: id,
          version: (latestCaption?.version ?? 0) + 1,
          caption: parsed.data.caption!.trim(),
          hashtags: parsed.data.hashtags,
          cta: parsed.data.cta,
          createdById: user.id,
        },
      });

      await tx.contentItem.update({
        where: { id },
        data: {
          status: "WAITING_CLIENT_APPROVAL",
          visualStatus: "WAITING",
          captionStatus: "WAITING",
        },
      });

      await tx.approval.create({
        data: {
          contentId: id,
          contentVersionId: row.id,
          captionVersionId: caption.id,
          reviewerId: user.id,
          state: "WAITING",
          scope: "ALL",
        },
      });

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CONTENT_PACKAGE_SENT_TO_CLIENT",
          entityType: "ContentItem",
          entityId: id,
          newValue: { visualVersion: row.version, captionVersion: caption.version },
        },
      });
    } else {
      await tx.contentItem.update({
        where: { id },
        data: {
          status: "UPLOAD",
          visualStatus: "DRAFT",
          captionStatus: "DRAFT",
          ...(user.role.key === "EDITOR" && !content.ownerId ? { ownerId: user.id } : {}),
        },
      });
      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: "CONTENT_VERSION_UPLOADED_FOR_COPY",
          entityType: "ContentItem",
          entityId: id,
          newValue: { version: row.version },
        },
      });
    }

    return row;
  });

  if (sendDirectlyToClient) {
    const clientUserIds = content.client.users
      .filter((x) => x.user.role.key === "CLIENT" && x.user.status === "ACTIVE")
      .map((x) => x.userId);

    if (clientUserIds.length) {
      await notify(clientUserIds, {
        kind: "APPROVAL",
        title: "Content ready for approval",
        body: `${user.name} uploaded ${content.title} with the caption. Review it, then approve or request changes.`,
        deepLink: `/system/content/${id}`,
      });
    }
  } else {
    // Prefer Social Media Managers assigned to this client. If none are assigned,
    // fall back to all active SMMs so the handoff never gets lost.
    let socialManagers = await db.user.findMany({
      where: {
        status: "ACTIVE",
        role: { key: "SOCIAL_MEDIA_MANAGER" },
        clientUsers: { some: { clientId: content.clientId } },
      },
      select: { id: true },
    });
    if (!socialManagers.length) {
      socialManagers = await db.user.findMany({
        where: { status: "ACTIVE", role: { key: "SOCIAL_MEDIA_MANAGER" } },
        select: { id: true },
      });
    }

    const recipients = [...new Set(socialManagers.map((x) => x.id).filter((recipientId) => recipientId !== user.id))];
    if (recipients.length) {
      const label = assetLabel(content.type);
      await notify(recipients, {
        kind: "APPROVAL",
        title: `${label} uploaded — check it`,
        body: `${user.name} uploaded ${content.title} for ${content.client.brandName}. Add the caption, then confirm to send it to the client.`,
        deepLink: `/system/content/${id}`,
      });
    }
  }

  return NextResponse.json(version, { status: 201 });
}

export const POST = api(handlePOST);
