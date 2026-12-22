// 在线手动加好友：解析、去重、ReportArkClick / ApplyFriend / auto、非微信拒绝、Enter 失败、批量上限
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const protobuf = require('protobufjs');

const protoDir = path.resolve(__dirname, '../src/proto');
const root = new protobuf.Root();
root.resolvePath = (_o, t) => path.join(protoDir, path.basename(t));
root.loadSync(path.join(protoDir, 'friendpb.proto'), { keepCase: true });
const ApplyFriendRequest = root.lookupType('gamepb.friendpb.ApplyFriendRequest');
const ApplyFriendReply = root.lookupType('gamepb.friendpb.ApplyFriendReply');

function gameError(code, message) {
    const e = new Error(`gamepb 错误: code=${code} ${message}`);
    e.code = code;
    e.errorMessage = message;
    return e;
}

function harness({ platform = 'wx', enter, applyError, arkError, friends = [], friendsError, friendsPartial } = {}) {
    const calls = [];
    const logs = [];
    const sleeps = [];
    const mock = (name, exports) => { const id = require.resolve(name); require.cache[id] = { id, filename: id, loaded: true, exports }; };
    mock('../dist/config/config', { CONFIG: { platform } });
    mock('../dist/utils/proto', { types: { ApplyFriendRequest, ApplyFriendReply } });
    mock('../dist/utils/utils', {
        toLong: v => Number(v) || 0,
        sleep: async ms => { sleeps.push(ms); },
        log: (tag, msg, extra) => { logs.push({ tag, msg, extra }); },
    });
    mock('../dist/utils/network', {
        sendMsgAsync: async (service, method, bytes) => {
            calls.push({ service, method, req: ApplyFriendRequest.toObject(ApplyFriendRequest.decode(bytes), { longs: Number }) });
            if (applyError) throw applyError;
            return { body: Buffer.alloc(0) };
        },
    });
    mock('../dist/services/friend/api', {
        getAllFriends: async () => {
            calls.push({ method: 'GetAllFriends' });
            if (friendsError) throw friendsError;
            return { game_friends: friends.map(gid => ({ gid, name: 'f' + gid })), ...(friendsPartial ? { partial: true } : {}) };
        },
        enterFriendFarm: async (gid) => {
            calls.push({ method: 'Enter', gid });
            if (enter) return enter(gid);
            return { apply_key: `abcdef0123456789:${gid}` };
        },
        leaveFriendFarm: async (gid) => { calls.push({ method: 'Leave', gid }); },
    });
    mock('../dist/services/invite', {
        sendReportArkClick: async (uid, openid, shareSource) => {
            calls.push({ method: 'ReportArkClick', uid, openid, shareSource });
            if (arkError) throw arkError;
            return {};
        },
    });
    const id = require.resolve('../dist/services/friend/manual-friend-add');
    delete require.cache[id];
    const mod = require(id);
    return { mod, calls, logs, sleeps };
}

const share = (uid, extra = '') => `?uid=${uid}&openid=test_openid_1234567890123456&share_key=0123456789abcdef0123456789abcdef&share_source=1&doc_id=10&swt=0${extra}`;

test('proto：ApplyFriend 与 EnterReply.apply_key 字段存在', () => {
    const f = ApplyFriendRequest.fields;
    assert.equal(f.friend_gid.id, 1);
    assert.equal(f.apply_key.id, 2);
    assert.equal(f.source.id, 3);
    const vroot = new protobuf.Root();
    vroot.resolvePath = (_o, t) => path.join(protoDir, path.basename(t));
    vroot.loadSync(path.join(protoDir, 'visitpb.proto'), { keepCase: true });
    assert.equal(vroot.lookupType('gamepb.visitpb.EnterReply').fields.apply_key.id, 10);
});

test('解析：? 开头、纯 query、完整 URL、&amp; 转义、纯 GID', () => {
    const { mod } = harness();
    const a = mod.parseLine(share('1234567890'));
    assert.equal(a.uid, '1234567890');
    assert.equal(a.openid, 'test_openid_1234567890123456');
    assert.equal(a.shareSource, '1');
    assert.equal(mod.parseLine(share('1234567890').slice(1)).uid, '1234567890');
    const url = mod.parseLine(`https://example.invalid/page?uid=1234567890&amp;openid=test_openid_1234567890123456&amp;share_source=1`);
    assert.equal(url.uid, '1234567890');
    assert.equal(url.openid, 'test_openid_1234567890123456');
    const xml = mod.parseLine(`<pagepath><![CDATA[${share('1234567890')}]]></pagepath>`);
    assert.equal(xml.uid, '1234567890');
    const g = mod.parseLine(' 2345678901 ');
    assert.equal(g.pureGid, '2345678901');
    assert.equal(mod.parseLine('abc').uid, '');
});

