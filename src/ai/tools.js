const {
  getTimeZoneParts,
  getDayBoundsMs,
  isValidCalendarDate,
  zonedWallTimeToUtcMs,
  formatShortDateTime
} = require('../utils/time');

const DAY_MS = 24 * 60 * 60 * 1000;
const SCHEDULE_CLAMP_DAYS = 7;
const MAX_SCHEDULE_ITEMS = 50;
const MAX_NOTE_ITEMS = 10;
const MAX_PLAN_ITEMS = 10;
const VALID_PRIORITIES = new Set(['low', 'med', 'high']);

/**
 * Gemini functionDeclarations schema for read tools and draft proposal tool.
 */
const GEMINI_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'get_schedule_overview',
        description:
          'Đọc danh sách các task đang pending của người dùng trong khoảng tối đa ±7 ngày để biết khung giờ bận/rảnh và tránh xếp lịch trùng.',
        parameters: {
          type: 'OBJECT',
          properties: {
            from_date: {
              type: 'STRING',
              description: 'Ngày bắt đầu dạng YYYY-MM-DD (mặc định là hôm nay).'
            },
            to_date: {
              type: 'STRING',
              description: 'Ngày kết thúc dạng YYYY-MM-DD (bao gồm ngày này, tối đa +7 ngày từ hôm nay).'
            }
          }
        }
      },
      {
        name: 'get_notes_by_tag',
        description:
          'Đọc tối đa 10 ghi chú (note) gần đây theo tag liên quan để hiểu thêm ngữ cảnh cá nhân của người dùng.',
        parameters: {
          type: 'OBJECT',
          properties: {
            tag: {
              type: 'STRING',
              description: 'Tên tag không có dấu # (ví dụ: cpp, work, study).'
            }
          },
          required: ['tag']
        }
      },
      {
        name: 'propose_plan',
        description:
          'Tạo bản nháp kế hoạch gồm 1-10 task cụ thể để hiển thị cho người dùng xem trước và xác nhận trước khi lưu vào hệ thống.',
        parameters: {
          type: 'OBJECT',
          properties: {
            goal: {
              type: 'STRING',
              description: 'Tóm tắt ngắn gọn mục tiêu của kế hoạch.'
            },
            items: {
              type: 'ARRAY',
              description: 'Danh sách các task cụ thể (mỗi task 25-60 phút).',
              items: {
                type: 'OBJECT',
                properties: {
                  title: {
                    type: 'STRING',
                    description: 'Tên công việc cụ thể, hành động được ngay (không chung chung).'
                  },
                  due_at_iso: {
                    type: 'STRING',
                    description:
                      'Thời điểm nhắc nhở dạng ISO-8601 kèm múi giờ (vd: 2026-12-03T20:30:00+07:00), bắt buộc lớn hơn thời điểm hiện tại.'
                  },
                  estimated_minutes: {
                    type: 'INTEGER',
                    description: 'Thời lượng ước tính theo phút (thường từ 25 đến 60).'
                  },
                  priority: {
                    type: 'STRING',
                    enum: ['low', 'med', 'high'],
                    description: 'Mức độ ưu tiên.'
                  },
                  tags: {
                    type: 'ARRAY',
                    items: { type: 'STRING' },
                    description: 'Các tag ngắn không có dấu # (vd: ["cpp", "study"]).'
                  }
                },
                required: ['title', 'due_at_iso']
              }
            }
          },
          required: ['goal', 'items']
        }
      }
    ]
  }
];

function parseYmdToStartMs(dateStr, timeZone) {
  const m = String(dateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return zonedWallTimeToUtcMs({ year, month, day, hour: 0, minute: 0, second: 0 }, timeZone);
}

/**
 * Parse ISO-8601 datetime with offset/Z, or local YYYY-MM-DD[T ]HH:mm(:ss) in timeZone.
 */
function parseDueAtIso(raw, timeZone = 'Asia/Ho_Chi_Minh') {
  const str = String(raw || '').trim();
  if (!str) return null;

  // Explicit timezone offset or UTC 'Z'
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
    const parsed = Date.parse(str);
    return Number.isFinite(parsed) ? parsed : null;
  }

  // Local datetime without offset: YYYY-MM-DD[T ]HH:mm(:ss)?
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6] || 0);
  return zonedWallTimeToUtcMs({ year, month, day, hour, minute, second }, timeZone);
}

function sanitizeTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  const clean = new Set();
  for (const t of rawTags) {
    const norm = String(t || '')
      .trim()
      .replace(/^#+/, '')
      .toLowerCase()
      .replace(/[^\p{L}\d_-]+/gu, '');
    if (norm) clean.add(norm.slice(0, 30));
    if (clean.size >= 5) break;
  }
  return Array.from(clean);
}

/**
 * Validate and normalize arguments passed to propose_plan.
 */
