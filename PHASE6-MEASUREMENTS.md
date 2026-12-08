# Phase 6 — Nghiệm thu & số liệu đo (2026-12-05)

Nhánh `feat/model-routing`, 2 commit nền (`9b743ba`, `8d7e913`) + các commit sau
(`c88526d`, `1150386`, `61f171f`, `e780031`, và commit Phase 6 này). **Chưa push.**

## 1. Kiểm tra tự động

| Kiểm tra | Kết quả |
|---|---|
| `npx tsc --noEmit` | sạch (sau khi thêm alias `@web/*` vào `tsconfig.json`) |
| `npx tsc -p tsconfig.web.json --noEmit` | sạch |
| `npx vitest run` | **389 tests / 37 files** pass |
| `npm run build:web` | OK |
| `npx wrangler deploy --dry-run` | OK (`Total Upload ≈ 666 KiB`, gzip ≈ 148 KiB) |

## 2. Số liệu KV (đo bằng mock KV đếm `put`, Worker logic thật)

### Payload hiện tại: 160 model built-in, 6 trang

| Chỉ số | Giá trị |
|---|---|
| Tổng `put` của một lần Sync built-in đầy đủ | **344** |
| → trên mỗi model | **~2.15** |
| `model:route:*` | 321 |
| `model:list:*` | 13 (+ `chat`) |
| `model:groups`, `model:meta`, `model:synced` | 3 |
| `dict:*` (cooldown/state) | 2 |
| Lần Sync thứ 2 liên tiếp (không đổi) | chỉ `dict:*` + `model:synced` (không ghi route) |

**Ngân sách Free (1.000 write/ngày):** Sync đầy đủ ≈ **34 %** ngân sách, tức chỉ
**đủ ~2.9 lần/ngày** — phải dời cho nhau. Lần Sync sau khi không có thay đổi gần như
miễn phí (các route đã giống hệt). Sync 30 model ≈ 63 write (đo Phase 4.5) ≈ 6 %.
Add Model = 5 write.

> So với mục tiêu "Sync 30 model ≈ 60–65 write": đạt. Với 160 model, chi phí tỉ lệ
> tuyến tính; muốn dư ngân sách thì chỉ Sync provider thay đổi, không Sync toàn bộ.

### Ngân sách KV write của **một ngày vận hành thật** (0.5 KB value/put)

Cloudflare Free cho **1.000 write/ngày**. Với ~320 provider/model đang bật (catalog
Workers AI 23 + registry các provider), ước lượng trung bình:

| Thao tác | Write | Ghi chú |
|---|---|---|
| Add Model (1 model mới) | **5** | meta + groups + route + list + synced |
| Add Model (model đã có trong catalog) | **1** | chỉ `model:synced` (không đổi) |
| Test trong combo / chat | **1** | `recordUsage` (1 key/ngày/period) |
| Sync provider X (30 model) | **~63** | ~2.1/model |
| Sync toàn bộ (160 model) | **344** | chỉ khi điều kiện |
| `/v1/decisions` | **~1** | usage per period |

**Lưu ý quan trọng (đo được):** `Sync routes` / `Test all` lặp tới hết danh sách của
**mọi provider**, dù chỉ 1 provider thay đổi → 1 lần bấm = 344 write. Với 1.000/ngày,
**chỉ ~2.9 lần Sync toàn bộ**. Vì vậy UI hiện tại giữ nút **per-provider** (tab
provider → Sync routes) là đúng; nút "Sync all" trên banner chỉ bấm **một lần** khi
catalog mới chưa có cờ synced.

### Đường đọc

| Tình huống | Đọc KV |
|---|---|
| `GET /v1/models` (isolate ấm, có `model:synced`) | 1 (`model:synced`) → list lấy từ isolate cache 60 s |
| `GET /v1/models` cold, config đã cache | `model:synced` + `model:list:*` (1) + `admin:config` = 3 |
| Chat, route đã cache | 0 KV, 0 write |
| Chat, isolate cold (lần đầu) | 1 (`model:route:*`) |
| 429 từ target | 0 write (cooldown trong bộ nhớ, không ghi KV) |

## 3. Việc đo CPU bằng `wrangler tail` (cần môi trường deploy)

Không thực hiện được trong sandbox (chưa deploy, không có bản ghi log). Quy trình
khi bạn deploy nhánh này:

