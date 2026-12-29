require('dotenv').config();

const missing = ['DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY']
  .filter(k => !process.env[k]);
if (missing.length) {
  console.error('Thiếu biến môi trường:', missing.join(', '));
  process.exit(1);
}

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.set('trust proxy', 1); // để lấy đúng địa chỉ IP khi chạy sau Render
const PORT = process.env.PORT || 3000;

const useSsl = process.env.DATABASE_SSL !== 'false' && !/sslmode=disable/i.test(process.env.DATABASE_URL);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: useSsl ? { rejectUnauthorized: false } : false
});

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let imageTableReady = null;
function ensureImageTable() {
  if (!imageTableReady) {
    imageTableReady = pool.query(`
      CREATE TABLE IF NOT EXISTS product_images (
        id SERIAL PRIMARY KEY,
        mime_type TEXT NOT NULL,
        data BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ALTER TABLE product_images ENABLE ROW LEVEL SECURITY;
    `).catch(err => {
      imageTableReady = null;
      throw err;
    });
  }
  return imageTableReady;
}
ensureImageTable().catch(err => console.error('Image table init:', err.message));

// Phục vụ ảnh sản phẩm đã tải lên
app.get('/api/images/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
    return res.status(404).end();
  }
  try {
    await ensureImageTable();
    const r = await pool.query('SELECT mime_type, data FROM product_images WHERE id = $1', [id]);
    if (r.rows.length === 0) return res.status(404).end();
    res.set('Content-Type', r.rows[0].mime_type);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(r.rows[0].data);
  } catch (err) {
    console.error(err);
    res.status(500).end();
  }
});

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false });
  }
});

