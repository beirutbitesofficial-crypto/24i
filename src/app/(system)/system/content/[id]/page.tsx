import { notFound, redirect } from "next/navigation";
import { requirePageUser, hasPermission, assignedClientIds } from "@/lib/auth";
import { db } from "@/lib/db";
import { AppShell } from "@/components/app-shell";
import { Badge, Empty, humanize } from "@/components/ui";
import { ContentWorkflow } from "@/components/content-workflow";
import { RetryPublish } from "@/components/retry-publish";
import { reconcilePublishingAttempts } from "@/lib/publishing";

const statusAr: Record<string, string> = {
  NOT_REQUIRED: "غير مطلوب", DRAFT: "مسودة", WAITING: "بانتظار الموافقة", APPROVED: "موافق عليه", REVISION_REQUESTED: "مطلوب تعديل",
  IDEA: "فكرة", CONTENT_PLAN: "خطة محتوى", PRODUCTION: "إنتاج", UPLOAD: "رفع", WAITING_CLIENT_APPROVAL: "بانتظار موافقة العميل",
  CLIENT_REVIEW: "مراجعة العميل", CAPTION_APPROVED: "الكابشن موافق عليه", READY_TO_SCHEDULE: "جاهز للجدولة", SCHEDULED: "مجدول", PUBLISHED: "منشور",
};

const beirutTime = (date: Date, ar: boolean) =>
  date.toLocaleString(ar ? "ar" : "en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Beirut" });

