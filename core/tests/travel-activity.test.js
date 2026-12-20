// 川蜀纪行：初始道具领取、放置食物+玩具出发、旅行中跳过、通行证 operate_type=76、返程领奖预留。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'travel-auto-'));
process.env.QQ_FARM_DATA_DIR = DATA_DIR;
process.env.FARM_ACCOUNT_ID = '7';

const dist = rel => require.resolve(path.join('..', 'dist', rel));
const mock = (rel, exports) => { const id = dist(rel); require.cache[id] = { id, filename: id, loaded: true, exports }; };

const logs = [];
const clock = { sec: 1797668000 };
const realUtils = require('../dist/utils/utils');
mock('utils/utils', {
    ...realUtils,
    getServerTimeSec: () => clock.sec,
    log: (t, m) => logs.push(`${t}|${m}`),
    logWarn: (t, m) => logs.push(`WARN|${t}|${m}`),
});
mock('services/status', { statusData: { level: 35 } });

const { loadProto, types } = require('../dist/utils/proto');

const BEGIN = 1796918400; // 2026-12-11 00:00 UTC+8
const END = 1799510399; // 2027-01-09 23:59:59 UTC+8

function battlePass(state = 2) {
    return {
        activity: {
            activity_id: 2026122501,
            group_id: 2026122500,
            type: 23,
            name: '川蜀纪行',
            extra: Buffer.from(JSON.stringify({ uid: 'TravelBattlePassUI' })),
            begin_time: BEGIN,
            end_time: END,
        },
        growth_fund: {
            unlocked: true,
            tiers: [{
                tier_id: 1,
                state,
                reward: [{ id: 1002, count: 10 }],
                free_reward: { id: 206012, count: 1 },
                free_claimed: state === 3,
            }],
        },
    };
}

function travelInfo(overrides = {}) {
    return {
        unlock: { unlocked: 1 },
        pets: {
            moods: [{ pet_id: 90003, value: 1 }],
            statuses: [{ pet_id: 90003, status: 0 }],
        },
        bag: [
            { item_id: 8010011, count: 3 },
            { item_id: 70110003, count: 3 },
        ],
        ...overrides,
    };
}

const net = {
    calls: [],
    passState: 2,
    info: travelInfo({ initial_items: { claimable: 1, items: [{ item_id: 8010011, count: 3 }, { item_id: 70110003, count: 3 }] } }),
    claimInitialError: 0,
    listOpen: true,
    mapCities: [],
    sentInvites: [],
};

