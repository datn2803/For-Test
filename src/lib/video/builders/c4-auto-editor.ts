// ── C4 "AUTO-EDITOR" — ghép C1 talking-head NỀN + cutaway b-roll C2 ──
// ADDITIVE: concept MỚI "auto-editor", KHÔNG đụng C1/C2/C3. Lấy C1+C2 đã render từ videoStore,
// tính điểm chèn cutaway theo Whisper word-timing, rồi dispatch render-service /compose (ffmpeg).
// AUDIO = giọng C1 xuyên suốt (master, khớp môi).
// PHASE 1: ghép nền + cutaway. PHASE 2 (thêm): nhịp cutaway DÀY hơn + LỚP CHỮ chạy SUỐT
// (caption karaoke + keyword IN HOA) qua groupWords/extractKeywords → /compose. CHƯA zoom (phase 3).
//
// THIẾT KẾ: planCutaways là PURE (unit-test offline). buildAutoEditor/pollAutoEditorJob dùng hub
// (như C2) → dispatch /compose qua RenderProvider.compose; poll dùng CHUNG /jobs/:id (như pollBrollJob).
import { videoStore, type VideoDraftRecord, type ConceptKind } from "../storage";
import { toAbsoluteUrl, generatePlaceholderMp4 } from "./_shared";
import { planCutaways } from "../cutaway-plan";
import { groupWords, resolveCaptionWindows, synthesizeWords } from "../overlay-plan";
import { hub } from "@/lib/integration-hub/hub";
import { audioStore } from "@/lib/audio/storage";
import { scriptStore } from "@/lib/scripts/storage";
import { transcribeWords, getOpenAIKey, type Word } from "@/lib/audio/whisper";
import { isLive } from "../cost-guard";

export { planCutaways } from "../cutaway-plan";
export type { Cutaway } from "../cutaway-plan";

/**
 * Ghép C4: C1 (talking) NỀN + cutaway C2 (b-roll). Lấy C1/C2 ĐÃ render xong của script (hoặc id
 * truyền vào). audio C1 = master. preferRealScene/cờ KHÔNG liên quan ở đây. Lỗi → draft "failed"
 * (KHÔNG kéo sập các concept khác). Provider không hỗ trợ compose (mock) → placeholder để dev chạy.
 */
