export {};
/**
 * 在线手动加好友：在已登录的账号上直接触发，不需要重启或重新登录。
 *
 * 两种方式：
 * - share_link：微信分享链接（?uid=...&openid=...&share_source=...&doc_id=...），
 *   调 UserService.ReportArkClick，模拟已登录状态下点击分享链接。仅微信账号可用。
 * - gid：按 GID 申请。VisitService.Enter 进入对方农场，读取 EnterReply.apply_key（field 10），
 *   VisitService.Leave 离开，再用 friend_gid + apply_key 调 FriendService.ApplyFriend。
 *   Enter 失败或没有凭证时返回服务器原始错误，不拼造凭证，也不发送 ApplyFriend。
 * - auto（默认）：一行里同时有 uid 和 openid 且当前是微信账号时走 share_link，
 *   否则只要有正整数 GID / uid 就走 gid。
 */

const { CONFIG } = require('../../config/config');
const { sendMsgAsync } = require('../../utils/network');
const { types } = require('../../utils/proto');
const { toLong, log, sleep } = require('../../utils/utils');
const { enterFriendFarm, leaveFriendFarm } = require('./api');
const { sendReportArkClick } = require('../invite');

type ManualAddMode = 'auto' | 'share_link' | 'gid';
type ItemMethod = 'ReportArkClick' | 'ApplyFriend' | '';
type InputType = 'share_link' | 'gid' | 'unknown';

interface ParsedLine {
    line: string;
    uid: string;
    openid: string;
    shareSource: string;
    hasQuery: boolean;
    pureGid: string;
}

interface ManualAddItemResult {
    ok: boolean;
    input: string;
    inputType: InputType;
    method: ItemMethod;
    gid: number;
    enterOk?: boolean;
    applyKeyPrefix?: string;
    applySent?: boolean;
    error?: string;
    errorCode?: number;
    errorMessage?: string;
}

const MAX_LINES_PER_REQUEST = 50;
const ITEM_DELAY_MS = 2000;

function isWxPlatform(platform: unknown = CONFIG.platform): boolean {
    return ['wx', 'wechat'].includes(String(platform || '').toLowerCase());
}

function normalizeMode(mode: unknown): ManualAddMode {
    const m = String(mode || 'auto').trim().toLowerCase();
    if (m === 'share_link' || m === 'share' || m === 'reportarkclick') return 'share_link';
    if (m === 'gid' || m === 'apply_friend' || m === 'applyfriend') return 'gid';
    return 'auto';
}

function splitInputLines(input: unknown): string[] {
    const raw: string[] = Array.isArray(input)
        ? input.map(v => String(v ?? ''))
        : (typeof input === 'object' && input !== null ? [] : String(input ?? '').split(/\r?\n/));
    return raw
        .flatMap(line => line.split(/\r?\n/))
        .map(line => line.trim())
        .filter(line => line.length > 0);
}