mock('utils/network', {
    getUserState: () => ({ gid: 1 }),
    getWsErrorState: () => ({}),
    getWs: () => null,
    invalidateGameScene: () => {},
    sendMsgAsync: async (service, method, body, options = {}) => {
        net.calls.push({ service, method, body: Buffer.from(body), options });
        if (service === 'gamepb.activitypb.ActivityService' && method === 'List') {
            const child = battlePass(net.passState);
            if (!net.listOpen) child.activity.end_time = clock.sec - 10;
            const reply = {
                activities: [{
                    activity: { activity_id: 2026122500, type: 1, name: '川蜀纪行' },
                    children: [child],
                }],
            };
            return { body: types.ActivityListReply.encode(reply).finish() };
        }
        if (service === 'gamepb.activitypb.ActivityService' && method === 'Operate') {
            const req = types.QueryActivityRequest.decode(body);
            assert.equal(String(req.activity_id), '2026122501');
            assert.equal(Number(req.operate_type), 76);
            net.passState = 3;
            return {
                body: types.ActivityOperateReply.encode({
                    activity_id: 2026122501,
                    operate_type: 76,
                    data: battlePass(3),
                    growth_fund_claim: { claimed_tier_ids: [1], awards: [{ id: 206012, count: 1 }] },
                }).finish(),
            };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'GetTravelInfo') {
            return { body: types.GetTravelInfoReply.encode({ info: net.info }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'ClaimInitialItem') {
            if (net.claimInitialError) {
                const err = new Error('初始道具已领取');
                err.code = net.claimInitialError;
                throw err;
            }
            net.info = travelInfo();
            return { body: types.ClaimInitialItemReply.encode({ info: net.info }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'ClaimSettle') {
            const settled = net.info.settle || { rewards: [{ reward_type: 5, payload: { item: { id: 1103, count: 240 } } }] };
            net.info = travelInfo({
                unlock: { unlocked: 2, exp: 40 },
                pets: { statuses: [{ pet_id: 90003, status: 0 }] },
                pending: { level_bonus_ids: Buffer.from([101]) },
                bag: net.info.bag || [{ item_id: 8010011, count: 2 }],
            });
            return { body: types.ClaimSettleReply.encode({ info: net.info, settle: settled }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'GetTravelLevelBonus') {
            return { body: types.GetTravelLevelBonusReply.encode({ bonus: { bonus: 500 } }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'MarkRedDot') {
            return { body: types.MarkRedDotReply.encode({}).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'GetMap') {
            return { body: types.GetMapReply.encode({ cities: net.mapCities || [] }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'ListSentInvites') {
            return { body: types.ListSentInvitesReply.encode({ entries: net.sentInvites || [] }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'SendInvite') {
            const req = types.SendInviteRequest.decode(body);
            const invitedSet = new Set((req.gids || []).map(Number));
            net.sentInvites = (net.sentInvites || []).map(e => invitedSet.has(Number(e.gid)) ? { ...e, invited: 1 } : e);
            net.info = { ...net.info, travel_id: 'uuid-test-invite' };
            return { body: types.SendInviteReply.encode({ field_1: 1, field_2: 30, travel_id: 'uuid-test-invite' }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'PlaceItem') {
            const req = types.PlaceItemRequest.decode(body);
            net.info = travelInfo({
                busy: 1,
                pets: {
                    statuses: [{ pet_id: Number(req.pet_id), status: 1 }],
                    placed_at: clock.sec,
                    expected_depart_at: clock.sec + 2,
                },
                placed: {
                    food: { item_id: Number(req.food.item_id), count: 1 },
                    ...(req.gear && Number(req.gear.item_id) > 0 ? { gear: { item_id: Number(req.gear.item_id), count: 1 } } : {}),
                },
                bag: [
                    { item_id: 8010011, count: 2 },
                    { item_id: 70110003, count: 2 },
                ],
            });
            return { body: types.PlaceItemReply.encode({ info: net.info }).finish() };
        }
        throw new Error(`unexpected ${service}.${method}`);
    },
});

const store = require('../dist/models/store');
const travel = require('../dist/services/travel-activity');
const status = require('../dist/services/status');

test.before(() => loadProto());
test.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

function reset() {
    logs.length = 0;
    net.calls = [];
    net.passState = 2;
    net.claimInitialError = 0;
    net.listOpen = true;
    net.mapCities = [];
    net.sentInvites = [];
    net.info = travelInfo({ initial_items: { claimable: 1, items: [{ item_id: 8010011, count: 3 }, { item_id: 70110003, count: 3 }] } });
    clock.sec = 1797668000;
    status.statusData.level = 35;
    travel.resetTravelAutoRuntime();
    store.applyConfigSnapshot({ travelAuto: true }, { accountId: '7' });
}

test('旅行协议消息类型都已注册', async () => {
    await loadProto();
    for (const name of [
        'GetTravelInfoRequest', 'GetTravelInfoReply',
        'GetTravelRedDotRequest', 'GetTravelRedDotReply',
        'ClaimInitialItemRequest', 'ClaimInitialItemReply',
        'ClaimSettleRequest', 'ClaimSettleReply',
        'GetTravelLevelBonusRequest', 'GetTravelLevelBonusReply',
        'MarkRedDotRequest', 'MarkRedDotReply',
        'PlaceItemRequest', 'PlaceItemReply',
        'GetMapRequest', 'GetMapReply',
        'ListSentInvitesRequest', 'ListSentInvitesReply',
        'ListReceivedInvitesRequest', 'ListReceivedInvitesReply',
        'SendInviteRequest', 'SendInviteReply',
    ]) {
        assert.ok(types[name], `types.${name} 未注册`);
    }
});

test('默认开启；有初始道具时领取，再选食物和玩具 PlaceItem 出发', async () => {
    reset();
    assert.equal(store.getConfigSnapshot('7').travelAuto, true);
    const result = await travel.runTravelTick(1e12, { force: true });
    assert.equal(result.claimedPass, true);
    assert.equal(result.claimedInitial, true);
    assert.equal(result.placed, true);
    assert.deepEqual(net.calls.map(c => `${c.service}.${c.method}`), [
        'gamepb.activitypb.ActivityService.List',
        'gamepb.activitypb.ActivityService.Operate',
        'gamepb.travelpb.TravelService.GetTravelInfo',
        'gamepb.travelpb.TravelService.ClaimInitialItem',
        'gamepb.travelpb.TravelService.PlaceItem',
    ]);
    const operate = types.QueryActivityRequest.decode(net.calls[1].body);
    assert.equal(Number(operate.operate_type), 76);
    const place = types.PlaceItemRequest.decode(net.calls[4].body);
    assert.equal(Number(place.food.item_id), 8010011);
    assert.equal(Number(place.food.count), 1);
    assert.equal(Number(place.gear.item_id), 70110003);
    assert.equal(Number(place.gear.count), 1);
    assert.equal(Number(place.pet_id), 90003);
    assert.equal(Number(place.field_4), 0);
    assert.equal(Number(place.field_5), 0);
    assert.equal(String(place.field_6), '');
    assert.ok(logs.some(m => m.includes('初始道具已领取')), logs.join('\n'));
    assert.ok(logs.some(m => m.includes('出发旅行')), logs.join('\n'));
    assert.ok(logs.some(m => m.includes('通行证奖励已领取')), logs.join('\n'));
});

test('初始道具已领取错误码 1049017 时静默跳过并继续出发', async () => {
    reset();
    net.passState = 3;
    net.claimInitialError = 1049017;
    const result = await travel.runTravelTick(2e12, { force: true });
    assert.equal(result.claimedInitial, false);
    assert.equal(result.placed, true);
    assert.ok(net.calls.some(c => c.method === 'ClaimInitialItem'));
    assert.equal(net.calls.find(c => c.method === 'ClaimInitialItem').options.expectedErrorCodes.includes(1049017), true);
    assert.ok(!logs.some(m => m.includes('旅行检查失败')), logs.join('\n'));
});

test('旅行中跳过 PlaceItem，等到返程时间后再查', async () => {
    reset();
    net.passState = 3;
    net.info = travelInfo({
        busy: 1,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec,
            return_at: clock.sec + 3600,
        },
        bag: [{ item_id: 8010011, count: 2 }, { item_id: 70110003, count: 2 }],
    });
    const firstAt = clock.sec * 1000;
    const first = await travel.runTravelTick(firstAt, { force: true });
    assert.equal(first.skippedTravel, true);
    assert.equal(first.placed, false);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
    net.calls = [];
    const second = await travel.runTravelTick(firstAt + 31 * 60 * 1000);
    assert.equal(second.skippedTravel, true);
    assert.ok(net.calls.some(c => c.method === 'List'));
    assert.ok(!net.calls.some(c => c.method === 'GetTravelInfo'), '未到返程时间不再查旅行状态');
});

test('通行证有可领档位时 Operate operate_type=76 一键领取', async () => {
    reset();
    net.info = travelInfo({
        busy: 1,
        pets: { statuses: [{ pet_id: 90003, status: 2 }], return_at: clock.sec + 1000 },
    });
    const result = await travel.runTravelTick(4e12, { force: true });
    assert.equal(result.claimedPass, true);
    const operateCall = net.calls.find(c => c.method === 'Operate');
    assert.ok(operateCall);
    assert.equal(operateCall.service, 'gamepb.activitypb.ActivityService');
    const req = types.QueryActivityRequest.decode(operateCall.body);
    assert.equal(String(req.activity_id), '2026122501');
    assert.equal(Number(req.operate_type), 76);
});

test('返程待领(status=3)时自动 ClaimSettle 领奖、清等级红点并立即重新出发', async () => {
    reset();
    net.passState = 3;
    net.info = travelInfo({
        pets: {
            statuses: [{ pet_id: 90003, status: 3 }],
        },
        settle: {
            rewards: [{ reward_type: 5, payload: { item: { id: 1103, count: 240 } } }],
        },
        bag: [{ item_id: 8010011, count: 2 }],
    });
    const result = await travel.runTravelTick(5e12, { force: true });
    assert.equal(result.awaitingReturn, true);
    assert.equal(result.claimedReturn, true);
    assert.equal(result.placed, true);
    assert.equal(travel.TRAVEL_RETURN_CLAIM.ready, true);
    assert.equal(travel.TRAVEL_RETURN_CLAIM.method, 'ClaimSettle');
    assert.ok(net.calls.some(c => c.method === 'ClaimSettle'));
    assert.ok(net.calls.some(c => c.method === 'GetTravelLevelBonus'));
    assert.ok(net.calls.some(c => c.method === 'MarkRedDot'));
    const placeCall = net.calls.find(c => c.method === 'PlaceItem');
    assert.ok(placeCall);
    const placeReq = types.PlaceItemRequest.decode(placeCall.body);
    assert.equal(Number(placeReq.food.item_id), 8010011);
    assert.equal(placeReq.gear, null, '无玩具时省略 gear 字段仍可出发');
    assert.ok(logs.some(m => m.includes('返程结算奖励已领取')), logs.join('\n'));
});

test('未到 30 级或活动未开时静默，不发旅行请求', async () => {
    reset();
    status.statusData.level = 20;
    await travel.runTravelTick(6e12, { force: true });
    assert.deepEqual(net.calls, []);

    reset();
    net.listOpen = false;
    await travel.runTravelTick(7e12, { force: true });
    assert.deepEqual(net.calls.map(c => c.method), ['List']);
});

test('开关关闭时不发请求', async () => {
    reset();
    store.applyConfigSnapshot({ travelAuto: false }, { accountId: '7' });
    const result = await travel.runTravelTick(8e12, { force: true });
    assert.equal(result.placed, false);
    assert.deepEqual(net.calls, []);
});

test('川蜀纪行详情页只读状态：通行证档位与旅行状态，不发领取或放置请求', async () => {
    reset();
    store.applyConfigSnapshot({ travelAuto: false }, { accountId: '7' });
    const status = await travel.getTravelActivityStatus();
    assert.equal(status.activityId, '2026122501');
    assert.equal(status.active, true);
    assert.equal(status.autoEnabled, false);
    assert.equal(status.startTime, BEGIN * 1000);
    assert.equal(status.pass.tierCount, 1);
    assert.equal(status.pass.claimableCount, 1);
    assert.equal(status.travel.state, 'idle');
    assert.equal(status.travel.initialItemsClaimable, true);
    assert.deepEqual(net.calls.map(c => c.method).sort(), ['GetMap', 'GetTravelInfo', 'List']);
});

// ===== 宠物旅行：手动出发 / 自动出发开关 / 携带物品选择 =====

test('travelDepart 配置规范化：默认自动出发、食物自动、玩具自动、关闭自动邀请；非法物品回退', () => {
    assert.deepEqual(travel.normalizeTravelDepart(undefined), { autoDepart: true, foodId: 0, gearId: -1, petId: 0, autoInvite: false, inviteMaxCount: 5 });
    assert.deepEqual(travel.normalizeTravelDepart({ autoDepart: false, foodId: 8010021, gearId: 0, petId: 0, autoInvite: true, inviteMaxCount: 99 }), { autoDepart: false, foodId: 8010021, gearId: 0, petId: 0, autoInvite: true, inviteMaxCount: 20 });
    assert.deepEqual(travel.normalizeTravelDepart({ foodId: 70110003, gearId: 8010011 }), { autoDepart: true, foodId: 0, gearId: -1, petId: 0, autoInvite: false, inviteMaxCount: 5 });
    store.applyConfigSnapshot({ travelDepart: { autoDepart: false, foodId: 8010031, gearId: 70110004, autoInvite: true, inviteMaxCount: 8 } }, { accountId: '7' });
    assert.deepEqual(store.getConfigSnapshot('7').travelDepart, { autoDepart: false, foodId: 8010031, gearId: 70110004, petId: 0, autoInvite: true, inviteMaxCount: 8 });
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 0, gearId: -1, petId: 0, autoInvite: false, inviteMaxCount: 5 } }, { accountId: '7' });
});

test('自动出发关闭时：仍领取奖励，但不放置出发', async () => {
    reset();
    net.info = travelInfo();
    store.applyConfigSnapshot({ travelDepart: { autoDepart: false } }, { accountId: '7' });
    const result = await travel.runTravelTick(20e12, { force: true });
    assert.equal(result.placed, false);
    assert.equal(result.skippedTravel, true);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
    const detail = await travel.getTravelActivityStatus();
    assert.equal(detail.departConfig.autoDepart, false);
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true } }, { accountId: '7' });
});

test('自动出发按配置携带指定食物和玩具；指定玩具不带时省略 gear', async () => {
    reset();
    net.info = travelInfo({ bag: [{ item_id: 8010011, count: 1 }, { item_id: 8010024, count: 2 }, { item_id: 70110003, count: 1 }, { item_id: 70110008, count: 1 }] });
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 8010024, gearId: 70110008 } }, { accountId: '7' });
    let result = await travel.runTravelTick(21e12, { force: true });
    assert.equal(result.placed, true);
    let req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.food.item_id), 8010024);
    assert.equal(Number(req.gear.item_id), 70110008);

    reset();
    net.info = travelInfo();
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 0, gearId: 0 } }, { accountId: '7' });
    result = await travel.runTravelTick(22e12, { force: true });
    assert.equal(result.placed, true);
    req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.food.item_id), 8010011);
    assert.equal(req.gear, null);
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 0, gearId: -1, petId: 0 } }, { accountId: '7' });
});

