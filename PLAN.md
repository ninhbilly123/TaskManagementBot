# Kế Hoạch Xây Dựng Bot Telegram Note Task & Nhắc Deadline (`task-telegram-bot`)

> **Tham chiếu kiến trúc:** `/home/ninh/agy-telegram-bridge`  
> **Thư mục dự án:** `/home/ninh/task-telegram-bot`  
> **Môi trường vận hành:** Laptop cá nhân (Node.js `v24.21.0` + `pm2`)

---

## 1. Mục tiêu & Định hướng sản phẩm

Xây dựng một bot Telegram cá nhân kết hợp 2 chế độ làm việc bổ trợ nhau:
- **Ghi chú nhanh theo quy tắc (< 3 giây):** Nhắn câu có format token rõ ràng (`<Nội dung> [@thời_gian] [#tag] [!ưu_tiên]`) để tách thành phần chính xác 100%, phản hồi tức thì, không tốn chi phí API; tự động phân biệt **Task có hạn chót** và **Note/Inbox** chưa có hạn.
- **Trợ lý AI chia nhỏ mục tiêu (LLM Tool-Calling via API Key):** Dùng lệnh `/ai <mục tiêu>` (ví dụ: `/ai Hôm nay mình muốn học C++`) để LLM đọc lịch bận/rảnh hiện tại thông qua các tool được cấp sẵn, gợi ý danh sách task cụ thể ở dạng **bản nháp (Draft Preview)** và chỉ lưu vào DB khi bạn bấm xác nhận.
- **Nhắc nhở hành động được ngay:** Thông báo đến hạn đi kèm các nút bấm (`✅ Xong`, `💤 +15p`, `💤 +1h`, `☀️ Mai 9h`, `📅 Dời giờ`).
- **Chạy bền bỉ trên laptop cá nhân:** Lưu dữ liệu vào SQLite trên ổ cứng, có cơ chế **nhắc bù thông minh (catch-up)** khi laptop sleep/mở lại và tự phục hồi mạng với `pm2`.

### Kế thừa & Nâng cấp từ `agy-telegram-bridge`
| Thành phần | Kế thừa từ `agy-telegram-bridge` | Nâng cấp cho `task-telegram-bot` |
| :--- | :--- | :--- |
| **Bảo mật** | Chặn truy cập bằng `ALLOWED_USER_IDS` trên cả `message` và `callback_query` | Middleware xác thực tập trung cho mọi loại update |
| **Telegram Bot** | `node-telegram-bot-api`, menu `/` qua `setMyCommands`, `editMessageText` tại chỗ, giới hạn `callback_data <= 64` bytes | Dùng **`grammy`** để quản lý middleware, hội thoại dời giờ / sửa bản nháp AI và tự retry khi rớt/có mạng lại |
| **Formatting** | `escapeHtml`, `sendSafe` (fallback plain text), chia nhỏ tin nhắn dài | Chuẩn hóa thành `formatter.js` dùng chung cho card task, AI draft preview & digest |
| **State & Dữ liệu** | Lưu biến trên RAM (`currentWorkDir`, `currentModel`), chạy thụ động | Lưu bền vững bằng **`node:sqlite`** (`DatabaseSync` có sẵn trong Node 24) + **Scheduler nền** quét DB |
| **Cấu trúc code** | 1 file `index.js` | Chia module rõ ràng theo lớp (`bot/`, `parser/`, `ai/`, `scheduler/`, `db/`) |

---

## 2. Tech Stack Đề Xuất

- **Runtime:** Node.js `v24.21.0` (CommonJS, đồng bộ với `agy-telegram-bridge`)
- **Telegram Framework:** `grammy`
- **Database:** `node:sqlite` (`DatabaseSync` built-in — không cần compile native C++ addon, bật `PRAGMA journal_mode = WAL`)
- **Env Config:** `dotenv`
- **Timezone & Date/Time Parsing:** `src/utils/time.js` dùng `Intl.DateTimeFormat` (độc lập múi giờ máy host) + bộ parser token quy tắc (`@`, `#`, `!`) và tiếng Việt offline (`< 5ms`), kiểm thử bằng `node:test` (built-in)
- **LLM Integration (Gemini API):** Gọi trực tiếp **Google Gemini REST API** bằng `fetch` built-in của Node 24 (`GEMINI_API_KEY`, `GEMINI_MODEL` trong `.env`), sử dụng native `functionDeclarations` / `functionResponse`
- **Daemon:** `pm2` với file `ecosystem.config.cjs`