// Danh sách danh mục
app.get('/api/categories', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, slug, parent_id FROM categories ORDER BY sort_order, id'
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

// Danh sách sản phẩm: lọc, tìm kiếm, sắp xếp, phân trang
app.get('/api/products', async (req, res) => {
  const page = Math.min(100000, Math.max(1, parseInt(req.query.page, 10) || 1));
  const limit = Math.min(48, Math.max(1, parseInt(req.query.limit, 10) || 12));
  const q = String(req.query.q || '').trim().slice(0, 100);
  const category = String(req.query.category || '').trim().slice(0, 100);

  // Chỉ cho phép các kiểu sắp xếp có sẵn, không ghép chuỗi người dùng vào SQL
  const ORDERS = {
    newest: 'p.id DESC',
    price_asc: 'p.price ASC, p.id DESC',
    price_desc: 'p.price DESC, p.id DESC'
  };
  const sort = String(req.query.sort || '');
  const orderBy = Object.hasOwn(ORDERS, sort) ? ORDERS[sort] : ORDERS.newest;

  const where = ['p.is_active = true'];
  const params = [];

  if (q) {
    // Chặn các ký tự đặc biệt của LIKE (% _ \) để tìm đúng chữ người dùng gõ
    params.push('%' + q.replace(/[\\%_]/g, '\\$&') + '%');
    where.push(`(p.name ILIKE $${params.length} OR p.description ILIKE $${params.length})`);
  }

  if (category) {
    // Chọn danh mục cha thì lấy luôn sản phẩm của danh mục con
    params.push(category);
    where.push(
      `(c.slug = $${params.length} OR c.parent_id = (SELECT id FROM categories WHERE slug = $${params.length}))`
    );
  }

  const whereSql = where.join(' AND ');
  const fromSql = `FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE ${whereSql}`;

  try {
    const countResult = await pool.query(`SELECT COUNT(*)::int AS total ${fromSql}`, params);
    const total = countResult.rows[0].total;

    const listParams = [...params, limit, (page - 1) * limit];
    const items = await pool.query(
      `SELECT p.id, p.name, p.slug, p.price, p.stock, p.image_url,
              c.name AS category, c.slug AS category_slug
       ${fromSql}
       ORDER BY ${orderBy}
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );

    res.json({
      items: items.rows,
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit))
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

// Chi tiết một sản phẩm (kèm danh mục cha và sản phẩm liên quan)
app.get('/api/products/:slug', async (req, res) => {
  const slug = String(req.params.slug || '').slice(0, 200);
  try {
    const result = await pool.query(
      `SELECT p.id, p.name, p.slug, p.description, p.price, p.stock, p.image_url,
              p.category_id,
              c.name AS category, c.slug AS category_slug,
              pc.name AS parent_name, pc.slug AS parent_slug
       FROM products p
       LEFT JOIN categories c  ON c.id  = p.category_id
       LEFT JOIN categories pc ON pc.id = c.parent_id
       WHERE p.slug = $1 AND p.is_active = true`,
      [slug]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy sản phẩm' });
    }
    const product = result.rows[0];

    let related = [];
    if (product.category_id) {
      const rel = await pool.query(
        `SELECT p.id, p.name, p.slug, p.price, p.stock, p.image_url,
                c.name AS category
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.is_active = true AND p.category_id = $1 AND p.id <> $2
         ORDER BY p.id DESC
         LIMIT 4`,
        [product.category_id, product.id]
      );
      related = rel.rows;
    }

    res.json({ product, related });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

// Trang chi tiết: mọi địa chỉ dạng /san-pham/ten-san-pham đều dùng chung một file
app.get('/san-pham/:slug', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'product.html'));
});

/* ===================== ĐẶT HÀNG ===================== */

// Chuẩn hóa giỏ hàng gửi lên: chỉ nhận mã và số lượng hợp lệ, gộp dòng trùng
function cartMap(raw) {
  const list = Array.isArray(raw) ? raw.slice(0, 50) : [];
  const map = new Map();
  for (const it of list) {
    const id = Number(it && it.id);
    const quantity = Number(it && it.quantity);
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) continue;
    if (!Number.isInteger(quantity) || quantity <= 0) continue;
    map.set(id, Math.min(99, (map.get(id) || 0) + quantity));
  }
  return map;
}

// Số điện thoại Việt Nam: 10 số bắt đầu bằng 0 (chấp nhận +84)
function normalizePhone(value) {
  let s = String(value || '').replace(/[\s.\-()]/g, '');
  if (s.startsWith('+84')) s = '0' + s.slice(3);
  return /^0\d{9}$/.test(s) ? s : null;
}

// Giới hạn số đơn mỗi địa chỉ IP (lưu trong bộ nhớ)
const orderHits = new Map();
const ORDER_WINDOW_MS = 10 * 60 * 1000;
const ORDER_MAX = 5;

function orderRateLimited(ip) {
  const now = Date.now();
  const hits = (orderHits.get(ip) || []).filter(t => now - t < ORDER_WINDOW_MS);
  if (hits.length >= ORDER_MAX) {
    orderHits.set(ip, hits);
    return true;
  }
  hits.push(now);
  orderHits.set(ip, hits);
  return false;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, hits] of orderHits) {
    const recent = hits.filter(t => now - t < ORDER_WINDOW_MS);
    if (recent.length) orderHits.set(ip, recent);
    else orderHits.delete(ip);
  }
}, ORDER_WINDOW_MS).unref();

// Tạo đơn hàng
app.post('/api/orders', async (req, res) => {
  const body = req.body || {};

  const name = String(body.customer_name || '').trim();
  const phone = normalizePhone(body.phone);
  const address = String(body.address || '').trim();
  const note = String(body.note || '').trim().slice(0, 500);
  const payment = String(body.payment_method || 'cod');

  if (name.length < 2 || name.length > 100) {
    return res.status(400).json({ error: 'Vui lòng nhập họ tên (2 đến 100 ký tự)', field: 'customer_name' });
  }
  if (!phone) {
    return res.status(400).json({ error: 'Số điện thoại không hợp lệ (cần 10 số, bắt đầu bằng 0)', field: 'phone' });
  }
  if (address.length < 10 || address.length > 300) {
    return res.status(400).json({ error: 'Vui lòng nhập địa chỉ đầy đủ (số nhà, đường, phường/xã, quận/huyện, tỉnh/thành)', field: 'address' });
  }
  if (payment !== 'cod') {
    return res.status(400).json({ error: 'Hình thức thanh toán không hợp lệ' });
  }

  const wanted = cartMap(body.items);
  if (wanted.size === 0) {
    return res.status(400).json({ error: 'Giỏ hàng đang trống' });
  }

  if (orderRateLimited(req.ip)) {
    return res.status(429).json({ error: 'Bạn đặt hàng quá nhanh. Hãy thử lại sau ít phút.' });
  }
  
  const user = await userFromRequest(req);
  const userId = user ? user.id : null;
  const userEmail = user ? user.email : null;
  const ids = [...wanted.keys()].sort((a, b) => a - b);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Khóa các dòng sản phẩm đang mua (sắp theo mã để tránh khóa chéo nhau)
    const found = await client.query(
      `SELECT id, name, price, stock FROM products
       WHERE id = ANY($1::int[]) AND is_active = true
       ORDER BY id
       FOR UPDATE`,
      [ids]
    );
    const byId = new Map(found.rows.map(r => [r.id, r]));

    const lines = [];
    const problems = [];
    let total = 0;
    for (const id of ids) {
      const p = byId.get(id);
      const qty = wanted.get(id);
      if (!p) {
        problems.push('một sản phẩm không còn bán');
      } else if (p.stock < qty) {
        problems.push(`"${p.name}" chỉ còn ${p.stock} sản phẩm`);
      } else {
        lines.push({ id, name: p.name, price: p.price, quantity: qty });
        total += p.price * qty;
      }
    }

    if (problems.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'stock',
        message: 'Giỏ hàng đã thay đổi: ' + problems.join('; ') + '. Vui lòng kiểm tra lại.'
      });
    }

    if (total > 2000000000) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Giá trị đơn hàng quá lớn' });
    }

    // Nếu tổng tiền khách đang thấy khác tổng thật thì báo lại, không tự đặt
    const rawExpected = body.expected_total;
    const expected = (typeof rawExpected === 'number' || (typeof rawExpected === 'string' && rawExpected.trim() !== ''))
      ? Number(rawExpected)
      : NaN;
    if (Number.isInteger(expected) && expected !== total) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'price',
        message: 'Giá hoặc tổng tiền đã thay đổi. Vui lòng kiểm tra lại rồi đặt hàng.'
      });
    }

    // Trừ kho
    await client.query(
      `UPDATE products p SET stock = p.stock - v.qty
       FROM unnest($1::int[], $2::int[]) AS v(id, qty)
       WHERE p.id = v.id`,
      [lines.map(l => l.id), lines.map(l => l.quantity)]
    );

    // Tạo đơn và các dòng hàng
    const code = 'DH-' + crypto.randomBytes(6).toString('hex').toUpperCase();
    const order = await client.query(
      `INSERT INTO orders (code, user_id, email, customer_name, phone, address, note, total, payment_method)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'cod')
       RETURNING id, code`,
      [code, userId, userEmail, name, phone, address, note, total]
    );
    await client.query(
      `INSERT INTO order_items (order_id, product_id, name, price, quantity)
       SELECT $1, v.pid, v.name, v.price, v.qty
       FROM unnest($2::int[], $3::text[], $4::int[], $5::int[]) AS v(pid, name, price, qty)`,
      [
        order.rows[0].id,
        lines.map(l => l.id),
        lines.map(l => l.name),
        lines.map(l => l.price),
        lines.map(l => l.quantity)
      ]
    );

    await client.query('COMMIT');
    res.status(201).json({ code: order.rows[0].code, total });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error(err);
    res.status(500).json({ error: 'Không tạo được đơn hàng. Vui lòng thử lại.' });
  } finally {
    client.release();
  }
});

// Xem một đơn bằng mã đơn
app.get('/api/orders/:code', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  if (!/^DH-[0-9A-F]{12}$/.test(code)) {
    return res.status(404).json({ error: 'Không tìm thấy đơn hàng' });
  }
  try {
    const o = await pool.query(
      `SELECT id, code, customer_name, phone, address, note, total,
              payment_method, status, created_at
       FROM orders WHERE code = $1`,
      [code]
    );
    if (o.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy đơn hàng' });
    }
    const { id, ...order } = o.rows[0];
    const items = await pool.query(
      'SELECT name, price, quantity FROM order_items WHERE order_id = $1 ORDER BY id',
      [id]
    );
    res.set('Cache-Control', 'no-store');
    res.json({ order, items: items.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

// Các trang
app.get('/thanh-toan', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'checkout.html'));
});
app.get('/don-hang/:code', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'order.html'));
});

/* ===================== TÀI KHOẢN ===================== */

// Cấu hình công khai cho trình duyệt (khóa publishable được phép công khai)
app.get('/api/config', (req, res) => {
  res.json({
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseKey: process.env.SUPABASE_ANON_KEY
  });
});

// Xác định người dùng từ token; không hợp lệ thì coi như khách
async function userFromRequest(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return null;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data.user) return null;
    return data.user;
  } catch (err) {
    console.error(err);
    return null;
  }
}

async function requireUser(req, res, next) {
  const user = await userFromRequest(req);
  if (!user) return res.status(401).json({ error: 'Chưa đăng nhập' });
  req.user = user;
  next();
}

// Lịch sử đơn hàng của người đang đăng nhập
app.get('/api/my/orders', requireUser, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT o.code, o.total, o.status, o.created_at,
              COALESCE(
                (SELECT json_agg(json_build_object('name', i.name, 'quantity', i.quantity) ORDER BY i.id)
                 FROM order_items i WHERE i.order_id = o.id),
                '[]'::json
              ) AS items
       FROM orders o
       WHERE o.user_id = $1
       ORDER BY o.id DESC
       LIMIT 50`,
      [req.user.id]
    );
    res.set('Cache-Control', 'no-store');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

// Các trang
app.get('/dang-nhap', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get('/tai-khoan', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'account.html'));
});

/* ===================== QUẢN TRỊ ===================== */

const STATUSES = ['new', 'confirmed', 'shipping', 'done', 'cancelled'];
const NEXT_STATUS = {
  new: ['confirmed', 'cancelled'],
  confirmed: ['shipping', 'cancelled'],
  shipping: ['done', 'cancelled'],
  done: [],
  cancelled: []
};

function likePattern(q) {
  return '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
}

function pageParams(req) {
  return {
    page: Math.min(100000, Math.max(1, parseInt(req.query.page, 10) || 1)),
    limit: 20
  };
}

// Chỉ tài khoản có trong bảng admins mới đi qua được
async function requireAdmin(req, res, next) {
  const user = await userFromRequest(req);
  if (!user) return res.status(401).json({ error: 'Chưa đăng nhập' });
  try {
    const r = await pool.query('SELECT 1 FROM admins WHERE user_id = $1', [user.id]);
    if (r.rows.length === 0) {
      return res.status(403).json({ error: 'Tài khoản này không có quyền quản trị' });
    }
    req.user = user;
    res.set('Cache-Control', 'no-store');
    next();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
}
app.use('/api/admin', requireAdmin);

app.get('/api/admin/me', (req, res) => {
  res.json({ admin: true, email: req.user.email });
});

// Tổng quan
app.get('/api/admin/stats', async (req, res) => {
  try {
    const [byStatus, customers, low] = await Promise.all([
      pool.query(
        `SELECT status, COUNT(*)::int AS count, COALESCE(SUM(total), 0)::float8 AS sum
         FROM orders GROUP BY status`
      ),
      pool.query(
        `SELECT COUNT(DISTINCT COALESCE(user_id::text, 'phone:' || phone))::int AS n FROM orders`
      ),
      pool.query(
        `SELECT COUNT(*)::int AS n FROM products WHERE is_active = true AND stock <= 5`
      )
    ]);
    const stats = {};
    STATUSES.forEach(s => { stats[s] = { count: 0, sum: 0 }; });
    byStatus.rows.forEach(r => { stats[r.status] = { count: r.count, sum: r.sum }; });
    res.json({ byStatus: stats, customers: customers.rows[0].n, lowStock: low.rows[0].n });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

// Danh sách đơn hàng
app.get('/api/admin/orders', async (req, res) => {
  const { page, limit } = pageParams(req);
  const status = String(req.query.status || '');
  const q = String(req.query.q || '').trim().slice(0, 100);

  const where = [];
  const params = [];
  if (STATUSES.includes(status)) {
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  if (q) {
    params.push(likePattern(q));
    const n = params.length;
    where.push(
      `(code ILIKE $${n} OR customer_name ILIKE $${n} OR phone ILIKE $${n} OR COALESCE(email, '') ILIKE $${n})`
    );
  }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

  try {
    const count = await pool.query(`SELECT COUNT(*)::int AS n FROM orders ${whereSql}`, params);
    const rows = await pool.query(
      `SELECT id, code, customer_name, phone, total, status, created_at,
              (user_id IS NOT NULL) AS has_account
       FROM orders ${whereSql}
       ORDER BY id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit]
    );
    const total = count.rows[0].n;
    res.json({ items: rows.rows, total, page, pages: Math.max(1, Math.ceil(total / limit)) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

// Chi tiết một đơn
app.get('/api/admin/orders/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
    return res.status(400).json({ error: 'Mã đơn không hợp lệ' });
  }
  try {
    const o = await pool.query(
      `SELECT id, code, user_id IS NOT NULL AS has_account, email, customer_name, phone,
              address, note, total, payment_method, status, created_at
       FROM orders WHERE id = $1`,
      [id]
    );
    if (o.rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy đơn hàng' });
    const items = await pool.query(
      'SELECT name, price, quantity FROM order_items WHERE order_id = $1 ORDER BY id',
      [id]
    );
    res.json({ order: o.rows[0], items: items.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

// Đổi trạng thái đơn (hủy đơn thì cộng lại kho, trong cùng một giao dịch)
app.patch('/api/admin/orders/:id/status', async (req, res) => {
  const id = Number(req.params.id);
  const next = String((req.body || {}).status || '');
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
    return res.status(400).json({ error: 'Mã đơn không hợp lệ' });
  }
  if (!STATUSES.includes(next)) {
    return res.status(400).json({ error: 'Trạng thái không hợp lệ' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const o = await client.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [id]);
    if (o.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Không tìm thấy đơn hàng' });
    }
    const current = o.rows[0].status;
    if (!(NEXT_STATUS[current] || []).includes(next)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Không thể chuyển đơn từ trạng thái này sang trạng thái đã chọn' });
    }

    if (next === 'cancelled') {
      await client.query(
        `UPDATE products p SET stock = p.stock + s.qty
         FROM (SELECT product_id, SUM(quantity)::int AS qty
               FROM order_items
               WHERE order_id = $1 AND product_id IS NOT NULL
               GROUP BY product_id) s
         WHERE p.id = s.product_id`,
        [id]
      );
    }
    await client.query('UPDATE orders SET status = $1 WHERE id = $2', [next, id]);
    await client.query('COMMIT');
    res.json({ status: next });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  } finally {
    client.release();
  }
});

// Danh sách khách hàng (tổng hợp từ các đơn đã đặt)
app.get('/api/admin/customers', async (req, res) => {
  const { page, limit } = pageParams(req);
  const q = String(req.query.q || '').trim().slice(0, 100);

  const params = [];
  let having = '';
  if (q) {
    params.push(likePattern(q));
    having = `HAVING BOOL_OR(customer_name ILIKE $1 OR phone ILIKE $1 OR COALESCE(email, '') ILIKE $1)`;
  }
  const groupKey = `COALESCE(user_id::text, 'phone:' || phone)`;

  try {
    const count = await pool.query(
      `SELECT COUNT(*)::int AS n FROM (
         SELECT 1 FROM orders GROUP BY ${groupKey} ${having}
       ) t`,
      params
    );
    const rows = await pool.query(
      `SELECT (array_agg(customer_name ORDER BY id DESC))[1] AS name,
              (array_agg(phone ORDER BY id DESC))[1] AS phone,
              (array_agg(email ORDER BY id DESC) FILTER (WHERE email IS NOT NULL))[1] AS email,
              BOOL_OR(user_id IS NOT NULL) AS has_account,
              COUNT(*)::int AS orders,
              COALESCE(SUM(total) FILTER (WHERE status <> 'cancelled'), 0)::float8 AS spent,
              MAX(created_at) AS last_order
       FROM orders
       GROUP BY ${groupKey}
       ${having}
       ORDER BY MAX(id) DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit]
    );
    const total = count.rows[0].n;
    res.json({ items: rows.rows, total, page, pages: Math.max(1, Math.ceil(total / limit)) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

// Sản phẩm sắp hết hàng (còn từ 5 cái trở xuống)
app.get('/api/admin/low-stock', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT p.id, p.name, p.stock, c.name AS category
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE p.is_active = true AND p.stock <= 5
       ORDER BY p.stock ASC, p.id`
    );
    res.json(r.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

/* ----- Quản lý sản phẩm & ảnh (admin) ----- */

function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  const head6 = buf.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

function isSafeImageUrl(url) {
  return typeof url === 'string' && url.length <= 500 && (/^https?:\/\/\S+$/i.test(url) || /^\/api\/images\/\d+$/.test(url));
}

function slugify(text) {
  const s = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return s || 'san-pham';
}

function parseIntInRange(val, min, max) {
  if (typeof val !== 'number' && (typeof val !== 'string' || val.trim() === '')) return null;
  const n = Number(val);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

async function resolveCategoryId(raw) {
  if (raw === undefined) return { provided: false };
  if (raw === null || raw === '') return { provided: true, value: null };
  const id = parseIntInRange(raw, 1, 2147483647);
  if (id === null) return { error: 'Danh mục không hợp lệ' };
  const r = await pool.query('SELECT 1 FROM categories WHERE id = $1', [id]);
  if (r.rows.length === 0) return { error: 'Danh mục không tồn tại' };
  return { provided: true, value: id };
}

// Tải lên ảnh sản phẩm (lưu vào PostgreSQL)
app.post(
  '/api/admin/images',
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], limit: '5mb' }),
  async (req, res) => {
    const mime = detectImageMime(req.body);
    if (!mime) {
      return res.status(400).json({ error: 'Vui lòng chọn file ảnh hợp lệ (JPG, PNG, WebP, GIF, tối đa 5MB)' });
    }
    try {
      await ensureImageTable();
      const r = await pool.query(
        'INSERT INTO product_images (mime_type, data) VALUES ($1, $2) RETURNING id',
        [mime, req.body]
      );
      res.status(201).json({ url: '/api/images/' + r.rows[0].id });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Không lưu được ảnh. Vui lòng thử lại.' });
    }
  }
);

app.use('/api/admin/images', (err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Ảnh vượt quá giới hạn 5MB' });
  }
  next(err);
});

// Danh sách sản phẩm cho trang quản trị
app.get('/api/admin/products', async (req, res) => {
  const { page, limit } = pageParams(req);
  const q = String(req.query.q || '').trim().slice(0, 100);
  const params = [];
  let whereSql = '';
  if (q) {
    params.push(likePattern(q));
    whereSql = `WHERE (p.name ILIKE $1 OR p.slug ILIKE $1 OR p.description ILIKE $1)`;
  }

  try {
    const count = await pool.query(`SELECT COUNT(*)::int AS n FROM products p ${whereSql}`, params);
    const rows = await pool.query(
      `SELECT p.id, p.category_id, c.name AS category, p.name, p.slug,
              p.description, p.price, p.stock, p.image_url, p.is_active, p.created_at
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       ${whereSql}
       ORDER BY p.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit]
    );
    const total = count.rows[0].n;
    res.json({ items: rows.rows, total, page, pages: Math.max(1, Math.ceil(total / limit)) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

// Thêm sản phẩm mới
app.post('/api/admin/products', async (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const description = String(body.description || '').trim();
  const imageUrl = typeof body.image_url === 'string' ? body.image_url.trim() : '';
  const price = parseIntInRange(body.price, 0, 2000000000);
  const stockRaw = body.stock === undefined || body.stock === '' ? 0 : body.stock;
  const stock = parseIntInRange(stockRaw, 0, 999999);
  const isActive = body.is_active === undefined ? true : Boolean(body.is_active);

  if (name.length < 2 || name.length > 150) {
    return res.status(400).json({ error: 'Tên sản phẩm phải từ 2 đến 150 ký tự', field: 'name' });
  }
  if (!isSafeImageUrl(imageUrl)) {
    return res.status(400).json({ error: 'Vui lòng tải lên ảnh sản phẩm', field: 'image_url' });
  }
  if (price === null) {
    return res.status(400).json({ error: 'Giá sản phẩm phải là số nguyên không âm', field: 'price' });
  }
  if (stock === null) {
    return res.status(400).json({ error: 'Số lượng tồn kho phải là số nguyên không âm', field: 'stock' });
  }
  if (description.length < 1 || description.length > 5000) {
    return res.status(400).json({ error: 'Vui lòng nhập mô tả sản phẩm (tối đa 5000 ký tự)', field: 'description' });
  }

  try {
    const cat = await resolveCategoryId(body.category_id);
    if (cat.error) return res.status(400).json({ error: cat.error, field: 'category_id' });

    const baseSlug = slugify(name);
    for (let attempt = 0; attempt < 4; attempt++) {
      const slug = attempt === 0 ? baseSlug : `${baseSlug}-${crypto.randomBytes(2).toString('hex')}`;
      try {
        const r = await pool.query(
          `INSERT INTO products (category_id, name, slug, description, price, stock, image_url, is_active)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING id, category_id, name, slug, description, price, stock, image_url, is_active, created_at`,
          [cat.provided ? cat.value : null, name, slug, description, price, stock, imageUrl, isActive]
        );
        return res.status(201).json(r.rows[0]);
      } catch (err) {
        if (err.code === '23505' && attempt < 3) continue;
        throw err;
      }
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Không tạo được sản phẩm. Vui lòng thử lại.' });
  }
});

// Cập nhật thông tin / viết lại mô tả sản phẩm
app.patch('/api/admin/products/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
    return res.status(400).json({ error: 'Mã sản phẩm không hợp lệ' });
  }

  const body = req.body || {};
  const sets = [];
  const params = [];
  const addField = (col, val) => {
    params.push(val);
    sets.push(`${col} = $${params.length}`);
  };

  if (body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (name.length < 2 || name.length > 150) {
      return res.status(400).json({ error: 'Tên sản phẩm phải từ 2 đến 150 ký tự', field: 'name' });
    }
    addField('name', name);
  }
  if (body.description !== undefined) {
    const description = String(body.description || '').trim();
    if (description.length < 1 || description.length > 5000) {
      return res.status(400).json({ error: 'Vui lòng nhập mô tả sản phẩm (tối đa 5000 ký tự)', field: 'description' });
    }
    addField('description', description);
  }
  if (body.price !== undefined) {
    const price = parseIntInRange(body.price, 0, 2000000000);
    if (price === null) {
      return res.status(400).json({ error: 'Giá sản phẩm phải là số nguyên không âm', field: 'price' });
    }
    addField('price', price);
  }
  if (body.stock !== undefined) {
    const stock = parseIntInRange(body.stock, 0, 999999);
    if (stock === null) {
      return res.status(400).json({ error: 'Số lượng tồn kho phải là số nguyên không âm', field: 'stock' });
    }
    addField('stock', stock);
  }
  if (body.image_url !== undefined) {
    const imageUrl = typeof body.image_url === 'string' ? body.image_url.trim() : '';
    if (!isSafeImageUrl(imageUrl)) {
      return res.status(400).json({ error: 'Ảnh sản phẩm không hợp lệ', field: 'image_url' });
    }
    addField('image_url', imageUrl);
  }
  if (body.is_active !== undefined) {
    if (typeof body.is_active !== 'boolean') {
      return res.status(400).json({ error: 'Trạng thái bán không hợp lệ' });
    }
    addField('is_active', body.is_active);
  }

  try {
    const cat = await resolveCategoryId(body.category_id);
    if (cat.error) return res.status(400).json({ error: cat.error, field: 'category_id' });
    if (cat.provided) addField('category_id', cat.value);

    if (sets.length === 0) {
      return res.status(400).json({ error: 'Không có thông tin nào để cập nhật' });
    }

    params.push(id);
    const r = await pool.query(
      `UPDATE products SET ${sets.join(', ')} WHERE id = $${params.length}
       RETURNING id, category_id, name, slug, description, price, stock, image_url, is_active, created_at`,
      params
    );
    if (r.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy sản phẩm' });
    }
    res.json(r.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Không cập nhật được sản phẩm. Vui lòng thử lại.' });
  }
});

// Trang quản trị (HTML công khai nhưng không chứa dữ liệu; dữ liệu chỉ lấy được qua API đã kiểm tra quyền)
app.get('/quan-tri', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// Kiểm tra giỏ hàng: lấy giá và tồn kho thật từ database, không tin dữ liệu từ trình duyệt
app.post('/api/cart/validate', async (req, res) => {
  const wantedMap = cartMap((req.body || {}).items);
  if (wantedMap.size === 0) return res.json({ items: [], total: 0 });

  const ids = [...wantedMap.keys()];
  try {
    const result = await pool.query(
      `SELECT id, name, slug, price, stock, image_url
       FROM products
       WHERE id = ANY($1::int[]) AND is_active = true`,
      [ids]
    );
    const found = new Map(result.rows.map(r => [r.id, r]));

    let total = 0;
    const items = ids.map(id => {
      const wanted = wantedMap.get(id);
      const p = found.get(id);
      if (!p) return { id, available: false, wanted };

      const quantity = Math.min(wanted, p.stock);
      const available = quantity > 0;
      const line_total = available ? p.price * quantity : 0;
      total += line_total;
      return {
        ...p,
        wanted,
        quantity,
        available,
        adjusted: available && quantity < wanted,
        line_total
      };
    });

    res.json({ items, total });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lỗi máy chủ' });
  }
});

// Trang giỏ hàng
app.get('/gio-hang', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'cart.html'));
});

app.listen(PORT, () => {
  console.log(`Cửa hàng chạy tại http://localhost:${PORT}`);
});