test('自动出发指定物品用完时不换成别的，只记日志', async () => {
    reset();
    net.info = travelInfo();
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 8010054, gearId: -1 } }, { accountId: '7' });
    const result = await travel.runTravelTick(23e12, { force: true });
    assert.equal(result.placed, false);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
    assert.ok(logs.some(m => m.includes('已用完')), logs.join('\n'));
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 0, gearId: -1, petId: 0 } }, { accountId: '7' });
});

test('手动出发：按所选食物和玩具 PlaceItem，返回成功提示与最新状态', async () => {
    reset();
    net.info = travelInfo();
    const result = await travel.departTravelManually({ foodId: 8010011, gearId: 70110003 });
    assert.equal(result.departed, true, result.message);
    const req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.food.item_id), 8010011);
    assert.equal(Number(req.gear.item_id), 70110003);
    assert.equal(Number(req.pet_id), 90003);
    assert.match(result.message, /出发/);
    assert.ok(result.status && result.status.travel);
    assert.equal(result.status.travel.state, 'preparing');
    assert.ok(result.status.travel.bag.every(item => typeof item.kind === 'string'));
});

test('手动出发：未选食物、背包不足、非空闲时拒绝并给出提示', async () => {
    reset();
    net.info = travelInfo();
    let result = await travel.departTravelManually({ foodId: 0, gearId: 0 });
    assert.equal(result.departed, false);
    assert.match(result.message, /选择要携带的食物/);

    result = await travel.departTravelManually({ foodId: 8010054, gearId: 0 });
    assert.equal(result.departed, false);
    assert.match(result.message, /没有/);

    net.info = travelInfo({ busy: 1, pets: { statuses: [{ pet_id: 90003, status: 2 }] } });
    result = await travel.departTravelManually({ foodId: 8010011, gearId: 0 });
    assert.equal(result.departed, false);
    assert.match(result.message, /旅行中/);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
});

