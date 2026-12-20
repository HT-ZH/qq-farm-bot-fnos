export {};
/**
 * 川蜀纪行：自动领取初始道具、放置食物和玩具出发旅行、领取通行证奖励。
 *
 * 协议来自 2026-12-19 抓包（proto/travelpb.proto）：
 * - TravelService.GetTravelInfo / ClaimInitialItem / PlaceItem
 * - ActivityService.List 识别 type=23 且 extra.uid=TravelBattlePassUI
 * - ActivityService.Operate(activity_id, operate_type=76) 一键领取通行证
 *
 * 返程领奖 RPC 本次未抓到。检测到返程待领时只写日志，不猜测方法名。
 */

const TRAVEL_SERVICE = 'gamepb.travelpb.TravelService';
const ACTIVITY_SERVICE = 'gamepb.activitypb.ActivityService';
const BATTLE_PASS_TYPE = 23;
const BATTLE_PASS_UID = 'TravelBattlePassUI';
const BATTLE_PASS_FALLBACK_ID = '2026122501';
const BATTLE_PASS_CLAIM_OPERATE = 76;
const INITIAL_ITEM_ALREADY_CLAIMED = 1049017;
const UNLOCK_LEVEL = 30;
const CHECK_INTERVAL_MS = 30 * 60 * 1000;
const FIRST_TICK_DELAY_MS = 22 * 1000;
const RETURN_SLACK_MS = 15 * 1000;
const PLACE_SETTLE_MS = 2500;
const RETRY_MS = 10 * 60 * 1000;

const TRAVEL_FOOD_IDS = new Set([
    8010011, 8010014, 8010021, 8010024, 8010031, 8010034, 8010041, 8010044, 8010051, 8010054,
]);
const TRAVEL_TOY_IDS = new Set([
    70110000, 70110001, 70110003, 70110004, 70110008,
]);

/** 返程领奖 RPC（2026-12-20 抓包确认：TravelService.ClaimSettle）。 */
const TRAVEL_RETURN_CLAIM = {
    ready: true,
    service: TRAVEL_SERVICE,
    method: 'ClaimSettle',
};

const rt: {
    nextAt: number;
    travelNextAt: number;
    lastLog: string;
    activityOpen: boolean | null;
    departFailUntil: number;
    inviteFailUntil: number;
    lastInvitedDepartedAt: number;
} = { nextAt: 0, travelNextAt: 0, lastLog: '', activityOpen: null, departFailUntil: 0, inviteFailUntil: 0, lastInvitedDepartedAt: 0 };
const INVITE_WINDOW_SEC = 60 * 60; // TravelBase.invite_minutes = 60
const INVITE_FAIL_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_INVITE_COUNT_LIMIT = 20;

/**
 * 宠物旅行携带物品配置（账号级）：
 * - autoDepart：宠物空闲时是否自动放置物品出发（还需「川蜀纪行自动控制」开启），缺省 true（保持原有行为）。
 * - foodId：自动出发携带的食物；0 = 自动（背包里第一个旅行食物）。
 * - gearId：自动出发携带的玩具；-1 = 自动（背包里第一个玩具，没有就不带），0 = 不带玩具，>0 = 指定玩具。
 */
const DEFAULT_TRAVEL_DEPART = { autoDepart: true, foodId: 0, gearId: -1, petId: 0, autoInvite: false, inviteMaxCount: 5 };
const DEPART_FAIL_COOLDOWN_MS = 10 * 60 * 1000;

function num(value: any): number {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'number') return value;
    if (typeof value.toNumber === 'function') return value.toNumber();
    return Number(value) || 0;
}

function nowSec(): number {
    try { return num(require('../utils/utils').getServerTimeSec()) || Math.floor(Date.now() / 1000); } catch { return Math.floor(Date.now() / 1000); }
}

function bytesToText(value: any): string {
    if (!value) return '';
    if (typeof value === 'string') return value;
    try { return Buffer.from(value).toString('utf8'); } catch { return ''; }
}

function parseExtra(value: any): any {
    const text = bytesToText(value).trim();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
}

function extraUid(entry: any): string {
    const extra = parseExtra(entry?.activity?.extra ?? entry?.extra);
    if (extra && typeof extra === 'object' && extra.uid) return String(extra.uid);
    const nested = extra && typeof extra === 'object' ? extra.tips || extra.extra : null;
    if (nested && typeof nested === 'object' && nested.uid) return String(nested.uid);
    return '';
}

function flattenActivities(reply: any): any[] {
    const out: any[] = [];
    for (const group of reply?.activities || []) {
        out.push(group);
        for (const child of group?.children || []) out.push(child);
    }
    return out;
}

function isTravelFood(itemId: number): boolean {
    return TRAVEL_FOOD_IDS.has(itemId) || (itemId >= 8010000 && itemId < 8020000);
}

function isTravelToy(itemId: number): boolean {
    return TRAVEL_TOY_IDS.has(itemId) || (itemId >= 70110000 && itemId < 70120000);
}

function pickBagItem(bag: any[], pred: (id: number) => boolean): { item_id: number; count: number } | null {
    for (const item of Array.isArray(bag) ? bag : []) {
        const itemId = num(item?.item_id);
        const count = num(item?.count);
        if (itemId > 0 && count > 0 && pred(itemId)) return { item_id: itemId, count: 1 };
    }
    return null;
}

function petStatuses(info: any): Array<{ pet_id: number; status: number }> {
    return (info?.pets?.statuses || []).map((row: any) => ({ pet_id: num(row?.pet_id), status: num(row?.status) }));
}

function petRestEndMap(info: any): Map<number, number> {
    const map = new Map<number, number>();
    for (const row of Array.isArray(info?.pets?.moods) ? info.pets.moods : []) {
        const id = num(row?.pet_id);
        if (id > 0) map.set(id, num(row?.value));
    }
    return map;
}

function petRestEndAt(info: any, petId: number): number {
    return petRestEndMap(info).get(petId) || 0;
}

function formatRemainSec(sec: number): string {
    const s = Math.max(0, Math.floor(sec));
    if (s < 60) return `${s}秒`;
    const h = Math.floor(s / 3600);
    const m = Math.ceil((s % 3600) / 60);
    if (h <= 0) return `${m}分钟`;
    if (m === 60) return `${h + 1}小时`;
    return m > 0 ? `${h}小时${m}分钟` : `${h}小时`;
}

function idlePetId(info: any, serverSec: number = nowSec()): number {
    const restMap = petRestEndMap(info);
    const idle = petStatuses(info).find(row => {
        if (row.pet_id <= 0 || row.status !== 0) return false;
        const restEnd = restMap.get(row.pet_id) || 0;
        return restEnd <= serverSec;
    });
    return idle ? idle.pet_id : 0;
}