test('去重：同一 uid 的分享链接与纯 GID 只保留一次，保留顺序', () => {
    const { mod } = harness();
    const items = mod.parseAndDedupe([share('1234567890'), '1234567890', '2345678901', '', share('1234567890').slice(1)].join('\n'));
    assert.deepEqual(items.map(i => i.uid || i.pureGid), ['1234567890', '2345678901']);
});

test('回显输入会打码 openid / share_key', () => {
    const { mod } = harness();
    const s = mod.sanitizeInput(mod.parseLine(share('1234567890')));
    assert.ok(!s.includes('test_openid'));
    assert.ok(!s.includes('0123456789abcdef'));
    assert.ok(s.includes('uid=1234567890'));
});

test('share_link：微信账号逐条发送 ReportArkClick，多条之间间隔 2 秒', async () => {
    const { mod, calls, sleeps, logs } = harness({ platform: 'wx' });
    const res = await mod.manualAddFriends({ text: `${share('1234567890')}\n${share('2345678901')}`, mode: 'share_link' });
    assert.equal(res.okCount, 2);
    assert.equal(res.failCount, 0);
    const ark = calls.filter(c => c.method === 'ReportArkClick');
    assert.equal(ark.length, 2);
    assert.deepEqual(ark[0], { method: 'ReportArkClick', uid: '1234567890', openid: 'test_openid_1234567890123456', shareSource: '1' });
    assert.deepEqual(sleeps, [2000]);
    assert.equal(res.results[0].method, 'ReportArkClick');
    assert.equal(res.results[0].inputType, 'share_link');
    const logText = JSON.stringify(logs);
    assert.ok(!logText.includes('test_openid'));
    assert.ok(!logText.includes('0123456789abcdef'));
    assert.ok(!JSON.stringify(res).includes('test_openid'));
});

test('share_link：非微信账号明确报错且不发请求', async () => {
    const { mod, calls } = harness({ platform: 'qq' });
    const res = await mod.manualAddFriends({ text: share('1234567890'), mode: 'share_link' });
    assert.equal(res.failCount, 1);
    assert.match(res.results[0].error, /仅微信/);
    assert.equal(calls.filter(c => c.method !== 'GetAllFriends').length, 0);
});

test('share_link：服务器报错时回显原始错误码', async () => {
    const { mod } = harness({ platform: 'wx', arkError: gameError(100001, '已申请') });
    const res = await mod.manualAddFriends({ text: share('1234567890'), mode: 'share_link' });
    assert.equal(res.results[0].ok, false);
    assert.equal(res.results[0].errorCode, 100001);
    assert.equal(res.results[0].errorMessage, '已申请');
});

test('gid：Enter → 取 apply_key → Leave → ApplyFriend，纯 GID 或分享链接里的 uid 都可以', async () => {
    const { mod, calls } = harness({ platform: 'qq' });
    const res = await mod.manualAddFriends({ lines: ['1234567890', share('2345678901')], mode: 'gid' });
    assert.equal(res.okCount, 2);
    assert.deepEqual(calls.map(c => c.method).filter(m => m !== 'GetAllFriends'), ['Enter', 'Leave', 'ApplyFriend', 'Enter', 'Leave', 'ApplyFriend']);
    const apply = calls.filter(c => c.method === 'ApplyFriend');
    assert.equal(apply[0].service, 'gamepb.friendpb.FriendService');
    assert.deepEqual(apply[0].req, { friend_gid: 1234567890, apply_key: 'abcdef0123456789:1234567890', source: 0 });
    assert.equal(apply[1].req.friend_gid, 2345678901);
    assert.equal(res.results[0].enterOk, true);
    assert.equal(res.results[0].applyKeyPrefix, 'abcdef01');
    assert.equal(res.results[0].applySent, true);
});

test('gid：Enter 失败返回服务器原始错误，不发 ApplyFriend', async () => {
    const { mod, calls } = harness({ enter: () => { throw gameError(100200, '对方不允许访问'); } });
    const res = await mod.manualAddFriends({ text: '1234567890', mode: 'gid' });
    const r = res.results[0];
    assert.equal(r.ok, false);
    assert.equal(r.enterOk, false);
    assert.equal(r.applySent, false);
    assert.equal(r.errorCode, 100200);
    assert.equal(r.errorMessage, '对方不允许访问');
    assert.ok(!calls.some(c => c.method === 'ApplyFriend'));
});