test('手动出发不受自动出发开关影响，可不带玩具', async () => {
    reset();
    net.info = travelInfo();
    store.applyConfigSnapshot({ travelAuto: false, travelDepart: { autoDepart: false } }, { accountId: '7' });
    const result = await travel.departTravelManually({ foodId: 8010011, gearId: 0 });
    assert.equal(result.departed, true, result.message);
    const req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(req.gear, null);
    store.applyConfigSnapshot({ travelAuto: true, travelDepart: { autoDepart: true } }, { accountId: '7' });
});

// ===== 宠物旅行：选择宠物 / 未知状态（休息协议未确认）安全兼容 =====

test('travelDepart.petId：默认 0（自动），保存指定宠物后可读回', () => {
    assert.equal(travel.normalizeTravelDepart(undefined).petId, 0);
    assert.equal(travel.normalizeTravelDepart({ petId: 90011 }).petId, 90011);
    assert.equal(travel.normalizeTravelDepart({ petId: -3 }).petId, 0);
    store.applyConfigSnapshot({ travelDepart: { petId: 90002 } }, { accountId: '7' });
    assert.equal(store.getConfigSnapshot('7').travelDepart.petId, 90002);
    assert.equal(store.getConfigSnapshot('7').travelDepart.autoDepart, true);
    store.applyConfigSnapshot({ travelDepart: { petId: 0 } }, { accountId: '7' });
});