function earliestRestingEndSec(info: any, serverSec: number = nowSec()): number {
    const restMap = petRestEndMap(info);
    let earliest = 0;
    for (const row of petStatuses(info)) {
        if (row.status !== 0) continue;
        const end = restMap.get(row.pet_id) || 0;
        if (end > serverSec && (earliest === 0 || end < earliest)) earliest = end;
    }
    return earliest;
}

function anyPetStatus(info: any, status: number): boolean {
    return petStatuses(info).some(row => row.status === status);
}

/**
 * 未知状态：抓包只确认了 0 空闲、1 准备出发、2 旅行中、3 返程待领。
 * 用户提到的「休息」在现有抓包与 wxapkg 配置里都没有对应的枚举值或结束时间字段，
 * 因此不把任何未知值认定为休息，只当作「不可出发的未知状态」安全兼容，也不据此触发领奖。
 */
function isUnknownPetStatus(status: number): boolean {
    return status !== 0 && status !== 1 && status !== 2 && status !== 3;
}

const PET_STATUS_TEXT: Record<number, string> = {
    0: '空闲',
    1: '已放好物品，准备出发',
    2: '旅行中',
    3: '已返程，待领奖',
};

function petStatusText(status: number): string {
    return PET_STATUS_TEXT[status] || `未知状态（${status}），暂不可出发`;
}

function petName(petId: number): string {
    try {
        const { getItemById, getItemName } = require('../config/gameConfig');
        const name = getItemById(petId)?.name || getItemName(petId);
        if (name && !String(name).startsWith('未知')) return String(name);
    } catch { /* ignore */ }
    return '宠物 #' + petId;
}

/** 每只宠物：名称、状态、休息结束时间与剩余秒数、是否可派出、狗狗能力（速度与技能）。 */
function petListDto(info: any, serverSec: number = nowSec()): any[] {
    const { getPetAbility } = require('./travel-data');
    const restMap = petRestEndMap(info);
    const seen = new Set<number>();
    const out: any[] = [];
    for (const row of petStatuses(info)) {
        if (row.pet_id <= 0 || seen.has(row.pet_id)) continue;
        seen.add(row.pet_id);
        const restEndSec = restMap.get(row.pet_id) || 0;
        const resting = row.status === 0 && restEndSec > serverSec;
        const restRemainSec = resting ? restEndSec - serverSec : 0;
        const available = row.status === 0 && !resting;
        out.push({
            petId: row.pet_id,
            name: petName(row.pet_id),
            status: row.status,
            statusText: resting ? '休息中' : petStatusText(row.status),
            resting,
            restEndAt: restEndSec > 0 ? restEndSec * 1000 : null,
            restRemainSec,
            available,
            canDepart: available,
            unknownStatus: isUnknownPetStatus(row.status),
            ability: getPetAbility(row.pet_id),
        });
    }
    for (const [id, restEndSec] of restMap) {
        if (seen.has(id)) continue;
        const resting = restEndSec > serverSec;
        out.push({
            petId: id,
            name: petName(id),
            status: null,
            statusText: resting ? '休息中' : '状态未知，暂不可出发',
            resting,
            restEndAt: restEndSec > 0 ? restEndSec * 1000 : null,
            restRemainSec: resting ? restEndSec - serverSec : 0,
            available: false,
            canDepart: false,
            unknownStatus: !resting,
            ability: getPetAbility(id),
        });
    }
    return out;
}

function petUnavailableReason(info: any, petId: number, serverSec: number = nowSec()): string {
    const row = petStatuses(info).find(item => item.pet_id === petId);
    if (!row) return `没有找到宠物 ${petName(petId)}，请刷新后重新选择`;
    if (row.status === 0) {
        const restEnd = petRestEndAt(info, petId);
        if (restEnd > serverSec) {
            return `${petName(petId)} 正在休息中（约 ${formatRemainSec(restEnd - serverSec)}后可出发），暂时不能出发`;
        }
        return '';
    }
    return `${petName(petId)} 当前${petStatusText(row.status)}，不能出发`;
}

function hasPendingSettle(info: any): boolean {
    const settle = info?.settle;
    if (!settle || typeof settle !== 'object') return false;
    if (Array.isArray(settle.rewards) && settle.rewards.length > 0) return true;
    return false;
}

function hasLevelBonusRedDot(info: any): boolean {
    const raw = info?.pending?.level_bonus_ids;
    if (!raw) return false;
    if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return raw.length > 0;
    return String(raw).length > 0;
}

function isTraveling(info: any): boolean {
    return num(info?.busy) > 0 || anyPetStatus(info, 2) || anyPetStatus(info, 1);
}

function isAwaitingReturnClaim(info: any, serverSec: number): boolean {
    // 未知状态（可能是「休息」等尚未确认的状态）不再当作返程待领，避免误发 ClaimSettle
    if (anyPetStatus(info, 3) || hasPendingSettle(info)) return true;
    const returnAt = num(info?.pets?.return_at);
    if (anyPetStatus(info, 2) && returnAt > 0 && serverSec >= returnAt) return true;
    return false;
}

function hasClaimableInitialItems(info: any): boolean {
    return num(info?.initial_items?.claimable) === 1;
}

function claimableBattlePassTiers(entry: any): number[] {
    const tiers = entry?.growth_fund?.tiers || [];
    return tiers.filter((tier: any) => num(tier?.state) === 2).map((tier: any) => num(tier?.tier_id)).filter((id: number) => id > 0);
}

function activityWindowOpen(entry: any, serverSec: number): boolean {
    const activity = entry?.activity || entry || {};
    const begin = num(activity.begin_time);
    const end = num(activity.end_time);
    if (begin > 0 && serverSec < begin) return false;
    if (end > 0 && serverSec > end) return false;
    return true;
}

function findBattlePass(reply: any): any | null {
    const entries = flattenActivities(reply);
    const matched = entries.find((entry) => {
        const type = num(entry?.activity?.type);
        const uid = extraUid(entry);
        const id = String(entry?.activity?.activity_id || '');
        return (type === BATTLE_PASS_TYPE && uid === BATTLE_PASS_UID) || id === BATTLE_PASS_FALLBACK_ID;
    });
    return matched || null;
}

function playerLevel(): number {
    try { return num(require('./status').statusData?.level); } catch { return 0; }
}

function toItemId(value: unknown, fallback: number): number {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Math.floor(Number(value));
    return Number.isFinite(n) ? n : fallback;
}