test('gid：Enter 成功但没有 apply_key 时不拼造凭证、不发 ApplyFriend', async () => {
    const { mod, calls } = harness({ enter: () => ({}) });
    const res = await mod.manualAddFriends({ text: '1234567890', mode: 'gid' });
    const r = res.results[0];
    assert.equal(r.ok, false);
    assert.equal(r.enterOk, true);
    assert.equal(r.applySent, false);
    assert.match(r.error, /apply_key/);
    assert.ok(calls.some(c => c.method === 'Leave'));
    assert.ok(!calls.some(c => c.method === 'ApplyFriend'));
});

test('gid：ApplyFriend 被服务器拒绝时回显错误码', async () => {
    const { mod } = harness({ applyError: gameError(100300, '对方好友已满') });
    const res = await mod.manualAddFriends({ text: '1234567890', mode: 'gid' });
    assert.equal(res.results[0].applySent, true);
    assert.equal(res.results[0].errorCode, 100300);
});

test('auto：微信分享链接走 ReportArkClick；纯 GID 走 ApplyFriend；非微信分享链接取 uid 走 ApplyFriend', async () => {
    let h = harness({ platform: 'wx' });
    let res = await h.mod.manualAddFriends({ text: `${share('1234567890')}\n2345678901` });
    assert.equal(res.mode, 'auto');
    assert.deepEqual(res.results.map(r => r.method), ['ReportArkClick', 'ApplyFriend']);

    h = harness({ platform: 'qq' });
    res = await h.mod.manualAddFriends({ text: share('1234567890') });
    assert.equal(res.results[0].method, 'ApplyFriend');
    assert.equal(res.results[0].ok, true);
    assert.ok(h.calls.some(c => c.method === 'Enter' && c.gid === 1234567890));

    h = harness({ platform: 'wx' });
    res = await h.mod.manualAddFriends({ text: 'hello world' });
    assert.equal(res.results[0].ok, false);
    assert.equal(res.results[0].method, '');
    assert.equal(h.calls.filter(c => c.method !== 'GetAllFriends').length, 0);
});

test('批量上限：超过 50 行直接拒绝；空输入报错；重复行去重', async () => {
    const { mod, calls } = harness();
    const many = Array.from({ length: 51 }, (_, i) => String(1000000000 + i)).join('\n');
    const res = await mod.manualAddFriends({ text: many, mode: 'gid' });
    assert.equal(res.ok, false);
    assert.match(res.error, /最多/);
    assert.equal(calls.length, 0);

    const empty = await mod.manualAddFriends({ text: '   \n ' });
    assert.equal(empty.ok, false);
    assert.equal(empty.total, 0);

    const dup = await mod.manualAddFriends({ text: '1234567890\n1234567890', mode: 'gid' });
    assert.equal(dup.total, 1);
    assert.equal(dup.duplicatesRemoved, 1);
});

test('预览：解析、去重、无效行、过滤已是好友，返回准确计数与待发送列表（保留原始行）', async () => {
    const { mod, calls, logs } = harness({ platform: 'wx', friends: [2345678901, 3456789012] });
    const text = [
        share('1234567890'),
        share('1234567890').slice(1), // 重复
        '1234567890', // 同一 uid 的纯 GID，重复
        share('2345678901'), // 已是好友
        '3456789012', // 已是好友
        '4567890123',
        'not a gid',
        share('4567890123'), // 重复
    ].join('\n');
    const res = await mod.previewManualAddFriends({ text });
    assert.equal(res.ok, true);
    assert.equal(res.friendListChecked, true);
    assert.equal(res.inputLines, 8);
    assert.equal(res.duplicatesRemoved, 3);
    assert.equal(res.validLines, 4);
    assert.equal(res.invalidLines, 1);
    assert.equal(res.existingFriendCount, 2);
    assert.equal(res.pendingCount, 2);
    assert.equal(res.friendListCount, 2);
    assert.deepEqual(res.skippedExistingGids, [2345678901, 3456789012]);
    assert.deepEqual(res.pendingItems.map(i => i.gid), [1234567890, 4567890123]);
    assert.equal(res.pendingItems[0].raw, share('1234567890'));
    assert.equal(res.pendingItems[0].method, 'ReportArkClick');
    assert.equal(res.pendingItems[0].inputType, 'share_link');
    assert.equal(res.pendingItems[1].raw, '4567890123');
    assert.equal(res.pendingItems[1].method, 'ApplyFriend');
    assert.ok(!res.pendingItems[0].maskedInput.includes('test_openid'));
    // 预览不发送任何申请
    assert.deepEqual(calls.map(c => c.method), ['GetAllFriends']);
    const logText = JSON.stringify(logs);
    assert.ok(!logText.includes('test_openid'));
    assert.ok(!logText.includes('0123456789abcdef'));
});