function validateProposedPlan(args, { fallbackGoal = '', nowMs = Date.now(), timeZone = 'Asia/Ho_Chi_Minh' } = {}) {
  const errors = [];
  const goal = String(args?.goal || fallbackGoal || '').trim().slice(0, 200);
  if (!goal) {
    errors.push('Thiếu mục tiêu (goal).');
  }

  if (!Array.isArray(args?.items) || args.items.length === 0) {
    errors.push('Danh sách items phải có ít nhất 1 task.');
    return { ok: false, errors };
  }

  const normalizedItems = [];
  const rawItems = args.items.slice(0, MAX_PLAN_ITEMS);

  rawItems.forEach((raw, idx) => {
    const label = `items[${idx}]`;
    const title = String(raw?.title || '').trim().replace(/\s+/g, ' ').slice(0, 200);
    if (!title) {
      errors.push(`${label}.title không được để trống.`);
      return;
    }

    const dueAt = parseDueAtIso(raw?.due_at_iso, timeZone);
    if (dueAt == null) {
      errors.push(`${label}.due_at_iso ("${raw?.due_at_iso || ''}") không đúng định dạng ISO-8601.`);
      return;
    }
    if (dueAt <= nowMs - 60_000) {
      errors.push(`${label}.due_at_iso (${raw.due_at_iso}) nằm trong quá khứ so với hiện tại.`);
      return;
    }

    const rawMin = Number(raw?.estimated_minutes);
    const estimatedMinutes = Number.isFinite(rawMin) ? Math.min(480, Math.max(5, Math.round(rawMin))) : 30;
    const rawPrio = String(raw?.priority || 'med').trim().toLowerCase();
    const priority = VALID_PRIORITIES.has(rawPrio) ? rawPrio : 'med';
    const tags = sanitizeTags(raw?.tags);

    normalizedItems.push({
      title,
      dueAt,
      estimatedMinutes,
      priority,
      tags
    });
  });

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // Sort chronologically so preview reads naturally
  normalizedItems.sort((a, b) => a.dueAt - b.dueAt);

  return {
    ok: true,
    goal,
    items: normalizedItems
  };
}

/**
 * Execute one tool call requested by Gemini inside a bounded, read-safe context.
 */
function executeToolCall(name, args, { chatId, taskRepo, fallbackGoal, nowMs, timeZone }) {
  if (name === 'get_schedule_overview') {
    const minAllowedMs = nowMs - SCHEDULE_CLAMP_DAYS * DAY_MS;
    const maxAllowedMs = nowMs + SCHEDULE_CLAMP_DAYS * DAY_MS;

    const todayBounds = getDayBoundsMs(nowMs, timeZone, 0);
    const defaultEndBounds = getDayBoundsMs(nowMs, timeZone, 7);

    const reqFrom = parseYmdToStartMs(args?.from_date, timeZone);
    const reqToStart = parseYmdToStartMs(args?.to_date, timeZone);
    const reqToEnd = reqToStart != null ? reqToStart + DAY_MS : null;

    const startMs = Math.max(minAllowedMs, reqFrom ?? todayBounds.startMs);
    const endMs = Math.min(maxAllowedMs, Math.max(startMs + DAY_MS, reqToEnd ?? defaultEndBounds.endMs));

    const rows = taskRepo.listPendingTasksInRange(chatId, startMs, endMs, MAX_SCHEDULE_ITEMS);
    const projected = rows.map((t) => ({
      id: t.id,
      title: t.title,
      due_at_local: formatShortDateTime(t.due_at, timeZone),
      priority: t.priority,
      tags: t.tags
    }));

    const nowParts = getTimeZoneParts(nowMs, timeZone);
    return {
      ok: true,
      timezone: timeZone,
      current_time_local: `${nowParts.dateStr} ${nowParts.timeStr}`,
      total_pending: projected.length,
      tasks: projected
    };
  }

  if (name === 'get_notes_by_tag') {
    const tag = String(args?.tag || '').replace(/^#/, '').trim().toLowerCase();
    if (!tag) {
      return { ok: false, error: 'Thiếu tham số tag.' };
    }
    const rows = taskRepo.listNotesByTag(chatId, tag, MAX_NOTE_ITEMS);
    return {
      ok: true,
      tag,
      notes: rows.map((n) => ({
        id: n.id,
        title: n.title,
        tags: n.tags
      }))
    };
  }

  if (name === 'propose_plan') {
    const validation = validateProposedPlan(args, { fallbackGoal, nowMs, timeZone });
    if (!validation.ok) {
      return {
        ok: false,
        error: validation.errors.join(' | ')
      };
    }
    return {
      ok: true,
      accepted: true,
      proposedPlan: {
        goal: validation.goal,
        items: validation.items
      }
    };
  }

  return {
    ok: false,
    error: `Tool không được hỗ trợ: ${name}`
  };
}

module.exports = {
  GEMINI_TOOLS,
  parseDueAtIso,
  validateProposedPlan,
  executeToolCall,
  MAX_SCHEDULE_ITEMS,
  MAX_NOTE_ITEMS,
  MAX_PLAN_ITEMS
};