export async function buildAutoEditor(input: {
  scriptId: string;
  audioId?: string;
  force?: boolean;
  c1DraftId?: string;
  c2DraftId?: string;
}): Promise<VideoDraftRecord> {
  const drafts = await videoStore.byScript(input.scriptId);
  const pickDone = (concept: ConceptKind, id?: string) =>
    id
      ? drafts.find((d) => d.id === id)
      : drafts.find((d) => d.concept === concept && d.status === "done" && (d.outputStoragePath || d.outputUrl));
  const c1 = pickDone("talking", input.c1DraftId);
  const c2 = pickDone("broll", input.c2DraftId);
  if (!c1 || c1.status !== "done") throw new Error("Auto-editor (C4) cần C1 Talking Head đã render XONG trước.");
  if (!c2 || c2.status !== "done") throw new Error("Auto-editor (C4) cần C2 B-roll đã render XONG trước.");
  const c1Url = toAbsoluteUrl(c1.outputStoragePath || c1.outputUrl);
  const c2Url = toAbsoluteUrl(c2.outputStoragePath || c2.outputUrl);
  if (!c1Url || !c2Url)
    throw new Error("Auto-editor (C4): C1/C2 thiếu URL công khai để render-service tải (bật Supabase hoặc set PUBLIC_APP_URL).");

  // Tổng thời lượng (để TÍNH cutaway) lấy từ C1; server sẽ ffprobe lại duration THẬT cho OUTPUT.
  // C4-CONTENT-FIX B (sự cố 04/07: cutaway hụt 25s cuối): C1 HeyGen trước đây KHÔNG lưu durationSec
  // → rơi thẳng về estimatedDurationSec (60) trên C1 thật 78.6s. Thứ tự fallback mới:
  // C1 durationSec (giờ HeyGen poll đã lưu) → duration AUDIO "full" (giọng = master, C1 lip-sync
  // theo nó nên ≈ chiều dài C1) → estimatedDurationSec (log CẢNH BÁO vì có thể lệch xa).
  const script = await scriptStore.get(input.scriptId);
  const audios = await audioStore.byScript(input.scriptId);
  const audioFull = input.audioId ? await audioStore.get(input.audioId) : audios.find((a) => a.part === "full") || audios[0];
  const audioDurSec = Number(audioFull?.durationMs) / 1000;
  const totalDur =
    Number(c1.durationSec) ||
    (Number.isFinite(audioDurSec) && audioDurSec > 5 ? Math.round(audioDurSec * 100) / 100 : 0) ||
    script?.script.estimatedDurationSec ||
    30;
  if (!Number(c1.durationSec))
    console.warn(`[c4-plan] C1 thiếu durationSec → plan cutaway theo ${Number.isFinite(audioDurSec) && audioDurSec > 5 ? `audio full (${totalDur}s)` : `estimatedDurationSec (${totalDur}s) — CÓ THỂ LỆCH chiều dài C1 thật (server sẽ backfill)`}`);

  // Whisper word-timing (best-effort, KHÔNG throw) → cutaway + caption bám lời.
  // C4-CONTENT-FIX A (sự cố 04/07 — C4 trần chữ 78.6s): flow C1 HeyGen tự sinh giọng KHÔNG có audio
  // record → audioUrl undefined → transcribe KHÔNG BAO GIỜ chạy, catch nuốt lặng → 0 caption.
  // Fix: (1) không có audio record → transcribe từ CHÍNH VIDEO C1 (Whisper nhận mp4; giọng chuẩn
  // lip-sync); (2) log RÕ từng nhánh chết (hết nuốt lặng); (3) Whisper vẫn fail → synthesizeWords
  // từ script text (karaoke timing giả lập — hơn video trần chữ).
  let words: Word[] | null = null;
  try {
    const audio = audioFull;
    const audioUrl = toAbsoluteUrl(audio?.storagePath) || c1Url; // không audio record → video C1
    const key = await getOpenAIKey();
    if (!isLive()) console.warn("[c4-caption] isLive=false → bỏ Whisper (words=null)");
    else if (!audioUrl || !/^https?:/i.test(audioUrl)) console.warn("[c4-caption] không có URL audio/C1 http(s) → bỏ Whisper");
    else if (!key) console.warn("[c4-caption] thiếu OpenAI key (provider openai-image) → bỏ Whisper");
    else {
      if (!audio) console.warn("[c4-caption] script KHÔNG có audio record → transcribe từ video C1:", audioUrl.slice(0, 80));
      words = await transcribeWords(audioUrl, key);
      if (!words) console.warn("[c4-caption] transcribeWords trả null (tải audio/Whisper lỗi) → fallback script text");
    }
  } catch (e) {
    console.warn("[c4-caption] Whisper lỗi → fallback script text:", e instanceof Error ? e.message : e);
    words = null;
  }
  const cutawaySegments = planCutaways(words, totalDur);
  // Lớp chữ: CHỈ caption karaoke (Tommy chốt BỎ keyword IN HOA — gọn, giống editor TikTok pro,
  // hết "93" trùng caption). maxWords:4 → cụm 2–4 từ/cụm (chuẩn pro; mergeShortGroups ép ≥2 từ).
  // resolveCaptionWindows: clamp end mỗi cụm ≤ start cụm kế → KHÔNG 2 cụm caption đè nhau (bug "NAT8n…").
  // Words null → SYNTHESIZE từ script text (voiceOver) — MỌI lần compose đều có caption.
  let captionWords: Word[] | null = words;
  if (!captionWords || !captionWords.length) {
    const sc = script?.script;
    const voText =
      sc?.variantPrompts?.broll?.voiceOver ||
      [sc?.hook, sc?.body, sc?.cta].filter(Boolean).join(" ").trim() ||
      "";
    captionWords = synthesizeWords(voText, totalDur);
    if (captionWords.length) console.warn(`[c4-caption] FALLBACK caption từ script text (${captionWords.length} từ, timing giả lập — không có Whisper)`);
  }
  const captionGroups = resolveCaptionWindows(groupWords(captionWords, { maxWords: 4 }));
  // Chốt chặn rẻ tiền: payload không có chữ → cảnh báo TO trong log Vercel (hết âm thầm trần chữ).
  if (!captionGroups.length) console.warn("[compose-payload] KHÔNG có captionGroups — video sẽ trần chữ");

  const draft = await videoStore.create({
    scriptId: input.scriptId,
    audioId: c1.audioId || c2.audioId,
    concept: "auto-editor",
    mode: "hyperframes",
    providerName: "auto-editor",
    status: "queued",
    progress: 0,
  });

  try {
    const provider = await hub.render();
    // Provider không hỗ trợ /compose (mock/creatomate) → placeholder (dev/mock chạy được, KHÔNG ghép thật).
    if (!provider.compose) {
      const buf = generatePlaceholderMp4(Math.round(totalDur), 50, 0x4c);
      const storagePath = await videoStore.saveOutputFile(draft.id, buf);
      return (await videoStore.update(draft.id, {
        status: "done",
        progress: 100,
        mode: "mock",
        providerName: "mock",
        outputStoragePath: storagePath,
        outputUrl: storagePath,
        durationSec: Math.round(totalDur),
        sizeBytes: buf.length,
      }))!;
    }
    const job = await provider.compose({
      c1Url,
      c2Url,
      cutawaySegments,
      durationSec: Math.round(totalDur),
      captionGroups,
      // keywords KHÔNG truyền nữa (đã bỏ keyword IN HOA); type giữ optional nên không vỡ.
    });
    return (await videoStore.update(draft.id, {
      status: "rendering",
      progress: 10,
      providerJobId: job.jobId,
      providerName: `auto-editor (${cutawaySegments.length} cutaway · ${captionGroups.length} caption)`,
      durationSec: Math.round(totalDur),
    }))!;
  } catch (e) {
    return (await videoStore.update(draft.id, {
      status: "failed",
      error: e instanceof Error ? e.message : String(e),
    }))!;
  }
}