---

## 3. Cấu trúc Thư mục Dự kiến

> **Nguyên tắc tổ chức code:** Toàn bộ repository (`src/db/*Repo.js`) và service/scheduler dùng **Dependency Injection** (`createTaskRepo(db)`, `createReminderEngine(...)`) để tách biệt I/O, dễ bảo trì và chạy unit test trên SQLite `:memory:` siêu nhanh.

```text
/home/ninh/task-telegram-bot/
├── PLAN.md
├── package.json
├── .env.example
├── .gitignore
├── ecosystem.config.cjs
├── data/                         # Chứa tasks.db (ignore trong git)
├── src/
│   ├── index.js                  # Entry point: khởi tạo DB, repos, bot, scheduler, graceful shutdown
│   ├── config.js                 # Đọc & kiểm tra .env (BOT_TOKEN, ALLOWED_USER_IDS, TZ, GEMINI_*)
│   ├── utils/
│   │   └── time.js               # Quy đổi ngày/giờ theo settings.timezone (Intl.DateTimeFormat)
│   ├── db/
│   │   ├── client.js             # Kết nối node:sqlite, PRAGMA WAL & foreign_keys
│   │   ├── migrations.js         # Tạo bảng tasks, reminders, settings, user_states, plan_drafts
│   │   ├── taskRepo.js           # CRUD tasks/notes, truy vấn today/week/notes/search/export
│   │   ├── reminderRepo.js       # Tạo, lấy reminder đến hạn, snooze, retry backoff, catch-up
│   │   ├── settingsRepo.js       # Quản lý cấu hình digest, timezone, pinned message
│   │   └── draftRepo.js          # Lưu, cập nhật & confirm atomic bản nháp kế hoạch từ Gemini
│   ├── parser/
│   │   ├── viDateParser.js       # Tách ngày/giờ tiếng Việt (hôm nay, mai, t2..cn, +30p...)
│   │   ├── taskParser.js         # Tách linh hoạt @time, #tag, !priority (chống nhầm email/username)
│   │   └── recurrence.js         # (Phase 3) Tính lịch lặp lại tiếp theo
│   ├── ai/
│   │   ├── geminiClient.js       # Client gọi Gemini REST API hỗ trợ Function Calling & timeout
│   │   ├── tools.js              # Khai báo & thực thi tool cho Gemini (get_schedule_overview, propose_plan...)
│   │   └── plannerService.js     # Điều phối phiên /ai, validate draft, sửa đổi & làm rõ mục tiêu
│   ├── scheduler/
│   │   └── reminderEngine.js     # Tick mỗi 30s: nhắc đúng giờ, retry khi mất mạng, catch-up, digest sáng
│   └── bot/
│       ├── middleware.js         # Allowlist ALLOWED_USER_IDS & error handler toàn cục
│       ├── formatter.js          # escapeHtml, sendSafe, chunk text, dựng card & inline keyboard
│       ├── captureHandler.js     # Quick capture theo format, cảnh báo @ lỗi, forward, sửa giờ & sửa draft
│       ├── callbackHandler.js    # Xử lý nút Task (Done/Snooze/Reschedule) & AI Draft (Lưu/Bỏ mục/Dời/Sửa/Hủy)
│       └── commands.js           # /today, /week, /notes, /list, /search, /ai, /done, /del, /export, /settings, /help
└── tests/
    ├── viDateParser.test.js      # Unit test nhận diện thời gian tiếng Việt & timezone
    ├── taskParser.test.js        # Unit test format linh hoạt @time, #tag, !priority, email/@username
    ├── scheduler.test.js         # Unit test catch-up, retry backoff, transaction & chống gửi trùng digest
    └── aiPlanner.test.js         # Unit test mock Gemini Tool Calling, clarify flow & validate Draft Plan
```

