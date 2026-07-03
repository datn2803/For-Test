#!/usr/bin/env node
// ── QC-GATE v1 — máy chấm điểm video sau render (chạy độc lập, KHÔNG dependency ngoài node+ffmpeg) ──
//
//   node scripts/qc-check.mjs <video.mp4> [--spec reference-spec.json] [--manifest <video>.manifest.json] [--json]
//
// Chấm theo hyperframes-service/reference-spec.json (số đo chuẩn từ VIDEO MẪU: YAVG ~143, 1080×1920@24,
// không frame đen). Mỗi gate: PASS / FAIL / WARN / SKIP. Gate có spec `"mode":"warn"` → vi phạm chỉ WARN.
// Exit code: 0 = pass (kể cả warn) · 1 = có gate FAIL · 2 = lỗi chạy (file hỏng/thiếu ffmpeg).
// Output: bảng người đọc (stderr-safe) + ghi `<video>.qc-report.json`; --json → CHỈ in JSON ra stdout.
//
// Ra đời sau 3 đợt nghiệm thu bắt lỗi bằng MẮT: bản gen tối (97.5 vs mẫu 143), cutaway lệch tông C1
// 34 điểm, ~1s đen cuối video, file cache cũ đội lốt bản mới (không truy được vì thiếu metadata build).

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileP = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── CLI args ──
const argv = process.argv.slice(2);
const videoPath = argv.find((a) => !a.startsWith("--"));
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
};
const asJson = argv.includes("--json");
if (!videoPath) {
  console.error("Cách dùng: node scripts/qc-check.mjs <video.mp4> [--spec reference-spec.json] [--manifest m.json] [--json]");
  process.exit(2);
}
const specPath = flag("spec") || path.join(__dirname, "..", "reference-spec.json");
// manifest: --manifest chỉ định, không có → thử <video>.manifest.json cạnh video.
const manifestPath = flag("manifest") || `${videoPath}.manifest.json`;

// ── helpers ──
const r1 = (x) => Math.round(Number(x) * 10) / 10;
const r2 = (x) => Math.round(Number(x) * 100) / 100;
async function readJson(p) {
  try { return JSON.parse(await fs.readFile(p, "utf8")); } catch { return null; }
}
// Chạy ffmpeg/ffprobe, trả { stdout, stderr } (KHÔNG throw theo exit code — filter print ra stderr).
async function run(bin, args, opts = {}) {
  try {
    const { stdout, stderr } = await execFileP(bin, args, { maxBuffer: 64 * 1024 * 1024, ...opts });
    return { stdout: String(stdout || ""), stderr: String(stderr || "") };
  } catch (e) {
    // ffmpeg exit != 0 vẫn có thể đã in đủ dữ liệu (vd -f null với vài filter) → trả output kèm cờ lỗi.
    return { stdout: String(e?.stdout || ""), stderr: String(e?.stderr || ""), failed: true, error: e?.message };
  }
}

// ── gates: mỗi gate trả { name, status: "PASS"|"FAIL"|"WARN"|"SKIP", detail, measured } ──
// Gate mode: spec mục có "mode":"warn" → vi phạm là WARN thay FAIL (mặc định ngầm = fail).
const gateMode = (specSection) => (specSection && specSection.mode === "warn" ? "WARN" : "FAIL");
const verdict = (violated, mode, detail, measured) => ({ status: violated ? mode : "PASS", detail, measured });

