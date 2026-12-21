// Vercel Blob uploads for daniclean. Vercel functions take at most 4.5 MB per request, so the
// browser uploads big PDFs straight to private Blob storage with a short-lived token from here,
// then hands the Python app the blob URL. Blobs expire after a day; the browser also deletes
// its upload when you open another file or leave the page.
import crypto from "node:crypto";
import { handleUpload } from "@vercel/blob/client";
import { del } from "@vercel/blob";

const MAX_MB = Number(process.env.DANICLEAN_MAX_MB || 150);

// Same signed cookie as planclean/web/auth.py: "<expiry>.<hex hmac-sha256(secret, expiry)>"
function signedIn(request) {
  const password = process.env.DANICLEAN_PASSWORD || "";
  if (!password) return true;
  const secret = process.env.DANICLEAN_SECRET
    ? Buffer.from(process.env.DANICLEAN_SECRET)
    : crypto.createHash("sha256").update("daniclean:" + password).digest();
  const cookie = (request.headers.get("cookie") || "").split(";").map((c) => c.trim())
    .find((c) => c.startsWith("daniclean_session="));
  if (!cookie) return false;
  const [exp, mac] = cookie.slice("daniclean_session=".length).split(".");
  if (!/^\d+$/.test(exp || "") || Number(exp) * 1000 < Date.now() || !mac) return false;
  const want = crypto.createHmac("sha256", secret).update(exp).digest("hex");
  return want.length === mac.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac));
}

function ours(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname.endsWith(".blob.vercel-storage.com") && u.pathname.startsWith("/daniclean/");
  } catch { return false; }
}

export async function POST(request) {
  const body = await request.json();
  if (body && body.action === "delete") {
    if (!signedIn(request)) return Response.json({ error: "Please sign in again." }, { status: 401 });
    // the upload, and the runs of pages the app stored it in as well (see planclean/web/app.py)
    const urls = Array.isArray(body.urls) ? body.urls.slice(0, 1000) : [body.url];
    if (!urls.length || !urls.every(ours)) return Response.json({ error: "Not a daniclean upload" }, { status: 400 });
    await del(urls).catch(() => {});
    return Response.json({ ok: true });
  }
  try {
    const result = await handleUpload({
      body,
      request,
      // the browser's token request, with its sign-in cookie (no upload-completed callback needed)
      onBeforeGenerateToken: async (pathname) => {
        if (!signedIn(request)) throw new Error("Please sign in again.");
        // daniclean/parts/ is the app's own copy of an upload in runs of pages: only the server writes there
        if (!pathname.startsWith("daniclean/") || pathname.startsWith("daniclean/parts/")) throw new Error("Bad upload path");
        return {
          allowedContentTypes: ["application/pdf"],
          maximumSizeInBytes: MAX_MB * 1024 * 1024,
          addRandomSuffix: true,
          ttlDays: 1,
        };
      },
    });
    return Response.json(result);
  } catch (err) {
    return Response.json({ error: String(err.message || err) }, { status: 400 });
  }
}