---

## 4. Thiết kế Cơ sở Dữ liệu (SQLite Schema)

### Bảng `tasks`
Lưu cả Task có deadline và Note không có deadline:
- `id` (`INTEGER PRIMARY KEY AUTOINCREMENT`)
- `chat_id` (`INTEGER NOT NULL`)
- `type` (`TEXT NOT NULL CHECK(type IN ('task', 'note'))`)
- `title` (`TEXT NOT NULL`)
- `raw_text` (`TEXT NOT NULL`)
- `tags` (`TEXT NOT NULL DEFAULT '[]'`) — JSON array, ví dụ `["work", "api"]`
- `priority` (`TEXT NOT NULL DEFAULT 'med' CHECK(priority IN ('low', 'med', 'high'))`)
- `due_at` (`INTEGER`) — Unix epoch ms (UTC), `NULL` nếu là Note
- `recurrence_rule` (`TEXT`) — dùng ở Phase 2 (`daily`, `weekdays`, `weekly:1,3,5`, `monthly:15`)
- `status` (`TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'done', 'deleted'))`)
- `source_meta` (`TEXT`) — JSON lưu thông tin nguồn nếu là tin nhắn forward
- `created_at` (`INTEGER NOT NULL`)
- `updated_at` (`INTEGER NOT NULL`)
- `completed_at` (`INTEGER`)

### Bảng `reminders`
Tách riêng khỏi `tasks` để hỗ trợ nhiều mốc nhắc (nhắc trước + đúng giờ + hoãn + nhắc lại) và tự phục hồi khi mất Wi-Fi lúc wake máy:
- `id` (`INTEGER PRIMARY KEY AUTOINCREMENT`)
- `task_id` (`INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE`)
- `chat_id` (`INTEGER NOT NULL`)
- `remind_at` (`INTEGER NOT NULL`) — Unix epoch ms (UTC)
- `kind` (`TEXT NOT NULL CHECK(kind IN ('pre', 'due', 'snooze', 'nag'))`)
- `status` (`TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'sent', 'cancelled', 'failed'))`)
- `attempts` (`INTEGER NOT NULL DEFAULT 0`) — Số lần thử gửi thất bại
- `last_attempt_at` (`INTEGER`) — Phục vụ backoff giữa các lần thử lại
- `last_error` (`TEXT`) — Lưu lỗi gần nhất nếu gửi thất bại
- `sent_at` (`INTEGER`)
- `created_at` (`INTEGER NOT NULL`)
- **Index:** `idx_reminders_due ON reminders(status, remind_at)`

### Bảng `settings`
- `chat_id` (`INTEGER PRIMARY KEY`)
- `timezone` (`TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh'`)
- `morning_digest_enabled` (`INTEGER NOT NULL DEFAULT 1`)
- `morning_digest_time` (`TEXT NOT NULL DEFAULT '08:00'`)
- `last_morning_digest_date` (`TEXT`) — dạng `YYYY-MM-DD`, đảm bảo không gửi trùng khi restart
- `evening_review_enabled` (`INTEGER NOT NULL DEFAULT 0`)
- `evening_review_time` (`TEXT NOT NULL DEFAULT '21:00'`)
- `last_evening_review_date` (`TEXT`)
- `pinned_dashboard_msg_id` (`INTEGER`)

### Bảng `user_states`
Lưu trạng thái hội thoại ngắn hạn (tránh mất ngữ cảnh khi bấm nút dời giờ, làm rõ câu hỏi AI hoặc sửa bản nháp mà bot lỡ restart):
- `chat_id` (`INTEGER PRIMARY KEY`)
- `action` (`TEXT NOT NULL`) — `awaiting_reschedule_time`, `awaiting_plan_revision`, `awaiting_ai_clarification`, `awaiting_invalid_time_choice`
- `target_id` (`INTEGER`) — `task_id` hoặc `draft_id` tương ứng
- `payload_json` (`TEXT`) — Ngữ cảnh bổ sung (vd văn bản gốc bị lỗi `@...` hoặc lịch sử hỏi đáp AI)
- `expires_at` (`INTEGER NOT NULL`)