test('详情返回每只宠物的名称、休息状态、倒计时与狗狗能力', async () => {
    reset();
    net.info = travelInfo({
        pets: {
            moods: [
                { pet_id: 90001, value: clock.sec - 100 }, // 已过期的休息时间戳 -> 空闲
                { pet_id: 90003, value: clock.sec + 3600 }, // 未来时间戳 -> 休息中
            ],
            statuses: [
                { pet_id: 90001, status: 0 },
                { pet_id: 90003, status: 0 },
                { pet_id: 90021, status: 2 },
                { pet_id: 90011, status: 7 },
            ],
        },
        busy: 3,
    });
    const detail = await travel.getTravelActivityStatus();
    const pets = detail.travel.pets;
    assert.equal(pets.length, 4);
    assert.equal(pets[0].name, '田园犬');
    assert.equal(pets[0].resting, false);
    assert.equal(pets[0].available, true);
    assert.equal(pets[0].ability.speed, 100);
    assert.equal(pets[0].ability.skills[0].name, '导航仪');
    assert.equal(pets[1].name, '斑点狗');
    assert.equal(pets[1].resting, true);
    assert.equal(pets[1].restRemainSec, 3600);
    assert.equal(pets[1].statusText, '休息中');
    assert.equal(pets[1].available, false);
    assert.equal(pets[1].canDepart, false);
    assert.equal(pets[1].ability.speed, 200);
    assert.equal(pets[2].name, '护主犬');
    assert.equal(pets[2].statusText, '旅行中');
    assert.equal(pets[2].ability.speed, 500);
    assert.deepEqual(pets[2].ability.skills.map(s => s.name), ['导航仪', '不白来']);
    assert.equal(pets[3].name, '柯基');
    assert.equal(pets[3].unknownStatus, true);
    assert.match(pets[3].statusText, /未知状态（7）/);
});

test('手动出发：指定空闲宠物出发，PlaceItem 带该 pet_id', async () => {
    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90001, status: 0 }, { pet_id: 90003, status: 0 }, { pet_id: 90011, status: 0 }] } });
    const result = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 90011 });
    assert.equal(result.departed, true, result.message);
    const req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.pet_id), 90011);
    assert.match(result.message, /柯基/);
});

test('手动出发：指定旅行中 / 未知状态 / 不存在的宠物被拒绝并给出中文原因', async () => {
    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90001, status: 0 }, { pet_id: 90003, status: 2 }, { pet_id: 90011, status: 7 }] } });
    let result = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 90003 });
    assert.equal(result.departed, false);
    assert.match(result.message, /斑点狗 当前旅行中/);

    result = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 90011 });
    assert.equal(result.departed, false);
    assert.match(result.message, /柯基 当前未知状态（7）/);

    result = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 90031 });
    assert.equal(result.departed, false);
    assert.match(result.message, /没有找到宠物 比熊犬/);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
});

test('未知状态且没有结算奖励时不当作返程待领，不发 ClaimSettle；宠物不可派出', async () => {
    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90003, status: 7 }] } });
    const result = await travel.runTravelTick(30e12, { force: true });
    assert.equal(result.claimedReturn, false);
    assert.equal(result.placed, false);
    assert.ok(!net.calls.some(c => c.method === 'ClaimSettle'));
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
    assert.ok(logs.some(m => m.includes('未知状态（7）')), logs.join('\n'));
    const detail = await travel.getTravelActivityStatus();
    assert.notEqual(detail.travel.state, 'returned');
});

test('多只宠物：第一只未知状态时自动选后面的空闲宠物', async () => {
    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90001, status: 7 }, { pet_id: 90002, status: 0 }] } });
    const result = await travel.runTravelTick(31e12, { force: true });
    assert.equal(result.placed, true);
    const req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.pet_id), 90002);
});