async function main() {
  const spec = await readJson(specPath);
  if (!spec) { console.error(`Không đọc được spec: ${specPath}`); process.exit(2); }
  try { await fs.access(videoPath); } catch { console.error(`Không thấy video: ${videoPath}`); process.exit(2); }
  const manifest = await readJson(manifestPath); // null = không có (toneMatch sẽ SKIP)

  const results = [];
  const add = (name, r) => results.push({ name, ...r });

  // ── 1) Khung: resolution / fps / duration (ffprobe) ──
  const probe = await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", videoPath]);
  let duration = 0, width = 0, height = 0, fps = 0, hasAudio = false;
  try {
    const meta = JSON.parse(probe.stdout);
    const v = (meta.streams || []).find((s) => s.codec_type === "video");
    hasAudio = (meta.streams || []).some((s) => s.codec_type === "audio");
    width = v?.width || 0; height = v?.height || 0;
    const [num, den] = String(v?.r_frame_rate || "0/1").split("/").map(Number);
    fps = den ? num / den : 0;
    duration = Number(meta.format?.duration) || 0;
  } catch { console.error("ffprobe không đọc được file (video hỏng?)"); process.exit(2); }

  {
    const s = spec.video || {};
    const bad = (s.width && width !== s.width) || (s.height && height !== s.height) || (s.fps && Math.abs(fps - s.fps) > 0.6);
    add("video-format", verdict(!!bad, gateMode(s),
      `res=${width}x${height} fps=${r2(fps)} (spec ${s.width}x${s.height}@${s.fps})`,
      { width, height, fps: r2(fps) }));
  }
  {
    const s = spec.duration || {};
    const [lo, hi] = s.range || [0, Infinity];
    add("duration", verdict(duration < lo || duration > hi, gateMode(s),
      `duration=${r1(duration)}s (spec ${lo}-${hi}s)`, { durationSec: r1(duration) }));
  }

  // ── 2) Sáng tổng + theo thời gian (signalstats từng frame → YAVG) ──
  {
    const s = spec.brightness || {};
    const st = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", videoPath,
      "-vf", "signalstats,metadata=print:file=-", "-an", "-f", "null", "-"]);
    // metadata=print:file=- in ra STDOUT: "frame:N pts:… pts_time:T" rồi "lavfi.signalstats.YAVG=…"
    const frames = [];
    let curT = 0;
    for (const line of st.stdout.split("\n")) {
      const mT = line.match(/pts_time:([0-9.]+)/);
      if (mT) { curT = Number(mT[1]); continue; }
      const mY = line.match(/lavfi\.signalstats\.YAVG=([0-9.]+)/);
      if (mY) frames.push({ t: curT, y: Number(mY[1]) });
    }
    if (!frames.length) {
      add("brightness", { status: "SKIP", detail: "không đọc được signalstats", measured: {} });
      add("brightness-dark-run", { status: "SKIP", detail: "không đọc được signalstats", measured: {} });
    } else {
      const mean = frames.reduce((a, f) => a + f.y, 0) / frames.length;
      const lo = (s.targetYAVG || 143) - (s.tolerance || 12);
      const hi = (s.targetYAVG || 143) + (s.tolerance || 12);
      add("brightness", verdict(mean < lo || mean > hi, gateMode(s),
        `YAVG trung bình=${r1(mean)} (đích ${s.targetYAVG}±${s.tolerance} → [${lo},${hi}])`, { meanYAVG: r1(mean) }));
      // đoạn TỐI kéo dài: run liên tiếp YAVG < minSceneLuma dài > 0.5s
      let runStart = null, worst = 0, worstAt = 0;
      const minL = s.minSceneLuma ?? 30;
      for (let i = 0; i <= frames.length; i++) {
        const f = frames[i];
        if (f && f.y < minL) { if (runStart === null) runStart = f.t; continue; }
        if (runStart !== null) {
          const end = f ? f.t : (frames[frames.length - 1].t);
          const len = end - runStart;
          if (len > worst) { worst = len; worstAt = runStart; }
          runStart = null;
        }
      }
      add("brightness-dark-run", verdict(worst > 0.5, gateMode(s),
        worst > 0 ? `đoạn luma<${minL} dài nhất ${r2(worst)}s @${r1(worstAt)}s (max 0.5s)` : `không có đoạn luma<${minL}`,
        { worstDarkRunSec: r2(worst), atSec: r1(worstAt) }));
    }
  }

  // ── 3) Đen cuối / đen giữa (blackdetect) ──
  {
    const s = spec.blackFrames || {};
    const bd = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", videoPath,
      "-vf", `blackdetect=d=${s.minDetectSec ?? 0.2}:pic_th=${s.picTh ?? 0.98}`, "-an", "-f", "null", "-"]);
    // blackdetect in ra STDERR: black_start:X black_end:Y black_duration:Z
    const blacks = [];
    for (const m of bd.stderr.matchAll(/black_start:([0-9.]+)\s+black_end:([0-9.]+)\s+black_duration:([0-9.]+)/g)) {
      blacks.push({ start: Number(m[1]), end: Number(m[2]), dur: Number(m[3]) });
    }
    const tailWindow = Math.max(0, duration - 1); // "1s cuối"
    let trailing = 0;
    for (const b of blacks) {
      const overlap = Math.min(b.end, duration) - Math.max(b.start, tailWindow);
      if (overlap > trailing) trailing = overlap;
    }
    const maxTrail = s.maxTrailingBlackSec ?? 0.3;
    add("black-trailing", verdict(trailing > maxTrail, gateMode(s),
      blacks.length ? `đen trong 1s cuối=${r2(trailing)}s (max ${maxTrail}s)` : "không có frame đen",
      { trailingBlackSec: r2(trailing), blackRanges: blacks.map((b) => [r2(b.start), r2(b.end)]) }));
    const mid = blacks.filter((b) => b.end <= tailWindow);
    add("black-mid", verdict(mid.length > 0, "WARN",
      mid.length ? `${mid.length} đoạn đen GIỮA video (${mid.map((b) => `${r1(b.start)}-${r1(b.end)}s`).join(", ")})` : "không có đen giữa video",
      { midBlackCount: mid.length }));
  }

  // ── 4) Đứng hình (freezedetect) ──
  {
    const s = spec.freeze || {};
    const maxF = s.maxFreezeSec ?? 1.0;
    const fz = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", videoPath,
      "-vf", `freezedetect=n=-60dB:d=${maxF}`, "-an", "-f", "null", "-"]);
    // freezedetect in STDERR: freeze_start / freeze_duration / freeze_end (duration có thể thiếu nếu tới EOF)
    const durs = [...fz.stderr.matchAll(/freeze_duration:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
    const starts = [...fz.stderr.matchAll(/freeze_start:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
    // freeze chạy tới hết video mà không có freeze_end → coi dài = duration - start.
    while (durs.length < starts.length) durs.push(duration - starts[durs.length]);
    const worst = durs.length ? Math.max(...durs) : 0;
    add("freeze", verdict(worst > maxF, gateMode(s),
      durs.length ? `${durs.length} đoạn đứng hình, dài nhất ${r2(worst)}s (max ${maxF}s)` : "không đứng hình",
      { freezeCount: durs.length, worstFreezeSec: r2(worst) }));
  }

  // ── 5) Loudness (loudnorm pass đo) — v1: WARN (pipeline chưa có loudnorm) ──
  {
    const s = spec.audio || {};
    if (!hasAudio) {
      add("audio-loudness", { status: "SKIP", detail: "video không có audio stream", measured: {} });
    } else {
      const ln = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", videoPath,
        "-af", `loudnorm=I=${s.targetLUFS ?? -14}:TP=${s.maxTruePeak ?? -1}:LRA=11:print_format=json`, "-vn", "-f", "null", "-"]);
      const m = ln.stderr.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/);
      if (!m) {
        add("audio-loudness", { status: "SKIP", detail: "không parse được loudnorm", measured: {} });
      } else {
        let j = {};
        try { j = JSON.parse(m[0]); } catch { /* giữ {} */ }
        // loudnorm in "-inf" cho audio IM LẶNG → Number()=NaN → so sánh luôn false → PASS OAN.
        // Coi -inf = -70 LUFS (im lặng thật — chắc chắn lệch đích → WARN, đúng bản chất).
        const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : (/-?inf/i.test(String(v)) ? -70 : NaN); };
        const inI = num(j.input_i), inTP = num(j.input_tp);
        if (!Number.isFinite(inI)) {
          add("audio-loudness", { status: "SKIP", detail: "loudnorm không trả số đo được", measured: {} });
        } else {
          const offI = Math.abs(inI - (s.targetLUFS ?? -14));
          const bad = offI > (s.toleranceLU ?? 2) || (Number.isFinite(inTP) && inTP > (s.maxTruePeak ?? -1));
          add("audio-loudness", verdict(bad, gateMode(s),
            `LUFS=${r1(inI)} (đích ${s.targetLUFS}±${s.toleranceLU}) TP=${Number.isFinite(inTP) ? r1(inTP) : "-inf"} (max ${s.maxTruePeak})`,
            { inputLUFS: r1(inI), truePeak: Number.isFinite(inTP) ? r1(inTP) : null }));
        }
      }
    }
  }

  // ── 6) Nhịp cắt (scene change) ──
  {
    const s = spec.cutting || {};
    const th = s.sceneThreshold ?? 0.3;
    const sc = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", videoPath,
      "-vf", `select='gt(scene,${th})',metadata=print:file=-`, "-an", "-f", "null", "-"]);
    const cuts = (sc.stdout.match(/lavfi\.scene_score=/g) || []).length;
    const perMin = duration > 0 ? (cuts / duration) * 60 : 0;
    const [lo, hi] = s.cutsPerMinute || [12, 32];
    add("cutting-rhythm", verdict(perMin < lo || perMin > hi, gateMode(s),
      `${cuts} cut / ${r1(duration)}s = ${r1(perMin)} cut/phút (spec ${lo}-${hi})`,
      { cuts, cutsPerMinute: r1(perMin) }));
  }

  // ── 7) Lệch tông C1 ↔ cutaway (CẦN manifest.segments — không có → SKIP) ──
  {
    const s = spec.toneMatch || {};
    const segs = Array.isArray(manifest?.segments) ? manifest.segments : null;
    if (!segs || !segs.length) {
      add("tone-match", { status: "SKIP", detail: `không có manifest segments (${path.basename(manifestPath)})`, measured: {} });
    } else {
      // đo YAVG 1 frame GIỮA mỗi segment (nhanh + đủ: 1 frame đại diện đoạn tĩnh về tông)
      const lumaAt = async (t) => {
        const out = await run("ffmpeg", ["-hide_banner", "-v", "error", "-ss", String(Math.max(0, t)), "-i", videoPath,
          "-frames:v", "1", "-vf", "scale=1:1:flags=area", "-pix_fmt", "gray", "-f", "rawvideo", "-"],
          { encoding: "buffer" });
        const buf = out.stdout;
        return buf && buf.length ? buf[0] : null;
      };
      const c1 = [], cut = [];
      for (const seg of segs) {
        const mid = (Number(seg.start) + Number(seg.end)) / 2;
        const l = await lumaAt(mid);
        if (l == null) continue;
        if (seg.kind === "c1") c1.push(l);
        else if (String(seg.kind || "").startsWith("cutaway")) cut.push(l);
      }
      if (!c1.length || !cut.length) {
        add("tone-match", { status: "SKIP", detail: `manifest thiếu segment c1 (${c1.length}) hoặc cutaway (${cut.length})`, measured: {} });
      } else {
        const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
        const delta = Math.abs(avg(c1) - avg(cut));
        add("tone-match", verdict(delta > (s.maxC1CutawayDelta ?? 20), gateMode(s),
          `C1 luma=${r1(avg(c1))} vs cutaway=${r1(avg(cut))} → delta=${r1(delta)} (max ${s.maxC1CutawayDelta})`,
          { c1Luma: r1(avg(c1)), cutawayLuma: r1(avg(cut)), delta: r1(delta) }));
      }
    }
  }

  // ── tổng hợp + report ──
  const failed = results.filter((r) => r.status === "FAIL");
  const report = {
    video: path.resolve(videoPath),
    spec: path.resolve(specPath),
    manifest: manifest ? path.resolve(manifestPath) : null,
    checkedAt: new Date().toISOString(),
    verdict: failed.length ? "FAIL" : "PASS",
    gates: results,
  };
  const reportPath = `${videoPath}.qc-report.json`;
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2)).catch(() => {});

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const pad = (s, n) => String(s).padEnd(n);
    console.log(`\nQC-GATE v1 — ${path.basename(videoPath)}  (spec ${path.basename(specPath)})`);
    console.log("─".repeat(76));
    for (const r of results) {
      const icon = r.status === "PASS" ? "✅" : r.status === "FAIL" ? "❌" : r.status === "WARN" ? "⚠️ " : "⏭️ ";
      console.log(`${icon} ${pad(r.status, 5)} ${pad(r.name, 20)} ${r.detail}`);
    }
    console.log("─".repeat(76));
    console.log(`KẾT LUẬN: ${report.verdict}${failed.length ? ` (${failed.length} gate fail)` : ""} · report: ${reportPath}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error("qc-check lỗi:", e?.message || e); process.exit(2); });