### Bảng `plan_drafts`
Lưu bản nháp kế hoạch do Gemini tạo ra trước khi user bấm xác nhận lưu:
- `id` (`INTEGER PRIMARY KEY AUTOINCREMENT`)
- `chat_id` (`INTEGER NOT NULL`)
- `goal` (`TEXT NOT NULL`)
- `items_json` (`TEXT NOT NULL`) — JSON array các task gợi ý (`title`, `due_at`, `estimated_minutes`, `priority`, `tags`)
- `conversation_json` (`TEXT`) — Ngữ cảnh rút gọn phục vụ user yêu cầu sửa lại bản nháp
- `status` (`TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'confirmed', 'cancelled'))`)
- `created_at` (`INTEGER NOT NULL`)
- `expires_at` (`INTEGER NOT NULL`)

---

## 5. Thiết kế Các Thành phần Cốt Lõi

### A. Bộ phân tích câu theo quy tắc (`viDateParser.js` & `taskParser.js`)
1. **Format linh hoạt cho nhập liệu hàng ngày:**
   - Cú pháp chuẩn: `<Nội dung việc> [@thời_gian] [#tag] [!ưu_tiên]` — hỗ trợ đặt `@thời_gian`, `#tag`, `!ưu_tiên` ở **bất kỳ vị trí nào** trong câu (không bắt buộc đúng thứ tự).
   - Ví dụ: `Nộp báo cáo API @t6 17h #work !high`, `#work !high @30p nữa Tắt bếp`, `Ý tưởng tool backup #idea`
   - **Chống nhận nhầm email / username Telegram:** Chỉ nhận `@` là prefix thời gian khi đứng ở đầu dòng hoặc sau khoảng trắng (`(?:^|\s)@`) **và** phần theo sau parse được thành thời gian hợp lệ. Ví dụ `Gửi mail cho minh@gmail.com @mai 9h` hoặc `Hỏi @hung_dev @17h` vẫn giữ nguyên email/username trong `title`.
   - **Chống mất deadline âm thầm:** Nếu câu có `@...` đứng sau khoảng trắng (không giống email/username) mà không parse được thời gian (vd gõ nhầm `@thu 8 10h`), bot **không** âm thầm lưu thành Note — thay vào đó cảnh báo `⚠️ Không hiểu mốc thời gian "@..."` kèm nút `[📝 Vẫn lưu thành Note]` (lưu ngữ cảnh vào `user_states`) để bạn chọn hoặc nhập lại.
2. **Trích xuất metadata:**
   - **Tags:** `#work`, `#study`, `#cpp`, `#idea` (hỗ trợ nhiều tag).
   - **Priority:** `!high` / `!1` / `!gap` → `high`; `!med` / `!2` → `med`; `!low` / `!3` → `low`.
3. **Nhận diện thời gian tiếng Việt trong `@...` (qua `src/utils/time.js` theo `settings.timezone`):**
   - **Tương đối ngắn:** `15p nữa`, `sau 2 tiếng`, `+30p`, `+2h`, `1h30 nữa`.
   - **Từ khóa ngày:** `hôm nay`, `tối nay`, `sáng mai`, `chiều mai`, `mai`, `ngày mai`, `mốt`, `ngày kia`, `cuối tuần`.
   - **Thứ trong tuần:** `thứ 2`..`thứ 7`, `t2`..`t7`, `chủ nhật`, `cn` (chọn ngày gần nhất trong tương lai).
   - **Ngày cụ thể:** `25/12`, `25-12`, `25/12/2026`.
   - **Giờ cụ thể:** `9h`, `9h30`, `14:00`, `8 giờ tối` (`20:00`), `3h chiều` (`15:00`), `9h sáng` (`09:00`).
   - **Quy tắc suy luận mặc định:**
     - Chỉ có ngày, không có giờ (vd `@mai`) → mặc định `09:00`.
     - Chỉ có giờ, không có ngày (vd `@17h`) → nếu giờ đó hôm nay chưa qua thì lấy hôm nay, đã qua thì tự đẩy sang ngày mai.
