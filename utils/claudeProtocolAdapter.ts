/**
 * Claude（Anthropic Messages API）协议适配层 —— 只给「普通聊天」这一条路径用。
 *
 * SullyOS 的请求/响应处理统一按 OpenAI 兼容格式写（见 utils/safeApi.ts 的
 * SseAssembler、hooks/useChatAI.ts 的 baseReqBody）。中转站如果是 Anthropic
 * 原生协议（而不是 OpenAI 兼容层），直连会报错：URL 要 `/v1/messages` 不是
 * `/chat/completions`，认证头要 `x-api-key` 不是 `Authorization: Bearer`，
 * messages 数组里不能有 role:'system'（必须是顶层 `system` 字段），图片字段
 * 形状也不同。
 *
 * 这层只做两件事，调用方（useChatAI.ts）两头都不用关心协议细节：
 *   - toClaudeRequestBody(openaiBody)：把现有 baseReqBody（OpenAI 形状）转成
 *     Anthropic Messages API 要的请求体。
 *   - parseClaudeSseEvent / finishClaudeSse：把 Claude 原生 SSE 事件流解析，
 *     汇总成跟 SseAssembler.finish() 一样的 `{choices:[{message:{content}}],
 *     usage}` 结构，下游 extractContent 等现有代码不用改一行。
 *
 * 范围边界（用户确认过）：麦当劳/瑞幸点单、MCP 工具调用、见面/通话/群聊/小屋/
 * VR 这些通道不在这层覆盖范围内——Claude 协议开着时这些仍按原 OpenAI 格式发送，
 * 对不支持 OpenAI 格式的中转会继续报错，但这些功能用得少，用户接受这个取舍。
 * 同理：Claude 协议下工具模式（tools 非空）不做转换，直接按原样发送。
 */

import type { DialogueApiProtocol } from '../types';
import { mergeSystemMessages } from './systemMessageMerge';
import { isBlobRef, resolveRefToDataUrl } from './blobRef';

export const CLAUDE_ANTHROPIC_VERSION = '2023-06-01';

export const isClaudeProtocol = (protocol?: DialogueApiProtocol): boolean => protocol === 'claude';

/**
 * `/v1/messages`（Claude 原生）或 `/chat/completions`（OpenAI 兼容，现状）。
 *
 * 用户填的 baseUrl 跟 OpenAI 兼容站的惯例一样，通常已经带了 `/v1`
 * （如 `https://xxx.com/v1`），OpenAI 协议那边一直是直接拼 `/chat/completions`
 * 不会重复。Claude 协议如果无条件拼 `/v1/messages`，baseUrl 已带 `/v1` 时就会
 * 变成 `.../v1/v1/messages`——这个多出来的 `/v1` 会被中转站当成未知路径，
 * 直接拒绝（表现为一个跟 key 完全无关的 401）。所以这里先探一下结尾是不是
 * 已经是 `/v1`，是就只补 `/messages`，不是才整段补上。
 */
export const buildChatEndpointUrl = (baseUrl: string, protocol?: DialogueApiProtocol): string => {
    if (!isClaudeProtocol(protocol)) return `${baseUrl}/chat/completions`;
    return /\/v1\/?$/.test(baseUrl) ? `${baseUrl.replace(/\/+$/, '')}/messages` : `${baseUrl}/v1/messages`;
};