test('自动出发指定宠物：空闲则派它；不可用时不改派其他宠物', async () => {
    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90001, status: 0 }, { pet_id: 90031, status: 0 }] } });
    store.applyConfigSnapshot({ travelDepart: { petId: 90031 } }, { accountId: '7' });
    let result = await travel.runTravelTick(32e12, { force: true });
    assert.equal(result.placed, true);
    let req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.pet_id), 90031);

    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90001, status: 0 }, { pet_id: 90031, status: 7 }] } });
    store.applyConfigSnapshot({ travelDepart: { petId: 90031 } }, { accountId: '7' });
    result = await travel.runTravelTick(33e12, { force: true });
    assert.equal(result.placed, false);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
    assert.ok(logs.some(m => m.includes('不会改派其他宠物')), logs.join('\n'));
    store.applyConfigSnapshot({ travelDepart: { petId: 0 } }, { accountId: '7' });
});

// ===== 宠物休息 / 狗狗能力 / 旅游记录 / 自动与手动同行邀请 =====

test('狗狗能力静态表：6 只狗的速度与技能完整', () => {
    const travelData = require('../dist/services/travel-data');
    for (const [id, speed, skillNames] of [
        [90001, 100, ['导航仪']],
        [90002, 100, ['长见识']],
        [90003, 200, ['导航仪']],
        [90011, 200, ['长见识']],
        [90021, 500, ['导航仪', '不白来']],
        [90031, 500, ['长见识', '伴手礼']],
    ]) {
        const ability = travelData.getPetAbility(id);
        assert.ok(ability);
        assert.equal(ability.speed, speed);
        assert.deepEqual(ability.skills.map(x => x.name), skillNames);
    }
});

test('休息中宠物：自动出发跳过休息狗；指定休息狗时不改派；手动选休息狗给出剩余时间提示', async () => {
    reset();
    net.info = travelInfo({
        pets: {
            moods: [{ pet_id: 90003, value: clock.sec + 1800 }, { pet_id: 90031, value: 0 }],
            statuses: [{ pet_id: 90003, status: 0 }, { pet_id: 90031, status: 0 }],
        },
    });
    // 自动选择跳过休息中的 90003，派 90031
    let res = await travel.runTravelTick(40e12, { force: true });
    assert.equal(res.placed, true);
    let req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.pet_id), 90031);

    // 指定 90003（休息中）时不改派
    reset();
    net.info = travelInfo({
        pets: {
            moods: [{ pet_id: 90003, value: clock.sec + 1800 }, { pet_id: 90031, value: 0 }],
            statuses: [{ pet_id: 90003, status: 0 }, { pet_id: 90031, status: 0 }],
        },
    });
    store.applyConfigSnapshot({ travelDepart: { petId: 90003 } }, { accountId: '7' });
    res = await travel.runTravelTick(41e12, { force: true });
    assert.equal(res.placed, false);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
    assert.ok(logs.some(m => m.includes('休息中') && m.includes('30分钟')), logs.join('\n'));
    store.applyConfigSnapshot({ travelDepart: { petId: 0 } }, { accountId: '7' });

    // 手动选 90003（休息中）返回含剩余时间的中文提示
    const manual = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 90003 });
    assert.equal(manual.departed, false);
    assert.match(manual.message, /斑点狗 正在休息中.*30分钟/);
});

test('旅游记录持久化与 GetMap 景点解码：记录出发、邀请与返程结算', async () => {
    const travelData = require('../dist/services/travel-data');
    travelData.writeTravelHistory('7', []);
    reset();
    net.mapCities = [{ city_id: 4010101, unlocked_at: clock.sec - 500, visit_count: 2 }];
    net.info = travelInfo();

    // 自动出发写入记录
    await travel.runTravelTick(50e12, { force: true });
    let hist = travelData.readTravelHistory('7');
    assert.equal(hist.length, 1);
    assert.equal(hist[0].source, 'auto');
    assert.equal(hist[0].petId, 90003);
    assert.equal(hist[0].status, 'traveling');

    // 记录邀请人数
    travelData.recordTravelInvite('7', 3);
    hist = travelData.readTravelHistory('7');
    assert.equal(hist[0].invited, true);
    assert.equal(hist[0].inviteCount, 3);

    // 返程结算更新该条记录
    net.info = travelInfo({
        pets: { statuses: [{ pet_id: 90003, status: 3 }] },
        settle: { rewards: [{ reward_type: 5, payload: { item: { id: 1103, count: 240 } } }] },
    });
    store.applyConfigSnapshot({ travelDepart: { autoDepart: false } }, { accountId: '7' });
    await travel.runTravelTick(51e12, { force: true });
    hist = travelData.readTravelHistory('7');
    assert.equal(hist.length, 1);
    assert.equal(hist[0].status, 'settled');
    assert.equal(hist[0].rewards.length, 1);
    assert.equal(hist[0].rewards[0].count, 240);

    const detail = await travel.getTravelActivityStatus();
    assert.equal(detail.travel.visitedCities.length, 1);
    assert.equal(detail.travel.visitedCities[0].name, '成都');
    assert.equal(detail.travel.visitedCities[0].visitCount, 2);
    assert.equal(detail.travel.history.length, 1);
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true } }, { accountId: '7' });
});