4. **Sinh nhắc nhở tự động:**
   - Có `due_at` → tạo `task` + 1 reminder `due` tại `due_at`.
   - Nếu `priority === 'high'` và `due_at - now > 45 phút` → tự thêm 1 reminder `pre` trước `30 phút`.
   - Không có `due_at` → lưu dạng `note` (không đặt chuông nhắc).

### B. Bộ lập lịch, Retry & Catch-up cho Laptop Cá Nhân (`reminderEngine.js`)
- Dùng `setInterval` mỗi `25–30 giây` (có biến khóa `isTicking` tránh chạy chồng).
- Quét DB: `SELECT * FROM reminders WHERE status = 'pending' AND remind_at <= ?` (có lọc điều kiện backoff khi `attempts > 0`).
- **Transaction & Retry có giới hạn khi vừa wake máy:**
  - Chỉ đánh dấu `status = 'sent'` **sau khi** gửi Telegram thành công (tránh mất nhắc khi laptop vừa mở nắp chưa có Wi-Fi).
  - Nếu gửi lỗi tạm thời (mạng/5xx): tăng `attempts`, ghi `last_attempt_at`, `last_error` và thử lại theo backoff; vượt quá `MAX_RETRY_ATTEMPTS = 5` hoặc gặp lỗi vĩnh viễn (`400`/`403`) → chuyển `status = 'failed'` để không lặp lỗi vô hạn.
- **Chiến lược Catch-up:**
  - `delay <= 15 phút`: Gửi tin nhắn nhắc bình thường.
  - `delay > 15 phút`: Gửi kèm nhãn `⚠️ Nhắc bù (lịch gốc HH:mm dd/MM)`.
  - Nếu cùng lúc có `> 3` reminder quá hạn thuộc cùng một `chat_id`: **gom thành 1 tin nhắn tổng hợp** liệt kê các việc bị trễ + nút mở `/today` để tránh nổ spam hàng loạt.
- **Morning Digest:** Tính theo `settings.timezone` qua `Intl.DateTimeFormat`; khi giờ địa phương `>= morning_digest_time` và `last_morning_digest_date !== todayStr`, gửi tóm tắt (Quá hạn + Hôm nay + 3 ngày tới; nếu trống thì gửi lời chúc ngắn gọn) rồi cập nhật `last_morning_digest_date` ngay.

### C. Giao thức Nút bấm (Inline Keyboard) & Lệnh `/`
Giữ `callback_data` ngắn gọn dưới `64 bytes`; mọi thao tác đổi trạng thái dùng **SQLite transaction có điều kiện `WHERE status = 'pending'`** (`changes === 1`) để chống double-click:
- **Thao tác Task / Reminder:**
  - `t:done:<taskId>` — Hoàn thành task & hủy toàn bộ reminder `pending` của task đó.
  - `t:del:<taskId>` — Xóa mềm task & hủy reminder.
  - `t:undo:<taskId>` — Hoàn tác khi lỡ bấm nhầm.
  - `r:snooze:<taskId>:<minutes>` (`💤 +15p` / `💤 +1h`) — Chỉ tạo thêm reminder `kind = 'snooze'`, **giữ nguyên `tasks.due_at` gốc**.
  - `r:tom9:<taskId>` (`☀️ Mai 9h`) — Cập nhật `tasks.due_at` sang `09:00` sáng hôm sau **và hủy toàn bộ reminder `pending` cũ** trước khi tạo reminder mới.
  - `r:askdate:<taskId>` (`📅 Dời`) — Đặt `user_states = awaiting_reschedule_time` (hết hạn sau 5 phút) để user gõ giờ mới (vd `"t6 14h"`), cập nhật `tasks.due_at` & tạo lại reminder.
  - `n:saveinvalid` — Lưu nguyên văn bản thành `note` khi user xác nhận bỏ qua cảnh báo `@...` lỗi.
  - `list:<filter>:<page>` — Phân trang danh sách `/list` và `/notes` (`8–10` mục/trang).