/** Claude 原生认证走 x-api-key + anthropic-version，不是 Authorization: Bearer。 */
export const buildChatHeaders = (apiKey: string, protocol?: DialogueApiProtocol): Record<string, string> =>
    isClaudeProtocol(protocol)
        ? { 'Content-Type': 'application/json', 'x-api-key': apiKey || '', 'anthropic-version': CLAUDE_ANTHROPIC_VERSION }
        : { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey || 'sk-none'}` };

/** 判断这个请求 URL 是不是打到 Claude 原生 /v1/messages（对称于 safeApi.isChatCompletionUrl）。 */
export function isClaudeMessagesUrl(url: string): boolean {
    return url.includes('/v1/messages');
}

type OpenAiChatMessage = { role: string; content: any };

const dataUrlToSource = (value: string): { type: 'base64'; media_type: string; data: string } | null => {
    const m = /^data:([^;]+);base64,(.+)$/s.exec(value);
    if (!m) return null;
    return { type: 'base64', media_type: m[1], data: m[2] };
};

/**
 * 把一条 OpenAI 形状的 message.content 转成 Claude 要的内容块数组。
 * 字符串原样包成 [{type:'text',text}]；带图片的数组形态（[{type:'text'},
 * {type:'image_url',image_url:{url}}]）逐块转换：
 *   - image_url.url 是 data: URL → {type:'image', source:{type:'base64',...}}
 *   - 是本机 blobref 令牌（图片还没发请求前统一解析成 data: URL 的那一步——
 *     见 utils/apiBlobRefs.ts——在这里还没跑过，所以这个转换必须自己读一次）
 *     → 读出 Blob 转 base64；读不到（图已丢）才退化成文字占位。
 *   - 其余（http(s) 外链等 Claude 原生不支持的远程 URL）→ 退化成一行文字说明，
 *     不静默丢图片（至少角色知道"这里本该有张图"，而不是读到一串没人提过的空白）。
 */
const toClaudeContentBlocks = async (content: any): Promise<any[]> => {
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    if (!Array.isArray(content)) return [{ type: 'text', text: String(content ?? '') }];
    const blocks: any[] = [];
    for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
            blocks.push({ type: 'text', text: part.text });
        } else if (part.type === 'image_url' && part.image_url?.url) {
            const url = String(part.image_url.url);
            if (isBlobRef(url)) {
                const dataUrl = await resolveRefToDataUrl(url).catch(() => '');
                const source = dataUrl ? dataUrlToSource(dataUrl) : null;
                blocks.push(source ? { type: 'image', source } : { type: 'text', text: '[图片：数据已不可用]' });
            } else if (url.startsWith('data:')) {
                const source = dataUrlToSource(url);
                blocks.push(source ? { type: 'image', source } : { type: 'text', text: '[图片：数据已不可用]' });
            } else {
                // http(s) 外链：Claude Messages API 不接受远程 URL，只能退化成文字占位。
                blocks.push({ type: 'text', text: '[图片：链接格式，Claude 协议暂不支持直接发送]' });
            }
        }
    }
    return blocks.length ? blocks : [{ type: 'text', text: '' }];
};

/**
 * 把现有 baseReqBody（OpenAI 形状：messages 含 role:'system'，图片用 image_url）
 * 转成 Anthropic Messages API 要的请求体：
 *   - 所有 role:'system' 合并成一条，提到顶层 `system` 字符串字段；
 *   - messages 只剩 user/assistant，content 统一转成内容块数组；
 *   - 强制 stream:true（用户要求 Claude 协议下必须流式输出）；
 *   - thinking/extra_body/reasoning_effort/stream_options（OpenAI 方言）原样
 *     剥掉换成 Claude 原生的 thinking 字段（如果调用方已经设了 thinking，直接
 *     保留它的 type/budget_tokens，形状本来就和 Anthropic 原生一致）。
 *   - tools 非空（工具模式）不转换，原样带过去——这类请求本就在覆盖范围外。
 */
export async function toClaudeRequestBody(openaiBody: Record<string, any>): Promise<Record<string, any>> {
    const rawMessages: OpenAiChatMessage[] = Array.isArray(openaiBody.messages) ? openaiBody.messages : [];
    const merged = mergeSystemMessages(rawMessages);
    const systemMsg = merged.find(m => m.role === 'system');
    const system = systemMsg
        ? (typeof systemMsg.content === 'string' ? systemMsg.content : JSON.stringify(systemMsg.content))
        : undefined;
    const messages = await Promise.all(
        merged
            .filter(m => m.role !== 'system')
            .map(async m => ({ role: m.role, content: await toClaudeContentBlocks(m.content) })),
    );

    const body: Record<string, any> = {
        model: openaiBody.model,
        messages,
        max_tokens: openaiBody.max_tokens ?? 4096,
        stream: true, // Claude 协议下强制流式
    };
    if (system) body.system = system;
    if (typeof openaiBody.temperature === 'number') body.temperature = openaiBody.temperature;
    if (Array.isArray(openaiBody.tools) && openaiBody.tools.length) body.tools = openaiBody.tools;
    if (openaiBody.thinking) body.thinking = openaiBody.thinking;
    return body;
}

/**
 * Claude 原生 SSE 事件流的增量拼装器。
 *
 * 事件类型（Anthropic Messages API streaming）：
 *   message_start → {message:{usage:{input_tokens}}}
 *   content_block_start → {content_block:{type:'text'|'thinking'|'tool_use',...}}
 *   content_block_delta → {delta:{type:'text_delta',text}|{type:'thinking_delta',thinking}}
 *   content_block_stop
 *   message_delta → {delta:{stop_reason}, usage:{output_tokens}}
 *   message_stop
 *
 * finish() 汇总成跟 utils/safeApi.ts SseAssembler.finish() 一样的
 * `{choices:[{message:{role,content,reasoning_content?},finish_reason}],usage}`
 * 结构，下游 extractContent / token 统计代码不用改一行。
 */
export class ClaudeSseAssembler {
    // 公开只读访问（非 private）：跟 utils/safeApi.ts 的 SseAssembler.content 同样的
    // 调用约定，readBodyWithStreaming 的 emit() 回调两种 assembler 都要读 .content。
    content = '';
    private reasoning = '';
    private stopReason: string | null = null;
    private inputTokens = 0;
    private outputTokens = 0;
    private gotAnyEvent = false;
    private pendingEventName = '';

    /**
     * 逐行喂入（跟 utils/safeApi.ts 的 SseAssembler.feedLine 同样的调用约定，
     * 供 readBodyWithStreaming 的真流式路径复用）。Claude 的 SSE 帧是
     * `event: xxx` 紧跟 `data: {...}`，跨两行才能拼出一个完整事件，所以
     * 这里记一下上一行看到的 event 名，等 data 行到达时再真正处理。
     */
    feedLine(line: string): { content: string; reasoning: string; done: boolean } {
        if (line.startsWith('event:')) {
            this.pendingEventName = line.slice(6).trim();
            return { content: '', reasoning: '', done: false };
        }
        if (!line.startsWith('data:')) return { content: '', reasoning: '', done: false };
        const payload = line.slice(5).trim();
        if (!payload) return { content: '', reasoning: '', done: false };
        let data: any;
        try { data = JSON.parse(payload); } catch { return { content: '', reasoning: '', done: false }; }
        const eventName = this.pendingEventName || data?.type || '';
        return this.feedEvent(eventName, data);
    }

    feedEvent(eventName: string, data: any): { content: string; reasoning: string; done: boolean } {
        this.gotAnyEvent = true;
        let delta = '';
        let reasoningDelta = '';
        if (eventName === 'message_start') {
            const usage = data?.message?.usage;
            if (usage?.input_tokens) this.inputTokens = usage.input_tokens;
        } else if (eventName === 'content_block_delta') {
            const d = data?.delta;
            if (d?.type === 'text_delta' && typeof d.text === 'string') {
                delta = d.text;
                this.content += delta;
            } else if (d?.type === 'thinking_delta' && typeof d.thinking === 'string') {
                reasoningDelta = d.thinking;
                this.reasoning += reasoningDelta;
            }
        } else if (eventName === 'message_delta') {
            if (data?.delta?.stop_reason) this.stopReason = data.delta.stop_reason;
            if (data?.usage?.output_tokens) this.outputTokens = data.usage.output_tokens;
        } else if (eventName === 'message_stop') {
            return { content: '', reasoning: '', done: true };
        } else if (eventName === 'error') {
            throw new Error(`Claude API流式错误: ${data?.error?.message || JSON.stringify(data)}`);
        }
        return { content: delta, reasoning: reasoningDelta, done: false };
    }

    get reasoningContent(): string {
        return this.reasoning;
    }

    finish(): any | null {
        if (!this.gotAnyEvent) return null;
        return {
            id: 'claude-sse-assembled',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: '',
            choices: [{
                index: 0,
                message: {
                    role: 'assistant',
                    content: this.content,
                    ...(this.reasoning ? { reasoning_content: this.reasoning } : {}),
                },
                // Anthropic 的 stop_reason 命名和 OpenAI finish_reason 不同，但下游代码
                // 只用它判断"有没有正常结束"，字符串本身不参与分支逻辑，原样传即可。
                finish_reason: this.stopReason,
            }],
            // 统一命名成 prompt_tokens/completion_tokens/total_tokens，
            // 跟 hooks/useChatAI.ts 现有的 token 统计读取字段对齐。
            usage: (this.inputTokens || this.outputTokens) ? {
                prompt_tokens: this.inputTokens,
                completion_tokens: this.outputTokens,
                total_tokens: this.inputTokens + this.outputTokens,
            } : undefined,
        };
    }
}

/** 整包（非真流式）响应文本按 Claude SSE 事件格式解析，汇总成兼容结构。 */
export function parseClaudeSseToCompletion(raw: string): any | null {
    const asm = new ClaudeSseAssembler();
    for (const line of raw.split(/\r?\n/)) asm.feedLine(line);
    return asm.finish();
}