export default async function ContentDetail({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePageUser();
  if (!hasPermission(user, "content.read")) redirect("/system");
  const ar = user.language === "AR";
  const { id } = await params;

  try {
    await reconcilePublishingAttempts(id);
  } catch {
    // Publishing status checks must never block the content review screen.
  }

  const content = await db.contentItem.findUnique({
    where: { id },
    include: {
      client: true,
      versions: { include: { uploadedBy: true, slides: { orderBy: { position: "asc" } } }, orderBy: { version: "desc" } },
      captions: { orderBy: { version: "desc" } },
      approvals: { include: { notes: true }, orderBy: { createdAt: "desc" } },
      calendar: true,
      publishingAttempts: { include: { socialChannel: true }, orderBy: { createdAt: "asc" } },
    },
  });
  if (!content) notFound();

  const ids = assignedClientIds(user);
  if (ids && !ids.includes(content.clientId)) redirect("/system/content");

  const latestVersion = content.versions[0];
  const latestCaption = content.captions[0];
  const activeFiles = await db.fileObject.findMany({
    where: { contentId: content.id, deletedAt: null },
  });
  const activeFileMap = new Map(activeFiles.map((file) => [file.id, file]));
  const latestFile = latestVersion?.fileId ? activeFileMap.get(latestVersion.fileId) || null : null;
  const slideFileMap = activeFileMap;

  const latestRevision = content.approvals.find((a) => a.state === "REVISION_REQUESTED" && a.notes.length);
  // Editors may upload planned content that has not been assigned yet. The first
  // Editor who uploads it becomes the owner. Once an owner exists, other Editors
  // cannot upload versions to that item.
  const canUpload = hasPermission(user, "content.upload") && (
    user.role.key !== "EDITOR" || !content.ownerId || content.ownerId === user.id
  );
  const storageReady = Boolean(process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY && process.env.S3_BUCKET);
  const isClient = user.role.key === "CLIENT";
  const isCarousel = content.type === "CAROUSEL";
  const isPublished = content.status === "PUBLISHED";
  const reviewResolved = content.status === "REVISION_REQUESTED" || isPublished;
  const latestMediaPurged = Boolean(
    latestVersion && reviewResolved && (
      isCarousel
        ? latestVersion.slides.length > 0 && !latestVersion.slides.some((slide) => activeFileMap.has(slide.fileId))
        : latestVersion.fileId && !latestFile
    )
  );
  const s = (value: string) => ar ? (statusAr[value] || humanize(value)) : humanize(value);

  const workflow = <ContentWorkflow
    contentId={content.id} clientId={content.clientId} currentVersion={latestVersion?.version || 0} currentCaptionVersion={latestCaption?.version || 0}
    canWrite={hasPermission(user, "content.write")} canUpload={canUpload} canApprove={hasPermission(user, "content.approve")} canSchedule={hasPermission(user, "content.schedule")}
    isCarousel={isCarousel} isClient={isClient} isSocialMediaManager={user.role.key === "SOCIAL_MEDIA_MANAGER"} storageReady={storageReady} visualStatus={content.visualStatus} contentStatus={content.status}
    captionText={latestCaption?.caption || null} captionHashtags={latestCaption?.hashtags || null} captionCta={latestCaption?.cta || null} ar={ar}
    scheduledAt={content.calendar?.publishingStatus === "SCHEDULED" ? content.calendar.scheduledAt.toISOString() : null}
  />;

  return <AppShell user={user} title={content.title} kicker={`${content.client.brandName} · ${humanize(content.type)}`}>
    <div className="management-stack">
      {!isClient && <div className="metrics">
        <article><span>{ar ? "الفيديو/التصميم" : "Visual"}</span><b className="metric-text"><Badge value={content.visualStatus} label={s(content.visualStatus)} /></b></article>
        <article><span>{ar ? "الكابشن" : "Caption"}</span><b className="metric-text"><Badge value={content.captionStatus} label={s(content.captionStatus)} /></b></article>
        <article><span>{ar ? "النشر" : "Publishing"}</span><b className="metric-text"><Badge value={content.status} label={s(content.status)} /></b></article>
      </div>}

      <section className="panel content-review-player">
        <div className="section-head">
          <div><span className="eyebrow">{isClient ? (ar ? "معاينة المحتوى" : "CONTENT PREVIEW") : (ar ? "آخر نسخة" : "LATEST VISUAL")}</span><h2>{latestVersion ? (isClient ? (ar ? "شاهد المحتوى قبل الموافقة" : "Preview before approval") : `V${latestVersion.version}`) : (ar ? "بانتظار أول رفع" : "Waiting for first upload")}</h2></div>
          {!isClient && latestVersion && <span className="muted">{ar ? `رفعها ${latestVersion.uploadedBy.name}` : `Uploaded by ${latestVersion.uploadedBy.name}`}</span>}
        </div>

        {latestMediaPurged ? <div className="review-empty">
          <b>{isPublished ? (ar ? "تم النشر ✅" : "Published ✅") : (ar ? "اكتملت المراجعة" : "Review completed")}</b>
          <span>{isPublished
            ? (ar ? "انمحى ملف الميديا من التخزين تلقائياً بعد النشر لتوفير المساحة." : "The media file was removed from storage automatically after publishing, to save space.")
            : (ar ? "تم حذف ملف الميديا تلقائياً بعد قرار العميل لتوفير مساحة التخزين." : "The media file was automatically removed after the client decision to save storage.")}</span>
        </div> : isCarousel && latestVersion?.slides.length ? <div className="carousel-review-grid">
          {latestVersion.slides.map((slide) => {
            const file = slideFileMap.get(slide.fileId);
            if (!file) return <div className="review-empty" key={slide.id}>{ar ? `السلايد ${slide.position + 1} غير متوفر` : `Slide ${slide.position + 1} unavailable`}</div>;
            return <div className="carousel-review-slide" key={slide.id}>
              <span>{ar ? `سلايد ${slide.position + 1}` : `Slide ${slide.position + 1}`}</span>
              {file.mimeType.startsWith("image/") ? <img src={`/api/files/${file.id}/preview`} alt={`${content.title} slide ${slide.position + 1}`} /> : <div className="review-empty">{ar ? "معاينة غير متوفرة" : "Preview unavailable"}</div>}
            </div>;
          })}
        </div> : latestFile ? <div className="review-media-frame">
          {latestFile.mimeType.startsWith("video/") ? <><video controls playsInline preload="metadata" src={`/api/files/${latestFile.id}/preview`} /><a className="media-fallback" href={`/api/files/${latestFile.id}/preview`} target="_blank" rel="noopener">{ar ? "الفيديو ما عم يشتغل؟ افتحه هون" : "Video not playing? Open it here"}</a></> : latestFile.mimeType.startsWith("image/") ? <img src={`/api/files/${latestFile.id}/preview`} alt={content.title} /> : (!isClient ? <a href={`/api/files/${latestFile.id}/download`}>{ar ? "فتح الملف" : "Open uploaded file"}</a> : <div className="review-empty">{ar ? "معاينة غير متوفرة" : "Preview unavailable"}</div>)}
        </div> : <div className="review-empty"><b>{ar ? "ما في ملف مرفوع بعد." : "No visual uploaded yet."}</b><span>{isClient ? (ar ? "رح يوصلك المحتوى هون لما يصير جاهز." : "The content will appear here when it is ready.") : (ar ? "المونتير المعيّن بيرفع أول نسخة من هون." : "The assigned Editor can upload the first version below.")}</span></div>}

        {!isClient && latestVersion?.notes && <div className="feedback-box"><b>{ar ? "ملاحظة المونتير" : "Editor note"}</b><p>{latestVersion.notes}</p></div>}
        {!isClient && content.status === "REVISION_REQUESTED" && latestRevision?.notes.map((note) => <div className="feedback-box revision-feedback" key={note.id}><b>{latestRevision.scope === "VISUAL"
          ? (ar ? "العميل بدّو تعديل عالفيديو/التصميم" : "Client wants changes to the video/design")
          : latestRevision.scope === "CAPTION"
            ? (ar ? "العميل بدّو تعديل عالكابشن/الهاشتاغ" : "Client wants changes to the caption/hashtags")
            : (ar ? "العميل بدّو تعديل عالفيديو والكابشن" : "Client wants changes to the video and caption")}</b><p>{note.body}</p></div>)}
      </section>

      {workflow}

      {!isClient && <>
        <section className="panel">
          <div className="section-head"><div><span className="eyebrow">{ar ? "التفاصيل" : "DETAILS"}</span><h2>{humanize(content.type)}</h2></div><span className="muted">{content.platform.join(" · ")}</span></div>
          {content.calendar?.publishingStatus === "SCHEDULED"
            ? <p>{ar ? "موعد النشر: " : "Publishes at: "}<b>{beirutTime(content.calendar.scheduledAt, ar)}</b></p>
            : <p>{ar ? "موعد النشر: " : "Publishes at: "}<b>{ar ? "فور موافقة العميل" : "Right after client approval"}</b>{content.plannedAt && <small className="muted"> · {ar ? "مخطط لـ " : "planned for "}{content.plannedAt.toLocaleDateString(ar ? "ar" : "en-US", { dateStyle: "medium", timeZone: "Asia/Beirut" })}</small>}</p>}
        </section>

        {content.publishingAttempts.length > 0 && <section className="panel">
          <span className="eyebrow">{ar ? "النشر التلقائي" : "AUTO PUBLISH"}</span>
          <h2>{ar ? "حالة المنصات" : "Platform status"}</h2>
          {content.publishingAttempts.map((attempt) => <div className="approval-line" key={attempt.id}>
            <div>
              <b>{attempt.socialChannel.name || attempt.socialChannel.service}</b>
              <Badge value={attempt.status} />
            </div>
            {attempt.error && <p>{attempt.error}</p>}
          </div>)}
          {content.publishingAttempts.some((attempt) => attempt.status === "FAILED") && ["ADMIN", "MANAGER", "SOCIAL_MEDIA_MANAGER"].includes(user.role.key) && <RetryPublish contentId={content.id} ar={ar} />}
        </section>}

        <section className="panel">
          <span className="eyebrow">{ar ? "آخر كابشن" : "LATEST CAPTION"}</span>
          <h2>{latestCaption ? `V${latestCaption.version}` : (ar ? "بانتظار مدير السوشيال ميديا" : "Waiting for Social Media Manager")}</h2>
          {latestCaption && <><p className="caption-preview">{latestCaption.caption}</p>{latestCaption.hashtags && <p className="muted">{latestCaption.hashtags}</p>}{latestCaption.cta && <p><b>CTA:</b> {latestCaption.cta}</p>}</>}
        </section>

        <section className="panel tablewrap">
          <span className="eyebrow">{ar ? "النسخ" : "VERSIONS"}</span><h2>{ar ? "سجل الإنتاج" : "Production history"}</h2>
          <table><thead><tr><th>{ar ? "النسخة" : "Version"}</th><th>{ar ? "رفعها" : "Uploaded by"}</th><th>{ar ? "التاريخ" : "Date"}</th><th>{ar ? "ملاحظات" : "Notes"}</th><th>{ar ? "الملفات" : "Files"}</th></tr></thead><tbody>
            {content.versions.map((v) => {
              const activeSlides = v.slides.filter((slide) => activeFileMap.has(slide.fileId)).length;
              return <tr key={v.id}><td>V{v.version}</td><td>{v.uploadedBy.name}</td><td className="nowrap">{v.createdAt.toLocaleString(ar ? "ar" : undefined, { dateStyle: "medium", timeStyle: "short" })}</td><td>{v.notes || "—"}</td><td>{v.fileId ? (activeFileMap.has(v.fileId) ? <a href={`/api/files/${v.fileId}/download`}>{ar ? "فتح" : "Open"}</a> : (ar ? "تمت إزالته بعد المراجعة" : "Removed after review")) : v.slides.length ? (activeSlides ? `${activeSlides}/${v.slides.length} ${ar ? "سلايد متوفر" : "slides available"}` : (ar ? "تمت إزالتها بعد المراجعة" : "Removed after review")) : "—"}</td></tr>;
            })}
          </tbody></table>
          {!content.versions.length && <p>{ar ? "ما في نسخ إنتاج بعد." : "No production versions yet."}</p>}
        </section>

        <section className="panel">
          <span className="eyebrow">{ar ? "الملاحظات" : "FEEDBACK"}</span><h2>{ar ? "سجل الموافقات" : "Approval history"}</h2>
          {content.approvals.length ? content.approvals.map((a) => <article className="approval-line" key={a.id}><div><b>{humanize(a.scope)}</b><Badge value={a.state} label={s(a.state)} /></div><small>{a.decidedAt?.toLocaleString() || a.createdAt.toLocaleString()}</small>{a.notes.map((n) => <p key={n.id}>{n.body}</p>)}</article>) : <Empty title={ar ? "ما في نشاط موافقات بعد" : "No approval activity yet"} />}
        </section>
      </>}
    </div>
  </AppShell>;
}
