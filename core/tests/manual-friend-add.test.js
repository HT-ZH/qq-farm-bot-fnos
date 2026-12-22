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

function harness({ platform = 'wx', enter, applyError, arkError } = {}) {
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
    assert.equal(calls.length, 0);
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
    assert.deepEqual(calls.map(c => c.method), ['Enter', 'Leave', 'ApplyFriend', 'Enter', 'Leave', 'ApplyFriend']);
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
    assert.equal(h.calls.length, 0);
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
