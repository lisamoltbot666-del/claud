// 訂單同步到享運後台：客服在這裡建立的訂單，每 5 分鐘送到享運後台變成「待確認」，
// 在享運派車；派好的司機、電話、車牌回填到這裡的訂單，客服可以直接傳給客人。
// 設定 XIANGYUN_SYNC_SECRET 才會啟用（和享運後台 Vercel 的 CRM_SYNC_SECRET 相同）。
import { addDays, today } from './dates.js';
import { assignManualDriver } from './dispatch.js';

const COLUMNS = ['xy_synced_at TEXT', 'xy_no TEXT', 'xy_status TEXT', 'xy_error TEXT'];
const BATCH = 50;

export function xiangyunConfig(env = process.env) {
  return {
    url: String(env.XIANGYUN_SYNC_URL || 'https://xiangyun-system.vercel.app/api/crm-sync').trim(),
    secret: String(env.XIANGYUN_SYNC_SECRET || '').trim(),
  };
}

export function ensureXiangyunColumns(store) {
  const cols = store.all('PRAGMA table_info(orders)').map((r) => r.name);
  for (const col of COLUMNS) if (!cols.includes(col.split(' ')[0])) store.run(`ALTER TABLE orders ADD COLUMN ${col}`);
}

// 這一輪要送的訂單：沒送過且還沒用車的（舊的歷史訂單不送）、送過之後又改過的、已在享運但還沒完成（等派車結果）的
export function pendingOrders(store, { tz = 'Asia/Taipei', now = new Date() } = {}) {
  const since = addDays(today(tz, now), -1);
  return store.all(
    `SELECT o.*, (SELECT COALESCE(SUM(p.amount), 0) FROM payments p WHERE p.order_id = o.id) AS paid_amount,
       c.real_name, c.display_name, c.phone, b.slug AS brand_slug, b.name AS brand_name,
       (o.xy_synced_at IS NULL OR o.updated_at > o.xy_synced_at) AS changed
     FROM orders o JOIN customers c ON c.id = o.customer_id JOIN brands b ON b.id = c.brand_id
     WHERE (o.xy_synced_at IS NULL AND o.status NOT IN ('cancelled', 'completed') AND (o.service_date IS NULL OR o.service_date >= ?))
        OR (o.xy_synced_at IS NOT NULL AND o.updated_at > o.xy_synced_at)
        OR (o.xy_no IS NOT NULL AND o.status NOT IN ('completed', 'cancelled') AND COALESCE(o.service_date, '') >= ?)
     ORDER BY changed DESC, o.id
     LIMIT ${BATCH}`,
    since, since,
  );
}

export function toPayload(rows) {
  return {
    orders: rows.map((o) => ({
      id: o.id, status: o.status, service_type: o.service_type, service_date: o.service_date, service_time: o.service_time,
      flight_no: o.flight_no, pickup: o.pickup, dropoff: o.dropoff, return_date: o.return_date, items: o.items,
      amount: o.amount, paid_amount: o.paid_amount, note: o.note, changed: Boolean(o.changed),
      customer: { real_name: o.real_name, display_name: o.display_name, phone: o.phone },
      brand: { slug: o.brand_slug, name: o.brand_name },
    })),
  };
}

const same = (a, b) => String(a || '').trim() === String(b || '').trim();

// 套用享運回傳的結果
export function applyResults(store, results = [], { now = new Date() } = {}) {
  let drivers = 0;
  for (const x of results) {
    const o = store.getOrder(Number(x.id));
    if (!o) continue;
    const d = x.driver;
    if (d?.name && o.status !== 'cancelled' && !(same(o.driver_name_snap, d.name) && same(o.driver_phone_snap, d.phone) && same(o.driver_plate_snap, d.plate) && same(o.driver_car_snap, d.car))) {
      try {
        assignManualDriver(store, o.id, { name: d.name, phone: d.phone, plate: d.plate, car_model: d.car });
        drivers += 1;
      } catch { /* 司機資料不完整就略過，下一輪再試 */ }
    }
    // 送出時間記在套用之後，司機回填造成的修改不會被當成「客服改單」再送一次
    const ts = new Date(Math.max(now.getTime(), Date.now())).toISOString();
    store.run('UPDATE orders SET xy_synced_at = ?, xy_no = COALESCE(?, xy_no), xy_status = ?, xy_error = ? WHERE id = ?',
      ts, x.xyNo != null ? String(x.xyNo) : null, x.xyStatus || null, x.status === 'skip' ? String(x.reason || '沒有匯入') : null, o.id);
  }
  return { drivers };
}

export async function syncOnce(store, config, { fetchImpl = fetch, xy = xiangyunConfig(), now = new Date(), logger = console } = {}) {
  if (!xy.secret) return { skipped: true };
  const rows = pendingOrders(store, { tz: config.tz, now });
  if (!rows.length) return { sent: 0 };
  const resp = await fetchImpl(xy.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${xy.secret}` },
    body: JSON.stringify(toPayload(rows)),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`享運回應 ${resp.status}：${data.error || ''}`);
  const { drivers } = applyResults(store, data.results || [], { now });
  store.setKv('xiangyun_last_sync', JSON.stringify({ at: new Date().toISOString(), sent: rows.length, created: data.created || 0, drivers }));
  if (data.created || data.updated || drivers) logger.log(`[享運同步] 新增 ${data.created || 0}、改單 ${data.updated || 0}、取消 ${data.cancelled || 0}、回填司機 ${drivers}`);
  return { sent: rows.length, created: data.created || 0, drivers };
}

export function startXiangyunSync({ store, config, logger = console, intervalMs = 5 * 60_000 }) {
  ensureXiangyunColumns(store);
  if (!xiangyunConfig().secret) { logger.log('[享運同步] 沒有設定 XIANGYUN_SYNC_SECRET，不同步'); return null; }
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await syncOnce(store, config, { logger });
    } catch (e) {
      logger.error(`[享運同步] 失敗：${e.message}`);
      store.setKv('xiangyun_last_error', JSON.stringify({ at: new Date().toISOString(), error: e.message }));
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 15_000);
  return setInterval(tick, intervalMs);
}