function normalizeTravelDepart(input: any, fallback: any = DEFAULT_TRAVEL_DEPART): { autoDepart: boolean; foodId: number; gearId: number; petId: number; autoInvite: boolean; inviteMaxCount: number } {
    const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_TRAVEL_DEPART;
    const src = input && typeof input === 'object' ? input : {};
    const foodId = toItemId(src.foodId, toItemId(base.foodId, 0));
    const gearId = toItemId(src.gearId, toItemId(base.gearId, -1));
    const petId = toItemId(src.petId, toItemId(base.petId, 0));
    const rawMax = toItemId(src.inviteMaxCount, toItemId(base.inviteMaxCount, DEFAULT_TRAVEL_DEPART.inviteMaxCount));
    const inviteMaxCount = Math.max(1, Math.min(MAX_INVITE_COUNT_LIMIT, rawMax || DEFAULT_TRAVEL_DEPART.inviteMaxCount));
    return {
        petId: petId > 0 ? petId : 0,
        autoDepart: src.autoDepart === undefined || src.autoDepart === null ? base.autoDepart !== false : !!src.autoDepart,
        foodId: foodId > 0 && isTravelFood(foodId) ? foodId : 0,
        gearId: gearId > 0 ? (isTravelToy(gearId) ? gearId : -1) : (gearId === 0 ? 0 : -1),
        autoInvite: src.autoInvite === undefined || src.autoInvite === null ? !!base.autoInvite : !!src.autoInvite,
        inviteMaxCount,
    };
}

function readDepartConfig(): { autoDepart: boolean; foodId: number; gearId: number; petId: number; autoInvite: boolean; inviteMaxCount: number } {
    try {
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        return normalizeTravelDepart(require('../models/store').getConfigSnapshot(accountId)?.travelDepart);
    } catch {
        return { ...DEFAULT_TRAVEL_DEPART };
    }
}

function bagCount(bag: any[], itemId: number): number {
    let total = 0;
    for (const item of Array.isArray(bag) ? bag : []) {
        if (num(item?.item_id) === itemId) total += Math.max(0, num(item?.count));
    }
    return total;
}

function bagKind(itemId: number): string {
    if (isTravelFood(itemId)) return 'food';
    if (isTravelToy(itemId)) return 'toy';
    return 'other';
}

/** 按配置挑选自动出发要带的物品；指定物品不足时返回 missing 说明，不擅自换别的。 */
function chooseAutoItems(bag: any[], cfg: { foodId: number; gearId: number }): { foodId: number; gearId: number; missing: string } {
    let foodId = 0;
    let gearId = 0;
    if (cfg.foodId > 0) {
        if (bagCount(bag, cfg.foodId) <= 0) return { foodId: 0, gearId: 0, missing: `指定的食物 ${itemName(cfg.foodId)} 已用完` };
        foodId = cfg.foodId;
    } else {
        const food = pickBagItem(bag, isTravelFood);
        if (!food) return { foodId: 0, gearId: 0, missing: '旅行背包没有可用食物' };
        foodId = food.item_id;
    }
    if (cfg.gearId > 0) {
        if (bagCount(bag, cfg.gearId) <= 0) return { foodId, gearId: 0, missing: `指定的玩具 ${itemName(cfg.gearId)} 已用完` };
        gearId = cfg.gearId;
    } else if (cfg.gearId !== 0) {
        const toy = pickBagItem(bag, isTravelToy);
        gearId = toy ? toy.item_id : 0;
    }
    return { foodId, gearId, missing: '' };
}

function readEnabled(): boolean {
    try {
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        const snap = require('../models/store').getConfigSnapshot(accountId);
        return snap?.travelAuto !== false;
    } catch {
        return true;
    }
}

function log(message: string, meta: Record<string, any> = {}, warn = false): void {
    try {
        const u = require('../utils/utils');
        (warn ? u.logWarn : u.log)('活动', message, { module: 'farm', event: '川蜀纪行', ...meta });
    } catch { /* ignore */ }
}

function logOnce(message: string, meta: Record<string, any> = {}, warn = false): void {
    if (rt.lastLog === message) return;
    rt.lastLog = message;
    log(message, meta, warn);
}

function itemText(items: any[]): string {
    try {
        const { getItemById, getItemName } = require('../config/gameConfig');
        return (Array.isArray(items) ? items : []).filter(v => num(v?.count) > 0).map((v) => {
            const id = num(v.id ?? v.item_id);
            return `${getItemById(id)?.name || getItemName(id)} ×${num(v.count)}`;
        }).join('、');
    } catch {
        return '';
    }
}

async function sendTravel(method: string, requestType: any, payload: any, expectedErrorCodes: number[] = []): Promise<any> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = Buffer.from(requestType.encode(requestType.create(payload || {})).finish());
    const { body: replyBody } = await sendMsgAsync(TRAVEL_SERVICE, method, body, { expectedErrorCodes });
    const replyName = `${method}Reply`;
    return types[replyName] ? types[replyName].decode(replyBody) : {};
}

async function getTravelInfo(): Promise<any> {
    const { types } = require('../utils/proto');
    const reply = await sendTravel('GetTravelInfo', types.GetTravelInfoRequest, {});
    return reply?.info || {};
}

async function claimInitialItem(): Promise<any> {
    const { types } = require('../utils/proto');
    return sendTravel('ClaimInitialItem', types.ClaimInitialItemRequest, {}, [INITIAL_ITEM_ALREADY_CLAIMED]);
}

async function placeTravelItem(foodId: number, gearId: number, petId: number): Promise<any> {
    const { types } = require('../utils/proto');
    const payload: Record<string, any> = {
        food: { item_id: foodId, count: 1 },
        pet_id: petId,
        field_4: 0,
        field_5: 0,
        field_6: '',
    };
    if (gearId > 0) {
        payload.gear = { item_id: gearId, count: 1 };
    }
    return sendTravel('PlaceItem', types.PlaceItemRequest, payload);
}

async function listActivities(): Promise<any> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = types.ActivityListRequest.encode({ game_scene_id: 1 }).finish();
    const response = await sendMsgAsync(ACTIVITY_SERVICE, 'List', body);
    return types.ActivityListReply.decode(response.body);
}

async function claimBattlePass(activityId: string): Promise<any> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = types.QueryActivityRequest.encode({
        activity_id: Number(activityId),
        operate_type: BATTLE_PASS_CLAIM_OPERATE,
    }).finish();
    const response = await sendMsgAsync(ACTIVITY_SERVICE, 'Operate', body);
    return types.ActivityOperateReply.decode(response.body);
}

function settleRewardItems(settle: any): Array<{ itemId: number; name: string; count: number }> {
    const entries = Array.isArray(settle?.rewards) ? settle.rewards : [];
    return entries
        .map((entry: any) => entry?.payload?.item)
        .filter((item: any) => item && num(item.id) > 0 && num(item.count) > 0)
        .map((item: any) => {
            const id = num(item.id);
            return { itemId: id, name: itemName(id), count: num(item.count) };
        });
}

function settleRewardText(settle: any): string {
    const items = settleRewardItems(settle);
    return items.map(v => `${v.name} ×${v.count}`).join('、');
}

