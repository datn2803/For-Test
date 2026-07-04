/**
 * Unit-test RENDER_VERSION vào cache key (OPS-REBUILD v1 C).
 * RENDER_PIPELINE_VERSION là thành phần đầu của renderHash C2 (hashBrollRender) + C3
 * (hashAnimationRender) — version ĐỔI ⇒ hash ĐỔI ⇒ cache clip cũ không bao giờ trả nhầm.
 */
import { renderVersionTag, RENDER_PIPELINE_VERSION } from "../src/lib/video/render-version.ts";
import { eq, ok, done } from "./assert.mjs";

// renderVersionTag (PURE — env tiêm qua tham số)
eq(renderVersionTag(undefined), "1", "unset → default '1'");
eq(renderVersionTag(""), "1", "rỗng → '1'");
eq(renderVersionTag("  "), "1", "toàn khoảng trắng → '1'");
eq(renderVersionTag("2"), "2", "set '2' → '2'");
eq(renderVersionTag(" 7 "), "7", "trim khoảng trắng");

// Key build: cùng version → cùng key; khác version → khác key (mô phỏng đúng cách 2 hash C2/C3 dùng).
const key = (tag: string) => `2026-06-11-p2-tokens::v${tag}::script-x::audio-y::{content}`;
eq(key(renderVersionTag("1")), key(renderVersionTag("1")), "cùng RENDER_VERSION → key IDENTICAL (cache-hit như cũ)");
ok(key(renderVersionTag("1")) !== key(renderVersionTag("2")), "đổi RENDER_VERSION → key KHÁC (mọi clip regen, cache cũ vô hiệu)");

// Hằng runtime: đúng dạng BASE::vN và KHÁC chuỗi cũ (deploy lần đầu = regen 1 lần — chủ ý).
ok(/^2026-06-11-p2-tokens::v.+$/.test(RENDER_PIPELINE_VERSION), "RENDER_PIPELINE_VERSION = BASE::v<tag>");
ok(RENDER_PIPELINE_VERSION !== "2026-06-11-p2-tokens", "khác version CŨ → bust cache stale 1 lần khi deploy (chủ ý)");

done("render-version");
