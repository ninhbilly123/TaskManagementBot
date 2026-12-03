const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_TIMEOUT_MS = 30000;

class GeminiApiError extends Error {
  constructor(code, message, { status = null, userMessage = null } = {}) {
    super(message);
    this.name = 'GeminiApiError';
    this.code = code;
    this.status = status;
    this.userMessage = userMessage || message;
  }
}

/**
 * Create a lightweight Google Gemini REST API client supporting native Function Calling.
 */
function createGeminiClient({
  apiKey = '',
  model = 'gemini-2.5-flash',
  baseUrl = DEFAULT_BASE_URL,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = global.fetch
} = {}) {
  const cleanKey = String(apiKey || '').trim();
  const cleanModel = String(model || 'gemini-2.5-flash').trim();
  const cleanBase = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');

  return {
    isConfigured() {
      return cleanKey.length > 0;
    },

    getModel() {
      return cleanModel;
    },

    async generateContent({ systemInstruction, contents, tools = [], temperature = 0.4 }) {
      if (!cleanKey) {
        throw new GeminiApiError(
          'MISSING_API_KEY',
          'Missing GEMINI_API_KEY',
          {
            userMessage:
              '⚠️ Chưa cấu hình <code>GEMINI_API_KEY</code> trong file <code>.env</code>.\n' +
              'Các tính năng ghi chú &amp; nhắc deadline theo quy tắc vẫn hoạt động bình thường.'
          }
        );
      }

      if (typeof fetchImpl !== 'function') {
        throw new GeminiApiError('NO_FETCH', 'Global fetch is unavailable', {
          userMessage: '❌ Môi trường Node không hỗ trợ fetch.'
        });
      }

      const url = `${cleanBase}/models/${encodeURIComponent(cleanModel)}:generateContent`;
      const body = {
        contents,
        generationConfig: { temperature }
      };

      if (systemInstruction) {
        body.systemInstruction = {
          parts: [{ text: systemInstruction }]
        };
      }
      if (Array.isArray(tools) && tools.length > 0) {
        body.tools = tools;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      let response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': cleanKey
          },
          body: JSON.stringify(body),
          signal: controller.signal
        });
      } catch (err) {
        if (err?.name === 'AbortError') {
          throw new GeminiApiError('TIMEOUT', `Gemini API timed out after ${timeoutMs}ms`, {
            userMessage: '⏱️ Gemini API phản hồi quá chậm (quá 30 giây). Bạn vui lòng thử lại.'
          });
        }
        throw new GeminiApiError('NETWORK', err?.message || 'Network error', {
          userMessage: '🌐 Không kết nối được tới Gemini API. Hãy kiểm tra kết nối mạng.'
        });
      } finally {
        clearTimeout(timer);
      }

      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }

      if (!response.ok) {
        const apiMsg = data?.error?.message || response.statusText || `HTTP ${response.status}`;
        if (response.status === 401 || response.status === 403) {
          throw new GeminiApiError('AUTH', apiMsg, {
            status: response.status,
            userMessage: '⚠️ <code>GEMINI_API_KEY</code> không hợp lệ hoặc không có quyền truy cập model đã cấu hình.'
          });
        }
        if (response.status === 429) {
          throw new GeminiApiError('RATE_LIMIT', apiMsg, {
            status: response.status,
            userMessage: '⚠️ Gemini API đang vượt giới hạn quota / rate-limit. Hãy thử lại sau ít phút.'
          });
        }
        throw new GeminiApiError('API_ERROR', apiMsg, {
          status: response.status,
          userMessage: `❌ Gemini API báo lỗi (HTTP ${response.status}). Vui lòng thử lại sau.`
        });
      }

      const candidate = data?.candidates?.[0];
      if (!candidate || !candidate.content) {
        const blockReason = data?.promptFeedback?.blockReason;
        throw new GeminiApiError('EMPTY_RESPONSE', blockReason || 'Empty candidate from Gemini', {
          userMessage: blockReason
            ? `⚠️ Yêu cầu bị Gemini từ chối (${blockReason}).`
            : '⚠️ Gemini không trả về kết quả. Vui lòng thử lại.'
        });
      }

      const parts = Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
      const functionCalls = [];
      const textParts = [];

      for (const part of parts) {
        if (part.functionCall && part.functionCall.name) {
          functionCalls.push({
            name: part.functionCall.name,
            args: part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {}
          });
        } else if (typeof part.text === 'string' && !part.thought) {
          textParts.push(part.text);
        }
      }

      return {
        content: candidate.content,
        functionCalls,
        text: textParts.join('\n').trim(),
        finishReason: candidate.finishReason || null
      };
    }
  };
}

module.exports = {
  GeminiApiError,
  createGeminiClient,
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS
};