test('自动与手动同行邀请：只邀未邀且可邀好友，遵守人数上限与 1 小时窗口，同一趟不重复自动邀请', async () => {
    reset();
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 600,
            return_at: clock.sec + 7200,
        },
    });
    net.sentInvites = [
        { gid: 10001, invited: 1, can_invite: 1 },
        { gid: 10002, invited: 0, can_invite: 1 },
        { gid: 10003, invited: 0, can_invite: 1 },
        { gid: 10004, invited: 0, can_invite: 1 },
        { gid: 10005, invited: 0, can_invite: 0 },
    ];
    store.applyConfigSnapshot({ travelDepart: { autoInvite: true, inviteMaxCount: 3 } }, { accountId: '7' });
    // 已邀 1 人，上限 3 人，应再邀 2 人（10002, 10003）
    let tick = await travel.runTravelTick(60e12, { force: true });
    assert.equal(tick.invitedCount, 2);
    const inviteCall = net.calls.find(c => c.method === 'SendInvite');
    assert.ok(inviteCall);
    const inviteReq = types.SendInviteRequest.decode(inviteCall.body);
    const invitedNow = inviteReq.gids.map(Number);
    assert.equal(invitedNow.length, 2);
    assert.equal(new Set(invitedNow).size, 2);
    assert.ok(invitedNow.every(gid => [10002, 10003, 10004].includes(gid)), JSON.stringify(invitedNow));

    // 同一趟旅行再次巡检不再重复自动邀请
    net.calls = [];
    tick = await travel.runTravelTick(61e12, { force: true });
    assert.equal(tick.invitedCount, 0);
    assert.ok(!net.calls.some(c => c.method === 'SendInvite'));

    // 手动邀请仍可邀请剩余可邀好友（10004）
    const manualRes = await travel.inviteTravelManually({ maxCount: 5 });
    assert.equal(manualRes.invited, true, manualRes.message);
    assert.equal(manualRes.count, 1);

    // 超过 1 小时窗口时手动邀请被拒绝
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 4000,
            return_at: clock.sec + 3600,
        },
    });
    const expired = await travel.inviteTravelManually();
    assert.equal(expired.invited, false);
    assert.match(expired.message, /1 小时/);
    store.applyConfigSnapshot({ travelDepart: { autoInvite: false, inviteMaxCount: 5 } }, { accountId: '7' });
});


// ===== 同行邀请：随机抽取 =====

test('随机抽取：结果来自候选池、无重复、不超过上限；可控随机源下按洗牌顺序而非死取前 N 个', () => {
    const pool = [10001, 10002, 10003, 10004, 10005];
    for (let i = 0; i < 200; i++) {
        const picked = travel.pickRandomInviteTargets(pool, 2);
        assert.equal(picked.length, 2);
        assert.equal(new Set(picked).size, 2);
        assert.ok(picked.every(gid => pool.includes(gid)));
    }
    assert.equal(travel.pickRandomInviteTargets(pool, 99).length, 5);
    assert.deepEqual(travel.pickRandomInviteTargets([], 3), []);
    assert.deepEqual(travel.pickRandomInviteTargets([10001, 10001, 10002], 5).sort(), [10001, 10002]);

    // 随机源恒为 0：Fisher-Yates 每轮把当前位与第 0 位交换，结果为 [10002, 10003, 10004, 10005, 10001]
    travel.setInviteRandom(() => 0);
    try {
        assert.deepEqual(travel.pickRandomInviteTargets(pool, 2), [10002, 10003]);
        assert.deepEqual(travel.pickRandomInviteTargets(pool, 5), [10002, 10003, 10004, 10005, 10001]);
    } finally {
        travel.setInviteRandom(null);
    }
    // 多次随机抽取应出现不同的首个候选（死取前 N 个时首个恒为 10001）
    const firsts = new Set();
    for (let i = 0; i < 300; i++) firsts.add(travel.pickRandomInviteTargets(pool, 2)[0]);
    assert.ok(firsts.size > 1, [...firsts].join(','));
});

