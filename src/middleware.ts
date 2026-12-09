import { NextResponse, type NextRequest } from "next/server";

// The public website lives at "/" and the agency system at "/system".
// Old system links (bookmarks, saved notifications, installed apps) still work:
// "/tasks" → "/system/tasks", and the old "/website" address → "/".
export function middleware(req: NextRequest) {
  const url = req.nextUrl.clone();
  if (url.pathname === "/website" || url.pathname === "/website/") {
    url.pathname = "/";
    return NextResponse.redirect(url, 308);
  }
  url.pathname = `/system${url.pathname}`;
  return NextResponse.redirect(url, 307);
}

export const config = {
  matcher: [
    "/website",
    "/website/",
    "/(audit|calendar|chat|clients|content|files|finance|meetings|notifications|projects|reports|scripts|settings|shooting|signup|tasks|teleprompter|users)",
    "/(audit|calendar|chat|clients|content|files|finance|meetings|notifications|projects|reports|scripts|settings|shooting|signup|tasks|teleprompter|users)/:path*",
  ],
};
