import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  antigravityQuota,
  claudeRateWindow,
  claudeSubscription,
  claudeUsageWindows,
  codexQuota,
} from '../backends/quotas.mjs';
import { createQuotas } from '../hub/quotas.mjs';

test('preserve actual Codex windows and Google model pools, including zero remaining', () => {
  const codex = codexQuota({
    rateLimits: {
      planType: 'pro',
      primary: { usedPercent: 11, windowDurationMins: 10080, resetsAt: 1796655581 },
      secondary: null,
    },
  });
  assert.equal(codex.plan, 'Pro');
  assert.deepEqual(codex.groups[0].windows, [
    { id: 'primary', minutes: 10080, remainingPercent: 89, resetsAt: 1796655581000 },
  ]);
  const google = antigravityQuota({
    plan_tier: 'Google AI Pro',
    quota: {
      'gemini-weekly': { remaining_fraction: 0, reset_time: '2026-12-03T09:38:57Z' },
      'gemini-5h': { remaining_fraction: 0.93 },
      '3p-weekly': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      '3p-5h': { disabled: true },
    },
  });
  assert.equal(google.plan, 'Google AI Pro');
  assert.deepEqual(
    google.groups.map((g) => g.windows.map((w) => [w.minutes, w.remainingPercent, w.disabled])),
    [
      [
        [300, 93, false],
        [10080, 0, false],
      ],
      [
        [300, null, true],
        [10080, 100, false],
      ],
    ],
  );
  assert.equal(google.groups[1].windows[1].resetsAt, null);
});

test('shared refresh keeps the last readings when one provider fails', async () => {
  const peers = new Map([
    [
      'demo',
      {
        info: {
          backends: [
            { id: 'codex', backend: 'codex', methods: ['quota'] },
            { id: 'agy', backend: 'antigravity', methods: ['quota'] },
          ],
        },
      },
    ],
  ]);
  const config = { devices: { demo: { name: '开发机' } }, quotaDevice: 'demo' };
  const calls = [];
  let fail = false;
  const quotas = createQuotas(
    {
      peers,
      async rpc(device, backend, method) {
        calls.push([device, backend, method]);
        if (fail && backend === 'agy') throw Error('暂不可用');
        return { plan: backend, groups: [] };
      },
    },
    config,
  );
  assert.equal(quotas.current().needsRefresh, true);
  const [first] = await Promise.all([quotas.refresh(false), quotas.refresh(true)]);
  assert.equal(first.source, '开发机');
  assert.equal(first.needsRefresh, false);
  await quotas.refresh(false);
  assert.deepEqual(calls, [
    ['demo', 'codex', 'quota'],
    ['demo', 'agy', 'quota'],
  ]);
  fail = true;
  const { providers } = await quotas.refresh(true);
  assert.equal(providers[0].error, null);
  assert.equal(providers[1].error, '暂不可用');
  assert.deepEqual(providers[1].data, first.providers[1].data);
  assert.equal(providers[1].updatedAt, first.providers[1].updatedAt);
});

test('Claude reads the session device subscription without changing the other quota sources', async () => {
  const backends = (id) => [{ id, backend: 'claude', methods: ['quota'] }];
  const peers = new Map([
    [
      'server',
      {
        info: {
          backends: [
            ...backends('main-claude'),
            { id: 'codex', backend: 'codex', methods: ['quota'] },
          ],
        },
      },
    ],
    ['laptop', { info: { backends: backends('laptop-claude') } }],
  ]);
  const calls = [];
  const quotas = createQuotas(
    {
      peers,
      async rpc(device, backend) {
        calls.push([device, backend]);
        return { plan: device, groups: [] };
      },
    },
    { devices: { server: { name: '常开机' }, laptop: { name: '笔记本' } }, quotaDevice: 'server' },
  );
  const { providers } = await quotas.refresh(false, 'laptop');
  assert.deepEqual(calls, [
    ['server', 'codex'],
    ['laptop', 'laptop-claude'],
  ]);
  assert.equal(providers.find((x) => x.id === 'claude').source, '笔记本');
  assert.equal(quotas.current('server').providers.find((x) => x.id === 'claude').data, undefined);
});