async function getTravelMap(): Promise<Array<{ cityId: number; name: string; desc: string; unlockedAt: number | null; visitCount: number }>> {
    const { types } = require('../utils/proto');
    const { getTravelCityInfo } = require('./travel-data');
    const reply = await sendTravel('GetMap', types.GetMapRequest, {});
    const cities = Array.isArray(reply?.cities) ? reply.cities : [];
    return cities
        .map((c: any) => {
            const cityId = num(c?.city_id);
            if (cityId <= 0) return null;
            const meta = getTravelCityInfo(cityId);
            const unlockedSec = num(c?.unlocked_at);
            return {
                cityId,
                name: meta.name,
                desc: meta.desc,
                unlockedAt: unlockedSec > 0 ? unlockedSec * 1000 : null,
                visitCount: num(c?.visit_count),
            };
        })
        .filter(Boolean);
}

/** 随机源：默认 Math.random；测试可用 setInviteRandom 替换为可控随机源。 */
let inviteRandom: () => number = () => Math.random();

function setInviteRandom(fn: (() => number) | null): void {
    inviteRandom = typeof fn === 'function' ? fn : () => Math.random();
}

/** 从「可邀请且未邀请」候选里随机抽取最多 count 个（Fisher-Yates 洗牌后取前 count 个）。 */
function pickRandomInviteTargets(candidates: number[], count: number): number[] {
    const pool = Array.from(new Set((Array.isArray(candidates) ? candidates : []).filter(v => Number(v) > 0)));
    const n = Math.max(0, Math.floor(Number(count) || 0));
    for (let i = pool.length - 1; i > 0; i--) {
        const r = Number(inviteRandom());
        const j = Math.min(i, Math.max(0, Math.floor((Number.isFinite(r) ? r : 0) * (i + 1))));
        [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, Math.min(n, pool.length));
}

async function listSentInvites(): Promise<{ sentCount: number; invitableGids: number[]; invitedGids: number[]; totalEntries: number }> {
    const { types } = require('../utils/proto');
    const reply = await sendTravel('ListSentInvites', types.ListSentInvitesRequest, {});
    const entries = Array.isArray(reply?.entries) ? reply.entries : [];
    const invitedGids: number[] = [];
    const invitableGids: number[] = [];
    const seen = new Set<number>();
    for (const entry of entries) {
        const gid = num(entry?.gid);
        if (gid <= 0 || seen.has(gid)) continue;
        seen.add(gid);
        if (num(entry?.invited) === 1) {
            invitedGids.push(gid);
        } else if (num(entry?.can_invite) === 1) {
            invitableGids.push(gid);
        }
    }
    if (entries.length === 0) {
        try {
            const cached = require('./friend').getFriendsListCacheOnly() || [];
            for (const f of cached) {
                const gid = num(f?.gid);
                if (gid > 0 && !seen.has(gid)) {
                    seen.add(gid);
                    invitableGids.push(gid);
                }
            }
        } catch { /* ignore */ }
    }
    return { sentCount: invitedGids.length, invitableGids, invitedGids, totalEntries: entries.length };
}

async function sendTravelInvite(gids: number[]): Promise<any> {
    const { types } = require('../utils/proto');
    const clean = Array.from(new Set((Array.isArray(gids) ? gids : []).map(v => num(v)).filter(v => v > 0)));
    return sendTravel('SendInvite', types.SendInviteRequest, { gids: clean });
}

function inviteWindowRemainSec(info: any, serverSec: number): number {
    const departedAt = num(info?.pets?.departed_at);
    if (departedAt <= 0) return INVITE_WINDOW_SEC;
    return Math.max(0, departedAt + INVITE_WINDOW_SEC - serverSec);
}

async function maybeAutoInvite(info: any, serverSec: number, nowMs: number, departCfg: { autoInvite: boolean; inviteMaxCount: number }): Promise<number> {
    if (!departCfg.autoInvite) return 0;
    if (!anyPetStatus(info, 2)) return 0;
    if (nowMs < rt.inviteFailUntil) return 0;
    const departedAt = num(info?.pets?.departed_at);
    if (departedAt > 0 && rt.lastInvitedDepartedAt === departedAt) return 0;
    if (inviteWindowRemainSec(info, serverSec) <= 0) return 0;
    const maxCount = Math.max(1, Math.min(MAX_INVITE_COUNT_LIMIT, departCfg.inviteMaxCount || DEFAULT_TRAVEL_DEPART.inviteMaxCount));
    try {
        const sent = await listSentInvites();
        const remainingQuota = maxCount - sent.sentCount;
        if (remainingQuota <= 0 || sent.invitableGids.length === 0) {
            if (departedAt > 0 && sent.sentCount > 0) rt.lastInvitedDepartedAt = departedAt;
            return 0;
        }
        const targets = pickRandomInviteTargets(sent.invitableGids, remainingQuota);
        await sendTravelInvite(targets);
        if (departedAt > 0) rt.lastInvitedDepartedAt = departedAt;
        rt.inviteFailUntil = 0;
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        try { require('./travel-data').recordTravelInvite(accountId, targets.length); } catch { /* ignore */ }
        log(`川蜀纪行：已自动向 ${targets.length} 位好友发送同行邀请`, { result: 'ok' });
        return targets.length;
    } catch (e: any) {
        rt.inviteFailUntil = nowMs + INVITE_FAIL_COOLDOWN_MS;
        logOnce(`川蜀纪行：自动发送同行邀请失败：${e?.message || e}，10 分钟后再试`, { result: 'error' }, true);
        return 0;
    }
}

/**
 * 返程结算领奖（TravelService.ClaimSettle）。
 */
async function claimTravelReturnReward(_info?: any): Promise<{ claimed: boolean; info: any; settle: any }> {
    if (!TRAVEL_RETURN_CLAIM.ready || !TRAVEL_RETURN_CLAIM.method) {
        return { claimed: false, info: null, settle: null };
    }
    const { types } = require('../utils/proto');
    const reply = await sendTravel('ClaimSettle', types.ClaimSettleRequest, {});
    return {
        claimed: true,
        info: reply?.info || null,
        settle: reply?.settle || null,
    };
}

async function checkTravelLevelBonus(info: any): Promise<boolean> {
    if (!hasLevelBonusRedDot(info)) return false;
    try {
        const { types } = require('../utils/proto');
        await sendTravel('GetTravelLevelBonus', types.GetTravelLevelBonusRequest, {});
        const raw = info?.pending?.level_bonus_ids;
        const firstId = (Buffer.isBuffer(raw) || raw instanceof Uint8Array) && raw.length > 0 ? raw[0] : 101;
        await sendTravel('MarkRedDot', types.MarkRedDotRequest, { target: { type: 1, id: firstId } }).catch(() => null);
        return true;
    } catch {
        return false;
    }
}

function scheduleTravelFollowUp(delayMs: number): void {
    if (!activeScheduler || delayMs <= 0) return;
    try {
        activeScheduler.setTimeoutTask('travel_auto_follow', delayMs, () => (
            activeTick ? activeTick() : Promise.resolve(null)
        ));
    } catch { /* ignore */ }
}

async function runTravelTick(nowMs: number = Date.now(), options: { force?: boolean } = {}): Promise<{ claimedInitial: boolean; claimedReturn: boolean; placed: boolean; claimedPass: boolean; skippedTravel: boolean; awaitingReturn: boolean; invitedCount: number }> {
    const result = { claimedInitial: false, claimedReturn: false, placed: false, claimedPass: false, skippedTravel: false, awaitingReturn: false, invitedCount: 0 };
    if (!readEnabled()) return result;
    if (!options.force && nowMs < rt.nextAt) return result;

    const level = playerLevel();
    if (level > 0 && level < UNLOCK_LEVEL) {
        rt.nextAt = nowMs + CHECK_INTERVAL_MS;
        return result;
    }

    rt.nextAt = nowMs + CHECK_INTERVAL_MS;
    const serverSec = nowSec();

    let battlePass: any = null;
    try {
        const list = await listActivities();
        battlePass = findBattlePass(list);
        if (!battlePass || !activityWindowOpen(battlePass, serverSec)) {
            rt.activityOpen = false;
            return result;
        }
        rt.activityOpen = true;
        const activityId = String(battlePass.activity?.activity_id || BATTLE_PASS_FALLBACK_ID);
        if (claimableBattlePassTiers(battlePass).length > 0) {
            const reply = await claimBattlePass(activityId);
            result.claimedPass = true;
            const awards = reply?.growth_fund_claim?.awards || reply?.rewards || [];
            rt.lastLog = '';
            log(`川蜀纪行：通行证奖励已领取${itemText(awards) ? `：${itemText(awards)}` : ''}`, { result: 'ok' });
        }
    } catch (e: any) {
        rt.nextAt = nowMs + RETRY_MS;
        logOnce(`川蜀纪行：读取活动失败：${e?.message || e}，10 分钟后再试`, { result: 'error' }, true);
        return result;
    }

    if (!options.force && rt.travelNextAt > nowMs) {
        result.skippedTravel = true;
        return result;
    }

    try {
        let info = await getTravelInfo();
        if (hasClaimableInitialItems(info)) {
            try {
                const claimed = await claimInitialItem();
                info = claimed?.info || await getTravelInfo();
                result.claimedInitial = true;
                rt.lastLog = '';
                log('川蜀纪行：初始道具已领取', { result: 'ok' });
            } catch (e: any) {
                if (num(e?.code) === INITIAL_ITEM_ALREADY_CLAIMED) {
                    info = await getTravelInfo();
                } else {
                    throw e;
                }
            }
        }

        if (isAwaitingReturnClaim(info, serverSec)) {
            result.awaitingReturn = true;
            const settled = await claimTravelReturnReward(info);
            if (settled.claimed) {
                result.claimedReturn = true;
                const settleObj = settled.settle || info?.settle;
                const rewardSummary = settleRewardText(settleObj);
                const accountId = process.env.FARM_ACCOUNT_ID || '';
                const returnedPet = petStatuses(info).find(row => row.status === 3 || row.status === 2);
                try {
                    require('./travel-data').recordTravelSettlement(accountId, {
                        settledAt: serverSec * 1000,
                        rewards: settleRewardItems(settleObj),
                        petId: returnedPet ? returnedPet.pet_id : 0,
                        petName: returnedPet ? petName(returnedPet.pet_id) : '宠物',
                    });
                } catch { /* ignore */ }
                rt.lastLog = '';
                log(`川蜀纪行：返程结算奖励已领取${rewardSummary ? `：${rewardSummary}` : ''}`, { result: 'ok' });
                info = settled.info || await getTravelInfo();
                await checkTravelLevelBonus(info);
            } else {
                rt.travelNextAt = nowMs + CHECK_INTERVAL_MS;
                return result;
            }
        } else {
            await checkTravelLevelBonus(info);
        }

        if (anyPetStatus(info, 2) || (num(info?.busy) > 0 && !anyPetStatus(info, 0) && !anyPetStatus(info, 1))) {
            const departCfg = readDepartConfig();
            if (departCfg.autoInvite && anyPetStatus(info, 2)) {
                result.invitedCount = await maybeAutoInvite(info, serverSec, nowMs, departCfg);
            }
            result.skippedTravel = true;
            const returnAt = num(info?.pets?.return_at);
            const remainMs = returnAt > serverSec ? (returnAt - serverSec) * 1000 + RETURN_SLACK_MS : CHECK_INTERVAL_MS;
            rt.travelNextAt = nowMs + remainMs;
            scheduleTravelFollowUp(remainMs);
            return result;
        }

        if (anyPetStatus(info, 1)) {
            result.skippedTravel = true;
            rt.travelNextAt = nowMs + PLACE_SETTLE_MS;
            scheduleTravelFollowUp(PLACE_SETTLE_MS);
            return result;
        }

        const departCfg = readDepartConfig();
        if (!departCfg.autoDepart) {
            result.skippedTravel = true;
            logOnce('川蜀纪行：宠物空闲，自动出发已关闭，可在活动中心「川蜀纪行 → 宠物旅行」手动出发', { result: 'skip' });
            return result;
        }
        if (nowMs < rt.departFailUntil) {
            result.skippedTravel = true;
            return result;
        }
        const choice = chooseAutoItems(info?.bag, departCfg);
        if (choice.missing) {
            logOnce(`川蜀纪行：${choice.missing}，暂不自动出发`, { result: 'skip' });
            return result;
        }
        let petId = 0;
        if (departCfg.petId > 0) {
            const reason = petUnavailableReason(info, departCfg.petId, serverSec);
            if (reason) {
                // 指定宠物不可用（含休息中）时不擅自换成别的宠物，等它空闲
                logOnce(`川蜀纪行：自动出发指定的${reason}，暂不自动出发（不会改派其他宠物）`, { result: 'skip' });
                const restEnd = petRestEndAt(info, departCfg.petId);
                if (restEnd > serverSec) {
                    const remainMs = (restEnd - serverSec) * 1000 + RETURN_SLACK_MS;
                    rt.travelNextAt = nowMs + remainMs;
                    scheduleTravelFollowUp(remainMs);
                }
                return result;
            }
            petId = departCfg.petId;
        } else {
            petId = idlePetId(info, serverSec);
        }
        if (!petId) {
            const earliestRest = earliestRestingEndSec(info, serverSec);
            if (earliestRest > serverSec) {
                logOnce(`川蜀纪行：所有宠物均在休息中（最快约 ${formatRemainSec(earliestRest - serverSec)}后可出发），暂不出发`, { result: 'skip' });
                const remainMs = (earliestRest - serverSec) * 1000 + RETURN_SLACK_MS;
                rt.travelNextAt = nowMs + remainMs;
                scheduleTravelFollowUp(remainMs);
                return result;
            }
            const unknown = petStatuses(info).filter(row => isUnknownPetStatus(row.status));
            logOnce(unknown.length > 0
                ? `川蜀纪行：没有空闲宠物（${unknown.map(row => `${petName(row.pet_id)} ${petStatusText(row.status)}`).join('、')}），暂不出发`
                : '川蜀纪行：没有空闲宠物，暂不出发', { result: 'skip' });
            return result;
        }

        const food = { item_id: choice.foodId };
        const toyId = choice.gearId;
        let placed: any;
        try {
            placed = await placeTravelItem(food.item_id, toyId, petId);
            rt.departFailUntil = 0;
        } catch (e: any) {
            rt.departFailUntil = nowMs + DEPART_FAIL_COOLDOWN_MS;
            logOnce(`川蜀纪行：自动出发失败：${e?.message || e}，10 分钟后再试`, { result: 'error' }, true);
            return result;
        }
        result.placed = true;
        rt.lastLog = '';
        log(
            toyId > 0
                ? `川蜀纪行：已放置食物 ${itemName(food.item_id)} 与玩具 ${itemName(toyId)}，宠物 ${petId} 出发旅行`
                : `川蜀纪行：已放置食物 ${itemName(food.item_id)}（无可用玩具），宠物 ${petId} 出发旅行`,
            { result: 'ok' },
        );
        info = placed?.info || info;
        const returnAt = num(info?.pets?.return_at);
        try {
            const accountId = process.env.FARM_ACCOUNT_ID || '';
            require('./travel-data').recordTravelDeparture(accountId, {
                departedAt: serverSec * 1000,
                source: 'auto',
                petId,
                petName: petName(petId),
                foodId: food.item_id,
                foodName: itemName(food.item_id),
                gearId: toyId,
                gearName: toyId > 0 ? itemName(toyId) : '',
                expectedReturnAt: returnAt > 0 ? returnAt * 1000 : null,
            });
        } catch { /* ignore */ }
        if (returnAt > serverSec) {
            const remainMs = (returnAt - serverSec) * 1000 + RETURN_SLACK_MS;
            rt.travelNextAt = nowMs + remainMs;
            scheduleTravelFollowUp(remainMs);
        } else {
            rt.travelNextAt = nowMs + PLACE_SETTLE_MS;
            scheduleTravelFollowUp(PLACE_SETTLE_MS);
        }
        return result;
    } catch (e: any) {
        rt.nextAt = nowMs + RETRY_MS;
        logOnce(`川蜀纪行：旅行检查失败：${e?.message || e}，10 分钟后再试`, { result: 'error' }, true);
        return result;
    }
}

let activeScheduler: any = null;
let activeTick: (() => Promise<any>) | null = null;

function startTravelAuto(scheduler: any, runExclusive: (name: string, fn: () => Promise<any>) => Promise<any>): void {
    rt.lastLog = '';
    rt.nextAt = 0;
    rt.travelNextAt = 0;
    rt.activityOpen = null;
    rt.departFailUntil = 0;
    rt.inviteFailUntil = 0;
    rt.lastInvitedDepartedAt = 0;
    const skip = () => {
        try { if (require('./fnos-quiet-priority').isFnosIdleActive()) return true; } catch { /* ignore */ }
        try { return !!require('./fnos-timetable').miscShouldWait(); } catch { return false; }
    };
    const tick = () => (skip() ? Promise.resolve(null) : runExclusive('travel_auto', () => runTravelTick())).catch(() => null);
    activeScheduler = scheduler;
    activeTick = tick;
    scheduler.setTimeoutTask('travel_auto_first', FIRST_TICK_DELAY_MS, tick);
    scheduler.setIntervalTask('travel_auto', CHECK_INTERVAL_MS, tick);
}

function onTravelAutoConfigChanged(): void {
    rt.nextAt = 0;
    rt.travelNextAt = 0;
    rt.lastLog = '';
    if (activeScheduler && activeTick) {
        try { activeScheduler.setTimeoutTask('travel_auto_first', FIRST_TICK_DELAY_MS, activeTick); } catch { /* ignore */ }
    }
}

function resetTravelAutoRuntime(): void {
    rt.nextAt = 0;
    rt.travelNextAt = 0;
    rt.lastLog = '';
    rt.activityOpen = null;
    rt.departFailUntil = 0;
    rt.inviteFailUntil = 0;
    rt.lastInvitedDepartedAt = 0;
}

function normalizeTravelAuto(input: unknown, fallback = true): boolean {
    if (input === undefined || input === null) return fallback !== false;
    return !!input;
}


function itemName(itemId: number): string {
    try {
        const { getItemById, getItemName } = require('../config/gameConfig');
        return String(getItemById(itemId)?.name || getItemName(itemId) || ('物品 #' + itemId));
    } catch {
        return '物品 #' + itemId;
    }
}

function stackDto(stack: any) {
    const itemId = num(stack?.item_id);
    if (itemId <= 0) return null;
    return { itemId, name: itemName(itemId), count: num(stack?.count) };
}

/**
 * 活动中心「川蜀纪行」详情页的只读状态：通行证进度与可领档位、宠物旅行状态、旅行背包。
 * 只查询，不做任何领取或放置。
 */
async function getTravelActivityStatus(): Promise<any> {
    const serverSec = nowSec();
    const accountId = process.env.FARM_ACCOUNT_ID || '';
    let autoEnabled = true;
    try { autoEnabled = require('../models/store').getConfigSnapshot(accountId)?.travelAuto !== false; } catch { /* ignore */ }
    const result: any = {
        title: '川蜀纪行',
        activityId: BATTLE_PASS_FALLBACK_ID,
        groupId: '2026122500',
        startTime: null,
        endTime: null,
        active: false,
        autoEnabled,
        departConfig: readDepartConfig(),
        unlockLevel: UNLOCK_LEVEL,
        playerLevel: playerLevel(),
        pass: null,
        travel: null,
        travelError: '',
        returnClaimSupported: !!TRAVEL_RETURN_CLAIM.ready,
        serverTime: serverSec,
    };
    let battlePass: any = null;
    try {
        battlePass = findBattlePass(await listActivities());
    } catch (e: any) {
        throw new Error('读取川蜀纪行活动失败：' + (e?.message || e));
    }
    if (battlePass) {
        const activity = battlePass.activity || {};
        result.activityId = String(activity.activity_id || BATTLE_PASS_FALLBACK_ID);
        result.startTime = num(activity.begin_time) > 0 ? num(activity.begin_time) * 1000 : null;
        result.endTime = num(activity.end_time) > 0 ? num(activity.end_time) * 1000 : null;
        result.active = activityWindowOpen(battlePass, serverSec);
        const tiers = Array.isArray(battlePass?.growth_fund?.tiers) ? battlePass.growth_fund.tiers : [];
        const count = (state: number) => tiers.filter((tier: any) => num(tier?.state) === state).length;
        result.pass = {
            tierCount: tiers.length,
            claimedCount: count(3),
            claimableCount: claimableBattlePassTiers(battlePass).length,
            unlockedCount: tiers.filter((tier: any) => num(tier?.state) === 2 || num(tier?.state) === 3).length,
        };
    }
    try {
        const info = await getTravelInfo();
        const statuses = petStatuses(info);
        let state = 'idle';
        if (isAwaitingReturnClaim(info, serverSec)) state = 'returned';
        else if (anyPetStatus(info, 2) || (num(info?.busy) > 0 && !anyPetStatus(info, 0) && !anyPetStatus(info, 1))) state = 'traveling';
        else if (anyPetStatus(info, 1)) state = 'preparing';
        const travelingPet = statuses.find(row => row.status === 2 || row.status === 1);
        const visitedCities = await getTravelMap().catch(() => []);
        const windowRemainSec = state === 'traveling' ? inviteWindowRemainSec(info, serverSec) : 0;
        const sentInfo = state === 'traveling' ? await listSentInvites().catch(() => null) : null;
        const history = (() => { try { return require('./travel-data').readTravelHistory(accountId); } catch { return []; } })();
        result.travel = {
            state,
            unlocked: num(info?.unlock?.unlocked) !== 0,
            petCount: statuses.length,
            petId: travelingPet ? travelingPet.pet_id : idlePetId(info, serverSec),
            departedAt: num(info?.pets?.departed_at) > 0 ? num(info?.pets?.departed_at) * 1000 : null,
            returnAt: num(info?.pets?.return_at) > 0 ? num(info?.pets?.return_at) * 1000 : null,
            initialItemsClaimable: hasClaimableInitialItems(info),
            placedFood: stackDto(info?.placed?.food),
            placedGear: stackDto(info?.placed?.gear),
            bag: (Array.isArray(info?.bag) ? info.bag : []).map(stackDto).filter(Boolean).map((row: any) => ({ ...row, kind: bagKind(row.itemId) })),
            pets: petListDto(info, serverSec),
            busy: num(info?.busy) > 0,
            travelCount: num(info?.busy),
            travelId: String(info?.travel_id || ''),
            invite: {
                sentCount: sentInfo ? sentInfo.sentCount : 0,
                invitableCount: sentInfo ? sentInfo.invitableGids.length : 0,
                canInvite: state === 'traveling' && windowRemainSec > 0,
                windowRemainSec,
                candidates: state === 'traveling' && windowRemainSec > 0 ? inviteCandidatesDto(sentInfo) : [],
            },
            visitedCities,
            history,
        };
    } catch (e: any) {
        result.travelError = '读取宠物旅行状态失败：' + (e?.message || e);
    }
    return result;
}

const STATE_TEXT: Record<string, string> = {
    idle: '空闲，等待出发',
    preparing: '已放好物品，准备出发',
    traveling: '旅行中',
    returned: '已返程，等待领取旅行奖励',
};

function travelStateOf(info: any, serverSec: number): string {
    if (isAwaitingReturnClaim(info, serverSec)) return 'returned';
    if (anyPetStatus(info, 2) || (num(info?.busy) > 0 && !anyPetStatus(info, 0) && !anyPetStatus(info, 1))) return 'traveling';
    if (anyPetStatus(info, 1)) return 'preparing';
    return 'idle';
}

/**
 * 手动出发：按用户选择的食物 / 玩具放置（PlaceItem），放置后游戏会自动出发。
 * 业务失败不抛错，返回 { departed: false, message }，并附带最新状态。
 */
async function departTravelManually(input: any): Promise<any> {
    const fail = async (message: string) => ({ departed: false, message, status: await getTravelActivityStatus().catch(() => null) });
    const foodId = toItemId(input?.foodId, 0);
    const gearId = toItemId(input?.gearId, 0);
    const wantedPetId = toItemId(input?.petId, 0);
    if (foodId <= 0) return fail('请先选择要携带的食物');
    if (!isTravelFood(foodId)) return fail('所选食物不是旅行食物');
    if (gearId < 0 || (gearId > 0 && !isTravelToy(gearId))) return fail('所选玩具不是旅行玩具');
    const level = playerLevel();
    if (level > 0 && level < UNLOCK_LEVEL) return fail(`${UNLOCK_LEVEL} 级解锁宠物旅行，当前 ${level} 级`);
    try {
        let info = await getTravelInfo();
        if (hasClaimableInitialItems(info)) {
            try {
                const claimed = await claimInitialItem();
                info = claimed?.info || await getTravelInfo();
                log('川蜀纪行：初始道具已领取', { result: 'ok' });
            } catch (e: any) {
                if (num(e?.code) === INITIAL_ITEM_ALREADY_CLAIMED) info = await getTravelInfo();
                else throw e;
            }
        }
        const serverSec = nowSec();
        const state = travelStateOf(info, serverSec);
        let petId = 0;
        if (wantedPetId > 0) {
            const reason = petUnavailableReason(info, wantedPetId, serverSec);
            if (reason) return fail(reason);
            if (state !== 'idle') return fail(`${petName(wantedPetId)} 空闲，但当前旅行整体状态为「${STATE_TEXT[state] || state}」，暂时无法出发`);
            petId = wantedPetId;
        } else {
            if (state !== 'idle') return fail(`宠物当前不是空闲状态（${STATE_TEXT[state] || state}），无法出发`);
            petId = idlePetId(info, serverSec);
        }
        if (!petId) {
            const earliestRest = earliestRestingEndSec(info, serverSec);
            if (earliestRest > serverSec) return fail(`当前所有宠物都在休息中，最快约 ${formatRemainSec(earliestRest - serverSec)}后可出发`);
            return fail('当前没有空闲的宠物');
        }
        if (bagCount(info?.bag, foodId) <= 0) return fail(`旅行背包里没有 ${itemName(foodId)}，请重新选择`);
        if (gearId > 0 && bagCount(info?.bag, gearId) <= 0) return fail(`旅行背包里没有 ${itemName(gearId)}，请重新选择或不带玩具`);
        const placed = await placeTravelItem(foodId, gearId, petId);
        rt.lastLog = '';
        rt.departFailUntil = 0;
        const placedReturnAt = num(placed?.info?.pets?.return_at);
        try {
            const accountId = process.env.FARM_ACCOUNT_ID || '';
            require('./travel-data').recordTravelDeparture(accountId, {
                departedAt: serverSec * 1000,
                source: 'manual',
                petId,
                petName: petName(petId),
                foodId,
                foodName: itemName(foodId),
                gearId,
                gearName: gearId > 0 ? itemName(gearId) : '',
                expectedReturnAt: placedReturnAt > 0 ? placedReturnAt * 1000 : null,
            });
        } catch { /* ignore */ }
        log(
            gearId > 0
                ? `川蜀纪行：手动出发，已放置食物 ${itemName(foodId)} 与玩具 ${itemName(gearId)}，${petName(petId)} 出发旅行`
                : `川蜀纪行：手动出发，已放置食物 ${itemName(foodId)}（不带玩具），${petName(petId)} 出发旅行`,
            { result: 'ok' },
        );
        await new Promise(resolve => setTimeout(resolve, PLACE_SETTLE_MS));
        const status = await getTravelActivityStatus().catch(() => null);
        const after = status?.travel?.state;
        const suffix = after && after !== 'idle' ? `，当前状态：${STATE_TEXT[after] || after}` : '';
        return {
            departed: true,
            message: `已放置${itemName(foodId)}${gearId > 0 ? ' + ' + itemName(gearId) : ''}，${petName(petId)} 出发旅行${suffix}`,
            status,
        };
    } catch (e: any) {
        return fail('出发失败：' + (e?.message || e));
    }
}

async function departTravelManuallyExclusive(input: any): Promise<any> {
    try {
        return await require('./automation-lock').runExclusiveAutomationTask('travel_manual', () => departTravelManually(input));
    } catch {
        return departTravelManually(input);
    }
}

function friendNameMap(): Map<number, string> {
    const map = new Map<number, string>();
    try {
        const cached = require('./friend').getFriendsListCacheOnly() || [];
        for (const f of Array.isArray(cached) ? cached : []) {
            const gid = num(f?.gid);
            const name = String(f?.remark || f?.name || '').trim();
            if (gid > 0 && name) map.set(gid, name);
        }
    } catch { /* ignore */ }
    return map;
}

function friendDisplayName(gid: number, names: Map<number, string>): string {
    const name = names.get(gid);
    if (name) return name;
    const text = String(gid);
    return '#' + text.slice(-4);
}

/** 详情页用的同行邀请好友列表（仅返回给当前账号自己的界面，不写日志）。 */
function inviteCandidatesDto(sent: { invitableGids: number[]; invitedGids: number[] } | null): Array<{ gid: number; name: string; invited: boolean }> {
    if (!sent) return [];
    const names = friendNameMap();
    return [
        ...sent.invitableGids.map(gid => ({ gid, name: friendDisplayName(gid, names), invited: false })),
        ...sent.invitedGids.map(gid => ({ gid, name: friendDisplayName(gid, names), invited: true })),
    ];
}

/**
 * 手动邀请好友同行：宠物需处于旅行中且在出发 1 小时窗口内。
 * - 传 gids: number[]：只邀请勾选的好友（必须都在当前「可邀请且未邀请」集合内）。
 * - 不传 gids（或 mode: 'random'）：从可邀请且未邀请好友中随机抽取最多 maxCount 位。
 */
async function inviteTravelManually(input: any = {}): Promise<any> {
    const fail = async (message: string) => ({ invited: false, count: 0, message, status: await getTravelActivityStatus().catch(() => null) });
    const level = playerLevel();
    if (level > 0 && level < UNLOCK_LEVEL) return fail(`${UNLOCK_LEVEL} 级解锁宠物旅行，当前 ${level} 级`);
    try {
        const info = await getTravelInfo();
        const serverSec = nowSec();
        const state = travelStateOf(info, serverSec);
        if (state !== 'traveling') return fail(`宠物当前不在旅行中（${STATE_TEXT[state] || state}），无法发送同行邀请`);
        if (inviteWindowRemainSec(info, serverSec) <= 0) return fail('已超过出发后 1 小时同行邀请窗口，本次旅行无法再邀请');
        const cfg = readDepartConfig();
        const reqMax = toItemId(input?.maxCount, cfg.inviteMaxCount);
        const maxCount = Math.max(1, Math.min(MAX_INVITE_COUNT_LIMIT, reqMax > 0 ? reqMax : cfg.inviteMaxCount));
        const sent = await listSentInvites();
        if (sent.invitableGids.length === 0) {
            return fail(sent.sentCount > 0 ? `当前已邀请 ${sent.sentCount} 位好友，没有更多可邀请的好友` : '当前没有可邀请的好友');
        }
        const specified = Array.isArray(input?.gids) && String(input?.mode || '') !== 'random';
        let targets: number[];
        if (specified) {
            const wanted = Array.from(new Set((input.gids as any[]).map(v => num(v)).filter(v => v > 0)));
            if (wanted.length === 0) return fail('请先勾选要邀请的好友');
            if (wanted.length > MAX_INVITE_COUNT_LIMIT) return fail(`一次最多邀请 ${MAX_INVITE_COUNT_LIMIT} 位好友`);
            const pool = new Set(sent.invitableGids);
            const invalid = wanted.filter(gid => !pool.has(gid));
            if (invalid.length > 0) return fail(`所选好友中有 ${invalid.length} 位当前不可邀请或已邀请，请刷新后重新勾选`);
            targets = wanted;
        } else {
            targets = pickRandomInviteTargets(sent.invitableGids, maxCount);
        }
        await sendTravelInvite(targets);
        const departedAt = num(info?.pets?.departed_at);
        if (departedAt > 0) rt.lastInvitedDepartedAt = departedAt;
        rt.inviteFailUntil = 0;
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        try { require('./travel-data').recordTravelInvite(accountId, targets.length); } catch { /* ignore */ }
        log(`川蜀纪行：手动${specified ? '指定' : '随机'}向 ${targets.length} 位好友发送同行邀请`, { result: 'ok' });
        const status = await getTravelActivityStatus().catch(() => null);
        return { invited: true, count: targets.length, mode: specified ? 'manual' : 'random', message: `已${specified ? '' : '随机'}向 ${targets.length} 位好友发送同行邀请`, status };
    } catch (e: any) {
        return fail('发送同行邀请失败：' + (e?.message || e));
    }
}

async function inviteTravelManuallyExclusive(input: any = {}): Promise<any> {
    try {
        return await require('./automation-lock').runExclusiveAutomationTask('travel_invite', () => inviteTravelManually(input));
    } catch {
        return inviteTravelManually(input);
    }
}

module.exports = {
    DEFAULT_TRAVEL_DEPART,
    normalizeTravelDepart,
    chooseAutoItems,
    petListDto,
    petStatusText,
    departTravelManually: departTravelManuallyExclusive,
    inviteTravelManually: inviteTravelManuallyExclusive,
    getTravelMap,
    listSentInvites,
    sendTravelInvite,
    formatRemainSec,
    pickRandomInviteTargets,
    setInviteRandom,
    TRAVEL_SERVICE,
    BATTLE_PASS_FALLBACK_ID,
    BATTLE_PASS_CLAIM_OPERATE,
    INITIAL_ITEM_ALREADY_CLAIMED,
    TRAVEL_RETURN_CLAIM,
    TRAVEL_FOOD_IDS,
    TRAVEL_TOY_IDS,
    findBattlePass,
    pickBagItem,
    isTravelFood,
    isTravelToy,
    isAwaitingReturnClaim,
    hasClaimableInitialItems,
    claimableBattlePassTiers,
    getTravelInfo,
    claimInitialItem,
    placeTravelItem,
    claimBattlePass,
    claimTravelReturnReward,
    runTravelTick,
    startTravelAuto,
    onTravelAutoConfigChanged,
    resetTravelAutoRuntime,
    normalizeTravelAuto,
    readEnabled,
    getTravelActivityStatus,
};
