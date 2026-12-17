import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getConfig } from '../src/config.js';
import { addDays, today } from '../src/dates.js';
import { openDb } from '../src/db.js';
import { ensureXiangyunColumns, pendingOrders, syncOnce } from '../src/xiangyun.js';

const config = getConfig({ TZ_NAME: 'Asia/Taipei', ADMIN_PASSWORD: 'pw' });
const T = today('Asia/Taipei');
const silent = { log() {}, warn() {}, error() {} };
const xy = { url: 'https://example.test/api/crm-sync', secret: 's'.repeat(40) };

function setup() {
  const store = openDb(':memory:');
  ensureXiangyunColumns(store);
  const b = store.createBrand({ slug: 'lumi', name: '璐米' });
  const c = store.updateCustomer(store.upsertLineCustomer(b.id, 'U1', { displayName: '小美' }).id, { real_name: '王小美', phone: '0912345678' });
  const o = store.createOrder(c.id, { order_date: T, service_date: addDays(T, 2), service_time: '06:30', service_type: 'airport', pickup: '信義區', dropoff: '桃園機場', amount: 1200, status: 'pending_payment' });
  return { store, c, o };
}
const fakeFetch = (reply) => {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body), auth: opts.headers.Authorization }); return { ok: true, status: 200, json: async () => reply(JSON.parse(opts.body)) }; };
  fn.calls = calls;
  return fn;
};

test('沒設定密鑰就不同步', async () => {
  const { store } = setup();
  assert.deepEqual(await syncOnce(store, config, { xy: { ...xy, secret: '' }, logger: silent }), { skipped: true });
});

test('新訂單送到享運，帶品牌與客人；送過且沒改就不會再當成改單', async () => {
  const { store, o } = setup();
  const f = fakeFetch((b) => ({ created: 1, results: b.orders.map((x) => ({ id: x.id, status: 'created', xyNo: 2001, xyStatus: '待確認', driver: null })) }));
  await syncOnce(store, config, { xy, fetchImpl: f, logger: silent });
  const sent = f.calls[0].body.orders[0];
  assert.equal(f.calls[0].auth, `Bearer ${xy.secret}`);
  assert.equal(sent.id, o.id);
  assert.equal(sent.changed, true);
  assert.deepEqual(sent.brand, { slug: 'lumi', name: '璐米' });
  assert.equal(sent.customer.phone, '0912345678');
  const after = store.getOrder(o.id);
  assert.equal(after.xy_no, '2001');
  const again = pendingOrders(store, { tz: 'Asia/Taipei' });
  assert.equal(again.length, 1, '已在享運、還沒完成的單會繼續問派車結果');
  assert.equal(again[0].changed, 0);
});

test('享運派好車：司機、電話、車牌回填，之後不會被當成客服改單', async () => {
  const { store, o } = setup();
  const driver = { name: '黃仕旻', phone: '0988687081', plate: 'RFU-5557', car: 'VITO' };
  const f = fakeFetch((b) => ({ results: b.orders.map((x) => ({ id: x.id, status: 'same', xyNo: 2001, xyStatus: '已確認', driver })) }));
  await syncOnce(store, config, { xy, fetchImpl: f, logger: silent });
  const after = store.getOrder(o.id);
  assert.equal(after.driver_name_snap, '黃仕旻');
  assert.equal(after.driver_plate_snap, 'RFU-5557');
  assert.equal(pendingOrders(store, { tz: 'Asia/Taipei' })[0].changed, 0);
  await syncOnce(store, config, { xy, fetchImpl: f, logger: silent });
  assert.equal(store.all('SELECT COUNT(*) AS n FROM drivers')[0].n, 1, '同一位司機不重複建立');
});

test('客服改單或取消，下一輪會標成有修改再送', async () => {
  const { store, o } = setup();
  const f = fakeFetch((b) => ({ results: b.orders.map((x) => ({ id: x.id, status: 'created', xyNo: 2001 })) }));
  await syncOnce(store, config, { xy, fetchImpl: f, logger: silent });
  await new Promise((r) => setTimeout(r, 5));
  store.updateOrder(o.id, { status: 'cancelled' });
  const rows = pendingOrders(store, { tz: 'Asia/Taipei' });
  assert.equal(rows[0].changed, 1);
  assert.equal(rows[0].status, 'cancelled');
});

test('沒送過就取消的單不送；享運回報沒匯入會記下原因', async () => {
  const { store, o, c } = setup();
  store.updateOrder(o.id, { status: 'cancelled' });
  assert.equal(pendingOrders(store, { tz: 'Asia/Taipei' }).length, 0);
  const o2 = store.createOrder(c.id, { order_date: T, amount: 500 });
  const f = fakeFetch((b) => ({ results: b.orders.map((x) => ({ id: x.id, status: 'skip', reason: '缺用車日期或上車地點' })) }));
  await syncOnce(store, config, { xy, fetchImpl: f, logger: silent });
  assert.equal(store.getOrder(o2.id).xy_error, '缺用車日期或上車地點');
  assert.equal(pendingOrders(store, { tz: 'Asia/Taipei' }).length, 0, '沒改過就不重送');
});

test('享運連不上時丟出錯誤，下一輪重送', async () => {
  const { store } = setup();
  const bad = async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) });
  await assert.rejects(syncOnce(store, config, { xy, fetchImpl: bad, logger: silent }), /500/);
  assert.equal(pendingOrders(store, { tz: 'Asia/Taipei' }).length, 1);
});

test('舊的歷史訂單（已完成或用車日已過）不會送到享運', async () => {
  const { store, c } = setup();
  store.createOrder(c.id, { order_date: addDays(T, -30), service_date: addDays(T, -30), service_time: '08:00', pickup: '台北', amount: 900, status: 'completed' });
  store.createOrder(c.id, { order_date: addDays(T, -10), service_date: addDays(T, -10), service_time: '08:00', pickup: '台北', amount: 900, status: 'paid' });
  const rows = pendingOrders(store, { tz: 'Asia/Taipei' });
  assert.equal(rows.length, 1, '只送未來的那一張');
});