test('自动邀请按随机结果发送，而不是固定取列表前几位', async () => {
    reset();
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 600,
            return_at: clock.sec + 7200,
        },
    });
    net.sentInvites = [
        { gid: 10001, invited: 0, can_invite: 1 },
        { gid: 10002, invited: 0, can_invite: 1 },
        { gid: 10003, invited: 0, can_invite: 1 },
        { gid: 10004, invited: 0, can_invite: 1 },
    ];
    store.applyConfigSnapshot({ travelDepart: { autoInvite: true, inviteMaxCount: 2 } }, { accountId: '7' });
    // 随机源恒约 0.99：Fisher-Yates 基本不交换，顺序保持 [10001..10004]，取前 2 个
    travel.setInviteRandom(() => 0.999);
    let tick;
    try {
        tick = await travel.runTravelTick(70e12, { force: true });
    } finally {
        travel.setInviteRandom(null);
    }
    assert.equal(tick.invitedCount, 2);
    let req = types.SendInviteRequest.decode(net.calls.find(c => c.method === 'SendInvite').body);
    assert.deepEqual(req.gids.map(Number), [10001, 10002]);

    // 随机源恒为 0：洗牌后为 [10002, 10003, 10004, 10001]，取前 2 个即 [10002, 10003]
    reset();
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 600,
            return_at: clock.sec + 7200,
        },
    });
    net.sentInvites = [
        { gid: 10001, invited: 0, can_invite: 1 },
        { gid: 10002, invited: 0, can_invite: 1 },
        { gid: 10003, invited: 0, can_invite: 1 },
        { gid: 10004, invited: 0, can_invite: 1 },
    ];
    store.applyConfigSnapshot({ travelDepart: { autoInvite: true, inviteMaxCount: 2 } }, { accountId: '7' });
    travel.setInviteRandom(() => 0);
    try {
        tick = await travel.runTravelTick(71e12, { force: true });
    } finally {
        travel.setInviteRandom(null);
    }
    assert.equal(tick.invitedCount, 2);
    req = types.SendInviteRequest.decode(net.calls.find(c => c.method === 'SendInvite').body);
    assert.deepEqual(req.gids.map(Number), [10002, 10003]);

    // 手动邀请同样随机：随机源恒为 0 时取 [10002, 10003]
    reset();
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 600,
            return_at: clock.sec + 7200,
        },
    });
    net.sentInvites = [
        { gid: 10001, invited: 0, can_invite: 1 },
        { gid: 10002, invited: 0, can_invite: 1 },
        { gid: 10003, invited: 0, can_invite: 1 },
    ];
    travel.setInviteRandom(() => 0);
    let manual;
    try {
        manual = await travel.inviteTravelManually({ maxCount: 2 });
    } finally {
        travel.setInviteRandom(null);
    }
    assert.equal(manual.invited, true, manual.message);
    req = types.SendInviteRequest.decode(net.calls.find(c => c.method === 'SendInvite').body);
    assert.deepEqual(req.gids.map(Number), [10002, 10003]);
    store.applyConfigSnapshot({ travelDepart: { autoInvite: false, inviteMaxCount: 5 } }, { accountId: '7' });
});

// ===== 手动邀请：指定好友 / 随机 =====

function travelingInviteSetup() {
    reset();
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 600,
            return_at: clock.sec + 7200,
        },
    });
    net.sentInvites = [
        { gid: 10001, invited: 1, can_invite: 1 },
        { gid: 10002, invited: 0, can_invite: 1 },
        { gid: 10003, invited: 0, can_invite: 1 },
        { gid: 10004, invited: 0, can_invite: 1 },
        { gid: 10005, invited: 0, can_invite: 0 },
    ];
}

test('详情在旅行中且邀请窗口内返回 inviteCandidates（可邀 + 已邀），窗口外为空', async () => {
    travelingInviteSetup();
    let detail = await travel.getTravelActivityStatus();
    const list = detail.travel.invite.candidates;
    assert.deepEqual(list.map(x => [x.gid, x.invited]), [[10002, false], [10003, false], [10004, false], [10001, true]]);
    assert.ok(list.every(x => typeof x.name === 'string' && x.name.length > 0));
    assert.equal(list[0].name, '#0002');

    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90003, status: 0 }] } });
    detail = await travel.getTravelActivityStatus();
    assert.deepEqual(detail.travel.invite.candidates, []);
});

test('手动指定 gids：只邀请勾选的可邀好友；含已邀 / 不可邀 / 不存在的好友时整体拒绝', async () => {
    travelingInviteSetup();
    let res = await travel.inviteTravelManually({ gids: [10004, 10002, 10004] });
    assert.equal(res.invited, true, res.message);
    assert.equal(res.mode, 'manual');
    assert.equal(res.count, 2);
    let req = types.SendInviteRequest.decode(net.calls.find(c => c.method === 'SendInvite').body);
    assert.deepEqual(req.gids.map(Number).sort(), [10002, 10004]);

    for (const bad of [[10001], [10005], [99999], [10003, 10001]]) {
        travelingInviteSetup();
        res = await travel.inviteTravelManually({ gids: bad });
        assert.equal(res.invited, false);
        assert.match(res.message, /不可邀请或已邀请/);
        assert.ok(!net.calls.some(c => c.method === 'SendInvite'));
        assert.ok(!logs.some(m => /1000\d|99999/.test(m)), logs.join('\n'));
    }

    travelingInviteSetup();
    res = await travel.inviteTravelManually({ gids: [] });
    assert.equal(res.invited, false);
    assert.match(res.message, /勾选/);
});

test('手动随机邀请：不传 gids 或 mode=random 时随机抽取最多 maxCount 位', async () => {
    travelingInviteSetup();
    travel.setInviteRandom(() => 0);
    let res;
    try {
        res = await travel.inviteTravelManually({ mode: 'random', maxCount: 2, gids: [10004] });
    } finally {
        travel.setInviteRandom(null);
    }
    assert.equal(res.invited, true, res.message);
    assert.equal(res.mode, 'random');
    const req = types.SendInviteRequest.decode(net.calls.find(c => c.method === 'SendInvite').body);
    // 候选 [10002,10003,10004]，随机源恒 0 洗牌后 [10003,10004,10002]
    assert.deepEqual(req.gids.map(Number), [10003, 10004]);
    assert.match(res.message, /随机/);
});