- **Thao tác Bulk Import (`/import`, `/bulk`):**
  - Tự nhận diện dấu phân cách theo thứ tự `|` → `;` → `\n` (hỗ trợ `sep=<char>`, escape `\|`/`\;`, tối đa `30` mục/lần); lưu ngay trong 1 transaction nếu 100% hợp lệ, hoặc hiện Preview nếu có mục lỗi.
  - `imp:undo` — Hoàn tác (xóa mềm) toàn bộ đợt vừa import (lưu danh sách ID trong `user_states`, TTL 10 phút).
  - `imp:ok` / `imp:allnote` / `imp:cancel` — Xác nhận lưu phần hợp lệ, lưu cả mục lỗi thành Note, hoặc hủy đợt import khi có lỗi từng phần.
- **Thao tác AI Draft Plan:**
  - `p:ok:<draftId>` — Atomic transaction (`pending -> confirmed`) lưu toàn bộ task còn lại trong bản nháp vào `tasks` + `reminders`.
  - `p:drop:<draftId>:<index>` — Bỏ bớt 1 task gợi ý khỏi bản nháp ngay tại chỗ (không cần gọi lại Gemini).
  - `p:tom:<draftId>` — Dời toàn bộ lịch gợi ý trong bản nháp sang ngày mai rồi cập nhật preview.
  - `p:revise:<draftId>` — Đặt `user_states = awaiting_plan_revision` để user nhắn yêu cầu chỉnh sửa (vd *"bỏ bước 1, dời bước 2 sang 20h"*).
  - `p:cancel:<draftId>` — Hủy bản nháp.
  - `p:askai:<noteId>` — Chuyển một Note vừa lưu sang Gemini Planner để chia nhỏ thành task nếu user bấm nút gợi ý `[🤖 Nhờ AI chia task]`.

**Bộ lệnh `/` đăng ký qua `setMyCommands`:**
- `/ai <mục tiêu>` (hoặc `/plan`): Gọi Gemini chia nhỏ mục tiêu/chủ đề muốn học hoặc muốn làm thành các task gợi ý.
- `/import <danh sách>` (hoặc `/bulk`): Nhập nhiều task/note cùng lúc ngăn cách bằng `|`, `;` hoặc xuống dòng.
- `/today` (`/t`): Việc quá hạn + việc hôm nay (có nút tick `✅`).
- `/week` (`/w`): Lịch deadline 7 ngày tới.
- `/notes` (`/n`): Xem các ghi chú chưa có deadline.
- `/list [tag|all|done]`: Xem & lọc có phân trang.
- `/search <từ khóa>`: Tìm nhanh task/note cũ.
- `/done <id>` / `/del <id>`: Thao tác nhanh theo mã số.
- `/export`: Kết xuất toàn bộ task/note ra file `.json` hoặc `.md` gửi thẳng qua Telegram để backup cá nhân.
- `/settings`: Bật/tắt Morning Digest, đổi giờ gửi sáng, xem timezone, kiểm tra trạng thái `GEMINI_API_KEY`.
- `/cancel`: Hủy thao tác đang chờ nhập liệu (`user_states`).
- `/help`: Hướng dẫn nhanh cú pháp `@` / `#` / `!`, `/import` và `/ai` kèm ví dụ.

### D. Hệ thống Gemini Planner & Tool Calling (`src/ai/`)
Thiết kế theo mô hình **Human-in-the-loop (Read Tools + Draft Preview)** sử dụng **Google Gemini REST API**:
1. **Cấu hình API Key (`.env`):**
   - `GEMINI_API_KEY=...`
   - `GEMINI_MODEL=...` (cấu hình model Gemini sử dụng)
   - Gọi REST `generateContent` với `tools: [{ functionDeclarations }]` qua `fetch` native, timeout `30s`, giới hạn tối đa `MAX_TOOL_ROUNDS = 5`.
