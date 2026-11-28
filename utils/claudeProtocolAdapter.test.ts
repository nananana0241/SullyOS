import { describe, expect, it, vi } from 'vitest';
import {
    isClaudeProtocol,
    buildChatEndpointUrl,
    buildChatHeaders,
    toClaudeRequestBody,
    parseClaudeSseToCompletion,
    ClaudeSseAssembler,
} from './claudeProtocolAdapter';

vi.mock('./blobRef', () => ({
    isBlobRef: (v: unknown) => typeof v === 'string' && v.startsWith('blobref:'),
    resolveRefToDataUrl: vi.fn(async (v: string) =>
        v === 'blobref:missing' ? '' : 'data:image/png;base64,QUJD'),
}));

describe('isClaudeProtocol', () => {
    it('只有 claude 算真', () => {
        expect(isClaudeProtocol('claude')).toBe(true);
        expect(isClaudeProtocol('openai')).toBe(false);
        expect(isClaudeProtocol(undefined)).toBe(false);
    });
});

describe('buildChatEndpointUrl / buildChatHeaders', () => {
    it('openai（缺省）走 /chat/completions + Bearer', () => {
        expect(buildChatEndpointUrl('https://api.example.com', undefined)).toBe('https://api.example.com/chat/completions');
        expect(buildChatHeaders('sk-abc', undefined)).toEqual({
            'Content-Type': 'application/json',
            'Authorization': 'Bearer sk-abc',
        });
    });

    it('claude + baseUrl 不带 /v1 → 补上完整 /v1/messages', () => {
        expect(buildChatEndpointUrl('https://api.example.com', 'claude')).toBe('https://api.example.com/v1/messages');
        expect(buildChatHeaders('sk-abc', 'claude')).toEqual({
            'Content-Type': 'application/json',
            'x-api-key': 'sk-abc',
            'anthropic-version': '2023-06-01',
        });
    });

    it('claude + baseUrl 已经带 /v1（OpenAI 兼容站常见填法）→ 不重复拼 /v1，只补 /messages', () => {
        // 回归用例：之前无条件拼 `${baseUrl}/v1/messages` 会在这种填法下
        // 产出 `https://liangxinapi.sbs/v1/v1/messages`，中转站把多出来的
        // /v1 当未知路径直接 401（跟 key/额度完全无关，用户切回 OpenAI 协议
        // 又能用，排查时很容易误判成账号问题）。
        expect(buildChatEndpointUrl('https://liangxinapi.sbs/v1', 'claude')).toBe('https://liangxinapi.sbs/v1/messages');
        expect(buildChatEndpointUrl('https://liangxinapi.sbs/v1/', 'claude')).toBe('https://liangxinapi.sbs/v1/messages');
    });
});