1. `npx wrangler tail --format json` (hoặc Workers Logs), lọc theo request.
2. Mỗi kịch bản đo 20–30 request, ghi `cpuTimeMs` (median + p95):
   - **Add Model** (không có trong dict).
   - **Add Model** (có dict, ≤ 5 model lạ ≤2 target/model).
   - **Đọc route, cache hit** (chat/embeddings).
   - **Đọc route, cache miss** (isolate mới).
   - **`/v1/models`** (có `model:synced`).
   - **`POST /v1/decisions`** (clef-omni, 306 input tokens như brief).
3. Ngưỡng đạt: **< 5 ms** mỗi trường hợp (biên so 10 ms Free). Nếu vượt: ghi số liệu và
   đề xuất, không tự đổi kiến trúc.

Bộ đếm regenerate sẵn để dựng lại số KV bất cứ lúc nào (đã xoá sau khi đo) — nếu cần
mình có thể thêm một script `scripts/measure-kv.ts` tái sử dụng.

## 4. Chỗ lệch spec (lý do)

| Spec gốc | Thực tế | Lý do |
|---|---|---|
| D1 + `db.batch()`, 50 query/invocation | **KV `OMNI_KEYS`**, Union Types `LiteralUnion<keyof KVNamespaceSubset>` | Quota hosting Free đã chốt: không D1. Toàn bộ write path tính lại theo KV (mục 2). |
| Cron Trigger cho health scan (QA3 F6) | **Chưa làm** | Spec chính **cấm Cron Trigger** ("Không dùng Cron Trigger, không dùng GitHub Actions"). Làm theo hướng "người lặp" (Admin Sync có cursor, hoặc client lặp). Cần bạn chọn hướng. |
| `kind` là string `"chat"/"embedding"/…` (CLEF F8) | **bitmask số** (`1/2/4/8/16/32/64`) | Hệ Phase 1–5 đã chốt bitmask (`?kind=chat,decision`); string không cần thiết. Message 400 với model sai endpoint giờ nêu đúng kind + endpoint. |
| `melotts`, `whisper` trong adapter | id Workers AI **deprecated 11/20/2026** | Vẫn chạy; cần thay trước ngày retire (`aura-1`, `nova-3`, `whisper-large-v3-turbo`). |
| Worker AI id `@cf/...` không có trong catalog vẫn được Add Model nhận | Được lưu vào `customModels` | Add Model không có nguồn kiểm tra tồn tại (binding `env.AI` không có API list model); adapter trả 404 `model_unavailable` kèm hint khi gọi. |
| `auto-combo` chưa có spec | Đã thêm (EWMA TTFT) | Có sẵn `latency.ts` từ trước; giữ priority khi chưa có dữ liệu. |

## 5. Checklist tính năng

| Hạng mục | Trạng thái |
|---|---|
| Egress DO cho Gemini + bỏ relay/sub-worker | ✅ (commit `c88526d`) |
| `auto-combo`/`latency` | ✅ + test `tests/strategies-latency.test.ts` |
| Catalog Workers AI hiện hành + adapter báo lỗi rõ | ✅ + `tests/cloudflare-catalog.test.ts` |
| QA3 Bug 26 (Test Models chia lô 40) | ✅ + test `qa-20261201-round2` |
| CLEF F7 `POST /v1/decisions` | ✅ + `tests/decide.test.ts` |
| CLEF F8 (badge kind, message endpoint, not-tested cho non-chat) | ✅ (badge có từ Phase 5, message + chip mới) |
| QA3 F6 (cron health scan) | ❓ chờ quyết định (spec cấu trúc cấm Cron) |

## 6. Câu hỏi cần chủ dự án quyết

1. **QA3 F6**: dùng Cron Trigger (trái spec chính) hay dựa vào Admin "Test all" + Sync cursor?
2. **`melotts`/`whisper`**: chuyển sang `aura-1`/`nova-3`/`whisper-large-v3-turbo` ngay
   hay giữ để tương thích client cũ tới sát ngày retire?
3. **`/v1/decisions`**: envelope hiện `{object:"decision", model, decision, latency_ms}`;
   có cần đặt `answers` ở top-level như gợi ý "wrapped result" không?
4. **Phạm vi Sync**: có nên thêm "Sync chỉ provider đã đổi" (1 key/provider) thay vì
   Sync toàn bộ 344 write không?
