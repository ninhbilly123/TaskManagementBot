const { getTimeZoneParts, VI_WEEKDAYS, formatShortDateTime } = require('../utils/time');
const { GEMINI_TOOLS, executeToolCall } = require('./tools');

const DEFAULT_MAX_TOOL_ROUNDS = 5;

function formatUtcOffset(epochMs, timeZone) {
  const p = getTimeZoneParts(epochMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const diffMin = Math.round((asUtc - epochMs) / 60000);
  const sign = diffMin >= 0 ? '+' : '-';
  const abs = Math.abs(diffMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

function buildSystemInstruction({ nowMs, timeZone }) {
  const p = getTimeZoneParts(nowMs, timeZone);
  const offset = formatUtcOffset(nowMs, timeZone);
  const weekdayLabel = VI_WEEKDAYS[p.weekday];

  return [
    'Bạn là trợ lý lập kế hoạch công việc cá nhân trên Telegram, trả lời ngắn gọn bằng tiếng Việt.',
    `Thời điểm hiện tại: ${weekdayLabel}, ${p.dateStr} ${p.timeStr} (múi giờ ${timeZone}, UTC${offset}).`,
    'Quy trình bắt buộc:',
    '1. Trước khi xếp lịch, luôn gọi tool get_schedule_overview để kiểm tra các việc đang pending và né giờ bận của người dùng.',
    '2. Nếu mục tiêu có chủ đề cụ thể (vd C++, thuật toán, công việc...), có thể gọi thêm get_notes_by_tag nếu hữu ích.',
    '3. Khi mục tiêu đủ rõ ràng để lập kế hoạch, HÃY gọi tool propose_plan với 3 đến 5 task nhỏ, cụ thể, hành động được ngay (mỗi task 25-60 phút; tránh tiêu đề chung chung như "Học cơ bản").',
    `4. Mọi trường due_at_iso trong propose_plan phải ở định dạng ISO-8601 kèm múi giờ "${offset}" (vd: ${p.dateStr}T20:30:00${offset}) và PHẢI lớn hơn thời điểm hiện tại (${p.dateStr} ${p.timeStr}).`,
    '5. Chỉ trả lời bằng văn bản thuần (KHÔNG gọi propose_plan) khi yêu cầu quá mơ hồ đến mức không thể chia việc (vd chỉ gõ mỗi từ "học"); khi đó hỏi tối đa 1-2 câu ngắn gọn để làm rõ.'
  ].join('\n');
}

/**
 * Compact conversation history for persistence (keeps text turns cleanly for follow-up clarification/revision).
 */
function compactConversation(contents, maxTurns = 8) {
  const compact = [];
  for (const turn of contents) {
    if (!turn || !Array.isArray(turn.parts)) continue;
    const textParts = turn.parts
      .filter((p) => typeof p.text === 'string' && !p.thought && p.text.trim())
      .map((p) => ({ text: p.text.trim().slice(0, 1500) }));
    if (textParts.length > 0) {
      compact.push({ role: turn.role, parts: textParts });
    }
  }
  return compact.slice(-maxTurns);
}

/**
 * Create Gemini Goal Planner service orchestrating tool calling, draft creation, clarification, and revision.
 */
function createPlannerService({
  geminiClient,
  taskRepo,
  draftRepo,
  defaultTimeZone = 'Asia/Ho_Chi_Minh',
  maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS
}) {
  async function runToolLoop({ chatId, initialContents, fallbackGoal, timeZone, nowMs }) {
    const systemInstruction = buildSystemInstruction({ nowMs, timeZone });
    const contents = initialContents.map((c) => ({ ...c }));

    for (let round = 0; round < maxToolRounds; round += 1) {
      const response = await geminiClient.generateContent({
        systemInstruction,
        contents,
        tools: GEMINI_TOOLS
      });

      if (response.content) {
        contents.push(response.content);
      }

      if (response.functionCalls.length === 0) {
        if (response.text) {
          return {
            kind: 'clarify',
            message: response.text,
            goal: fallbackGoal,
            conversation: compactConversation(contents)
          };
        }
        return {
          kind: 'error',
          message: '⚠️ Gemini không trả về kế hoạch hay câu trả lời. Bạn vui lòng thử lại.'
        };
      }

      const responseParts = [];
      for (const call of response.functionCalls) {
        const result = executeToolCall(call.name, call.args, {
          chatId,
          taskRepo,
          fallbackGoal,
          nowMs,
          timeZone
        });

        if (call.name === 'propose_plan' && result.ok && result.proposedPlan) {
          return {
            kind: 'proposed',
            proposedPlan: result.proposedPlan,
            conversation: compactConversation(contents)
          };
        }

        responseParts.push({
          functionResponse: {
            name: call.name,
            response: result
          }
        });
      }

      contents.push({
        role: 'user',
        parts: responseParts
      });
    }

    return {
      kind: 'error',
      message: '⚠️ AI xử lý quá số bước cho phép mà chưa chốt được kế hoạch. Hãy thử mô tả mục tiêu cụ thể hơn.'
    };
  }

  return {
    isConfigured() {
      return geminiClient.isConfigured();
    },

    async generatePlan({ chatId, goal, timeZone = defaultTimeZone, nowMs = Date.now() }) {
      const cleanGoal = String(goal || '').trim();
      if (!cleanGoal) {
        return { kind: 'error', message: '⚠️ Bạn chưa nhập mục tiêu cần lập kế hoạch.' };
      }

      const loopRes = await runToolLoop({
        chatId,
        initialContents: [{ role: 'user', parts: [{ text: cleanGoal }] }],
        fallbackGoal: cleanGoal,
        timeZone,
        nowMs
      });

      if (loopRes.kind !== 'proposed') {
        return loopRes;
      }

      const draft = draftRepo.createDraft({
        chatId,
        goal: loopRes.proposedPlan.goal,
        items: loopRes.proposedPlan.items,
        conversation: loopRes.conversation,
        nowMs
      });

      return { kind: 'draft', draft };
    },

    async continueClarification({ chatId, answer, priorGoal, conversation = [], timeZone = defaultTimeZone, nowMs = Date.now() }) {
      const cleanAnswer = String(answer || '').trim();
      const baseHistory = Array.isArray(conversation) && conversation.length > 0
        ? conversation
        : [{ role: 'user', parts: [{ text: priorGoal || '' }] }];

      const initialContents = [
        ...baseHistory,
        { role: 'user', parts: [{ text: cleanAnswer }] }
      ];

      const loopRes = await runToolLoop({
        chatId,
        initialContents,
        fallbackGoal: priorGoal || cleanAnswer,
        timeZone,
        nowMs
      });

      if (loopRes.kind !== 'proposed') {
        return loopRes;
      }

      const draft = draftRepo.createDraft({
        chatId,
        goal: loopRes.proposedPlan.goal,
        items: loopRes.proposedPlan.items,
        conversation: loopRes.conversation,
        nowMs
      });

      return { kind: 'draft', draft };
    },

    async reviseDraft({ chatId, draftId, instruction, timeZone = defaultTimeZone, nowMs = Date.now() }) {
      const current = draftRepo.getById(draftId, chatId, nowMs);
      if (!current || current.status !== 'pending' || current.isExpired) {
        return { kind: 'error', message: '⚠️ Bản nháp này đã được xử lý hoặc đã hết hạn.' };
      }

      const currentSummary = current.items.map((item, idx) => ({
        step: idx + 1,
        title: item.title,
        due_at_local: formatShortDateTime(item.dueAt, timeZone),
        estimated_minutes: item.estimatedMinutes,
        priority: item.priority,
        tags: item.tags
      }));

      const revisionPrompt =
        `Kế hoạch nháp hiện tại cho mục tiêu "${current.goal}":\n` +
        `${JSON.stringify(currentSummary, null, 2)}\n\n` +
        `Yêu cầu chỉnh sửa của người dùng: ${String(instruction || '').trim()}\n` +
        `Hãy cập nhật kế hoạch theo đúng yêu cầu trên và gọi tool propose_plan với danh sách mới.`;

      const loopRes = await runToolLoop({
        chatId,
        initialContents: [{ role: 'user', parts: [{ text: revisionPrompt }] }],
        fallbackGoal: current.goal,
        timeZone,
        nowMs
      });

      if (loopRes.kind !== 'proposed') {
        return loopRes;
      }

      const updated = draftRepo.updateDraft(draftId, chatId, {
        goal: loopRes.proposedPlan.goal,
        items: loopRes.proposedPlan.items,
        conversation: loopRes.conversation,
        nowMs
      });

      if (!updated) {
        return { kind: 'error', message: '⚠️ Không thể cập nhật bản nháp (có thể đã được xác nhận hoặc hủy).' };
      }

      return { kind: 'draft', draft: updated };
    }
  };
}

module.exports = {
  createPlannerService,
  buildSystemInstruction,
  formatUtcOffset,
  DEFAULT_MAX_TOOL_ROUNDS
};