describe('toClaudeRequestBody', () => {
    it('合并多条 system 消息成顶层 system 字段，messages 只剩 user/assistant', async () => {
        const body = await toClaudeRequestBody({
            model: 'claude-3-5-sonnet',
            messages: [
                { role: 'system', content: '稳定前缀' },
                { role: 'user', content: '你好' },
                { role: 'assistant', content: '你也好' },
                { role: 'system', content: '易变尾段' },
            ],
            temperature: 0.7,
            max_tokens: 2000,
            stream: false,
        });
        expect(body.system).toBe('稳定前缀\n\n易变尾段');
        expect(body.messages).toEqual([
            { role: 'user', content: [{ type: 'text', text: '你好' }] },
            { role: 'assistant', content: [{ type: 'text', text: '你也好' }] },
        ]);
        expect(body.stream).toBe(true); // 强制流式，不管调用方传了什么
        expect(body.temperature).toBe(0.7);
        expect(body.max_tokens).toBe(2000);
    });

    it('data: URL 图片转成 Claude 的 image/source 内容块', async () => {
        const body = await toClaudeRequestBody({
            model: 'claude-3-5-sonnet',
            messages: [
                { role: 'user', content: [
                    { type: 'text', text: '看看这张图' },
                    { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
                ] },
            ],
        });
        expect(body.messages[0].content).toEqual([
            { type: 'text', text: '看看这张图' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
        ]);
    });

    it('blobref 令牌在转换时就读出真实图片数据（不是靠事后文本替换）', async () => {
        const body = await toClaudeRequestBody({
            model: 'claude-3-5-sonnet',
            messages: [
                { role: 'user', content: [
                    { type: 'image_url', image_url: { url: 'blobref:abc123' } },
                ] },
            ],
        });
        expect(body.messages[0].content).toEqual([
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
        ]);
    });

    it('图片已丢失（blobref 解析不出）退化成文字占位，不报错', async () => {
        const body = await toClaudeRequestBody({
            model: 'claude-3-5-sonnet',
            messages: [
                { role: 'user', content: [
                    { type: 'image_url', image_url: { url: 'blobref:missing' } },
                ] },
            ],
        });
        expect(body.messages[0].content).toEqual([{ type: 'text', text: '[图片：数据已不可用]' }]);
    });

    it('http(s) 外链图片退化成文字占位（Claude 原生不支持远程 URL）', async () => {
        const body = await toClaudeRequestBody({
            model: 'claude-3-5-sonnet',
            messages: [
                { role: 'user', content: [
                    { type: 'image_url', image_url: { url: 'https://example.com/pic.png' } },
                ] },
            ],
        });
        expect(body.messages[0].content).toEqual([{ type: 'text', text: '[图片：链接格式，Claude 协议暂不支持直接发送]' }]);
    });

    it('没有 system 消息时不产生 system 字段', async () => {
        const body = await toClaudeRequestBody({
            model: 'claude-3-5-sonnet',
            messages: [{ role: 'user', content: 'hi' }],
        });
        expect(body.system).toBeUndefined();
    });

    it('tools 非空时原样带过去（工具模式不在覆盖范围内）', async () => {
        const tools = [{ type: 'function', function: { name: 'foo' } }];
        const body = await toClaudeRequestBody({
            model: 'claude-3-5-sonnet',
            messages: [{ role: 'user', content: 'hi' }],
            tools,
        });
        expect(body.tools).toBe(tools);
    });
});

describe('ClaudeSseAssembler / parseClaudeSseToCompletion', () => {
    const buildSse = (lines: string[]) => lines.join('\n');

    it('汇总 content_block_delta 文本增量成完整正文', () => {
        const raw = buildSse([
            'event: message_start',
            'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}',
            '',
            'event: content_block_start',
            'data: {"type":"content_block_start","content_block":{"type":"text"}}',
            '',
            'event: content_block_delta',
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}',
            '',
            'event: content_block_delta',
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"呀"}}',
            '',
            'event: content_block_stop',
            'data: {"type":"content_block_stop"}',
            '',
            'event: message_delta',
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}',
            '',
            'event: message_stop',
            'data: {"type":"message_stop"}',
        ]);
        const result = parseClaudeSseToCompletion(raw);
        expect(result.choices[0].message.content).toBe('你好呀');
        expect(result.choices[0].message.role).toBe('assistant');
        expect(result.choices[0].finish_reason).toBe('end_turn');
        expect(result.usage).toEqual({ prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 });
    });

    it('thinking_delta 拼进 reasoning_content，不混进正文', () => {
        const raw = buildSse([
            'event: content_block_delta',
            'data: {"delta":{"type":"thinking_delta","thinking":"让我想想"}}',
            'event: content_block_delta',
            'data: {"delta":{"type":"text_delta","text":"答案是42"}}',
        ]);
        const result = parseClaudeSseToCompletion(raw);
        expect(result.choices[0].message.content).toBe('答案是42');
        expect(result.choices[0].message.reasoning_content).toBe('让我想想');
    });

    it('没有任何事件时返回 null（不是空字符串正文）', () => {
        expect(parseClaudeSseToCompletion('')).toBeNull();
    });

    it('error 事件抛出可读错误', () => {
        const asm = new ClaudeSseAssembler();
        expect(() => asm.feedEvent('error', { error: { message: '鉴权失败' } })).toThrow(/鉴权失败/);
    });

    it('feedLine 逐行喂入跟 feedEvent 整包喂入结果一致（真流式路径复用同一份逻辑）', () => {
        const raw = buildSse([
            'event: content_block_delta',
            'data: {"delta":{"type":"text_delta","text":"a"}}',
            'event: content_block_delta',
            'data: {"delta":{"type":"text_delta","text":"b"}}',
            'event: message_stop',
            'data: {"type":"message_stop"}',
        ]);
        const asm = new ClaudeSseAssembler();
        let sawDone = false;
        for (const line of raw.split('\n')) {
            const d = asm.feedLine(line);
            if (d.done) sawDone = true;
        }
        expect(asm.content).toBe('ab');
        expect(sawDone).toBe(true);
    });
});
