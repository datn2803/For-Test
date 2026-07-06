/**
 * C4-CONTENT-FIX A — caption KHÔNG bao giờ rỗng khi có transcript HOẶC script text.
 * (Sự cố 04/07: script không có audio record → Whisper skip nuốt lặng → C4 trần chữ 78.6s.)
 */
import { synthesizeWords, groupWords, resolveCaptionWindows } from "../src/lib/video/overlay-plan.ts";
import { eq, ok, done } from "./assert.mjs";

// ── synthesizeWords: dựng word-timing giả lập từ script text ──
{
  const text = "Nhiều người tưởng phải đốt tiền cho Zapier. Sự thật là bạn đang lãng phí. Hãy dùng n8n ngay hôm nay.";
  const dur = 20;
  const w = synthesizeWords(text, dur);
  ok(w.length >= 18, `đủ từ (${w.length} ≥ 18)`);
  ok(w[0].start >= 0.3 - 1e-9, "chừa lead đầu");
  ok(w[w.length - 1].end <= dur - 0.6 + 0.01, "chừa tail cuối (không tràn duration)");
  for (let i = 1; i < w.length; i++) ok(w[i].start >= w[i - 1].start, "timing tăng dần");
  ok(w.every((x) => x.end > x.start), "mỗi từ end > start");
  // từ dài đọc lâu hơn từ ngắn (trọng số theo độ dài)
  const shortW = w.find((x) => x.text === "là");
  const longW = w.find((x) => x.text === "Zapier.");
  ok(!!shortW && !!longW && longW.end - longW.start > shortW.end - shortW.start, "từ dài giữ lâu hơn từ ngắn");
}

// ── pipeline caption từ FALLBACK: groups KHÔNG rỗng (điều PR này đảm bảo) ──
{
  const text = "Phí nền tảng hoàn toàn là không đồng và chi phí hạ tầng giảm hơn năm mươi phần trăm cho doanh nghiệp của bạn.";
  const groups = resolveCaptionWindows(groupWords(synthesizeWords(text, 78.6), { maxWords: 4 }));
  ok(groups.length >= 5, `fallback 78.6s → CÓ caption groups (${groups.length} cụm ≥ 5) — hết trần chữ`);
  ok(groups.every((g) => g.words.length >= 1 && g.words.length <= 4), "cụm 1-4 từ (maxWords 4)");
  ok(groups[groups.length - 1].end <= 78.6, "cụm cuối trong duration");
  // các cụm không đè nhau (resolveCaptionWindows)
  for (let i = 1; i < groups.length; i++) ok(groups[i].start >= groups[i - 1].end - 0.01, "cụm không đè nhau");
}

// ── biên: text rỗng / duration ngắn → [] (không crash, warning phía caller) ──
{
  eq(synthesizeWords("", 60).length, 0, "text rỗng → []");
  eq(synthesizeWords("xin chào", 1).length, 0, "duration quá ngắn → []");
  eq(synthesizeWords("   ", 60).length, 0, "toàn khoảng trắng → []");
}

done("c4-caption-fallback");
