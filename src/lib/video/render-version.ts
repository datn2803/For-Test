/**
 * Version pipeline render (P1.3 review đợt 2) — thành phần của renderHash C2/C3.
 *
 * BUMP TAY hằng số BASE mỗi khi đổi thứ làm video ra KHÁC mà nội dung script
 * giữ nguyên: sửa composition (animation.html/broll.html), đổi lõi render
 * (RENDER_ENGINE), đổi fps/quality mặc định trên VPS… → cache cũ tự vô hiệu,
 * render ra bản mới mà KHÔNG cần bấm force.
 *
 * OPS-REBUILD v1 (C): bump-tay bị QUÊN suốt (đứng ở 2026-06-11 qua cả chục PR đổi render →
 * sự cố 02/07 "clip cache CŨ đội lốt bản mới"). Thêm ENV `RENDER_VERSION` (mặc định "1") nối
 * vào version: bump env trên Vercel là MỌI clip C2/C3 render lại từ đầu, không cần sửa code.
 * Render-service expose cùng env qua /health.config.renderVersion để đối chiếu 1 phát.
 */
const BASE_VERSION = "2026-06-11-p2-tokens";

/** Tag version từ env (PURE để unit-test): rỗng/khoảng trắng → "1". */
export function renderVersionTag(raw: string | undefined = process.env.RENDER_VERSION): string {
  const v = (raw || "").trim();
  return v || "1";
}

export const RENDER_PIPELINE_VERSION = `${BASE_VERSION}::v${renderVersionTag()}`;