2. **UX khi chờ & xử lý câu hỏi làm rõ:**
   - Ngay khi nhận `/ai ...`, gửi `⏳ Đang xem lịch và lập kế hoạch...` + `sendChatAction('typing')`, sau đó dùng `editMessageText` thay bằng Draft Card.
   - Nếu mục tiêu quá mơ hồ khiến Gemini trả text hỏi lại thay vì gọi `propose_plan`: chuyển tiếp câu hỏi cho user và đặt `user_states = awaiting_ai_clarification` để user trả lời tiếp.
3. **Bộ Tools cung cấp sẵn cho Gemini (`src/ai/tools.js`):**
   - `get_schedule_overview({ from_date, to_date })` *(Read-only)*: Chỉ trả tối đa `50` task `pending` trong khoảng `±7 ngày` với các trường gọn `{ id, title, due_at_local, priority, tags }` (không lộ `raw_text`/`source_meta`).
   - `get_notes_by_tag({ tag })` *(Read-only)*: Đọc tối đa `10` ghi chú gần đây theo tag (vd `#cpp`) để tham khảo ngữ cảnh user đã lưu.
   - `propose_plan({ goal, items })` *(Draft Output)*: Validate strict schema (`title` không rỗng, `due_at_iso` hợp lệ và không ở quá khứ, chuẩn hóa `priority`/`tags`), lưu vào `plan_drafts` và kết thúc vòng lặp tool.
4. **An toàn chi phí & Fallback:**
   - Chỉ kích hoạt khi user gọi `/ai` (`/plan`) hoặc bấm nút `[🤖 Nhờ AI chia task]`.
   - Nếu thiếu `GEMINI_API_KEY`, hết quota, hoặc mất mạng: báo lỗi rõ ràng; mọi chức năng ghi chú/nhắc deadline theo quy tắc vẫn hoạt động bình thường 100%.

### E. Vận hành `pm2`, Graceful Shutdown & Dev Workflow
- Bắt `SIGINT` và `SIGTERM` để: dừng timer scheduler → `await bot.stop()` → đóng kết nối SQLite sạch sẽ.
- Ghi log lỗi polling kèm timestamp nhưng không thoát tiến trình khi mất Wi-Fi tạm thời lúc laptop sleep/wake.
- **Tránh xung đột `409 Conflict`:** Không chạy `node src/index.js` bằng tay với cùng `BOT_TOKEN` khi bản `pm2` đang chạy nền (nếu test trực tiếp hãy `pm2 stop` trước hoặc dùng token bot test riêng).
- Lưu file `ecosystem.config.cjs` để chạy lệnh chuẩn:
  ```bash
  pm2 start ecosystem.config.cjs
  pm2 save
  ```

---

## 6. Lộ trình Triển khai (Milestones)

### Phase 1 — Core Task & Deadline MVP (Làm nền tảng trước)
1. **Khởi tạo project:** `package.json`, cài `grammy` và `dotenv`, tạo `.env.example`, `.gitignore`, `ecosystem.config.cjs`.
2. **Core Utils & Database (DI):** `src/utils/time.js` (`Intl.DateTimeFormat`), `client.js`, `migrations.js`, `taskRepo.js`, `reminderRepo.js`, `settingsRepo.js`.
3. **Parser layer:** `viDateParser.js`, `taskParser.js` (token linh hoạt `@thời_gian`, `#tag`, `!ưu_tiên`, chống nhầm email/username, cảnh báo `@` sai) + unit test bằng `node:test`.
4. **Bot layer:** `middleware.js`, `formatter.js`, `captureHandler.js` (format text & forward), `callbackHandler.js` (atomic transactions chống double-click), `commands.js` (kèm `/export`).
5. **Scheduler layer:** `reminderEngine.js` (polling 30s, retry backoff khi mất mạng, catch-up khi sleep, Morning Digest 08:00) + test trên `:memory:` SQLite.
6. **Kiểm thử Phase 1:** Chạy thử trên Telegram thật, kiểm tra kịch bản sleep/wake, double-click và `pm2 restart`.

