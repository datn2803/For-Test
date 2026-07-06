#!/usr/bin/env node
// ── SMOKE RENDER build-time — chạy ĐÚNG lõi RUNTIME prod (lib/render-engine.mjs + Playwright Chromium) ──
//
// Vì sao tồn tại: fail-fast lúc BUILD IMAGE nếu pipeline render (Chromium/fonts/gsap/ffmpeg/tiếng Việt)
// hỏng — thay vì phát hiện lúc render job thật.
//
// Vì sao KHÔNG dùng `npx hyperframes render` + system chromium (bản cũ): 06/07/2026 Debian đẩy
// security-update chromium 150 → bỏ GL egl-gles2 mà CLI cần ("Requested GL implementation not found"
// → browser launch fail → build đỏ OAN, vì runtime thật dùng RENDER_ENGINE=playwright với Chromium
// CỦA PLAYWRIGHT (pin theo package.json, không bị apt update phá). Smoke giờ test đúng đường prod.
//
// Dùng: node scripts/smoke-render.mjs   (exit 0 = pipeline OK; ≠0 = fail build)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderWithPlaywright } from "../lib/render-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMP = path.join(__dirname, "..", "compositions", "animation.html");
const OUT = "/tmp/smoke.mp4";

try {
  await renderWithPlaywright({
    entryHtmlAbs: COMP,
    // hook_keyword có dấu tiếng Việt → smoke luôn kiểm font/diacritics như bản cũ.
    variables: { hook_keyword: "BUILD TEST ố ữ ệ", duration: 2 },
    quality: "draft",
    outFile: OUT,
    fps: 12,
  });
  const size = fs.statSync(OUT).size;
  if (!(size > 10_000)) throw new Error(`smoke.mp4 quá nhỏ (${size} bytes) — render hỏng?`);
  fs.rmSync(OUT, { force: true });
  console.log(`[smoke] OK — render-engine playwright dựng được video (${size} bytes)`);
} catch (e) {
  console.error("[smoke] FAIL — pipeline render hỏng:", e?.message || e);
  process.exit(1);
}