/** 从一行文本里取出 query 部分：支持纯 query、?query、完整 URL、XML/文本中夹带的参数。 */
function extractQuery(line: string): string {
    let text = line.replace(/&amp;/gi, '&').replace(/<!\[CDATA\[|\]\]>/g, '');
    const qIndex = text.indexOf('?');
    if (qIndex >= 0) {
        text = text.slice(qIndex + 1);
    } else {
        const m = text.match(/(^|[^\w])uid=/i);
        if (m && m.index !== undefined) text = text.slice(m.index + m[1].length);
    }
    const end = text.search(/[\s<>"'#]/);
    if (end >= 0) text = text.slice(0, end);
    return text;
}

function parseLine(line: string): ParsedLine {
    const trimmed = line.trim();
    const isPure = /^\d{1,18}$/.test(trimmed);
    const query = isPure ? '' : extractQuery(trimmed);
    const params = new URLSearchParams(query);
    const uidRaw = String(params.get('uid') || '').trim();
    return {
        line: trimmed,
        uid: /^\d{1,18}$/.test(uidRaw) && Number(uidRaw) > 0 ? String(Number(uidRaw)) : '',
        openid: String(params.get('openid') || '').trim(),
        shareSource: String(params.get('share_source') || '').trim(),
        hasQuery: !isPure && /(^|&)(uid|openid)=/i.test(query),
        pureGid: isPure && Number(trimmed) > 0 ? String(Number(trimmed)) : '',
    };
}

function dedupeKey(parsed: ParsedLine): string {
    const id = parsed.pureGid || parsed.uid;
    if (id) return `id:${id}`;
    return `raw:${parsed.line}`;
}

/** 解析并按 uid/gid 去重，保留首次出现的顺序。 */
function parseAndDedupe(input: unknown): ParsedLine[] {
    const seen = new Set<string>();
    const out: ParsedLine[] = [];
    for (const line of splitInputLines(input)) {
        const parsed = parseLine(line);
        const key = dedupeKey(parsed);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(parsed);
    }
    return out;
}

function chooseMethod(parsed: ParsedLine, mode: ManualAddMode, wx: boolean): { method: ItemMethod; inputType: InputType; error?: string } {
    const isShare = !!parsed.uid && !!parsed.openid;
    const inputType: InputType = parsed.hasQuery ? 'share_link' : (parsed.pureGid ? 'gid' : 'unknown');
    if (mode === 'share_link') {
        if (!wx) return { method: '', inputType, error: '分享链接加好友（ReportArkClick）仅微信账号可用' };
        if (!isShare) return { method: '', inputType, error: '该行不是有效的分享链接（需要同时包含 uid 和 openid）' };
        return { method: 'ReportArkClick', inputType: 'share_link' };
    }
    if (mode === 'gid') {
        if (!parsed.pureGid && !parsed.uid) return { method: '', inputType, error: '未找到有效的 GID / uid' };
        return { method: 'ApplyFriend', inputType };
    }
    if (isShare && wx) return { method: 'ReportArkClick', inputType: 'share_link' };
    if (parsed.pureGid || parsed.uid) return { method: 'ApplyFriend', inputType };
    return { method: '', inputType, error: '无法识别：请粘贴纯数字 GID 或 ?uid=...&openid=... 分享参数' };
}

function describeError(error: any): { error: string; errorCode?: number; errorMessage?: string } {
    const errorCode = Number(error?.code);
    const raw = String(error?.errorMessage || error?.error_message || '').trim();
    const fallback = String(error?.message || error || '未知错误').trim() || '未知错误';
    return {
        error: raw || fallback,
        ...(Number.isFinite(errorCode) && errorCode !== 0 ? { errorCode } : {}),
        ...(raw ? { errorMessage: raw } : {}),
    };
}

/** 回显给前端的输入：只保留 GID/uid，分享链接里的 openid、share_key 一律打码。 */
function sanitizeInput(parsed: ParsedLine): string {
    if (parsed.pureGid) return parsed.pureGid;
    if (parsed.hasQuery) {
        const parts = [`uid=${parsed.uid || '?'}`];
        if (parsed.openid) parts.push('openid=***');
        if (parsed.shareSource) parts.push(`share_source=${parsed.shareSource}`);
        return `?${parts.join('&')}`;
    }
    return parsed.line.slice(0, 40).replace(/(openid|share_key)=[^&\s]*/gi, '$1=***');
}

async function sendApplyFriend(gid: number, applyKey: string): Promise<void> {
    if (!types.ApplyFriendRequest || !types.ApplyFriendReply) {
        throw new Error('ApplyFriend 接口类型未加载');
    }
    const body: Uint8Array = types.ApplyFriendRequest.encode(types.ApplyFriendRequest.create({
        friend_gid: toLong(gid),
        apply_key: applyKey,
        source: toLong(0),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.friendpb.FriendService', 'ApplyFriend', body);
    types.ApplyFriendReply.decode(replyBody && replyBody.length ? replyBody : Buffer.alloc(0));
}

async function applyByGid(gid: number, base: ManualAddItemResult): Promise<ManualAddItemResult> {
    let applyKey = '';
    try {
        const reply = await enterFriendFarm(gid);
        applyKey = String(reply?.apply_key || reply?.applyKey || '').trim();
    } catch (error: any) {
        return { ...base, ok: false, enterOk: false, applyKeyPrefix: '', applySent: false, ...describeError(error) };
    }

    try {
        await leaveFriendFarm(gid);
    } catch {
        // Leave 失败不影响后续申请。
    }

    if (!applyKey) {
        return {
            ...base,
            ok: false,
            enterOk: true,
            applyKeyPrefix: '',
            applySent: false,
            error: 'Enter 成功但回包没有加好友凭证（apply_key），未发送申请',
        };
    }

    const applyKeyPrefix = applyKey.slice(0, 8);
    try {
        await sendApplyFriend(gid, applyKey);
        return { ...base, ok: true, enterOk: true, applyKeyPrefix, applySent: true };
    } catch (error: any) {
        return { ...base, ok: false, enterOk: true, applyKeyPrefix, applySent: true, ...describeError(error) };
    }
}

async function applyByShareLink(parsed: ParsedLine, base: ManualAddItemResult): Promise<ManualAddItemResult> {
    try {
        await sendReportArkClick(parsed.uid, parsed.openid, parsed.shareSource || '0');
        return { ...base, ok: true };
    } catch (error: any) {
        return { ...base, ok: false, ...describeError(error) };
    }
}

async function processItem(parsed: ParsedLine, mode: ManualAddMode, wx: boolean): Promise<ManualAddItemResult> {
    const choice = chooseMethod(parsed, mode, wx);
    const gidText = parsed.pureGid || parsed.uid;
    const base: ManualAddItemResult = {
        ok: false,
        input: sanitizeInput(parsed),
        inputType: choice.inputType,
        method: choice.method,
        gid: gidText ? Number(gidText) : 0,
    };
    if (choice.error) return { ...base, error: choice.error };
    if (choice.method === 'ReportArkClick') return applyByShareLink(parsed, base);
    return applyByGid(base.gid, base);
}

function logSummary(mode: ManualAddMode, summary: { total: number; okCount: number; failCount: number; results: ManualAddItemResult[] }): void {
    const detail = summary.results.map((r) => {
        const state = r.ok ? '成功' : `失败${r.errorCode ? `(${r.errorCode})` : ''}`;
        return `${r.gid || '-'}:${r.method || '未执行'}:${state}`;
    }).join('，');
    log('好友', `手动加好友（${mode}）：共 ${summary.total} 条，成功 ${summary.okCount}，失败 ${summary.failCount}${detail ? `；${detail}` : ''}`, {
        module: 'friend',
        event: '手动加好友',
        result: summary.failCount === 0 ? 'ok' : 'error',
        mode,
        total: summary.total,
        okCount: summary.okCount,
        failCount: summary.failCount,
    });
}

/**
 * 在线手动加好友入口。
 * @param payload { text?: string, lines?: string[], mode?: 'auto'|'share_link'|'gid' }
 */
async function manualAddFriends(payload: any = {}, options: { platform?: string; sleepFn?: (ms: number) => Promise<void> } = {}): Promise<any> {
    const mode = normalizeMode(payload?.mode);
    const wx = isWxPlatform(options.platform ?? CONFIG.platform);
    const sleepFn = options.sleepFn || sleep;
    const rawLines = splitInputLines(payload?.lines ?? payload?.text ?? payload);
    const empty = { mode, platform: wx ? 'wx' : 'qq', total: 0, okCount: 0, failCount: 0, results: [] };
    if (rawLines.length === 0) {
        return { ok: false, error: '请输入至少一行 GID 或分享链接', ...empty };
    }
    if (rawLines.length > MAX_LINES_PER_REQUEST) {
        return { ok: false, error: `一次最多处理 ${MAX_LINES_PER_REQUEST} 行（本次 ${rawLines.length} 行）`, ...empty };
    }

    const items = parseAndDedupe(rawLines);
    const results: ManualAddItemResult[] = [];
    for (let i = 0; i < items.length; i++) {
        if (i > 0) await sleepFn(ITEM_DELAY_MS);
        results.push(await processItem(items[i], mode, wx));
    }
    const okCount = results.filter(r => r.ok).length;
    const summary = {
        ok: okCount > 0,
        mode,
        platform: wx ? 'wx' : 'qq',
        inputLines: rawLines.length,
        duplicatesRemoved: rawLines.length - items.length,
        total: results.length,
        okCount,
        failCount: results.length - okCount,
        results,
    };
    logSummary(mode, summary);
    return summary;
}

module.exports = {
    MAX_LINES_PER_REQUEST,
    ITEM_DELAY_MS,
    normalizeMode,
    splitInputLines,
    parseLine,
    parseAndDedupe,
    chooseMethod,
    sanitizeInput,
    manualAddFriends,
};