### Phase 2 — Gemini Tool-Calling Planner qua API Key
1. **Cấu hình & DB Draft:** Mở rộng `config.js` (`GEMINI_API_KEY`, `GEMINI_MODEL`) và `draftRepo.js` (bảng `plan_drafts` + atomic confirm).
2. **AI Engine (`src/ai/`):** Xây dựng `geminiClient.js` (`generateContent` với `functionDeclarations` / `functionResponse`), `tools.js` (`get_schedule_overview`, `get_notes_by_tag`, `propose_plan`), và `plannerService.js`.
3. **UX trên Telegram:** Lệnh `/ai` (`/plan`), trạng thái `⏳ Đang xem lịch...`, nút gợi ý `[🤖 Nhờ AI chia task]`, thẻ **Draft Preview** với `[✅ Lưu tất cả]`, `[❌ Bỏ mục]`, `[📅 Dời sang mai]`, `[✏️ Chỉnh sửa]`, `[❌ Hủy]`, và luồng hỏi lại khi mục tiêu mơ hồ.
4. **Unit test Gemini Planner:** `tests/aiPlanner.test.js` mock response Tool Calling của Gemini và kiểm tra validate dữ liệu trước khi lưu.

### Phase 3 — Tối ưu trải nghiệm nâng cao
- Task lặp lại (`recurrence_rule`: hàng ngày, T2–T6, hàng tuần, hàng tháng).
- Evening Review (`21:00`) gợi ý dời nhanh các việc hôm nay chưa xong sang ngày mai.
- Live Pinned Dashboard (1 tin nhắn ghim đầu chat tự động `editMessageText` khi thêm/xong task).
- Nag mode cho việc `!high` (nhắc lặp lại có giới hạn số lần nếu chưa bấm Done).
- Mở rộng nhận diện voice note / ảnh lịch họp chuyển thành task qua Gemini Multimodal API.

---

## 7. Tiêu chí Nghiệm thu

### Phase 1 (Core MVP)
- [ ] Toàn bộ unit test (`tests/viDateParser.test.js`, `tests/taskParser.test.js`, `tests/scheduler.test.js`) chạy pass `100%` trên `:memory:` SQLite.
- [ ] User ID ngoài `ALLOWED_USER_IDS` bị chặn ở cả tin nhắn và nút bấm inline.
- [ ] Parser xử lý đúng `@thời_gian`, `#tag`, `!ưu_tiên` ở mọi vị trí; không cắt nhầm email/username; cảnh báo khi `@...` không hợp lệ; forward tin nhắn tạo task kèm nguồn.
- [ ] Nút `✅ Xong`, `💤 +15p` / `💤 +1h` (giữ `due_at` gốc), `☀️ Mai 9h` / `📅 Dời` (cập nhật `due_at` & hủy reminder cũ) hoạt động chính xác, không bị trùng khi double-click.
- [ ] Giả lập mất mạng tạm thời, `pm2 restart`, và quá giờ hẹn (laptop sleep) vẫn retry/nhắc bù đúng, không gửi trùng Morning Digest; `/export` xuất file backup thành công.

### Phase 2 (Gemini Planner via API Key)
- [ ] `tests/aiPlanner.test.js` pass với các kịch bản tool-calling hợp lệ, hỏi làm rõ mục tiêu, quá số vòng lặp, và lỗi API/timeout.
- [ ] Lệnh `/ai Hôm nay mình muốn học C++` gọi được `get_schedule_overview` (dữ liệu giới hạn `±7 ngày`) để tránh trùng lịch và trả về **Draft Preview** qua `propose_plan` (chưa ghi vào `tasks` nếu chưa bấm `✅ Lưu`).
- [ ] Nút `[✅ Lưu tất cả]` lưu atomic vào `tasks` + `reminders`; `[❌ Bỏ mục]` / `[✏️ Chỉnh sửa]` hoạt động mượt.
- [ ] Khi thiếu `GEMINI_API_KEY` hoặc API lỗi, bot báo lỗi rõ ràng và toàn bộ chức năng Phase 1 vẫn hoạt động bình thường.