test('预览：好友列表获取失败或只有一部分时 friendListChecked=false，不给出待发送列表', async () => {
    let h = harness({ friendsError: new Error('网络断开') });
    let res = await h.mod.previewManualAddFriends({ text: '1234567890' });
    assert.equal(res.ok, false);
    assert.equal(res.friendListChecked, false);
    assert.match(res.error, /好友列表失败/);
    assert.deepEqual(res.pendingItems, []);

    h = harness({ friends: [1234567890], friendsPartial: true });
    res = await h.mod.previewManualAddFriends({ text: '1234567890\n2345678901' });
    assert.equal(res.friendListChecked, false);
    assert.equal(res.friendListPartial, true);
    assert.deepEqual(res.pendingItems, []);
});

test('预览：最多 5000 行，超过 5000 行拒绝；空输入报错', async () => {
    const { mod, calls } = harness();
    const lines = n => Array.from({ length: n }, (_, i) => share(String(1000000000 + i))).join('\n');
    const ok = await mod.previewManualAddFriends({ text: lines(5000) });
    assert.equal(ok.ok, true);
    assert.equal(ok.inputLines, 5000);
    assert.equal(ok.pendingCount, 5000);

    const tooMany = await mod.previewManualAddFriends({ text: lines(5001) });
    assert.equal(tooMany.ok, false);
    assert.match(tooMany.error, /5000/);

    const empty = await mod.previewManualAddFriends({ text: ' \n' });
    assert.equal(empty.ok, false);
    assert.equal(calls.filter(c => c.method !== 'GetAllFriends').length, 0);
});

test('发送：已是好友的条目跳过，不调用 ReportArkClick / ApplyFriend，跳过的条目不间隔 2 秒', async () => {
    const { mod, calls, sleeps, logs } = harness({ platform: 'wx', friends: [2345678901, 3456789012] });
    const res = await mod.manualAddFriends({
        text: [share('2345678901'), share('1234567890'), '3456789012', share('4567890123')].join('\n'),
    });
    assert.equal(res.total, 4);
    assert.equal(res.okCount, 2);
    assert.equal(res.skippedCount, 2);
    assert.equal(res.failCount, 0);
    assert.equal(res.friendListChecked, true);
    assert.deepEqual(res.results.map(r => [r.gid, !!r.skipped]), [[2345678901, true], [1234567890, false], [3456789012, true], [4567890123, false]]);
    assert.equal(res.results[0].ok, true);
    assert.equal(res.results[0].skipReason, 'already_friend');
    assert.ok(!res.results[0].input.includes('test_openid'));
    assert.deepEqual(calls.filter(c => c.method === 'ReportArkClick').map(c => c.uid), ['1234567890', '4567890123']);
    assert.ok(!calls.some(c => c.method === 'Enter'));
    // 两次实际发送之间只等一次 2 秒
    assert.deepEqual(sleeps, [2000]);
    const logText = JSON.stringify(logs);
    assert.ok(!logText.includes('test_openid'));
    assert.ok(logText.includes('跳过 2'));
});

test('发送：好友列表获取失败时不发送任何申请', async () => {
    const { mod, calls } = harness({ friendsError: new Error('timeout') });
    const res = await mod.manualAddFriends({ text: share('1234567890') });
    assert.equal(res.ok, false);
    assert.equal(res.friendListChecked, false);
    assert.match(res.error, /未发送/);
    assert.deepEqual(calls.map(c => c.method), ['GetAllFriends']);
});

test('发送：全部已是好友时只返回跳过结果', async () => {
    const { mod, calls, sleeps } = harness({ friends: [1234567890] });
    const res = await mod.manualAddFriends({ text: '1234567890' });
    assert.equal(res.ok, true);
    assert.equal(res.skippedCount, 1);
    assert.equal(res.okCount, 0);
    assert.deepEqual(sleeps, []);
    assert.ok(!calls.some(c => c.method === 'ReportArkClick' || c.method === 'Enter'));
});