test('quota discovery includes an unregistered kind with a reported quota method', async () => {
  const backends = [
    { id: 'personal-pi', backend: 'pi', name: 'Pi', methods: ['quota'] },
    { id: 'another', backend: 'another', methods: ['index'] },
  ];
  const calls = [];
  const devices = {
    peers: new Map([['laptop', { info: { backends } }]]),
    status: () => [{ id: 'laptop', backends }],
    async rpc(...args) {
      calls.push(args);
      return { groups: [] };
    },
  };
  const quotas = createQuotas(devices, { devices: { laptop: { name: 'Laptop' } } });
  const { providers } = await quotas.refresh(false, 'laptop');
  assert.deepEqual(calls, [['laptop', 'personal-pi', 'quota']]);
  assert.deepEqual(
    providers.map(({ id, name }) => [id, name]),
    [['pi', 'Pi']],
  );
  devices.peers.delete('laptop');
  assert.deepEqual(quotas.current('laptop').providers[0].data, { groups: [] });
});

test('Claude subscription reports actual windows and drops readings after reset', () => {
  const now = 1796234400000;
  const auth = {
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    planTier: 'pro',
  };
  const a = claudeRateWindow(
    { rateLimitType: 'five_hour', status: 'allowed', utilization: 0.3, resetsAt: now / 1000 + 60 },
    now,
  );
  const b = claudeRateWindow(
    { rateLimitType: 'seven_day', status: 'rejected', resetsAt: now / 1000 + 120 },
    now,
  );
  const callback = (time) =>
    claudeSubscription(
      auth,
      new Map([
        [a.id, a],
        [b.id, b],
      ]),
      time,
    );
  assert.equal(callback(now).plan, 'Pro');
  assert.deepEqual(
    callback(now).groups[0].windows.map((w) => w.remainingPercent),
    [70, 0],
  );
  assert.equal(callback(now + 60001).groups[0].windows.length, 1);
  assert.equal(callback(now + 120001).groups.length, 0);
  assert.equal(
    claudeSubscription({ ...auth, authMethod: 'apiKey' }, new Map([[a.id, a]]), now).groups.length,
    0,
  );
});

test('Claude usage data gives every plan window as a percentage, including per-model buckets', () => {
  const now = Date.parse('2026-12-02T10:00:00Z');
  const auth = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' };
  const windows = claudeUsageWindows(
    {
      five_hour: { utilization: 7, utilization_precise: 6.1, resets_at: '2026-12-02T12:40:00Z' },
      seven_day: { utilization: 100, resets_at: '2026-12-08T18:00:00Z' },
      seven_day_opus: null,
      seven_day_sonnet: { utilization: null, resets_at: null },
      model_scoped: [{ display_name: 'Fable', utilization: 40, resets_at: '2026-12-05T00:00:00Z' }],
      tangelo: { utilization: 50 },
    },
    now,
  );
  assert.deepEqual([...windows.keys()], ['five_hour', 'seven_day', 'model:Fable']);
  assert.equal(windows.get('five_hour').remainingPercent, 93.9);
  assert.equal(windows.get('seven_day').remainingPercent, 0);
  const { groups } = claudeSubscription(auth, windows, now);
  assert.deepEqual(
    groups.map((g) => [g.label, g.windows.map((w) => w.minutes)]),
    [
      ['Subscription quota', [300, 10080]],
      ['Fable', [10080]],
    ],
  );
  assert.equal(
    claudeUsageWindows({ five_hour: { utilization: 3, resets_at: '2026-12-02T09:00:00Z' } }, now)
      .size,
    0,
  );
});
