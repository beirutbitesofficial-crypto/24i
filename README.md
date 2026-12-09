# 24i Production Agency OS

Production-oriented Next.js/PostgreSQL foundation for agency operations. It includes a relational Prisma domain model, secure cookie sessions with Argon2id passwords, server-side RBAC/client isolation helpers, immutable content versions, separate visual/caption approvals, mandatory revision notes, slide-specific carousel notes, exact decimal payment accounting, append-only financial transactions/audits, push subscriptions, PWA shell and a responsive dashboard.


## Public website (`/`) and system (`/system`)

The public marketing site and the agency system are one app: `24iproduction.com` opens the website and `24iproduction.com/system` opens the system. Website code lives in `src/app/(website)` (its form APIs and booking status page stay under `/website/...`), `src/components/website` and `src/lib/website`; system pages live in `src/app/(system)/system`. `src/middleware.ts` redirects old system links (e.g. `/tasks` → `/system/tasks`) and `/website` → `/`. The website has its own root layout and Tailwind stylesheet, so it never shares CSS with the system. Studio contact details are in `src/lib/website/site.ts`. For the contact and booking forms to send, set `RESEND_API_KEY` + `FORM_TO_EMAIL` (or `FORM_WEBHOOK_URL`); otherwise production submissions return a 503 with a "reach us directly" message.

### Meeting bookings

"Book a meeting" on the website creates a **pending** `MeetingRequest` (table created on first use, see `prisma/migrations/3_meetings`). Admins and Managers get an in-app and push notification and, when the WhatsApp Cloud API is configured, a WhatsApp message on `MEETINGS_WHATSAPP_TO`. They confirm or decline in **/system/meetings**; the client then gets a WhatsApp message (automatically with the Cloud API, otherwise through a one-tap prefilled wa.me link). Clients can follow their request at the status link shown after booking. Slots that are pending or confirmed are hidden from the booking form.

## Local setup

1. Install Node.js 22+, PostgreSQL 16+, and an S3-compatible object store.
2. Copy `.env.example` to `.env` and replace every secret. Generate VAPID keys with `npx web-push generate-vapid-keys`.
3. Run `npm ci`, then `npm run db:migrate` to create the tables and `npm run db:seed` to load roles, permissions and the first admin (`ADMIN_EMAIL` / `ADMIN_PASSWORD`).
4. Run `npm run lint`, `npm test` and `npm run dev`.

`SESSION_SECRET` must be at least 32 characters. On `npm start`, the admin account is created once if it doesn't exist; its password is never overwritten on restart. To recover a lost admin password, start once with `ADMIN_RESET_PASSWORD=true`, then remove it.

Upgrading a database that was created earlier with `prisma db push` (i.e. it already has all tables): mark the existing migrations as applied once, then use `npm run db:migrate` from then on:

```
npx prisma migrate resolve --applied 0_init
npx prisma migrate resolve --applied 1_auto_publishing   # only if the SocialChannel / PublishingAttempt tables already exist
```

Schema changes: edit `prisma/schema.prisma`, run `npx prisma migrate dev --name <change>` and commit the new folder under `prisma/migrations/`.

Production uses `npm run db:migrate`, then `npm run build && npm start`. Terminate TLS at a trusted proxy, enforce HTTPS, set secure secrets through the platform secret manager, and schedule authenticated cron endpoints in the `Asia/Beirut` timezone. Object upload endpoints should issue short-lived, content-type/size constrained presigned URLs; downloads must authorize the file's client scope before issuing a short-lived URL.

## Deployment and operations

- Deploy the web service and worker separately; use managed PostgreSQL with point-in-time recovery and multi-zone storage.
- Nightly encrypted database snapshots, 35-day retention, weekly restore drill. Enable object versioning, lifecycle retention and cross-region replication. Restoration order: database to timestamp, object bucket version, application release; validate row counts and sampled checksums before reopening writes.
- Configure VAPID public/private keys and serve over HTTPS. The service worker handles background push and deep links. iOS requires installation to the home screen and user-granted notification permission.
- Run recurring task expansion, overdue alerts, daily summaries and publishing reminders from a server scheduler, authenticated with `CRON_SECRET`; never from browser timers.
- Financial corrections should create reversal transactions and set `reversedAt`; do not delete payments, expenses, salary payments, transactions or audit logs.

## Security/launch checklist

- Rotate all example secrets; least-privilege database and bucket credentials.
- Add distributed rate limiting at the proxy/Redis layer for login, password reset and upload signing.
- Configure CSP for actual storage/CDN domains, malware scanning, MIME sniff protection and upload quotas.
- Verify RBAC and client isolation tests against a migrated PostgreSQL test database.
- Configure email delivery for password reset, push keys, scheduler, backups, error monitoring and audit retention.
- Complete accessibility, Arabic/RTL, browser/device, load, disaster-recovery and the 42-step acceptance workflow before production launch.

## Scope status

This repository is a working foundation, not a claim that every section of the original specification is complete. Implemented: authentication, role-based access with client scoping, clients, projects, tasks, content workflow with separate visual/caption approvals, file library (S3), calendar, notifications and web push, finance (packages, invoices, payments, expenses, salaries), reports, audit log, settings and an EN/AR (RTL) interface shell. Still to do: password-reset email, scheduled worker routes (recurring tasks, overdue alerts, reminders), full Arabic translation of page content, payment/expense reversal screens, and the automated acceptance suite.