/** Poll job /compose — mirror pollBrollJob: done → tải output về lưu videoStore. */
export async function pollAutoEditorJob(draftId: string): Promise<VideoDraftRecord | undefined> {
  const draft = await videoStore.get(draftId);
  if (!draft || draft.status === "done" || draft.status === "failed") return draft;
  // Cứu draft KẸT: queued mà chưa có providerJobId quá 90s → failed (UI cho Thử lại).
  if (draft.status === "queued" && !draft.providerJobId) {
    const ageMs = Date.now() - new Date(draft.updatedAt).getTime();
    if (ageMs > 90_000)
      return await videoStore.update(draftId, { status: "failed", error: "Khởi tạo compose quá lâu rồi bị ngắt (timeout). Bấm Thử lại." });
    return draft;
  }
  if (draft.mode !== "hyperframes" || !draft.providerJobId) return draft;

  try {
    const provider = await hub.render();
    const status = await provider.poll(draft.providerJobId);
    if (status.status === "done" && status.outputUrl) {
      const res = await fetch(status.outputUrl);
      if (!res.ok) throw new Error(`Download fail HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const storagePath = await videoStore.saveOutputFile(draftId, buf);
      return await videoStore.update(draftId, {
        status: "done",
        progress: 100,
        outputUrl: status.outputUrl,
        outputStoragePath: storagePath,
        sizeBytes: buf.length,
      });
    }
    if (status.status === "failed") {
      return await videoStore.update(draftId, { status: "failed", error: status.error });
    }
    return await videoStore.update(draftId, {
      status: "rendering",
      progress: Math.min(90, (draft.progress || 0) + 10),
    });
  } catch (e) {
    return await videoStore.update(draftId, {
      status: "failed",
      error: e instanceof Error ? e.message : String(e),
    });
  }
}
