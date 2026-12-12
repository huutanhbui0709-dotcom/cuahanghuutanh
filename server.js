// =====================================================================
// CỬA HÀNG VẬT TƯ KỸ THUẬT - SERVER
// Express + lưu dữ liệu bằng file JSON (không cần database).
// Trang quản trị có URL riêng, yêu cầu đăng nhập bằng mật khẩu.
// =====================================================================

require('dotenv').config();

// Monkey-patch ExcelJS lazily để tránh crash khi Conditional Formatting trong template MISA bị lỗi

// Tự động dọn dẹp dấu nháy kép/đơn và khoảng trắng thừa của biến môi trường (phổ biến khi cấu hình Azure Portal)
for (const key in process.env) {
  if (typeof process.env[key] === 'string') {
    process.env[key] = process.env[key].replace(/^["']|["']$/g, '').trim();
  }
}

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const cookieParser = require('cookie');
const compression = require('compression');
const express = require('express');
const rateLimitModule = require('express-rate-limit');
const rateLimit = rateLimitModule.rateLimit || rateLimitModule.default || rateLimitModule;
const multer = require('multer');
const { uploadImageFile, deleteImageFile, listFiles } = require('./lib/storage');
const { sendOrderNotification, testEmailConnection } = require('./lib/mailer');
const {
  loadExistingReceiptsForCheck,
  resolveReceiptCodeForInvoice,
} = require('./lib/receipt-code');
let vercelWaitUntil = null;
try {
  vercelWaitUntil = require('@vercel/functions').waitUntil;
} catch (e) {}
const { neon } = require('@neondatabase/serverless');
const dbUrl = process.env.POSTGRES_URL || process.env.DATABASE_URL;
const sql = dbUrl ? neon(dbUrl, { fullResults: true }) : null;

const IS_VERCEL = !!process.env.VERCEL;

// Tính toán DATA_DIR giống hệt để đảm bảo ảnh lưu đúng chỗ
// Thư mục mặc định khi chạy dưới máy local của bồ
const BUNDLED_DATA_DIR = path.join(__dirname, 'data');
let defaultDataDir = BUNDLED_DATA_DIR;

if (IS_VERCEL) {
  defaultDataDir = '/tmp/data';
} else if (process.env.WEBSITE_SITE_NAME) {
  // Trên Azure Linux, biến process.env.HOME luôn luôn là '/home'
  // Thư mục '/home/site/' là vùng ĐỘC LẬP, vĩnh viễn không bị GitHub Actions đè dữ liệu
  defaultDataDir = path.join('/home', 'site', 'cuahang_data_benvung');
}

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : defaultDataDir;

const PRODUCTS_FILE = path.join(DATA_DIR, 'products.json');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const SPAM_DEVICES_FILE = path.join(DATA_DIR, 'spam_devices.json');
const SUPPLIERS_FILE = path.join(DATA_DIR, 'suppliers.json');
const STOCK_RECEIPTS_FILE = path.join(DATA_DIR, 'stock_receipts.json');
const ORDER_RETURNS_FILE = path.join(DATA_DIR, 'order_returns.json');
const PRODUCT_TYPES_FILE = path.join(DATA_DIR, 'product_types.json');
const BUNDLED_PRODUCTS_SEED = path.join(BUNDLED_DATA_DIR, 'products.json');

const IMG_DIR = path.join(DATA_DIR, 'public_img');
const SLIDE_IMG_DIR = path.join(IMG_DIR, 'Slide_img');

// Cấu hình Multer dùng memory storage (lưu vào RAM trước, rồi upload lên Blob)
const memoryStorage = multer.memoryStorage();

// Middleware tạo filename từ ma sản phẩm
function createProductFilename(req, file, cb) {
  const ext = path.extname(file.originalname);
  const code = (req.params.ma || req.body.ma || 'temp-' + Date.now()).trim();
  const cleanCode = code.replace(/[\\/:*?"<>|]/g, '_');
  cb(null, { filename: cleanCode + ext, originalName: file.originalname });
}

function createSlideFilename(req, file, cb) {
  const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
  const ext = path.extname(file.originalname);
  cb(null, { filename: 'slide-' + uniqueSuffix + ext, originalName: file.originalname });
}

function createFolderImageFilename(req, file, cb) {
  const originalName = file.originalname.replace(/\\/g, '/');
  const ext = path.extname(originalName);
  const base = path.basename(originalName, ext);
  const cleanBase = base.replace(/[\\/:*?"<>|]/g, '_');
  cb(null, { filename: cleanBase + ext, originalName: originalName });
}

const upload = multer({
  storage: memoryStorage,
  fileFilter: function (req, file, cb) {
    if (/\.(png|jpe?g|gif|webp|bmp|jfif)$/i.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(null, false);
    }
  },
  limits: { fileSize: 10 * 1024 * 1024 }
});

const uploadSlide = multer({
  storage: memoryStorage,
  fileFilter: function (req, file, cb) {
    if (/\.(png|jpe?g|gif|webp|bmp|jfif)$/i.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(null, false);
    }
  },
  limits: { fileSize: 10 * 1024 * 1024 }
});

const uploadFolderImages = multer({
  storage: memoryStorage,
  fileFilter: function (req, file, cb) {
    if (/\.(png|jpe?g|gif|webp|bmp|jfif)$/i.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(null, false);
    }
  },
  // Giới hạn 4MB/file (Vercel Hobby giới hạn request body 4.5MB tổng cộng).
  // Client phải gửi từng file một để đảm bảo không vượt ngưỡng.
  limits: { fileSize: 4 * 1024 * 1024, files: 3 }
});

// Dọn dẹp các ảnh trùng mã sản phẩm nhưng khác đuôi mở rộng
async function cleanOldImagesOfCode(code, exceptFilename) {
  const dir = IMG_DIR;
  try {
    const files = await fsp.readdir(dir);
    const cleanCode = code.replace(/[\\/:*?"<>|]/g, '_');
    for (const file of files) {
      const ext = path.extname(file);
      const nameWithoutExt = path.basename(file, ext);
      if (nameWithoutExt === cleanCode && file !== exceptFilename) {
        const fullPath = path.join(dir, file);
        try {
          await fsp.unlink(fullPath);
          console.log(`🗑️ Đã dọn dẹp ảnh cũ trùng mã khác định dạng: ${fullPath}`);
        } catch (err) { }
      }
    }
  } catch (err) {
    console.warn('Lỗi dọn dẹp ảnh cũ:', err.message);
  }
}

// ---------------------------------------------------------------------
// CẤU HÌNH
// ---------------------------------------------------------------------
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const SESSION_SECRET = process.env.SESSION_SECRET || 'change-this-secret-please';
const ADMIN_PATH = normalizePath(process.env.ADMIN_PATH || '/admin');


if (ADMIN_PASSWORD === 'admin123') {
  console.warn('⚠️  CẢNH BÁO: Bạn đang dùng mật khẩu admin mặc định. Hãy đặt biến môi trường ADMIN_PASSWORD trước khi deploy thật!');
}
if (SESSION_SECRET === 'change-this-secret-please') {
  console.warn('⚠️  CẢNH BÁO: Bạn đang dùng SESSION_SECRET mặc định. Hãy đặt một chuỗi bí mật riêng (xem .env.example).');
}

function normalizePath(p) {
  if (!p.startsWith('/')) p = '/' + p;
  return p.replace(/\/+$/, '') || '/admin';
}

// ---------------------------------------------------------------------
// LỚP LƯU TRỮ FILE JSON (đọc 1 lần khi khởi động, giữ trong RAM,
// mỗi lần thay đổi sẽ ghi đè lại file - các lệnh ghi được xếp hàng
// tuần tự để tránh ghi đè chồng lên nhau khi có nhiều request cùng lúc)
// ---------------------------------------------------------------------
async function existsAsync(filePath) {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJSONAsync(file, fallback) {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    return fallback;
  }
}

function makeQueuedWriter(filePath, dbKey) {
  let queue = Promise.resolve();
  return function write(data) {
    if (IS_VERCEL) {
      // Trên Vercel: persist vào Vercel DB (bảng app_settings) thay vì file
      // Nếu dbKey là null, bỏ qua (orders/spamDevices có đường ghi riêng)
      if (!dbKey) return Promise.resolve();
      queue = queue
        .catch(() => { })
        .then(async () => {
          try {
            const content = JSON.stringify(data);
            await sql`
              INSERT INTO app_settings (key, value, updated_at)
              VALUES (${dbKey}, ${content}, NOW())
              ON CONFLICT (key) DO UPDATE
                SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
            `;
          } catch (err) {
            console.error(`❌ Lỗi ghi DB (${dbKey}):`, err.message);
          }
        });
      return queue;
    }
    // Local: ghi ra file
    queue = queue
      .catch(() => { }) // không để lỗi trước đó chặn lần ghi sau
      .then(async () => {
        try {
          const content = JSON.stringify(data, null, 2);
          await fsp.writeFile(filePath, content, 'utf8');
        } catch (err) {
          console.error(`❌ Lỗi trong hàng đợi ghi file (${filePath}):`, err.message);
        }
      });
    return queue;
  };
}

// Khởi tạo các biến cache RAM
let products = [];
let orders = [];
let settings = {
  address: "Thị trấn Thốt Nốt, Quận Thốt Nốt, Thành phố Cần Thơ",
  phone: "0945 592 209",
  email: "diennuochuutanh@gmail.com",
  mapUrl: "https://maps.google.com/maps?q=C%E1%BB%ADa%20h%C3%A0ng%20%C4%91i%E1%BB%87n%20n%C6%B0%E1%BB%9Bc%20H%E1%BB%AFu%20T%C3%A1nh,%20Th%E1%BB%91t%20N%E1%BB%91t,%20C%E1%BA%A7n%20Th%C6%A1&t=&z=15&ie=UTF8&iwloc=&output=embed"
};
let spamDevices = [];
let suppliers = [];
let stockReceipts = [];
let orderReturns = [];
let productTypes = [];

const deviceOrderAttempts = new Map();
const blockedDevices = new Map();

// Trên Vercel: products/settings/suppliers lưu vào bảng app_settings.
// orders và spamDevices được ghi trực tiếp theo từng hành động vào bảng riêng.
const saveProducts = makeQueuedWriter(PRODUCTS_FILE, 'products');
const saveOrders = makeQueuedWriter(ORDERS_FILE, null); // orders ghi trực tiếp vào bảng orders
const saveSettings = makeQueuedWriter(SETTINGS_FILE, 'settings');
const saveSpamDevices = makeQueuedWriter(SPAM_DEVICES_FILE, null); // visitor_activity ghi trực tiếp
const saveSuppliers = makeQueuedWriter(SUPPLIERS_FILE, 'suppliers');
const saveStockReceipts = makeQueuedWriter(STOCK_RECEIPTS_FILE, null);
const saveOrderReturns = makeQueuedWriter(ORDER_RETURNS_FILE, 'order_returns');
const saveProductTypes = makeQueuedWriter(PRODUCT_TYPES_FILE, 'product_types');

function normalizeProductTypeEntry(entry) {
  if (typeof entry === 'string') {
    const name = entry.trim();
    return name ? { name, note: '', createdAt: Date.now() } : null;
  }
  if (!entry || typeof entry !== 'object') return null;
  const name = String(entry.name || '').trim();
  if (!name) return null;
  return {
    name,
    note: String(entry.note || '').trim(),
    createdAt: Number(entry.createdAt) || Date.now()
  };
}

function mergeProductTypesList(existingList = [], extraNames = []) {
  const map = new Map();
  (Array.isArray(existingList) ? existingList : []).forEach((item) => {
    const norm = normalizeProductTypeEntry(item);
    if (!norm) return;
    const key = norm.name.toLowerCase();
    if (!map.has(key)) map.set(key, norm);
  });
  (Array.isArray(extraNames) ? extraNames : []).forEach((raw) => {
    const name = String(raw || '').trim();
    if (!name) return;
    const key = name.toLowerCase();
    if (!map.has(key)) {
      map.set(key, { name, note: '', createdAt: Date.now() });
    }
  });
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, 'vi'));
}

async function getLatestAppSettingList(key, fallbackList) {
  if (IS_VERCEL && sql) {
    try {
      const { rows } = await sql`SELECT value FROM app_settings WHERE key = ${key}`;
      if (rows.length > 0) {
        const parsed = JSON.parse(rows[0].value);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (err) {
      console.error(`Lỗi đọc ${key} từ DB:`, err);
    }
  }
  return Array.isArray(fallbackList) ? fallbackList : [];
}

async function ensureProductTypes(names) {
  const cleanNames = (Array.isArray(names) ? names : [names])
    .map((n) => String(n || '').trim())
    .filter(Boolean);
  if (cleanNames.length === 0) return;

  let currentTypes = await getLatestAppSettingList('product_types', productTypes);
  const existingKeys = new Set(
    currentTypes.map((t) => String((t && t.name) || t || '').trim().toLowerCase()).filter(Boolean)
  );
  const missing = cleanNames.filter((n) => !existingKeys.has(n.toLowerCase()));
  if (missing.length === 0) return;

  currentTypes = mergeProductTypesList(currentTypes, missing);
  productTypes = currentTypes;
  try {
    await saveProductTypes(currentTypes);
    await broadcastUpdate('product_types_updated');
  } catch (err) {
    console.error('Lỗi tự đồng bộ loại sản phẩm:', err);
  }
}

// seedImagesFromPublic() removed — images are now stored in Vercel Blob, not local FS.

let isInitialized = false;
let initPromise = null;

async function initDbSchema() {
  if (!IS_VERCEL) return;
  try {
    // Bảng đơn hàng
    await sql`
      CREATE TABLE IF NOT EXISTS orders (
        id VARCHAR(100) PRIMARY KEY,
        created_at VARCHAR(100),
        customer VARCHAR(100),
        phone VARCHAR(100),
        address TEXT,
        note TEXT,
        items JSONB,
        total NUMERIC,
        status VARCHAR(50),
        device_id VARCHAR(100),
        visitor_id VARCHAR(100)
      );
    `;
    // Bảng theo dõi thiết bị spam
    await sql`
      CREATE TABLE IF NOT EXISTS visitor_activity (
        visitor_id VARCHAR(100) PRIMARY KEY,
        device_id VARCHAR(100),
        ip VARCHAR(100),
        fingerprint VARCHAR(100),
        lock_until BIGINT DEFAULT 0,
        attempts JSONB DEFAULT '[]'::jsonb,
        count INTEGER DEFAULT 0,
        status VARCHAR(50) DEFAULT 'Normal',
        last_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;
    // Bảng lưu JSON data (products, settings, suppliers, ...)
    await sql`
      CREATE TABLE IF NOT EXISTS app_settings (
        key VARCHAR(200) PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;
    // Bảng theo dõi thời điểm cập nhật gần nhất của từng loại dữ liệu (dùng cho polling)
    await sql`
      CREATE TABLE IF NOT EXISTS last_updates (
        topic VARCHAR(50) PRIMARY KEY,
        updated_at BIGINT NOT NULL
      );
    `;
    // Bảng phiếu nhập kho
    await sql`
      CREATE TABLE IF NOT EXISTS stock_receipts (
        id SERIAL PRIMARY KEY,
        receipt_code VARCHAR(100),
        import_date VARCHAR(100),
        supplier_name TEXT,
        note TEXT,
        warehouse_name TEXT,
        total_amount NUMERIC DEFAULT 0,
        invoice_number VARCHAR(100),
        serial_number VARCHAR(100),
        tax_code VARCHAR(100),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `;
    // Thêm cột mới nếu bảng đã tồn tại (idempotent migration)
    await sql`ALTER TABLE stock_receipts ADD COLUMN IF NOT EXISTS invoice_number VARCHAR(100)`;
    await sql`ALTER TABLE stock_receipts ADD COLUMN IF NOT EXISTS serial_number VARCHAR(100)`;
    await sql`ALTER TABLE stock_receipts ADD COLUMN IF NOT EXISTS tax_code VARCHAR(100)`;
    // Bảng chi tiết phiếu nhập kho
    await sql`
      CREATE TABLE IF NOT EXISTS stock_receipt_items (
        id SERIAL PRIMARY KEY,
        receipt_id INTEGER REFERENCES stock_receipts(id) ON DELETE CASCADE,
        product_sku VARCHAR(100),
        product_name TEXT,
        unit VARCHAR(50),
        quantity NUMERIC DEFAULT 0,
        unit_price NUMERIC DEFAULT 0,
        tax_rate NUMERIC DEFAULT 0,
        total_price NUMERIC DEFAULT 0,
        import_cost NUMERIC DEFAULT 0
      );
    `;
    // Bổ sung Indexes tối ưu hiệu năng truy vấn Dashboard & Quý
    await sql`CREATE INDEX IF NOT EXISTS idx_stock_receipt_items_receipt_id ON stock_receipt_items(receipt_id)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_stock_receipts_created_at ON stock_receipts(created_at DESC)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC)`;
    console.log('✅ Vercel DB tables initialized successfully.');
  } catch (err) {
    console.error('❌ Lỗi tạo table trong Vercel DB:', err);
  }
}


async function initializeData() {
  try {
    if (IS_VERCEL) {
      // ================================================================
      // Môi trường Vercel: tất cả data từ Vercel DB, không dùng filesystem
      // ================================================================
      
      // Truy vấn song song app_settings (đủ cả product_types), visitor_activity và last_updates
      let results = await Promise.allSettled([
        sql`SELECT key, value FROM app_settings WHERE key IN ('products', 'settings', 'suppliers', 'order_returns', 'product_types')`,
        sql`SELECT * FROM visitor_activity WHERE lock_until > ${Date.now()}`,
        sql`SELECT topic, updated_at FROM last_updates`
      ]);

      // Nếu app_settings chưa tồn tại (lần đầu setup database), khởi tạo schema và query lại
      if (results[0].status === 'rejected' && String(results[0].reason).includes('does not exist')) {
        await initDbSchema();
        results = await Promise.allSettled([
          sql`SELECT key, value FROM app_settings WHERE key IN ('products', 'settings', 'suppliers', 'order_returns', 'product_types')`,
          sql`SELECT * FROM visitor_activity WHERE lock_until > ${Date.now()}`,
          sql`SELECT topic, updated_at FROM last_updates`
        ]);
      }

      const [setRes, visitorRes, updatesRes] = results;

      // Ghi nhận mốc thời gian mới nhất ngay khi khởi tạo để syncVercelCache() không tải lại dữ liệu trùng
      if (updatesRes && updatesRes.status === 'fulfilled' && Array.isArray(updatesRes.value?.rows)) {
        updatesRes.value.rows.forEach(r => {
          if (r.topic in instanceTimestamps) {
            instanceTimestamps[r.topic] = Number(r.updated_at) || 0;
          }
        });
      }

      if (setRes.status === 'fulfilled') {
        const rowMap = {};
        setRes.value.rows.forEach(r => { rowMap[r.key] = r.value; });

        // 1. Parse products
        if (rowMap.products) {
          try { products = JSON.parse(rowMap.products); } catch { products = []; }
          console.log(`✅ Loaded ${products.length} products from Vercel DB.`);

        } else {
          try {
            const raw = await fsp.readFile(BUNDLED_PRODUCTS_SEED, 'utf8');
            products = JSON.parse(raw);
          } catch {
            products = [];
          }
          await sql`
            INSERT INTO app_settings (key, value, updated_at)
            VALUES ('products', ${JSON.stringify(products)}, NOW())
            ON CONFLICT (key) DO NOTHING
          `.catch(e => console.error('Lỗi seed products:', e));
          console.log(`📦 Seeded/Loaded default ${products.length} products.`);
        }

        // 2. Parse settings
        if (rowMap.settings) {
          try { settings = JSON.parse(rowMap.settings); } catch {}
          console.log('✅ Loaded settings from Vercel DB.');
        } else {
          await sql`
            INSERT INTO app_settings (key, value, updated_at)
            VALUES ('settings', ${JSON.stringify(settings)}, NOW())
            ON CONFLICT (key) DO NOTHING
          `.catch(e => console.error('Lỗi seed settings:', e));
          console.log('⚙️ Seeded/Loaded default settings.');
        }

        // 3. Parse suppliers
        if (rowMap.suppliers) {
          try { suppliers = JSON.parse(rowMap.suppliers); } catch { suppliers = []; }
          console.log(`✅ Loaded ${suppliers.length} suppliers from Vercel DB.`);
        } else {
          suppliers = [];
          await sql`
            INSERT INTO app_settings (key, value, updated_at)
            VALUES ('suppliers', '[]', NOW())
            ON CONFLICT (key) DO NOTHING
          `.catch(e => console.error('Lỗi seed suppliers:', e));
          console.log('📦 Seeded/Loaded default suppliers.');
        }

        // 4. Parse order_returns
        if (rowMap.order_returns) {
          try { orderReturns = JSON.parse(rowMap.order_returns); } catch { orderReturns = []; }
          console.log(`✅ Loaded ${orderReturns.length} order returns from Vercel DB.`);
        } else {
          orderReturns = [];
        }

        // 5. Parse product_types (seed 1 lần từ danh sách sản phẩm nếu chưa có)
        if (rowMap.product_types) {
          try {
            const parsed = JSON.parse(rowMap.product_types);
            productTypes = mergeProductTypesList(Array.isArray(parsed) ? parsed : []);
          } catch {
            productTypes = [];
          }
          console.log(`✅ Loaded ${productTypes.length} product types from Vercel DB.`);
        } else {
          productTypes = mergeProductTypesList([], products.map(p => p.loai));
          await sql`
            INSERT INTO app_settings (key, value, updated_at)
            VALUES ('product_types', ${JSON.stringify(productTypes)}, NOW())
            ON CONFLICT (key) DO NOTHING
          `.catch(e => console.error('Lỗi seed product_types:', e));
          console.log(`🏷️ Seeded ${productTypes.length} product types.`);
        }
      } else {
        console.error('❌ Lỗi load app_settings từ Vercel DB:', setRes.reason);
      }

      // 4. Parse spam visitor activity từ kết quả
      if (visitorRes.status === 'fulfilled') {
        blockedDevices.clear();
        spamDevices = visitorRes.value.rows.map(r => ({
          deviceId: r.device_id,
          fingerprint: r.fingerprint,
          ip: r.ip,
          count: r.count,
          time: r.last_time,
          status: r.status,
          lockUntil: Number(r.lock_until)
        }));
        spamDevices.forEach(entry => {
          if (entry.lockUntil && entry.lockUntil > Date.now()) {
            if (entry.deviceId) blockedDevices.set(entry.deviceId, entry.lockUntil);
            if (entry.ip) blockedDevices.set(entry.ip, entry.lockUntil);
            if (entry.fingerprint) blockedDevices.set(entry.fingerprint, entry.lockUntil);
          }
        });
        console.log(`✅ Loaded ${spamDevices.length} blocked visitors from Vercel DB.`);
      } else {
        spamDevices = [];
      }

    } else {
      // ================================================================
      // Môi trường Local: dùng filesystem JSON
      // ================================================================
      await fsp.mkdir(DATA_DIR, { recursive: true });

      if (!(await existsAsync(PRODUCTS_FILE))) {
        const seed = (await existsAsync(BUNDLED_PRODUCTS_SEED))
          ? await fsp.readFile(BUNDLED_PRODUCTS_SEED, 'utf8')
          : '[]';
        await fsp.writeFile(PRODUCTS_FILE, seed, 'utf8');
        console.log('📦 Đã tạo products.json mới từ dữ liệu mẫu tại:', PRODUCTS_FILE);
      }

      if (!(await existsAsync(ORDERS_FILE))) {
        const seedOrders = path.join(BUNDLED_DATA_DIR, 'orders.json');
        const seed = (await existsAsync(seedOrders))
          ? await fsp.readFile(seedOrders, 'utf8')
          : '[]';
        await fsp.writeFile(ORDERS_FILE, seed, 'utf8');
        console.log('📋 Đã tạo orders.json mới từ dữ liệu mẫu tại:', ORDERS_FILE);
      }

      if (!(await existsAsync(SETTINGS_FILE))) {
        const seedSettings = path.join(BUNDLED_DATA_DIR, 'settings.json');
        if (await existsAsync(seedSettings)) {
          await fsp.writeFile(SETTINGS_FILE, await fsp.readFile(seedSettings, 'utf8'), 'utf8');
        } else {
          await fsp.writeFile(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
        }
        console.log('⚙️ Đã tạo settings.json mới tại:', SETTINGS_FILE);
      }

      if (!(await existsAsync(SPAM_DEVICES_FILE))) {
        await fsp.writeFile(SPAM_DEVICES_FILE, '[]', 'utf8');
      } else {
        try {
          const spamStats = await fsp.stat(SPAM_DEVICES_FILE);
          if (spamStats.size === 0) await fsp.writeFile(SPAM_DEVICES_FILE, '[]', 'utf8');
        } catch (err) { }
      }

      if (!(await existsAsync(SUPPLIERS_FILE))) {
        await fsp.writeFile(SUPPLIERS_FILE, '[]', 'utf8');
      }

      if (!(await existsAsync(STOCK_RECEIPTS_FILE))) {
        await fsp.writeFile(STOCK_RECEIPTS_FILE, '[]', 'utf8');
      }

      if (!(await existsAsync(ORDER_RETURNS_FILE))) {
        await fsp.writeFile(ORDER_RETURNS_FILE, '[]', 'utf8');
      }

      // Load vào RAM
      products = await readJSONAsync(PRODUCTS_FILE, []);
      settings = await readJSONAsync(SETTINGS_FILE, settings);
      suppliers = await readJSONAsync(SUPPLIERS_FILE, []);
      orders = await readJSONAsync(ORDERS_FILE, []);
      spamDevices = await readJSONAsync(SPAM_DEVICES_FILE, []);
      stockReceipts = await readJSONAsync(STOCK_RECEIPTS_FILE, []);
      orderReturns = await readJSONAsync(ORDER_RETURNS_FILE, []);

      if (!(await existsAsync(PRODUCT_TYPES_FILE))) {
        productTypes = mergeProductTypesList([], products.map(p => p.loai));
        await fsp.writeFile(PRODUCT_TYPES_FILE, JSON.stringify(productTypes, null, 2), 'utf8');
        console.log(`🏷️ Đã tạo product_types.json (${productTypes.length} loại) tại:`, PRODUCT_TYPES_FILE);
      } else {
        const rawTypes = await readJSONAsync(PRODUCT_TYPES_FILE, []);
        productTypes = mergeProductTypesList(rawTypes);
      }

      blockedDevices.clear();
      spamDevices.forEach(entry => {
        if (entry.lockUntil && entry.lockUntil > Date.now()) {
          if (entry.deviceId) blockedDevices.set(entry.deviceId, entry.lockUntil);
          if (entry.ip) blockedDevices.set(entry.ip, entry.lockUntil);
          if (entry.fingerprint) blockedDevices.set(entry.fingerprint, entry.lockUntil);
        }
      });
    }

  } catch (err) {
    console.error('❌ Lỗi nghiêm trọng khi khởi tạo dữ liệu:', err);
  }
  isInitialized = true;
}

async function ensureInitialized() {
  if (isInitialized) return;
  if (!initPromise) {
    initPromise = initializeData();
  }
  await initPromise;
}

const app = express();
app.set('trust proxy', 1); // cần thiết khi chạy sau proxy của Railway/Render

// Nén gzip/brotli để giảm kích thước response (76KB JSON → ~12KB)
app.use(compression());

const instanceTimestamps = { products: 0, settings: 0, suppliers: 0, product_types: 0 };

async function syncVercelCache() {
  if (!IS_VERCEL) return;
  try {
    const { rows } = await sql`SELECT topic, updated_at FROM last_updates`;
    const updates = {};
    rows.forEach(r => { updates[r.topic] = Number(r.updated_at); });

    if (updates.products && updates.products > instanceTimestamps.products) {
      const { rows: prodRows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
      if (prodRows.length > 0) {
        products = JSON.parse(prodRows[0].value);
        instanceTimestamps.products = updates.products;
      }
    }
    if (updates.settings && updates.settings > instanceTimestamps.settings) {
      const { rows: setRows } = await sql`SELECT value FROM app_settings WHERE key = 'settings'`;
      if (setRows.length > 0) {
        settings = JSON.parse(setRows[0].value);
        instanceTimestamps.settings = updates.settings;
      }
    }
    if (updates.suppliers && updates.suppliers > instanceTimestamps.suppliers) {
      const { rows: supRows } = await sql`SELECT value FROM app_settings WHERE key = 'suppliers'`;
      if (supRows.length > 0) {
        suppliers = JSON.parse(supRows[0].value);
        instanceTimestamps.suppliers = updates.suppliers;
      }
    }
    if (updates.product_types && updates.product_types > instanceTimestamps.product_types) {
      const { rows: ptRows } = await sql`SELECT value FROM app_settings WHERE key = 'product_types'`;
      if (ptRows.length > 0) {
        productTypes = mergeProductTypesList(JSON.parse(ptRows[0].value));
        instanceTimestamps.product_types = updates.product_types;
      }
    }
  } catch (err) {
    console.error('Lỗi sync cache:', err);
  }
}

app.use(async (req, res, next) => {
  try {
    // Route tĩnh (/, /img, /css, /js, /healthz, ADMIN_PATH) không cần chờ khởi tạo Neon DB
    if (!req.path.startsWith('/api/')) {
      return next();
    }

    // Kiểm tra admin token
    const cookies = parseCookies(req);
    const token = cookies.admin_token;
    const expectedToken = crypto.createHmac('sha256', SESSION_SECRET).update('admin').digest('hex');
    const isAdminRoute = req.path.startsWith('/api/admin');
    const isAdminReq = isAdminRoute || token === expectedToken;

    if (isAdminRoute) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }

    // Các route chỉ đọc R2 hoặc chỉ query bảng last_updates không cần load toàn bộ RAM state từ Neon
    const skipHeavyInit =
      req.path === '/api/slides' ||
      req.path === '/api/admin/slides' ||
      req.path === '/api/updates/poll';

    if (!skipHeavyInit) {
      const wasInitialized = isInitialized;
      await ensureInitialized();
      if (!wasInitialized) {
        // Vừa khởi tạo dữ liệu tươi trực tiếp từ DB trong request này -> không cần sync lại lần nữa
        req._vercelCacheSynced = true;
      } else if (isAdminReq) {
        await syncVercelCache();
        req._vercelCacheSynced = true;
      }
    }

    next();
  } catch (err) {
    console.error('Lỗi khởi tạo dữ liệu:', err);
    res.status(500).send('Lỗi khởi tạo server.');
  }
});

app.use(express.json({ limit: '2mb' }));

// Mount tools sub-app CHỈ cho môi trường Local (trên Vercel, vercel.json đã route thẳng sang api/tools.js).
// Dùng ghép chuỗi để bundler Vercel (@vercel/nft) không kéo api/tools.js + exceljs/pdf-parse vào api/index.js.
if (!process.env.VERCEL) {
  const localToolsModule = ['./api', 'tools'].join('/');
  const toolsApp = require(localToolsModule);
  app.use(toolsApp);
}

// Hàm trích xuất IP sạch từ request (xử lý trường hợp Azure proxy gửi IP:PORT)
function extractCleanIp(req) {
  // Ưu tiên x-forwarded-for (IP thật của client qua reverse proxy)
  const xff = req.headers['x-forwarded-for'];
  if (xff) {
    return xff.split(',')[0].trim();
  }
  // Fallback: req.ip có thể chứa dạng "IP:PORT" trên Azure Linux
  if (req.ip) {
    // IPv6 mapped IPv4: "::ffff:1.2.3.4" → giữ nguyên
    // Dạng "1.2.3.4:12345" → bỏ port
    const ip = req.ip;
    if (ip.includes(':') && !ip.includes('::')) {
      // Dạng IPv4 có port: "1.2.3.4:12345"
      return ip.split(':')[0];
    }
    return ip;
  }
  return 'unknown-ip';
}

// Giới hạn số lần thử đăng nhập admin để chống dò mật khẩu
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => extractCleanIp(req),
  message: { ok: false, message: 'Bạn thử đăng nhập quá nhiều lần. Vui lòng thử lại sau ít phút.' },
});

function parseCookies(request) {
  const cookieHeader = request.headers.cookie || '';
  try {
    return cookieParser.parse(cookieHeader);
  } catch (err) {
    console.warn('Lỗi parse cookie:', err.message);
    return {};
  }
}

function requireAdmin(req, res, next) {
  const cookies = parseCookies(req);
  const token = cookies.admin_token;
  const expectedToken = crypto.createHmac('sha256', SESSION_SECRET).update('admin').digest('hex');
  if (token === expectedToken) return next();
  return res.status(401).json({ ok: false, message: 'Chưa đăng nhập quản trị.' });
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) {
    // so sánh với buffer giả cùng độ dài để tránh lộ thông tin qua thời gian xử lý
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

// =====================================================================
// REALTIME UPDATES (Server-Sent Events)
// =====================================================================
let sseClients = [];

app.get('/api/updates/poll', async (req, res) => {
  if (IS_VERCEL) {
    try {
      const { rows } = await sql`SELECT topic, updated_at FROM last_updates`;
      const result = {};
      rows.forEach(r => { result[r.topic] = Number(r.updated_at); });
      return res.json({ ok: true, updates: result, serverTime: Date.now() });
    } catch (err) {
      console.error('Lỗi đọc last_updates:', err);
      return res.status(500).json({ ok: false });
    }
  }

  // Local: dùng cache RAM
  res.json({ ok: true, updates: localUpdateTimestamps, serverTime: Date.now() });
});

// Route SSE: luôn đăng ký để tránh 404.
// - Trên Vercel: trả 410 Gone để trình duyệt dừng retry ngay lập tức.
// - Local: SSE bình thường (server chạy liên tục, không có vấn đề timeout).
app.get('/api/updates/stream', (req, res) => {
  if (IS_VERCEL) {
    // Vercel serverless không hỗ trợ SSE long-lived connection.
    // 410 Gone báo cho client biết endpoint đã bị bỏ, không retry nữa.
    return res.status(410).json({
      ok: false,
      message: 'SSE không khả dụng trên Vercel. Vui lòng dùng /api/updates/poll.'
    });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  sseClients.push(res);

  req.on('close', () => {
    sseClients = sseClients.filter(client => client !== res);
  });
});


// Cache RAM cho local (không cần DB); trên Vercel dùng bảng last_updates
const localUpdateTimestamps = {};

async function broadcastUpdate(type, data = {}) {
  const now = Date.now();
  // type dạng 'orders_updated' -> topic 'orders'
  const topic = type.replace('_updated', '');

  if (IS_VERCEL) {
    try {
      await sql`
        INSERT INTO last_updates (topic, updated_at)
        VALUES (${topic}, ${now})
        ON CONFLICT (topic) DO UPDATE SET updated_at = ${now}
      `;
    } catch (err) {
      console.error('Lỗi ghi last_updates:', err);
    }
  } else {
    localUpdateTimestamps[topic] = now;
    // Vẫn giữ SSE cho môi trường local (server chạy liên tục, không có vấn đề timeout)
    const payload = JSON.stringify({ type, data });
    sseClients.forEach(client => {
      try {
        client.write(`data: ${payload}\n\n`);
      } catch (err) { }
    });
  }
}

// ---------------------------------------------------------------------
// PHỤC VỤ FILE TĨNH (trang khách hàng, css, js dùng chung)
// ---------------------------------------------------------------------
// Product images are stored in Vercel Blob and served via their public HTTPS URL.
// The /img route only serves bundled static assets (favicon, Slide_img, placeholder).
app.use('/img', express.static(path.join(__dirname, 'public', 'img')));

if (IS_VERCEL) {
  app.use(express.static('/tmp/public'));
}
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (path.basename(filePath) === 'index.html') {
      // Browser luôn revalidate khi deploy mới; Vercel Edge CDN cache 1h + SWR 24h (auto-purge mỗi lần deploy)
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400');
    }
  }
}));

// Trang quản trị KHÔNG nằm trong /public nên không thể truy cập trực tiếp
// qua đường dẫn file - chỉ phục vụ qua đúng ADMIN_PATH cấu hình ở .env
const ADMIN_HTML_PATH = path.join(__dirname, 'private', 'admin.html');
let adminHtmlCache = null;

app.get(ADMIN_PATH, async (req, res) => {
  try {
    let html = adminHtmlCache;
    if (!html || !IS_VERCEL) {
      html = await fsp.readFile(ADMIN_HTML_PATH, 'utf8');
      if (IS_VERCEL) adminHtmlCache = html;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.send(html);
  } catch (err) {
    console.error('Lỗi đọc file admin.html:', err);
    res.status(500).send('Lỗi tải trang quản trị.');
  }
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

// =====================================================================
// API CÔNG KHAI (khách hàng)
// =====================================================================

async function fetchSlidesList() {
  // Lấy danh sách ảnh slide từ Cloudflare R2
  const items = await listFiles('slides');
  const images = items
    .filter(i => /\.(png|jpe?g|gif|webp|bmp|jfif)$/i.test(i.key))
    .map(i => i.url);

  // Fallback: nếu chưa có slide trên R2, trả về ảnh mẫu từ repo
  if (images.length === 0) {
    const bundledDir = path.join(__dirname, 'public', 'img', 'Slide_img');
    if (await existsAsync(bundledDir)) {
      const bundledFiles = await fsp.readdir(bundledDir);
      return bundledFiles
        .filter(f => /\.(png|jpe?g|gif|webp|bmp|jfif)$/i.test(f))
        .map(f => '/img/Slide_img/' + f);
    }
  }
  return images;
}

// API công khai danh sách sản phẩm — 100% CDN-cacheable (không Vary: Cookie).
// Trang quản trị dùng riêng GET /api/admin/products (no-store, đọc trực tiếp DB).
app.get('/api/products', async (req, res) => {
  if (IS_VERCEL && !req._vercelCacheSynced) {
    await syncVercelCache();
    req._vercelCacheSynced = true;
  }
  // Browser cache 60s, Vercel Edge CDN cache 5 phút, stale-while-revalidate 24h
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400');
  const publicProducts = products.map(({ cost_price, stock, stt, ...rest }) => rest);
  res.json(publicProducts);
});

// Route chuyên dụng cho admin lấy danh sách sản phẩm (đọc fresh DB trên Vercel, tuyệt đối không cache)
app.get('/api/admin/products', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  let productsList = products;
  if (IS_VERCEL) {
    try {
      const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
      if (rows.length > 0) productsList = JSON.parse(rows[0].value);
    } catch (err) {
      console.error('Lỗi đọc products từ DB trong GET /api/admin/products:', err);
    }
  }
  res.json(productsList);
});

// API công khai cấu hình cửa hàng — luôn ẩn geminiApiKey để an toàn tuyệt đối khi cache CDN.
// Trang quản trị dùng riêng GET /api/admin/settings (no-store, đọc trực tiếp DB).
app.get('/api/settings', async (req, res) => {
  if (IS_VERCEL && !req._vercelCacheSynced) {
    await syncVercelCache();
    req._vercelCacheSynced = true;
  }
  // Browser cache 5 phút, Vercel Edge CDN cache 1 giờ, stale-while-revalidate 24h
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400');
  const publicSettings = { ...settings };
  delete publicSettings.geminiApiKey;
  delete publicSettings.geminiKeySource;
  res.json(publicSettings);
});

// Route chuyên dụng cho admin đọc đầy đủ settings (gồm cả geminiApiKey), tuyệt đối không cache
app.get('/api/admin/settings', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  let freshSettings = settings;
  if (IS_VERCEL) {
    try {
      const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'settings'`;
      if (rows.length > 0) {
        freshSettings = JSON.parse(rows[0].value);
        settings = freshSettings;
      }
    } catch (err) {
      console.error('Lỗi đọc settings từ DB trong GET /api/admin/settings:', err);
    }
  }
  res.json(freshSettings);
});

app.get('/api/slides', async (req, res) => {
  // Browser cache 10 phút, Vercel Edge CDN cache 1 giờ, stale-while-revalidate 24h
  res.setHeader('Cache-Control', 'public, max-age=600, s-maxage=3600, stale-while-revalidate=86400');
  try {
    const images = await fetchSlidesList();
    res.json(images);
  } catch (err) {
    res.status(500).json({ ok: false, message: 'Không thể đọc danh sách slide.' });
  }
});

// Route chuyên dụng cho admin lấy danh sách slide tươi trực tiếp từ R2, không cache
app.get('/api/admin/slides', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  try {
    const images = await fetchSlidesList();
    res.json(images);
  } catch (err) {
    res.status(500).json({ ok: false, message: 'Không thể đọc danh sách slide.' });
  }
});

// API tra cứu đơn hàng bằng ID (không cần đăng nhập quản trị)
app.get('/api/orders/:id', async (req, res) => {
  const orderId = String(req.params.id || '').trim().toUpperCase();

  let order = null;

  if (IS_VERCEL) {
    // Luôn đọc trực tiếp từ Postgres, không dùng RAM cache
    // vì các serverless instance không chia sẻ bộ nhớ với nhau
    try {
      const { rows } = await sql`SELECT * FROM orders WHERE UPPER(id) = ${orderId}`;
      if (rows.length > 0) {
        const r = rows[0];
        order = {
          id: r.id,
          createdAt: r.created_at,
          customer: r.customer,
          phone: r.phone,
          address: r.address,
          note: r.note,
          items: typeof r.items === 'string' ? JSON.parse(r.items) : r.items,
          total: Number(r.total),
          status: r.status,
          deviceId: r.device_id,
          visitorId: r.visitor_id
        };
      }
    } catch (err) {
      console.error('Lỗi tra cứu đơn hàng từ DB:', err);
      return res.status(500).json({ ok: false, message: 'Lỗi hệ thống, vui lòng thử lại.' });
    }
  } else {
    order = orders.find(o => o.id.toUpperCase() === orderId);
  }

  if (!order) {
    return res.status(404).json({ ok: false, message: 'Không tìm thấy đơn hàng nào có mã này.' });
  }

  const enrichedItems = order.items.map(item => {
    const p = products.find(prod => prod.ma === item.ma);
    return {
      ...item,
      display_name: (p && p.display_name && String(p.display_name).trim()) ? String(p.display_name).trim() : (item.display_name || ''),
      image: p ? (p.image || '/img/placeholder.png') : '/img/placeholder.png'
    };
  });

  res.json({ ok: true, order: { ...order, items: enrichedItems } });
});

// ─── XỬ LÝ TẠO ĐƠN HÀNG THỦ CÔNG CỦA ADMIN ─────────────────────────────────
async function handleCreateManualOrder(req, res) {
  try {
    const { customer, phone, address, note, items, shippingFee, status } = req.body || {};
    const cName = String(customer || '').trim();
    const cPhone = String(phone || '').trim();
    const cAddress = String(address || '').trim();
    const cNote = String(note || '').trim();
    const sFee = parseFloat(shippingFee || 0);
    const orderStatus = String(status || 'Đã xác nhận').trim();

    if (!cName) {
      return res.status(400).json({ ok: false, message: 'Tên khách hàng không được để trống.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ ok: false, message: 'Đơn hàng phải có ít nhất 1 sản phẩm.' });
    }

    const orderItems = [];
    for (const raw of items) {
      const productId = String(raw.productId || raw.ma || '').trim();
      const sku = String(raw.sku || raw.ma || '').trim();
      const name = String(raw.name || raw.ten || '').trim();
      const quantity = parseFloat(raw.quantity !== undefined ? raw.quantity : (raw.qty !== undefined ? raw.qty : 0));
      const unitPrice = parseFloat(raw.unitPrice !== undefined ? raw.unitPrice : (raw.gia !== undefined ? raw.gia : 0));
      const itemNote = String(raw.note || '').trim();
      const donvi = String(raw.donvi || '').trim();

      if (!productId || quantity <= 0) continue;

      orderItems.push({
        productId,
        sku,
        name,
        quantity,
        unitPrice,
        note: itemNote,
        ma: productId,
        ten: name,
        qty: quantity,
        gia: unitPrice,
        donvi
      });
    }

    if (orderItems.length === 0) {
      return res.status(400).json({ ok: false, message: 'Danh sách sản phẩm không hợp lệ.' });
    }

    const itemsTotal = orderItems.reduce((sum, x) => sum + x.unitPrice * x.quantity, 0);
    const grandTotal = itemsTotal + sFee;
    const isFreeShipping = itemsTotal >= 300000;

    const order = {
      id: 'DH' + Date.now().toString().slice(-8),
      createdAt: new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }),
      customer: cName,
      phone: cPhone,
      address: cAddress,
      note: cNote,
      items: orderItems,
      shippingFee: sFee,
      total: grandTotal,
      freeShipping: isFreeShipping,
      status: orderStatus,
      deviceId: 'admin',
      visitorId: 'admin'
    };

    orders.unshift(order);

    // Lưu đơn hàng
    if (IS_VERCEL) {
      await sql`
        INSERT INTO orders (id, created_at, customer, phone, address, note, items, total, status, device_id, visitor_id)
        VALUES (${order.id}, ${order.createdAt}, ${order.customer}, ${order.phone}, ${order.address}, ${order.note}, ${JSON.stringify(order.items)}, ${order.total}, ${order.status}, 'admin', 'admin')
      `;
    } else {
      await saveOrders(orders);
    }

    // Chỉ giảm trừ số lượng tồn kho nếu trạng thái là "Đã xác nhận"
    if (orderStatus === 'Đã xác nhận') {
      let productsList = [...products];
      if (IS_VERCEL) {
        try {
          const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
          if (rows.length > 0) productsList = JSON.parse(rows[0].value);
        } catch (e) { /* bỏ qua */ }
      }

      let updatedCount = 0;
      for (const item of orderItems) {
        const targetNorm = normalizeProductCode(item.ma || item.sku || item.productId);
        if (!targetNorm) continue;
        const prod = productsList.find(p => normalizeProductCode(p.ma) === targetNorm);
        if (prod) {
          prod.stock = parseFloat(prod.stock || 0) - parseFloat(item.qty || 0);
          prod.updatedAt = Date.now();
          updatedCount++;
        }
      }

      if (updatedCount > 0) {
        products = productsList;
        await saveProducts(productsList);
        await broadcastUpdate('products_updated');
      }
    }

    await broadcastUpdate('orders_updated');

    // Gửi mail thông báo trong nền cho cả đơn thủ công của Admin
    try {
      const mailPromise = sendOrderNotification(order);
      if (typeof vercelWaitUntil === 'function') {
        vercelWaitUntil(mailPromise);
      }
    } catch (mailErr) {
      console.error('Lỗi gửi mail đơn hàng admin:', mailErr);
    }

    return res.json({
      ok: true,
      message: 'Đã tạo và lưu đơn hàng thủ công thành công!',
      orderId: order.id,
      order
    });

  } catch (err) {
    console.error('Lỗi khi Admin tạo đơn hàng thủ công:', err);
    return res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi tạo đơn: ' + err.message });
  }
}

// Endpoint riêng cho Admin tạo đơn từ giao diện quản trị
app.post('/api/admin/orders', requireAdmin, async (req, res) => {
  return handleCreateManualOrder(req, res);
});

// Endpoint đặt hàng chính cho khách hàng trên website
app.post('/api/orders', async (req, res) => {
  const cookies = parseCookies(req);
  const token = cookies.admin_token;
  const expectedToken = crypto.createHmac('sha256', SESSION_SECRET).update('admin').digest('hex');
  const isAdmin = (token === expectedToken);

  // Chỉ coi là đơn Admin thủ công nếu yêu cầu có cờ isManualOrder rõ ràng
  if (isAdmin && req.body && req.body.isManualOrder) {
    return handleCreateManualOrder(req, res);
  }

  // Toàn bộ các yêu cầu còn lại (kể cả Admin đang thử đặt đơn trên website bán lẻ)
  // ĐỀU ĐƯỢC XỬ LÝ THEO LUỒNG ĐƠN KHÁCH HÀNG: Trạng thái "Chờ xác nhận", có gửi email!

  // ─── CHỐNG SPAM ─────────────────────────────────────────────────────────────
  // Cảnh báo khi đặt đơn trong 2 phút qua.
  // Khoá 24 giờ khi đặt >= 5 đơn trong 5 phút.
  // Nhận dạng theo: visitorId > deviceId > IP > browserFingerprint
  // Trên Vercel: mọi trạng thái lưu trong bảng visitor_activity (DB bền vững).
  // Local:       dùng RAM Map (server không restart giữa request).
  // ─────────────────────────────────────────────────────────────────────────────
  const deviceId    = req.headers['x-device-id'] || 'unknown-device';
  const ip          = extractCleanIp(req) || req.ip || 'unknown-ip';
  const fingerprint = req.headers['x-browser-fingerprint'] || 'unknown-fp';
  const visitorId   = req.headers['x-visitor-id']
    || req.body?.visitorId
    || req.headers['visitor-id']
    || req.body?.visitor_id
    || ('dev_' + deviceId);   // fallback: dùng deviceId nếu không có visitorId
  const now = Date.now();

  // ── 1. Lấy trạng thái block / attempts ──────────────────────────────────────
  let blockEntry = null;
  let attempts   = [];  // mảng timestamp (ms) các lần đặt trong 5 phút qua

  if (IS_VERCEL) {
    // Trên Vercel: query DB theo mọi định danh để tránh bỏ sót khi visitorId khác nhau
    try {
      const { rows } = await sql`
        SELECT * FROM visitor_activity
        WHERE visitor_id   = ${visitorId}
           OR device_id    = ${deviceId}
           OR ip           = ${ip}
           OR fingerprint  = ${fingerprint}
        ORDER BY lock_until DESC
        LIMIT 1
      `;
      if (rows.length > 0) {
        blockEntry = rows[0];
        const raw = blockEntry.attempts;
        attempts  = Array.isArray(raw) ? raw : (typeof raw === 'string' ? JSON.parse(raw) : []);
      }
    } catch (err) {
      console.error('Lỗi truy vấn visitor_activity:', err);
    }
  } else {
    // Local: dùng RAM Map (deviceId là khoá chính)
    attempts = deviceOrderAttempts.get(deviceId) || [];
  }

  // ── 2. Kiểm tra đang bị khoá không ─────────────────────────────────────────
  const dbLockUntil     = blockEntry ? Number(blockEntry.lock_until) : 0;
  const ramLockUntil    = Math.max(
    blockedDevices.get(deviceId)    || 0,
    blockedDevices.get(ip)          || 0,
    blockedDevices.get(fingerprint) || 0
  );
  const lockUntil = Math.max(dbLockUntil, ramLockUntil);

  if (lockUntil && now < lockUntil) {
    const remainingMin = Math.ceil((lockUntil - now) / 60000);
    let remainingStr;
    if (remainingMin >= 60) {
      const h = Math.floor(remainingMin / 60);
      const m = remainingMin % 60;
      remainingStr = `${h} giờ${m > 0 ? ` ${m} phút` : ''}`;
    } else {
      remainingStr = `${remainingMin} phút`;
    }
    return res.status(429).json({
      ok: false,
      message: `Thiết bị của bạn đã bị tạm khóa do phát hiện spam đặt hàng. Vui lòng quay lại sau ${remainingStr}.`
    });
  }

  // ── 3. Kiểm tra cảnh báo (đã đặt trong 2 phút qua) ─────────────────────────
  const recentAttempts = attempts.filter(t => t > now - 300000); // chỉ giữ trong 5 phút
  const hasOrderInTwoMin = recentAttempts.some(t => t > now - 120000);

  const { customer, phone, address, note, items, force } = req.body || {};

  if (hasOrderInTwoMin && !force) {
    return res.json({
      ok: false,
      requireConfirmation: true,
      message: 'Hệ thống ghi nhận bạn đã có đơn đặt trong 2 phút qua. Bạn có muốn tiếp tục đặt không?'
    });
  }

  // ── 4. Ghi nhận lần đặt mới ─────────────────────────────────────────────────
  const updatedAttempts = [...recentAttempts, now];
  const currentCount    = updatedAttempts.length;

  if (!IS_VERCEL) {
    // Local: cập nhật RAM Map cho cả deviceId, IP và fingerprint
    deviceOrderAttempts.set(deviceId,    updatedAttempts);
    deviceOrderAttempts.set(ip,          [...(deviceOrderAttempts.get(ip) || []).filter(t => t > now - 300000), now]);
    deviceOrderAttempts.set(fingerprint, [...(deviceOrderAttempts.get(fingerprint) || []).filter(t => t > now - 300000), now]);
  }

  // ── 5. Khoá nếu đủ 5 lần trong 5 phút ──────────────────────────────────────
  if (currentCount >= 5) {
    const lockTime = now + 86400000; // Khoá 24 giờ

    // Cập nhật RAM Map (dùng cho local và để check nhanh ngay trong session)
    blockedDevices.set(deviceId,    lockTime);
    blockedDevices.set(ip,          lockTime);
    blockedDevices.set(fingerprint, lockTime);

    if (IS_VERCEL) {
      try {
        await sql`
          INSERT INTO visitor_activity
            (visitor_id, device_id, ip, fingerprint, lock_until, attempts, count, status, last_time)
          VALUES
            (${visitorId}, ${deviceId}, ${ip}, ${fingerprint},
             ${lockTime}, ${JSON.stringify(updatedAttempts)}, ${currentCount}, 'Spam', NOW())
          ON CONFLICT (visitor_id) DO UPDATE SET
            device_id   = EXCLUDED.device_id,
            ip          = EXCLUDED.ip,
            fingerprint = EXCLUDED.fingerprint,
            lock_until  = EXCLUDED.lock_until,
            attempts    = EXCLUDED.attempts,
            count       = EXCLUDED.count,
            status      = EXCLUDED.status,
            last_time   = NOW()
        `;
      } catch (err) {
        console.error('Lỗi lưu spam lock lên DB:', err);
      }
    } else {
      // Local: cập nhật danh sách spam_devices
      let entry = spamDevices.find(e => e.fingerprint === fingerprint || e.ip === ip || e.deviceId === deviceId);
      if (!entry) {
        entry = { deviceId, fingerprint, ip, count: 0, time: '', status: 'Spam' };
        spamDevices.push(entry);
      }
      entry.count     = currentCount;
      entry.lockUntil = lockTime;
      entry.time      = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
      entry.status    = 'Spam';
      try { await saveSpamDevices(spamDevices); } catch (err) { console.error('Lỗi lưu spam_devices:', err); }
    }

    return res.status(429).json({
      ok: false,
      message: 'Phát hiện hành vi spam đặt hàng liên tục. Thiết bị của bạn đã bị tạm khóa 24 giờ.'
    });
  }

  // ── 6. Ghi nhận hoạt động hợp lệ (để đếm lần sau) ──────────────────────────
  if (IS_VERCEL) {
    try {
      await sql`
        INSERT INTO visitor_activity
          (visitor_id, device_id, ip, fingerprint, lock_until, attempts, count, status, last_time)
        VALUES
          (${visitorId}, ${deviceId}, ${ip}, ${fingerprint},
           0, ${JSON.stringify(updatedAttempts)}, ${currentCount}, 'Normal', NOW())
        ON CONFLICT (visitor_id) DO UPDATE SET
          device_id   = EXCLUDED.device_id,
          ip          = EXCLUDED.ip,
          fingerprint = EXCLUDED.fingerprint,
          lock_until  = LEAST(visitor_activity.lock_until, EXCLUDED.lock_until),
          attempts    = EXCLUDED.attempts,
          count       = EXCLUDED.count,
          status      = CASE WHEN visitor_activity.lock_until > ${now}
                             THEN visitor_activity.status
                             ELSE EXCLUDED.status END,
          last_time   = NOW()
      `;
    } catch (err) {
      console.error('Lỗi cập nhật visitor activity:', err);
    }
  }


  const cName = String(customer || '').trim().slice(0, 50);
  const cPhone = String(phone || '').trim().slice(0, 15);
  const cAddress = String(address || '').trim().slice(0, 200);
  const cNote = String(note || '').trim().slice(0, 300);

  if (!cName || cName.length < 2) return res.status(400).json({ ok: false, message: 'Họ tên phải từ 2–50 ký tự.' });
  if (!cPhone || !/^[0-9]{9,15}$/.test(cPhone)) return res.status(400).json({ ok: false, message: 'Số điện thoại phải gồm 9–15 chữ số.' });
  if (!cAddress || cAddress.length < 5) return res.status(400).json({ ok: false, message: 'Địa chỉ phải từ 5–200 ký tự.' });
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ ok: false, message: 'Giỏ hàng trống.' });
  }

  // Tự tra lại giá & tên sản phẩm từ dữ liệu trên server (không tin dữ liệu giá gửi từ client)
  const orderItems = [];
  for (const raw of items) {
    const ma = String((raw && raw.ma) || '').trim();
    const qtyNum = parseInt(raw && raw.qty, 10);
    const qty = Number.isFinite(qtyNum) ? qtyNum : 0;
    const product = products.find((p) => p.ma === ma);
    if (!product || qty <= 0) continue;
    orderItems.push({
      ma: product.ma,
      ten: product.ten,
      gia: product.gia || 0,
      donvi: product.donvi || '',
      qty,
    });
  }

  if (orderItems.length === 0) {
    return res.status(400).json({ ok: false, message: 'Không có sản phẩm hợp lệ trong giỏ hàng.' });
  }

  const total = orderItems.reduce((s, x) => s + x.gia * x.qty, 0);
  const isFreeShipping = total >= 300000;
  const order = {
    id: 'DH' + Date.now().toString().slice(-8),
    createdAt: new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }),
    customer: cName,
    phone: cPhone,
    address: cAddress,
    note: cNote,
    items: orderItems,
    total,
    freeShipping: isFreeShipping,
    status: 'Chờ xác nhận',
    deviceId, // Lưu ID thiết bị
    visitorId,
  };

  orders.unshift(order);
  try {
    if (IS_VERCEL) {
      await sql`
        INSERT INTO orders (id, created_at, customer, phone, address, note, items, total, status, device_id, visitor_id)
        VALUES (${order.id}, ${order.createdAt}, ${order.customer}, ${order.phone}, ${order.address}, ${order.note}, ${JSON.stringify(order.items)}, ${order.total}, ${order.status}, ${order.deviceId}, ${visitorId})
      `;
    } else {
      await saveOrders(orders);
    }
    await broadcastUpdate('orders_updated');
  } catch (err) {
    console.error('Lỗi lưu đơn hàng:', err);
    return res.status(500).json({ ok: false, message: 'Lỗi lưu đơn hàng, vui lòng thử lại.' });
  }

  // Phản hồi cho khách hàng ngay lập tức sau khi lưu đơn thành công (chỉ mất ~50-150ms)
  res.json({
    ok: true,
    order,
    warning: hasOrderInTwoMin ? 'Hệ thống ghi nhận bạn đã có đơn đặt trong 2 phút qua. Đơn này vẫn được gửi đi thành công!' : undefined
  });

  // Gửi mail thông báo không đồng bộ trong nền — hoàn toàn không chặn hoặc làm chậm khách hàng
  try {
    const mailPromise = sendOrderNotification(order);
    if (typeof vercelWaitUntil === 'function') {
      vercelWaitUntil(mailPromise);
    }
  } catch (mailErr) {
    console.error('Lỗi khi kích hoạt gửi mail nền:', mailErr);
  }
});

// =====================================================================
// ĐĂNG NHẬP / ĐĂNG XUẤT ADMIN
// =====================================================================

app.post('/api/admin/login', loginLimiter, (req, res) => {
  const { password } = req.body || {};
  if (password && timingSafeEqualStr(password, ADMIN_PASSWORD)) {
    const token = crypto.createHmac('sha256', SESSION_SECRET).update('admin').digest('hex');
    const isSecure = IS_VERCEL || process.env.NODE_ENV === 'production' || req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie('admin_token', token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: !!isSecure,
      path: '/',
      maxAge: 1000 * 60 * 60 * 8, // 8 giờ
    });
    return res.json({ ok: true });
  }
  return res.status(401).json({ ok: false, message: 'Sai mật khẩu.' });
});

app.post('/api/admin/logout', (req, res) => {
  res.clearCookie('admin_token');
  res.json({ ok: true });
});

app.get('/api/admin/me', (req, res) => {
  const cookies = parseCookies(req);
  const token = cookies.admin_token;
  const expectedToken = crypto.createHmac('sha256', SESSION_SECRET).update('admin').digest('hex');
  const authenticated = token === expectedToken;

  if (IS_VERCEL && !authenticated) {
    console.warn('⚠️  Session check failed - cookie missing or invalid');
    console.warn('  Headers cookie:', req.headers.cookie ? '(present)' : '(missing)');
  }

  res.json({ authenticated });
});

// =====================================================================
// API QUẢN TRỊ (yêu cầu đăng nhập)
// =====================================================================

app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  if (IS_VERCEL) {
    try {
      const { rows } = await sql`SELECT * FROM orders ORDER BY created_at DESC`;
      const freshOrders = rows.map(r => ({
        id: r.id,
        createdAt: r.created_at,
        customer: r.customer,
        phone: r.phone,
        address: r.address,
        note: r.note,
        items: typeof r.items === 'string' ? JSON.parse(r.items) : r.items,
        total: Number(r.total),
        status: r.status,
        deviceId: r.device_id,
        visitorId: r.visitor_id
      }));
      orders = freshOrders;
      return res.json(freshOrders);
    } catch (err) {
      console.error('Lỗi tải danh sách đơn từ DB:', err);
      return res.status(500).json({ ok: false, message: 'Lỗi tải danh sách đơn.' });
    }
  }
  // Fallback: trả về từ RAM, sort mới nhất lên trên
  const sorted = orders.slice().sort((a, b) => {
    const da = a.createdAt ? new Date(a.createdAt) : new Date(0);
    const db = b.createdAt ? new Date(b.createdAt) : new Date(0);
    return db - da;
  });
  res.json(sorted);
});

// Endpoint kiểm tra kết nối email cho quản trị viên
app.get('/api/admin/test-email', requireAdmin, async (req, res) => {
  const result = await testEmailConnection();
  res.json(result);
});

const ALLOWED_STATUS = ['Chờ xác nhận', 'Đã xác nhận', 'Đã huỷ'];

app.put('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const { status, customer, phone, address, note, items, shippingFee } = req.body || {};
  if (status && !ALLOWED_STATUS.includes(status)) {
    return res.status(400).json({ ok: false, message: 'Trạng thái không hợp lệ.' });
  }

  let order = orders.find((o) => o.id === req.params.id);
  if (!order && IS_VERCEL) {
    try {
      const { rows } = await sql`SELECT * FROM orders WHERE id = ${req.params.id}`;
      if (rows.length > 0) {
        const r = rows[0];
        order = {
          id: r.id,
          createdAt: r.created_at,
          customer: r.customer,
          phone: r.phone,
          address: r.address,
          note: r.note,
          items: typeof r.items === 'string' ? JSON.parse(r.items) : r.items,
          total: Number(r.total),
          status: r.status,
          deviceId: r.device_id,
          visitorId: r.visitor_id
        };
        orders.push(order);
      }
    } catch (e) {
      console.error('Lỗi tìm đơn hàng từ DB:', e);
    }
  }

  if (!order) return res.status(404).json({ ok: false, message: 'Không tìm thấy đơn hàng.' });

  const isContentEdit = (customer !== undefined || phone !== undefined || address !== undefined || note !== undefined || items !== undefined || shippingFee !== undefined);

  // Chỉ cho phép sửa nội dung nếu đơn hàng đang ở trạng thái 'Chờ xác nhận'
  if (isContentEdit && order.status !== 'Chờ xác nhận') {
    return res.status(400).json({ ok: false, message: 'Chỉ có thể chỉnh sửa nội dung đơn hàng khi ở trạng thái Chờ xác nhận.' });
  }

  if (customer !== undefined) {
    const cName = String(customer).trim();
    if (!cName) return res.status(400).json({ ok: false, message: 'Tên khách hàng không được để trống.' });
    order.customer = cName;
  }
  if (phone !== undefined) {
    const cPhone = String(phone).trim();
    if (!cPhone) return res.status(400).json({ ok: false, message: 'Số điện thoại không được để trống.' });
    order.phone = cPhone;
  }
  if (address !== undefined) {
    order.address = String(address).trim();
  }
  if (note !== undefined) {
    order.note = String(note).trim();
  }

  if (items !== undefined) {
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ ok: false, message: 'Đơn hàng phải có ít nhất 1 sản phẩm.' });
    }
    const orderItems = [];
    for (const raw of items) {
      const productId = String(raw.productId || raw.ma || '').trim();
      const sku = String(raw.sku || raw.ma || '').trim();
      const name = String(raw.name || raw.ten || '').trim();
      const quantity = parseFloat(raw.quantity !== undefined ? raw.quantity : (raw.qty !== undefined ? raw.qty : 0));
      const unitPrice = parseFloat(raw.unitPrice !== undefined ? raw.unitPrice : (raw.gia !== undefined ? raw.gia : 0));
      const itemNote = String(raw.note || '').trim();
      const donvi = String(raw.donvi || '').trim();

      if (!productId || quantity <= 0) continue;

      orderItems.push({
        productId,
        sku,
        name,
        quantity,
        unitPrice,
        note: itemNote,
        ma: productId,
        ten: name,
        qty: quantity,
        gia: unitPrice,
        donvi
      });
    }
    if (orderItems.length === 0) {
      return res.status(400).json({ ok: false, message: 'Danh sách sản phẩm không hợp lệ.' });
    }
    order.items = orderItems;
  }

  if (shippingFee !== undefined) {
    order.shippingFee = parseFloat(shippingFee || 0);
  }

  if (items !== undefined || shippingFee !== undefined) {
    const sFee = parseFloat(order.shippingFee || 0);
    const itemsTotal = (order.items || []).reduce((sum, x) => sum + (parseFloat(x.unitPrice !== undefined ? x.unitPrice : x.gia) || 0) * (parseFloat(x.quantity !== undefined ? x.quantity : x.qty) || 0), 0);
    order.total = itemsTotal + sFee;
    order.freeShipping = itemsTotal >= 300000;
  }

  const prevStatus = order.status;
  if (status) {
    order.status = status;
  }

  try {
    if (IS_VERCEL) {
      await sql`
        UPDATE orders SET
          customer = ${order.customer},
          phone = ${order.phone},
          address = ${order.address},
          note = ${order.note},
          items = ${JSON.stringify(order.items)},
          total = ${order.total},
          status = ${order.status}
        WHERE id = ${req.params.id}
      `;
    } else {
      await saveOrders(orders);
    }

    // Cập nhật tồn kho khi trạng thái đơn hàng thay đổi
    // 1. Từ chưa xác nhận (Chờ xác nhận / Đã huỷ) sang "Đã xác nhận": TRỪ tồn kho
    if (prevStatus !== 'Đã xác nhận' && order.status === 'Đã xác nhận') {
      let productsList = [...products];
      if (IS_VERCEL) {
        try {
          const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
          if (rows.length > 0) productsList = JSON.parse(rows[0].value);
        } catch (e) { /* bỏ qua */ }
      }
      let updatedCount = 0;
      for (const item of (order.items || [])) {
        const targetNorm = normalizeProductCode(item.ma || item.sku || item.productId);
        if (!targetNorm) continue;
        const prod = productsList.find(p => normalizeProductCode(p.ma) === targetNorm);
        if (prod) {
          const qty = parseFloat(item.quantity !== undefined ? item.quantity : (item.qty || 0)) || 0;
          prod.stock = parseFloat(prod.stock || 0) - qty;
          prod.updatedAt = Date.now();
          updatedCount++;
        }
      }
      if (updatedCount > 0) {
        products = productsList;
        await Promise.all([
          saveProducts(productsList),
          broadcastUpdate('products_updated')
        ]);
      }
    }
    // 2. Từ "Đã xác nhận" sang trạng thái khác (Đã huỷ / Chờ xác nhận): CỘNG LẠI tồn kho
    else if (prevStatus === 'Đã xác nhận' && order.status !== 'Đã xác nhận') {
      let productsList = [...products];
      if (IS_VERCEL) {
        try {
          const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
          if (rows.length > 0) productsList = JSON.parse(rows[0].value);
        } catch (e) { /* bỏ qua */ }
      }
      let updatedCount = 0;
      for (const item of (order.items || [])) {
        const targetNorm = normalizeProductCode(item.ma || item.sku || item.productId);
        if (!targetNorm) continue;
        const prod = productsList.find(p => normalizeProductCode(p.ma) === targetNorm);
        if (prod) {
          const qty = parseFloat(item.quantity !== undefined ? item.quantity : (item.qty || 0)) || 0;
          prod.stock = parseFloat(prod.stock || 0) + qty;
          prod.updatedAt = Date.now();
          updatedCount++;
        }
      }
      if (updatedCount > 0) {
        products = productsList;
        await Promise.all([
          saveProducts(productsList),
          broadcastUpdate('products_updated')
        ]);
      }
    }

    // Broadcast cập nhật ngầm không chặn response
    try {
      const bPromise = broadcastUpdate('orders_updated');
      if (typeof vercelWaitUntil === 'function') {
        vercelWaitUntil(bPromise);
      }
    } catch (e) {}

    return res.json({ ok: true, message: 'Đã cập nhật đơn hàng thành công!', order });
  } catch (err) {
    console.error('Lỗi cập nhật đơn hàng:', err);
    return res.status(500).json({ ok: false, message: 'Lỗi lưu dữ liệu.' });
  }
});

app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  let order = orders.find((o) => o.id === req.params.id);
  if (!order && IS_VERCEL) {
    try {
      const { rows } = await sql`SELECT * FROM orders WHERE id = ${req.params.id}`;
      if (rows.length > 0) {
        order = rows[0];
      }
    } catch (e) {}
  }
  if (!order) return res.status(404).json({ ok: false, message: 'Không tìm thấy đơn hàng.' });
  if (order.status !== 'Đã huỷ') {
    return res.status(400).json({ ok: false, message: 'Chỉ có thể xoá đơn hàng đã huỷ.' });
  }
  const idx = orders.findIndex((o) => o.id === req.params.id);
  if (idx !== -1) orders.splice(idx, 1);
  try {
    if (IS_VERCEL) {
      await sql`DELETE FROM orders WHERE id = ${req.params.id}`;
    } else {
      await saveOrders(orders);
    }
    await broadcastUpdate('orders_updated');
  } catch (err) {
    return res.status(500).json({ ok: false, message: 'Lỗi lưu dữ liệu.' });
  }
  res.json({ ok: true });
});

// Xóa TẤT CẢ đơn hàng đã huỷ
app.delete('/api/admin/orders-cancelled/all', requireAdmin, async (req, res) => {
  if (IS_VERCEL) {
    try {
      await sql`DELETE FROM orders WHERE status = 'Đã huỷ'`;
      orders = orders.filter((o) => o.status !== 'Đã huỷ');
      await broadcastUpdate('orders_updated');
      return res.json({ ok: true, message: 'Đã xóa tất cả đơn hàng đã hủy.' });
    } catch (err) {
      return res.status(500).json({ ok: false, message: 'Lỗi xóa đơn hàng từ DB.' });
    }
  }
  const before = orders.length;
  orders = orders.filter((o) => o.status !== 'Đã huỷ');
  const deleted = before - orders.length;
  if (deleted === 0) {
    return res.json({ ok: true, deleted: 0, message: 'Không có đơn hàng đã huỷ nào.' });
  }
  try {
    await saveOrders(orders);
    await broadcastUpdate('orders_updated');
  } catch (err) {
    return res.status(500).json({ ok: false, message: 'Lỗi lưu dữ liệu.' });
  }
  res.json({ ok: true, deleted });
});

// =====================================================================
// MODULE TRẢ HÀNG (RETURNS MANAGEMENT)
// Chỉ cho phép trả theo các hoá đơn "Đã xác nhận"
// =====================================================================

app.get('/api/admin/returns', requireAdmin, async (req, res) => {
  try {
    if (IS_VERCEL) {
      try {
        const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'order_returns'`;
        if (rows.length > 0 && rows[0].value) {
          orderReturns = JSON.parse(rows[0].value);
        }
      } catch (e) {
        console.warn('Lỗi đọc order_returns từ DB:', e.message);
      }
    }
    const sorted = (orderReturns || []).slice().sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    res.json({ ok: true, returns: sorted });
  } catch (err) {
    console.error('Lỗi lấy danh sách phiếu trả:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi lấy danh sách phiếu trả.' });
  }
});

app.post('/api/admin/returns', requireAdmin, async (req, res) => {
  try {
    const { orderId, items, reason, note, restock = true } = req.body || {};
    if (!orderId) {
      return res.status(400).json({ ok: false, message: 'Vui lòng chọn mã đơn hàng cần trả.' });
    }

    // 1. Tìm đơn hàng
    let order = orders.find(o => o.id === orderId);
    if (!order && IS_VERCEL) {
      try {
        const { rows } = await sql`SELECT * FROM orders WHERE id = ${orderId}`;
        if (rows.length > 0) {
          const r = rows[0];
          order = {
            id: r.id,
            createdAt: r.created_at,
            customer: r.customer,
            phone: r.phone,
            address: r.address,
            items: typeof r.items === 'string' ? JSON.parse(r.items) : r.items,
            total: Number(r.total),
            status: r.status
          };
        }
      } catch (e) {}
    }

    if (!order) {
      return res.status(404).json({ ok: false, message: 'Không tìm thấy đơn hàng gốc.' });
    }

    // 2. RÀNG BUỘC NGHIỆP VỤ BẮT BUỘC: Chỉ cho phép trả theo hoá đơn "Đã xác nhận"
    if (order.status !== 'Đã xác nhận') {
      return res.status(400).json({
        ok: false,
        message: `Chỉ cho phép trả hàng theo các hoá đơn "Đã xác nhận". Đơn hàng này đang ở trạng thái "${order.status}".`
      });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ ok: false, message: 'Vui lòng chọn ít nhất một sản phẩm cần trả.' });
    }

    // 3. Tính toán số lượng đã trả trước đây của từng sản phẩm trong đơn này
    const currentReturns = orderReturns || [];
    const prevReturnedQtyByCode = {};
    currentReturns.filter(r => r.orderId === orderId).forEach(ret => {
      (ret.items || []).forEach(it => {
        const c = normalizeProductCode(it.ma || it.sku || it.productId);
        if (c) prevReturnedQtyByCode[c] = (prevReturnedQtyByCode[c] || 0) + (Number(it.returnQty) || 0);
      });
    });

    // 4. Kiểm tra từng mặt hàng cần trả
    const validReturnItems = [];
    let totalRefund = 0;

    for (const it of items) {
      const returnQty = parseFloat(it.returnQty || 0);
      if (returnQty <= 0) continue;

      const codeNorm = normalizeProductCode(it.ma || it.sku || it.productId);
      const originalItem = (order.items || []).find(oi => normalizeProductCode(oi.ma || oi.sku || oi.productId) === codeNorm);
      if (!originalItem) {
        return res.status(400).json({ ok: false, message: `Sản phẩm ${it.ma || it.ten} không thuộc đơn hàng này.` });
      }

      const origQty = parseFloat(originalItem.quantity !== undefined ? originalItem.quantity : (originalItem.qty || 0)) || 0;
      const alreadyReturned = prevReturnedQtyByCode[codeNorm] || 0;
      const maxCanReturn = Math.max(0, origQty - alreadyReturned);

      if (returnQty > maxCanReturn) {
        return res.status(400).json({
          ok: false,
          message: `Sản phẩm "${originalItem.ten || originalItem.name || it.ma}" chỉ còn có thể trả tối đa ${maxCanReturn} (Đã mua: ${origQty}, đã trả: ${alreadyReturned}).`
        });
      }

      const unitPrice = parseFloat(originalItem.unitPrice !== undefined ? originalItem.unitPrice : (originalItem.gia || 0)) || 0;
      const subtotalRefund = Math.round(returnQty * unitPrice);
      totalRefund += subtotalRefund;

      validReturnItems.push({
        ma: originalItem.ma || originalItem.productId || originalItem.sku || it.ma,
        ten: originalItem.ten || originalItem.name || it.ten || '',
        donvi: originalItem.donvi || originalItem.unit || it.donvi || '',
        unitPrice: unitPrice,
        purchasedQty: origQty,
        previouslyReturnedQty: alreadyReturned,
        returnQty: returnQty,
        returnTotal: subtotalRefund
      });
    }

    if (validReturnItems.length === 0) {
      return res.status(400).json({ ok: false, message: 'Số lượng sản phẩm trả phải lớn hơn 0.' });
    }

    // 5. Cập nhật tồn kho nếu chọn hoàn kho
    if (restock) {
      let productsList = [...products];
      if (IS_VERCEL) {
        try {
          const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
          if (rows.length > 0 && rows[0].value) productsList = JSON.parse(rows[0].value);
        } catch (e) {}
      }

      let updatedCount = 0;
      for (const retItem of validReturnItems) {
        const norm = normalizeProductCode(retItem.ma);
        const prod = productsList.find(p => normalizeProductCode(p.ma) === norm);
        if (prod) {
          prod.stock = parseFloat(prod.stock || 0) + retItem.returnQty;
          prod.updatedAt = Date.now();
          updatedCount++;
        }
      }

      if (updatedCount > 0) {
        products = productsList;
        await Promise.all([
          saveProducts(productsList),
          broadcastUpdate('products_updated')
        ]);
      }
    }

    // 6. Tạo mã phiếu và lưu trữ
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const dateStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${now.getFullYear()}`;
    const returnId = 'TH' + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + Math.floor(1000 + Math.random() * 9000);

    const newReturnSlip = {
      id: returnId,
      orderId: order.id,
      customer: order.customer || '',
      phone: order.phone || '',
      address: order.address || '',
      createdAt: dateStr,
      timestamp: Date.now(),
      items: validReturnItems,
      totalRefund,
      reason: String(reason || 'Khách đổi ý').trim(),
      restock: Boolean(restock),
      note: String(note || '').trim()
    };

    orderReturns.unshift(newReturnSlip);
    await saveOrderReturns(orderReturns);

    res.json({ ok: true, returnSlip: newReturnSlip });
  } catch (err) {
    console.error('Lỗi xử lý tạo phiếu trả hàng:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi tạo phiếu trả hàng: ' + err.message });
  }
});

app.delete('/api/admin/returns/:id', requireAdmin, async (req, res) => {
  try {
    const returnId = req.params.id;
    const idx = orderReturns.findIndex(r => r.id === returnId);
    if (idx === -1) {
      return res.status(404).json({ ok: false, message: 'Không tìm thấy phiếu trả hàng.' });
    }

    const retSlip = orderReturns[idx];

    // Nếu phiếu từng được hoàn kho, hoàn tác trừ lại số lượng tồn
    if (retSlip.restock && Array.isArray(retSlip.items)) {
      let productsList = [...products];
      if (IS_VERCEL) {
        try {
          const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
          if (rows.length > 0 && rows[0].value) productsList = JSON.parse(rows[0].value);
        } catch (e) {}
      }

      let updatedCount = 0;
      for (const it of retSlip.items) {
        const norm = normalizeProductCode(it.ma);
        const prod = productsList.find(p => normalizeProductCode(p.ma) === norm);
        if (prod) {
          prod.stock = Math.max(0, parseFloat(prod.stock || 0) - (Number(it.returnQty) || 0));
          prod.updatedAt = Date.now();
          updatedCount++;
        }
      }

      if (updatedCount > 0) {
        products = productsList;
        await Promise.all([
          saveProducts(productsList),
          broadcastUpdate('products_updated')
        ]);
      }
    }

    orderReturns.splice(idx, 1);
    await saveOrderReturns(orderReturns);

    res.json({ ok: true, message: 'Đã xóa phiếu trả hàng thành công.' });
  } catch (err) {
    console.error('Lỗi xóa phiếu trả hàng:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi xóa phiếu trả hàng.' });
  }
});


app.patch('/api/products/bestseller', requireAdmin, async (req, res) => {
  try {
    const { id, isBestSeller } = req.body || {};
    if (!id) {
      return res.status(400).json({ ok: false, message: 'Thiếu thông tin mã sản phẩm (id).' });
    }

    let productsList;

    if (IS_VERCEL) {
      // Trên Vercel: products nằm trong Postgres (app_settings), không phải file
      try {
        const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
        productsList = rows.length > 0 ? JSON.parse(rows[0].value) : [];
      } catch (err) {
        console.error('Lỗi đọc products từ DB:', err);
        return res.status(500).json({ ok: false, message: 'Lỗi đọc dữ liệu sản phẩm.' });
      }
    } else {
      const raw = await fsp.readFile(PRODUCTS_FILE, 'utf8');
      productsList = JSON.parse(raw || '[]');
    }

    const product = productsList.find(p => p.ma === id);
    if (!product) {
      return res.status(404).json({ ok: false, message: 'Không tìm thấy sản phẩm.' });
    }

    product.isBestSeller = !!isBestSeller;

    // Cập nhật cả cache RAM 'products'
    const cachedProduct = products.find(p => p.ma === id);
    if (cachedProduct) {
      cachedProduct.isBestSeller = !!isBestSeller;
    }

    // saveProducts tự biết ghi vào DB (Vercel) hay file (local)
    await saveProducts(productsList);
    await broadcastUpdate('products_updated');

    res.json({ ok: true, message: 'Cập nhật sản phẩm bán chạy thành công.' });
  } catch (err) {
    console.error('Lỗi khi cập nhật bestseller:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi cập nhật sản phẩm bán chạy.' });
  }
});

app.post('/api/admin/products', requireAdmin, upload.single('image'), async (req, res) => {
  const { ma, ten, gia, donvi, loai, trangthai } = req.body || {};
  const cleanMa = String(ma || '').trim();
  const cleanTen = String(ten || '').trim();

  if (!cleanMa) return res.status(400).json({ ok: false, message: 'Vui lòng nhập mã sản phẩm.' });
  if (!cleanTen) return res.status(400).json({ ok: false, message: 'Vui lòng nhập tên sản phẩm.' });

  let productsList = products;
  if (IS_VERCEL) {
    try {
      const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
      if (rows.length > 0) productsList = JSON.parse(rows[0].value);
    } catch (err) {
      console.error('Lỗi đọc products từ DB trong POST /api/admin/products:', err);
    }
  }

  if (productsList.some((p) => p.ma === cleanMa)) {
    return res.status(409).json({ ok: false, message: 'Mã sản phẩm đã tồn tại.' });
  }

  const { enableUpsell, upsellCriteria, upsellProducts, cost_price, display_name } = req.body || {};
  let parsedUpsellProducts = [];
  if (upsellProducts) {
    try {
      parsedUpsellProducts = typeof upsellProducts === 'string' ? JSON.parse(upsellProducts) : upsellProducts;
    } catch (e) {
      parsedUpsellProducts = String(upsellProducts).split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  if (!Array.isArray(parsedUpsellProducts)) parsedUpsellProducts = [];

  const product = {
    stt: productsList.length + 1,
    ma: cleanMa,
    ten: cleanTen,
    display_name: String(display_name || '').trim(),
    gia: parseInt(gia, 10) || 0,
    cost_price: parseInt(cost_price, 10) || 0,
    donvi: String(donvi || '').trim(),
    loai: String(loai || 'Hàng hóa thường').trim(),
    trangthai: String(trangthai || 'Đang theo dõi').trim(),
    enableUpsell: enableUpsell === undefined ? true : (enableUpsell === true || enableUpsell === 'true' || enableUpsell === '1'),
    upsellCriteria: String(upsellCriteria || '').trim(),
    upsellProducts: parsedUpsellProducts,
  };

  product.updatedAt = Date.now();
  if (req.file) {
    const ext = path.extname(req.file.originalname).toLowerCase();
    const safeCode = cleanMa.replace(/[\\\/:*?"<>|]/g, '_');
    const filename = safeCode + ext;
    try {
      product.image = await uploadImageFile({ ...req.file, filename }, 'products');
      product.updatedAt = Date.now();
      console.log(`✅ Đã upload ảnh sản phẩm: ${filename}`);
    } catch (err) {
      console.error('Lỗi upload ảnh:', err);
      return res.status(500).json({ ok: false, message: 'Lỗi upload ảnh: ' + err.message });
    }
  }

  productsList.push(product);
  if (IS_VERCEL) products = productsList;

  try {
    await saveProducts(productsList);
    await ensureProductTypes([product.loai]);
    await broadcastUpdate('products_updated');
  } catch (err) {
    return res.status(500).json({ ok: false, message: 'Lỗi lưu dữ liệu.' });
  }
  res.json({ ok: true, product });
});

// Route chuyên dụng để sửa sản phẩm - đọc mã SP từ query param tránh vấn đề dấu / trong URL
app.put('/api/admin/products/update', requireAdmin, upload.single('image'), async (req, res) => {
  const maParam = req.query.ma;

  let productsList = products;
  if (IS_VERCEL) {
    try {
      const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
      if (rows.length > 0) productsList = JSON.parse(rows[0].value);
    } catch (err) {
      console.error('Lỗi đọc products từ DB trong PUT /api/admin/products/update:', err);
    }
  }

  const product = productsList.find((p) => p.ma === maParam);
  if (!product) return res.status(404).json({ ok: false, message: 'Không tìm thấy sản phẩm.' });

  const { ten, display_name, gia, cost_price, donvi, loai, trangthai, enableUpsell, upsellCriteria, upsellProducts, removeImage } = req.body || {};
  // Khóa không cho chỉnh sửa Tên gốc nhập kho khi cập nhật sản phẩm (chỉ giữ tên gốc ban đầu)
  if (!product.ten && ten !== undefined && String(ten).trim()) {
    product.ten = String(ten).trim();
  }
  if (display_name !== undefined) product.display_name = String(display_name || '').trim();
  if (gia !== undefined && gia !== null && String(gia).trim() !== '') {
    product.gia = Math.round(parseFloat(gia)) || 0;
  }
  if (cost_price !== undefined && cost_price !== null && String(cost_price).trim() !== '') {
    product.cost_price = Math.round(parseFloat(cost_price)) || 0;
  }
  if (donvi !== undefined) product.donvi = String(donvi).trim();
  if (loai !== undefined) product.loai = String(loai).trim();
  if (trangthai !== undefined) product.trangthai = String(trangthai).trim();
  if (enableUpsell !== undefined) {
    product.enableUpsell = enableUpsell === true || enableUpsell === 'true' || enableUpsell === '1';
  }
  if (upsellCriteria !== undefined) {
    product.upsellCriteria = String(upsellCriteria).trim();
  }
  if (upsellProducts !== undefined) {
    let parsed = [];
    try {
      parsed = typeof upsellProducts === 'string' ? JSON.parse(upsellProducts) : upsellProducts;
    } catch (e) {
      parsed = String(upsellProducts).split(',').map((s) => s.trim()).filter(Boolean);
    }
    product.upsellProducts = Array.isArray(parsed) ? parsed : [];
  }

  product.updatedAt = Date.now();

  // Xử lý xoá ảnh nếu người dùng chọn xoá
  if (removeImage === '1' || removeImage === 'true') {
    if (product.image) {
      await deleteImageFile(product.image, 'products');
    }
    product.image = '';
    product.updatedAt = Date.now();
  }

  if (req.file) {
    const ext = path.extname(req.file.originalname).toLowerCase();
    const safeCode = product.ma.replace(/[\\\/:\ *?"<>|]/g, '_');
    const filename = safeCode + ext;
    try {
      const newImagePath = await uploadImageFile({ ...req.file, filename }, 'products');
      // Xóa ảnh cũ nếu khác
      if (product.image && product.image !== newImagePath) {
        await deleteImageFile(product.image, 'products');
      }
      product.image = newImagePath;
      product.updatedAt = Date.now();
      console.log(`✅ Đã cập nhật ảnh sản phẩm: ${filename}`);
    } catch (err) {
      console.error('Lỗi upload ảnh:', err);
      return res.status(500).json({ ok: false, message: 'Lỗi upload ảnh: ' + err.message });
    }
  }

  if (IS_VERCEL) {
    products = productsList;
  } else {
    const ramProd = products.find(p => p.ma === maParam);
    if (ramProd) Object.assign(ramProd, product);
  }

  try {
    await saveProducts(productsList);
    if (loai !== undefined) await ensureProductTypes([product.loai]);
    await broadcastUpdate('products_updated');
  } catch (err) {
    return res.status(500).json({ ok: false, message: 'Lỗi lưu dữ liệu.' });
  }
  res.json({ ok: true, product });
});

// Giữ nguyên route cũ để tương thích ngược
app.put('/api/admin/products/:ma?', requireAdmin, upload.single('image'), async (req, res) => {
  const maParam = req.params.ma || req.query.ma;

  let productsList = products;
  if (IS_VERCEL) {
    try {
      const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
      if (rows.length > 0) productsList = JSON.parse(rows[0].value);
    } catch (err) {
      console.error('Lỗi đọc products từ DB trong PUT /api/admin/products/:ma?:', err);
    }
  }

  const product = productsList.find((p) => p.ma === maParam);
  if (!product) return res.status(404).json({ ok: false, message: 'Không tìm thấy sản phẩm.' });

  const { ten, display_name, gia, cost_price, donvi, loai, trangthai, enableUpsell, upsellCriteria, upsellProducts, removeImage } = req.body || {};
  // Khóa không cho chỉnh sửa Tên gốc nhập kho khi cập nhật sản phẩm (chỉ giữ tên gốc ban đầu)
  if (!product.ten && ten !== undefined && String(ten).trim()) {
    product.ten = String(ten).trim();
  }
  if (display_name !== undefined) product.display_name = String(display_name || '').trim();
  if (gia !== undefined && gia !== null && String(gia).trim() !== '') {
    product.gia = Math.round(parseFloat(gia)) || 0;
  }
  if (cost_price !== undefined && cost_price !== null && String(cost_price).trim() !== '') {
    product.cost_price = Math.round(parseFloat(cost_price)) || 0;
  }
  if (donvi !== undefined) product.donvi = String(donvi).trim();
  if (loai !== undefined) product.loai = String(loai).trim();
  if (trangthai !== undefined) product.trangthai = String(trangthai).trim();
  if (enableUpsell !== undefined) {
    product.enableUpsell = enableUpsell === true || enableUpsell === 'true' || enableUpsell === '1';
  }
  if (upsellCriteria !== undefined) {
    product.upsellCriteria = String(upsellCriteria).trim();
  }
  if (upsellProducts !== undefined) {
    let parsed = [];
    try {
      parsed = typeof upsellProducts === 'string' ? JSON.parse(upsellProducts) : upsellProducts;
    } catch (e) {
      parsed = String(upsellProducts).split(',').map((s) => s.trim()).filter(Boolean);
    }
    product.upsellProducts = Array.isArray(parsed) ? parsed : [];
  }

  product.updatedAt = Date.now();

  if (removeImage === '1' || removeImage === 'true') {
    if (product.image) {
      await deleteImageFile(product.image, 'products');
    }
    product.image = '';
    product.updatedAt = Date.now();
  }

  if (req.file) {
    const ext = path.extname(req.file.originalname).toLowerCase();
    const safeCode = product.ma.replace(/[\\\/:\ *?"<>|]/g, '_');
    const filename = safeCode + ext;
    try {
      const newImagePath = await uploadImageFile({ ...req.file, filename }, 'products');
      if (product.image && product.image !== newImagePath) {
        await deleteImageFile(product.image, 'products');
      }
      product.image = newImagePath;
      product.updatedAt = Date.now();
    } catch (err) {
      return res.status(500).json({ ok: false, message: 'Lỗi upload ảnh: ' + err.message });
    }
  }

  if (IS_VERCEL) {
    products = productsList;
  } else {
    const ramProd = products.find(p => p.ma === maParam);
    if (ramProd) Object.assign(ramProd, product);
  }

  try {
    await saveProducts(productsList);
    if (loai !== undefined) await ensureProductTypes([product.loai]);
    await broadcastUpdate('products_updated');
  } catch (err) {
    return res.status(500).json({ ok: false, message: 'Lỗi lưu dữ liệu.' });
  }
  res.json({ ok: true, product });
});

// Route chuyên dụng để xóa sản phẩm - đọc mã SP từ query param tránh vấn đề dấu / trong URL
app.delete('/api/admin/products/remove', requireAdmin, async (req, res) => {
  const maParam = req.query.ma;

  let productsList = products;
  if (IS_VERCEL) {
    try {
      const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
      if (rows.length > 0) productsList = JSON.parse(rows[0].value);
    } catch (err) {
      console.error('Lỗi đọc products từ DB trong DELETE /api/admin/products/remove:', err);
    }
  }

  const idx = productsList.findIndex((p) => p.ma === maParam);
  if (idx === -1) return res.status(404).json({ ok: false, message: 'Không tìm thấy sản phẩm.' });

  const product = productsList[idx];
  if (product.image) {
    await deleteImageFile(product.image, 'products');
  }

  productsList.splice(idx, 1);
  if (IS_VERCEL) products = productsList;

  try {
    await saveProducts(productsList);
    await broadcastUpdate('products_updated');
  } catch (err) {
    return res.status(500).json({ ok: false, message: 'Lỗi lưu dữ liệu.' });
  }
  res.json({ ok: true });
});

// Giữ nguyên route cũ để tương thích ngược
app.delete('/api/admin/products/:ma?', requireAdmin, async (req, res) => {
  const maParam = req.params.ma || req.query.ma;

  let productsList = products;
  if (IS_VERCEL) {
    try {
      const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
      if (rows.length > 0) productsList = JSON.parse(rows[0].value);
    } catch (err) {
      console.error('Lỗi đọc products từ DB trong DELETE /api/admin/products/:ma?:', err);
    }
  }

  const idx = productsList.findIndex((p) => p.ma === maParam);
  if (idx === -1) return res.status(404).json({ ok: false, message: 'Không tìm thấy sản phẩm.' });

  const product = productsList[idx];
  if (product.image) {
    await deleteImageFile(product.image, 'products');
  }

  productsList.splice(idx, 1);
  if (IS_VERCEL) products = productsList;

  try {
    await saveProducts(productsList);
    await broadcastUpdate('products_updated');
  } catch (err) {
    return res.status(500).json({ ok: false, message: 'Lỗi lưu dữ liệu.' });
  }
  res.json({ ok: true });
});

app.post('/api/admin/products/import', requireAdmin, async (req, res) => {

  const rows = Array.isArray(req.body) ? req.body : [];
  let productsList = products;
  if (IS_VERCEL) {
    try {
      const { rows: dbRows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
      if (dbRows.length > 0) productsList = JSON.parse(dbRows[0].value);
    } catch (err) {
      console.error('Lỗi đọc products từ DB trong POST /api/admin/products/import:', err);
    }
  }

  let added = 0;
  let updated = 0;
  let errors = 0;

  for (const row of rows) {
    const ma = String((row && row.ma) || '').trim();
    const ten = String((row && row.ten) || '').trim();
    if (!ma || !ten) {
      errors++;
      continue;
    }

    const existing = productsList.find((p) => String(p.ma).trim() === ma);
    if (existing) {
      // Cập nhật thông tin sản phẩm đã tồn tại (giá từ file import/hóa đơn là Giá vốn, Giá bán mặc định giữ nguyên hoặc = 0)
      existing.ten = ten;
      if (row.display_name !== undefined) {
        existing.display_name = String(row.display_name || '').trim();
      }
      if (row.cost_price !== undefined) {
        existing.cost_price = parseInt(row.cost_price, 10) || 0;
      }
      if (row.gia !== undefined) {
        existing.gia = parseInt(row.gia, 10) || 0;
      } else if (existing.gia === undefined || existing.gia === null) {
        existing.gia = 0;
      }
      existing.donvi = String(row.donvi || '').trim();
      existing.loai = String(row.loai || existing.loai || 'Hàng hóa thường').trim();
      existing.trangthai = String(row.trangthai || existing.trangthai || 'Đang theo dõi').trim();
      existing.updatedAt = Date.now();
      updated++;
    } else {
      // Thêm sản phẩm mới (mặc định Giá bán = 0, giá nhập/import là Giá vốn)
      productsList.push({
        stt: productsList.length + 1,
        ma,
        ten,
        display_name: row.display_name !== undefined ? String(row.display_name || '').trim() : '',
        gia: row.gia !== undefined ? (parseInt(row.gia, 10) || 0) : 0,
        cost_price: row.cost_price !== undefined ? (parseInt(row.cost_price, 10) || 0) : 0,
        donvi: String(row.donvi || '').trim(),
        loai: String(row.loai || 'Hàng hóa thường').trim(),
        trangthai: String(row.trangthai || 'Đang theo dõi').trim(),
        updatedAt: Date.now(),
      });
      added++;
    }
  }

  if (IS_VERCEL) products = productsList;

  try {
    await saveProducts(productsList);
    const importedTypes = rows.map(r => String((r && r.loai) || '').trim()).filter(Boolean);
    if (importedTypes.length > 0) await ensureProductTypes(importedTypes);
    await broadcastUpdate('products_updated');
  } catch (err) {
    console.error('Lỗi lưu sản phẩm sau import:', err);
    return res.status(500).json({ ok: false, message: 'Import thành công nhưng lỗi khi lưu dữ liệu: ' + err.message });
  }

  res.json({ ok: true, added, updated, errors });
});

// =====================================================================
// API NHẬP KHO (INVENTORY STOCK INFLOW)
// =====================================================================

const uploadExcelFile = multer({
  storage: multer.memoryStorage(),
  fileFilter: function (req, file, cb) {
    if (/\.(xlsx|xls)$/i.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error('Chỉ chấp nhận file Excel (.xlsx hoặc .xls).'));
    }
  },
  limits: { fileSize: 10 * 1024 * 1024 }
});

function parseCleanNumber(val) {
  if (val === undefined || val === null) return 0;
  if (typeof val === 'number') return val;
  let str = String(val).replace(/[^0-9.,-]/g, '').trim();
  const lastDot = str.lastIndexOf('.');
  const lastComma = str.lastIndexOf(',');
  if (lastComma > lastDot) {
    str = str.replace(/\./g, '').replace(/,/g, '.');
  } else if (lastDot > lastComma) {
    str = str.replace(/,/g, '');
  } else {
    str = str.replace(/[.,]/g, '');
  }
  const num = parseFloat(str);
  return isNaN(num) ? 0 : num;
}

app.post('/api/admin/inventory/import-receipt', requireAdmin, uploadExcelFile.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, message: 'Vui lòng tải lên file Excel phiếu nhập kho.' });
  }

  try {
    const XLSX = require('xlsx');
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });

    if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
      return res.status(400).json({ ok: false, message: 'File Excel không có sheet nào.' });
    }

    // ── Helper: parse one sheet ────────────────────────────────────────
    function parseSheet(worksheet, sheetLabel) {
      const rawData = XLSX.utils.sheet_to_json(worksheet, { header: 1 });
      if (!rawData || rawData.length === 0) return null;

      let receipt_code = '';
      let import_date = '';

      // A5 (row index 4, col 0)
      if (rawData[4] && rawData[4][0]) {
        const cellVal = rawData[4][0];
        if (cellVal instanceof Date) {
          const d = cellVal.getDate().toString().padStart(2, '0');
          const m = (cellVal.getMonth() + 1).toString().padStart(2, '0');
          const y = cellVal.getFullYear();
          import_date = `${d}/${m}/${y}`;
        } else {
          import_date = String(cellVal).trim();
        }
      }

      let supplier_name = '';
      let note = '';
      let warehouse_name = '';

      const cleanVal = (str) => {
        if (!str) return '';
        return String(str).replace(/^[:\-\s\+]+|[:\-\s\+]+$/g, '').trim();
      };

      // Scan first 15 rows for header metadata
      for (let r = 0; r < Math.min(rawData.length, 15); r++) {
        const row = rawData[r];
        if (!row) continue;
        for (let c = 0; c < row.length; c++) {
          const val = String(row[c] || '').trim();
          if (!val) continue;
          const valLower = val.toLowerCase();

          // Receipt code
          if (valLower.includes('số:') || valLower.includes('số phiếu:') || valLower.includes('số chứng từ:')) {
            const match = val.match(/(?:số|số phiếu|số chứng từ)\s*[:\-\s]*\s*([^\s,;]+)/i);
            if (match && match[1]) {
              receipt_code = match[1].trim();
            } else {
              const nextVal = String(row[c + 1] || '').trim();
              if (nextVal) receipt_code = nextVal;
            }
          }

          // Date (fallback)
          if (!import_date) {
            if (valLower.includes('ngày') && valLower.includes('tháng') && valLower.includes('năm')) {
              import_date = val.trim();
            } else if (['ngày', 'ngày ct', 'ngày chứng từ', 'ngày lập'].includes(valLower)) {
              const nextVal = String(row[c + 1] || '').trim();
              if (nextVal) import_date = nextVal;
            }
          }

          // Supplier
          if (valLower.includes('nhà cung cấp') || valLower.includes('đơn vị giao')) {
            const match = val.match(/(?:nhà cung cấp|đơn vị giao)\s*[:\-\s]*\s*(.*)/i);
            if (match && match[1] && match[1].trim()) {
              supplier_name = match[1].trim();
            } else {
              const nextVal = String(row[c + 1] || '').trim();
              if (nextVal) supplier_name = nextVal;
            }
          }

          // Note
          if (valLower.includes('diễn giải') || valLower.includes('lý do nhập') || valLower.includes('nội dung')) {
            const match = val.match(/(?:diễn giải|lý do nhập|nội dung)\s*[:\-\s]*\s*(.*)/i);
            if (match && match[1] && match[1].trim()) {
              note = match[1].trim();
            } else {
              const nextVal = String(row[c + 1] || '').trim();
              if (nextVal) note = nextVal;
            }
          }

          // Warehouse
          if (valLower.startsWith('kho:') || valLower.includes('kho nhập') || valLower.includes('vào kho') || valLower.includes('nhập tại kho')) {
            const match = val.match(/(?:kho|kho nhập|vào kho|nhập tại kho)\s*[:\-\s]*\s*(.*)/i);
            if (match && match[1] && match[1].trim()) {
              warehouse_name = match[1].trim();
            } else {
              const nextVal = String(row[c + 1] || '').trim();
              if (nextVal) warehouse_name = nextVal;
            }
          }
        }
      }

      receipt_code = cleanVal(receipt_code);
      import_date  = cleanVal(import_date);
      supplier_name = cleanVal(supplier_name);
      note = cleanVal(note);
      warehouse_name = cleanVal(warehouse_name);

      // Find header row
      let headerRowIdx = -1;
      let colMap = { sku: -1, name: -1, unit: -1, quantity: -1, price: -1, amount: -1, taxRate: -1, totalAmount: -1 };

      for (let r = 0; r < Math.min(rawData.length, 30); r++) {
        const row = rawData[r];
        if (!row) continue;
        let skuIdx=-1, nameIdx=-1, unitIdx=-1, qtyIdx=-1, priceIdx=-1, amtIdx=-1, taxIdx=-1, totalAmtIdx=-1;

        for (let c = 0; c < row.length; c++) {
          const val = String(row[c] || '').toLowerCase().trim();
          if (!val) continue;
          if (val.includes('mã sku') || val === 'mã hàng' || val === 'mã hàng hóa' || val === 'mã hàng hoá' || val === 'mã vật tư' || val === 'mã sp' || val === 'mã sản phẩm') {
            skuIdx = c;
          } else if (val.includes('tên hàng hóa') || val.includes('tên hàng hoá') || val.includes('tên hàng') || val === 'tên vật tư' || val === 'tên sản phẩm' || val === 'tên sp') {
            nameIdx = c;
          } else if (val.includes('đơn vị tính') || val === 'đvt' || val === 'đơn vị') {
            unitIdx = c;
          } else if (val === 'số lượng' || val === 'sl' || val.includes('số lượng')) {
            qtyIdx = c;
          } else if (val === 'đơn giá' || val === 'đơn giá mua' || val.includes('đơn giá')) {
            priceIdx = c;
          } else if (val === 'thành tiền' || val.includes('thành tiền')) {
            amtIdx = c;
          } else if (val.includes('thuế suất') || val.includes('% thuế') || val === 'thuế (%)' || val === 'thuế suất (%)' || val === 'thuế') {
            taxIdx = c;
          } else if (val.includes('tiền thanh toán') || val.includes('giá trị nhập kho') || val === 'thanh toán' || val.includes('tổng cộng tiền') || val.includes('tổng tiền') || val.includes('tiền thanh toán / giá trị nhập kho')) {
            totalAmtIdx = c;
          }
        }

        if ((skuIdx !== -1 || nameIdx !== -1) && qtyIdx !== -1) {
          headerRowIdx = r;
          colMap = { sku: skuIdx, name: nameIdx, unit: unitIdx, quantity: qtyIdx, price: priceIdx, amount: amtIdx, taxRate: taxIdx, totalAmount: totalAmtIdx };
          break;
        }
      }

      if (headerRowIdx === -1) return null; // Not a product sheet

      const items = [];
      let total_amount = 0;

      for (let r = headerRowIdx + 1; r < rawData.length; r++) {
        const row = rawData[r];
        if (!row) continue;

        // Stop when STT column (A, index 0) is no longer a valid number
        const sttNum = parseInt(row[0], 10);
        if (isNaN(sttNum) || sttNum <= 0) break;

        const sku = colMap.sku !== -1 ? String(row[colMap.sku] || '').trim() : '';
        if (!sku) continue;

        const name = colMap.name !== -1 ? String(row[colMap.name] || '').trim() : '';
        const unit = colMap.unit !== -1 ? String(row[colMap.unit] || '').trim() : '';
        const quantity = colMap.quantity !== -1 ? parseCleanNumber(row[colMap.quantity]) : 0;
        const unitPrice = colMap.price !== -1 ? parseCleanNumber(row[colMap.price]) : 0;
        const amount = colMap.amount !== -1 ? parseCleanNumber(row[colMap.amount]) : (quantity * unitPrice);

        let taxRate = 0;
        if (colMap.taxRate !== -1) {
          const rawTax = String(row[colMap.taxRate] || '').trim();
          if (rawTax) {
            if (rawTax.includes('%')) {
              taxRate = parseCleanNumber(rawTax.replace('%', ''));
            } else {
              const taxVal = parseCleanNumber(rawTax);
              taxRate = (taxVal > 0 && taxVal <= 1) ? taxVal * 100 : taxVal;
            }
          }
        }

        const totalAmount = colMap.totalAmount !== -1
          ? parseCleanNumber(row[colMap.totalAmount])
          : (amount + Math.round(amount * taxRate / 100));
        const importCost = quantity > 0 ? (totalAmount / quantity) : 0;

        total_amount += totalAmount;

        const existingProduct = products.find(p => normalizeProductCode(p.ma) === normalizeProductCode(sku));
        items.push({
          product_sku: sku,
          product_name: name,
          unit,
          quantity,
          unit_price: unitPrice,
          tax_rate: taxRate,
          total_price: amount,        // before-tax; tax already reflected in import_cost & receipt.total_amount
          import_cost: importCost,
          system_match: !!existingProduct,
          current_stock: existingProduct ? (existingProduct.stock || 0) : 0,
          current_cost: existingProduct ? (existingProduct.cost_price || 0) : 0
        });
      }

      if (items.length === 0) return null; // Empty product list — skip this sheet

      return {
        sheet_name: sheetLabel,
        receipt: {
          receipt_code: receipt_code || ('PNK-' + sheetLabel.replace(/\s/g, '')),
          import_date: import_date || new Date().toLocaleDateString('vi-VN'),
          supplier_name: supplier_name || 'Nhà cung cấp vãng lai',
          note: note || '',
          warehouse_name: warehouse_name || 'Kho chính',
          total_amount
        },
        items
      };
    }
    // ── End helper ─────────────────────────────────────────────────────

    const parsedReceipts = [];
    for (const sheetName of workbook.SheetNames) {
      const worksheet = workbook.Sheets[sheetName];
      const parsed = parseSheet(worksheet, sheetName);
      if (parsed) parsedReceipts.push(parsed);
    }

    if (parsedReceipts.length === 0) {
      return res.status(400).json({ ok: false, message: 'Không tìm thấy dữ liệu phiếu nhập kho hợp lệ trong file. Cần có cột Mã hàng/Mã SKU, Tên hàng, Số lượng.' });
    }

    // Return all parsed receipts; also keep legacy `receipt` + `items` pointing to the first receipt
    const first = parsedReceipts[0];
    res.json({
      ok: true,
      total_sheets: workbook.SheetNames.length,
      parsed_sheets: parsedReceipts.length,
      receipts: parsedReceipts,       // full array for multi-sheet UI
      receipt: first.receipt,         // backward compat
      items: first.items              // backward compat
    });

  } catch (err) {
    console.error('Lỗi khi phân tích file Excel nhập kho:', err);
    res.status(500).json({ ok: false, message: 'Lỗi phân tích file Excel: ' + err.message });
  }
});

app.post('/api/admin/inventory/save-receipt', requireAdmin, async (req, res) => {
  const { receipt, items } = req.body || {};
  if (!receipt || !items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ ok: false, message: 'Dữ liệu phiếu nhập kho không hợp lệ.' });
  }

  try {
    const targetCode = String(receipt.receipt_code || '').trim();
    if (!targetCode) {
      return res.status(400).json({ ok: false, message: 'Mã chứng từ không được để trống.' });
    }

    const isEdit = !!receipt.id;
    const receiptId = isEdit ? parseInt(receipt.id) : 0;

    // Kiểm tra trùng Mã chứng từ
    if (IS_VERCEL) {
      const checkResult = await sql`
        SELECT id FROM stock_receipts WHERE LOWER(TRIM(receipt_code)) = LOWER(TRIM(${targetCode})) LIMIT 1
      `;
      if (checkResult.rows.length > 0) {
        if (!isEdit || checkResult.rows[0].id !== receiptId) {
          return res.status(400).json({ ok: false, message: `Mã chứng từ "${targetCode}" đã tồn tại trong hệ thống. Không thể lưu trùng.` });
        }
      }
    } else {
      const exists = stockReceipts.some(r => String(r.receipt_code || '').trim().toLowerCase() === targetCode.toLowerCase() && (!isEdit || r.id !== receiptId));
      if (exists) {
        return res.status(400).json({ ok: false, message: `Mã chứng từ "${targetCode}" đã tồn tại trong hệ thống. Không thể lưu trùng.` });
      }
    }

    // 1. Get old items if editing to adjust stocks
    let oldItems = [];
    if (isEdit) {
      if (IS_VERCEL) {
        const oldItemsRes = await sql`SELECT * FROM stock_receipt_items WHERE receipt_id = ${receiptId}`;
        oldItems = oldItemsRes.rows.map(item => ({
          product_sku: item.product_sku,
          quantity: Number(item.quantity)
        }));
      } else {
        const oldReceipt = stockReceipts.find(r => r.id === receiptId);
        if (oldReceipt) {
          oldItems = oldReceipt.items || [];
        }
      }
    }

    // 2. Save/Update receipt and items to Database (or local JSON)
    let savedReceiptId = receiptId;
    const createdAt = new Date().toISOString();

    if (IS_VERCEL) {
      if (isEdit) {
        await sql`
          UPDATE stock_receipts 
          SET receipt_code = ${receipt.receipt_code}, import_date = ${receipt.import_date}, 
              supplier_name = ${receipt.supplier_name}, note = ${receipt.note}, 
              warehouse_name = ${receipt.warehouse_name}, total_amount = ${receipt.total_amount}
          WHERE id = ${receiptId}
        `;
        await sql`DELETE FROM stock_receipt_items WHERE receipt_id = ${receiptId}`;
      } else {
        const receiptResult = await sql`
          INSERT INTO stock_receipts (receipt_code, import_date, supplier_name, note, warehouse_name, total_amount, created_at)
          VALUES (${receipt.receipt_code}, ${receipt.import_date}, ${receipt.supplier_name}, ${receipt.note}, ${receipt.warehouse_name}, ${receipt.total_amount}, NOW())
          RETURNING id
        `;
        savedReceiptId = receiptResult.rows[0].id;
      }

      for (const item of items) {
        await sql`
          INSERT INTO stock_receipt_items (receipt_id, product_sku, product_name, unit, quantity, unit_price, tax_rate, total_price, import_cost)
          VALUES (${savedReceiptId}, ${item.product_sku}, ${item.product_name}, ${item.unit}, ${item.quantity}, ${item.unit_price}, ${item.tax_rate}, ${item.total_price}, ${item.import_cost})
        `;
      }
    } else {
      if (isEdit) {
        const idx = stockReceipts.findIndex(r => r.id === receiptId);
        if (idx !== -1) {
          stockReceipts[idx] = {
            ...stockReceipts[idx],
            receipt_code: receipt.receipt_code,
            import_date: receipt.import_date,
            supplier_name: receipt.supplier_name,
            note: receipt.note,
            warehouse_name: receipt.warehouse_name,
            total_amount: receipt.total_amount,
            items: items.map(item => ({
              product_sku: item.product_sku,
              product_name: item.product_name,
              unit: item.unit,
              quantity: item.quantity,
              unit_price: item.unit_price,
              tax_rate: item.tax_rate,
              total_price: item.total_price,
              import_cost: item.import_cost
            }))
          };
        }
      } else {
        savedReceiptId = stockReceipts.length > 0 ? Math.max(...stockReceipts.map(r => r.id || 0)) + 1 : 1;
        const localReceipt = {
          id: savedReceiptId,
          receipt_code: receipt.receipt_code,
          import_date: receipt.import_date,
          supplier_name: receipt.supplier_name,
          note: receipt.note,
          warehouse_name: receipt.warehouse_name,
          total_amount: receipt.total_amount,
          created_at: createdAt,
          items: items.map(item => ({
            product_sku: item.product_sku,
            product_name: item.product_name,
            unit: item.unit,
            quantity: item.quantity,
            unit_price: item.unit_price,
            tax_rate: item.tax_rate,
            total_price: item.total_price,
            import_cost: item.import_cost
          }))
        };
        stockReceipts.push(localReceipt);
      }
      await saveStockReceipts(stockReceipts);
    }

    // 3. Update products inventory and average cost price
    let productsUpdatedCount = 0;
    
    // Read fresh products on Vercel to avoid cache race conditions
    let productsList = [...products];
    if (IS_VERCEL) {
      try {
        const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
        if (rows.length > 0) productsList = JSON.parse(rows[0].value);
      } catch (err) {
        console.error('Lỗi đọc products từ DB trong save-receipt:', err);
      }
    }

    // Subtract old quantities
    for (const oldItem of oldItems) {
      const targetNorm = normalizeProductCode(oldItem.product_sku);
      if (!targetNorm) continue;
      const product = productsList.find(p => normalizeProductCode(p.ma) === targetNorm);
      if (product) {
        product.stock = parseFloat(product.stock || 0) - parseFloat(oldItem.quantity || 0);
        product.updatedAt = Date.now();
        productsUpdatedCount++;
      }
    }

    // Add new quantities
    for (const item of items) {
      const targetNorm = normalizeProductCode(item.product_sku);
      if (!targetNorm) continue;
      
      const product = productsList.find(p => normalizeProductCode(p.ma) === targetNorm);
      if (product) {
        const oldStock = parseFloat(product.stock || 0);
        const oldCost = parseFloat(product.cost_price || 0);
        const addedQty = parseFloat(item.quantity || 0);
        const addedPrice = parseFloat(item.unit_price || 0);
        
        const newStock = oldStock + addedQty;
        if (newStock > 0) {
          // Average weighted cost price
          product.cost_price = Math.round(((oldStock * oldCost) + (addedQty * addedPrice)) / newStock);
        } else {
          product.cost_price = addedPrice;
        }
        product.stock = newStock;
        product.updatedAt = Date.now();
        productsUpdatedCount++;
      }
    }

    if (productsUpdatedCount > 0) {
      products = productsList;
      await saveProducts(productsList);
      await broadcastUpdate('products_updated');
    }

    res.json({ ok: true, message: isEdit ? 'Cập nhật phiếu nhập thành công!' : 'Nhập kho thành công!', receiptId: savedReceiptId });

  } catch (err) {
    console.error('Lỗi khi lưu phiếu nhập kho:', err);
    res.status(500).json({ ok: false, message: 'Lỗi lưu phiếu nhập kho: ' + err.message });
  }
});

// =====================================================================
// API: LƯU HÓA ĐƠN AI VÀO NHẬP KHO
// POST /api/admin/inventory/save-from-invoice
// Body: { invoiceData: { sellerName, serial, invoiceNumber, taxCode,
//          invoiceDate, products: [{name, unit, quantity, price, amount, taxPercent}] } }
// =====================================================================
// Helper functions for invoice mapping and matching
function calculateSimilarity(str1, str2) {
  if (!str1 || !str2) return 0;
  const s1 = str1.toLowerCase().trim();
  const s2 = str2.toLowerCase().trim();
  if (s1 === s2) return 1.0;
  const track = Array(s2.length + 1).fill(null).map(() => Array(s1.length + 1).fill(null));
  for (let i = 0; i <= s1.length; i += 1) track[0][i] = i;
  for (let j = 0; j <= s2.length; j += 1) track[j][0] = j;
  for (let j = 1; j <= s2.length; j += 1) {
    for (let i = 1; i <= s1.length; i += 1) {
      const indicator = s1[i - 1] === s2[j - 1] ? 0 : 1;
      track[j][i] = Math.min(
        track[j][i - 1] + 1,
        track[j - 1][i] + 1,
        track[j - 1][i - 1] + indicator
      );
    }
  }
  const distance = track[s2.length][s1.length];
  const maxLength = Math.max(s1.length, s2.length);
  if (maxLength === 0) return 1.0;
  return (maxLength - distance) / maxLength;
}

function compactName(str) {
  if (!str) return '';
  return str.toLowerCase()
    .replace(/[\s\-×x\/\.]/g, '')
    .trim();
}

function parseCleanNumber(val) {
  if (val === undefined || val === null) return 0;
  if (typeof val === 'number') return val;
  let str = String(val).replace(/[^0-9.,-]/g, '').trim();
  const lastDot = str.lastIndexOf('.');
  const lastComma = str.lastIndexOf(',');
  if (lastComma > lastDot) {
    str = str.replace(/\./g, '').replace(/,/g, '.');
  } else if (lastDot > lastComma) {
    str = str.replace(/,/g, '');
  } else {
    str = str.replace(/[.,]/g, '');
  }
  const num = parseFloat(str);
  return isNaN(num) ? 0 : num;
}

app.post('/api/admin/inventory/save-from-invoice', requireAdmin, async (req, res) => {
  const { invoiceData } = req.body || {};
  if (!invoiceData) {
    return res.status(400).json({ ok: false, message: 'Thiếu dữ liệu hóa đơn.' });
  }

  try {
    const existingReceipts = await loadExistingReceiptsForCheck({
      sql,
      isVercel: IS_VERCEL,
      localReceipts: stockReceipts,
    });
    const resolution = resolveReceiptCodeForInvoice(invoiceData, existingReceipts);
    const { invoiceNum, serial, taxCode } = resolution.summary;

    if (!invoiceNum && !serial) {
      return res.status(400).json({ ok: false, message: 'Hóa đơn thiếu Số hóa đơn hoặc Ký hiệu (Serial).' });
    }

    if (resolution.isDuplicate) {
      const dupInfo = resolution.duplicateReceipt || {};
      return res.status(409).json({
        ok: false,
        isDuplicate: true,
        existingReceipt: dupInfo,
        receipt_code: resolution.resolvedDocumentNumber,
        message: `Hóa đơn này [Chứng từ: ${resolution.resolvedDocumentNumber}${dupInfo.import_date ? ` · Ngày: ${dupInfo.import_date}` : ''}] đã tồn tại với thông tin trùng khớp trong hệ thống!`
      });
    }

    // Nếu trùng mã gốc với một phiếu KHÁC thông tin (vd Số HĐ N/A), tự động dùng mã đã gắn ngày (VD: 2C26MAB0211)
    const receipt_code = resolution.resolvedDocumentNumber;

    // --- Load fresh suppliers for matching ---
    let suppliersList = [...suppliers];
    if (IS_VERCEL) {
      try {
        const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'suppliers'`;
        if (rows.length > 0) suppliersList = JSON.parse(rows[0].value);
      } catch (e) { /* ignore */ }
    }

    const normalizeNameStr = (str) => {
      if (!str) return '';
      return str.toLowerCase().replace(/\s+/g, ' ').replace(/[.,-]/g, '').trim();
    };

    const sellerNameNormalized = normalizeNameStr(invoiceData.sellerName);
    const foundSupplier = suppliersList.find(s => {
      const supNorm = normalizeNameStr(s.name);
      if (!supNorm) return false;
      const sim = calculateSimilarity(supNorm, sellerNameNormalized);
      return supNorm === sellerNameNormalized || sim >= 0.8 || supNorm.includes(sellerNameNormalized) || sellerNameNormalized.includes(supNorm);
    });

    let supplierName = invoiceData.sellerName || '';
    if (foundSupplier) {
      supplierName = foundSupplier.name;
    }

    // --- Load fresh products for matching ---
    let systemProducts = [...products];
    if (IS_VERCEL) {
      try {
        const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
        if (rows.length > 0) systemProducts = JSON.parse(rows[0].value);
      } catch (e) { /* ignore */ }
    }

    // --- Chuyển đổi sản phẩm hóa đơn sang items nhập kho (khớp sản phẩm giống Excel) ---
    const rawProducts = invoiceData.products || [];
    const items = rawProducts.map(p => {
      const prodNameLower = (p.name || '').toLowerCase().trim();
      const prodCodeLower = (p.code || '').toLowerCase().trim();
      const systemMatch = systemProducts.find(sysP => {
        const sysCodeRaw = (sysP.ma || '').toLowerCase().trim();
        const sysNameLower = (sysP.ten || '').toLowerCase().trim();

        // 1. Khớp chính xác theo mã SP
        if (prodCodeLower && sysCodeRaw && sysCodeRaw === prodCodeLower) return true;
        // 2. Mã SP có trong tên sản phẩm hóa đơn
        if (sysCodeRaw && prodNameLower.includes(sysCodeRaw)) return true;
        if (sysCodeRaw.length >= 6 && sysCodeRaw.includes(prodNameLower)) return true;

        // 3. So sánh tên rút gọn
        const prodCompact = compactName(prodNameLower);
        const sysCompact = compactName(sysNameLower);
        if (prodCompact && sysCompact) {
          if (prodCompact === sysCompact) return true;
          const minLen = Math.min(prodCompact.length, sysCompact.length);
          if (minLen >= 5 && (prodCompact.includes(sysCompact) || sysCompact.includes(prodCompact))) return true;
        }

        // 4. Số chứa trong tên (soft guard)
        const prodNums = (prodNameLower.match(/\d+/g) || []).sort().join(',');
        const sysNums = (sysNameLower.match(/\d+/g) || []).sort().join(',');
        if (prodNums && sysNums && prodNums !== sysNums) return false;

        // 5. Độ tương đồng Levenshtein (ngưỡng 0.80)
        const sim = calculateSimilarity(prodNameLower, sysNameLower);
        if (sim >= 0.80) return true;

        // 6. Tên nằm trong nhau
        if (prodNameLower.length >= 5 && sysNameLower.length >= 5) {
          if (prodNameLower.includes(sysNameLower) || sysNameLower.includes(prodNameLower)) return true;
        }
        return false;
      });

      let pCode = (p.code && String(p.code).trim()) ? String(p.code).trim() : 'SP_MOI';
      let pName = p.name || '';
      let pUnit = p.unit || 'Cái';
      if (systemMatch) {
        pCode = systemMatch.ma;
        pName = systemMatch.ten;
        pUnit = systemMatch.donvi || pUnit;
      }

      const qty = parseCleanNumber(p.quantity);
      const price = parseCleanNumber(p.price);
      const amount = parseCleanNumber(p.amount);
      const taxRate = p.taxPercent !== undefined ? parseCleanNumber(p.taxPercent) : 0;

      return {
        product_sku: pCode,
        product_name: pName,
        unit: pUnit,
        quantity: qty,
        unit_price: price,
        tax_rate: taxRate,
        total_price: amount,
        import_cost: price
      };
    });

    const totalAmount = items.reduce((s, i) => {
      const taxAmt = Math.round((i.total_price || 0) * (i.tax_rate || 0) / 100);
      return s + (i.total_price || 0) + taxAmt;
    }, 0);

    // --- Build import_date string ---
    let importDate = '';
    if (invoiceData.invoiceDate) {
      const { date, month, year } = invoiceData.invoiceDate;
      importDate = `${String(date).padStart(2,'0')}/${String(month).padStart(2,'0')}/${year}`;
    }

    const receipt = {
      receipt_code,
      import_date: importDate,
      supplier_name: supplierName,
      note: `Nhập từ hóa đơn GTGT - Số HĐ: ${invoiceNum} / Serial: ${serial}`,
      warehouse_name: 'Kho chính',
      total_amount: totalAmount,
      invoice_number: invoiceNum,
      serial_number: serial,
      tax_code: taxCode
    };

    let receiptId = 0;
    const createdAt = new Date().toISOString();

    if (IS_VERCEL) {
      // Cần đảm bảo bảng stock_receipts có cột invoice_number, serial_number, tax_code
      const receiptResult = await sql`
        INSERT INTO stock_receipts
          (receipt_code, import_date, supplier_name, note, warehouse_name, total_amount,
           invoice_number, serial_number, tax_code, created_at)
        VALUES
          (${receipt.receipt_code}, ${receipt.import_date}, ${receipt.supplier_name},
           ${receipt.note}, ${receipt.warehouse_name}, ${receipt.total_amount},
           ${invoiceNum}, ${serial}, ${taxCode}, NOW())
        RETURNING id
      `;
      receiptId = receiptResult.rows[0].id;

      for (const item of items) {
        await sql`
          INSERT INTO stock_receipt_items
            (receipt_id, product_sku, product_name, unit, quantity, unit_price, tax_rate, total_price, import_cost)
          VALUES
            (${receiptId}, ${item.product_sku}, ${item.product_name}, ${item.unit},
             ${item.quantity}, ${item.unit_price}, ${item.tax_rate}, ${item.total_price}, ${item.import_cost})
        `;
      }
    } else {
      // Local JSON mode — use max existing ID to avoid duplicates when IDs are non-contiguous
      receiptId = stockReceipts.length > 0 ? Math.max(...stockReceipts.map(r => r.id || 0)) + 1 : 1;
      const localReceipt = {
        id: receiptId,
        ...receipt,
        created_at: createdAt,
        items
      };
      stockReceipts.push(localReceipt);
      await saveStockReceipts(stockReceipts);
    }

    // --- Cập nhật tồn kho sản phẩm (chỉ những mặt hàng khớp SKU) ---
    let productsList = [...products];
    if (IS_VERCEL) {
      try {
        const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
        if (rows.length > 0) productsList = JSON.parse(rows[0].value);
      } catch (e) { /* bỏ qua */ }
    }

    let updatedCount = 0;
    for (const item of items) {
      if (!item.product_sku) continue; // không có SKU → không đối chiếu
      const tNorm = normalizeProductCode(item.product_sku);
      const prod = productsList.find(p => normalizeProductCode(p.ma) === tNorm);
      if (prod) {
        const oldStock = parseFloat(prod.stock || 0);
        const oldCost = parseFloat(prod.cost_price || 0);
        const qty = parseFloat(item.quantity || 0);
        const price = parseFloat(item.unit_price || 0);
        const newStock = oldStock + qty;
        prod.cost_price = newStock > 0
          ? Math.round(((oldStock * oldCost) + (qty * price)) / newStock)
          : price;
        prod.stock = newStock;
        prod.updatedAt = Date.now();
        updatedCount++;
      }
    }
    if (updatedCount > 0) {
      products = productsList;
      await saveProducts(productsList);
      await broadcastUpdate('products_updated');
    }

    res.json({
      ok: true,
      message: 'Đã lưu phiếu nhập kho từ hóa đơn thành công!',
      receiptId,
      receipt_code,
      wasCodeAdjusted: resolution.wasCodeAdjusted,
    });

  } catch (err) {
    console.error('Lỗi save-from-invoice:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ: ' + err.message });
  }
});

app.get('/api/admin/inventory/receipts', requireAdmin, async (req, res) => {
  try {
    if (IS_VERCEL) {
      const { rows } = await sql`
        SELECT r.id, r.receipt_code, r.import_date, r.supplier_name, r.note,
               r.warehouse_name, r.total_amount, r.tax_code, r.invoice_number,
               r.serial_number, r.created_at,
               COALESCE(agg.item_count, 0)::int as item_count,
               COALESCE(agg.total_quantity, 0)::numeric as total_quantity
        FROM stock_receipts r
        LEFT JOIN (
          SELECT receipt_id,
                 COUNT(*)::int as item_count,
                 COALESCE(SUM(quantity), 0)::numeric as total_quantity
          FROM stock_receipt_items
          GROUP BY receipt_id
        ) agg ON agg.receipt_id = r.id
        ORDER BY r.created_at DESC, r.id DESC
      `;
      const formatted = rows.map(r => ({
        id: r.id,
        receipt_code: r.receipt_code,
        import_date: r.import_date,
        supplier_name: r.supplier_name,
        note: r.note,
        warehouse_name: r.warehouse_name,
        total_amount: Math.round(Number(r.total_amount || 0)), // use stored value — correct at save time
        item_count: r.item_count,
        total_quantity: Number(r.total_quantity || 0),
        tax_code: r.tax_code,
        invoice_number: r.invoice_number,
        serial_number: r.serial_number,
        created_at: r.created_at
      }));
      res.json(formatted);
    } else {
      const formatted = [...stockReceipts].reverse().map(r => ({
        id: r.id,
        receipt_code: r.receipt_code,
        import_date: r.import_date,
        supplier_name: r.supplier_name,
        note: r.note,
        warehouse_name: r.warehouse_name,
        total_amount: Math.round(Number(r.total_amount || 0)), // use stored value — correct at save time
        item_count: r.items ? r.items.length : 0,
        total_quantity: r.items ? r.items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0) : (Number(r.total_quantity) || 0),
        tax_code: r.tax_code,
        invoice_number: r.invoice_number,
        serial_number: r.serial_number,
        created_at: r.created_at
      }));
      res.json(formatted);
    }
  } catch (err) {
    console.error('Lỗi lấy lịch sử nhập kho:', err);
    res.status(500).json({ ok: false, message: 'Lỗi hệ thống: ' + err.message });
  }
});

app.get('/api/admin/inventory/receipts/:id', requireAdmin, async (req, res) => {
  const receiptId = parseInt(req.params.id);
  if (isNaN(receiptId)) {
    return res.status(400).json({ ok: false, message: 'Mã phiếu nhập không hợp lệ.' });
  }

  try {
    if (IS_VERCEL) {
      const receiptRes = await sql`SELECT * FROM stock_receipts WHERE id = ${receiptId}`;
      if (receiptRes.rows.length === 0) {
        return res.status(404).json({ ok: false, message: 'Không tìm thấy phiếu nhập kho.' });
      }
      const receipt = receiptRes.rows[0];
      const itemsRes = await sql`SELECT * FROM stock_receipt_items WHERE receipt_id = ${receiptId}`;
      
      res.json({
        ok: true,
        receipt: {
          id: receipt.id,
          receipt_code: receipt.receipt_code,
          import_date: receipt.import_date,
          supplier_name: receipt.supplier_name,
          note: receipt.note,
          warehouse_name: receipt.warehouse_name,
          total_amount: Number(receipt.total_amount),
          created_at: receipt.created_at
        },
        items: itemsRes.rows.map(item => ({
          product_sku: item.product_sku,
          product_name: item.product_name,
          unit: item.unit,
          quantity: Number(item.quantity),
          unit_price: Number(item.unit_price),
          tax_rate: Number(item.tax_rate),
          total_price: Number(item.total_price),
          import_cost: Number(item.import_cost)
        }))
      });
    } else {
      const receipt = stockReceipts.find(r => r.id === receiptId);
      if (!receipt) {
        return res.status(404).json({ ok: false, message: 'Không tìm thấy phiếu nhập kho.' });
      }
      res.json({
        ok: true,
        receipt: {
          id: receipt.id,
          receipt_code: receipt.receipt_code,
          import_date: receipt.import_date,
          supplier_name: receipt.supplier_name,
          note: receipt.note,
          warehouse_name: receipt.warehouse_name,
          total_amount: receipt.total_amount,
          created_at: receipt.created_at
        },
        items: receipt.items
      });
    }
  } catch (err) {
    console.error('Lỗi lấy chi tiết phiếu nhập kho:', err);
    res.status(500).json({ ok: false, message: 'Lỗi hệ thống: ' + err.message });
  }
});

// Export hàng loạt chi tiết phiếu nhập kho (1 lần query cho cả danh sách)
app.post('/api/admin/inventory/receipts/export-data', requireAdmin, async (req, res) => {
  try {
    const rawIds = req.body && Array.isArray(req.body.ids) ? req.body.ids : [];
    const targetIds = rawIds.map(x => parseInt(x, 10)).filter(n => !isNaN(n));
    const filterById = targetIds.length > 0;
    const idSet = new Set(targetIds);

    if (IS_VERCEL) {
      const receiptRes = await sql`
        SELECT id, receipt_code, import_date, supplier_name, note, warehouse_name,
               total_amount, tax_code, invoice_number, serial_number, created_at
        FROM stock_receipts
        ORDER BY created_at DESC, id DESC
      `;
      const selectedReceipts = filterById
        ? receiptRes.rows.filter(r => idSet.has(Number(r.id)))
        : receiptRes.rows;

      const itemsRes = await sql`
        SELECT receipt_id, product_sku, product_name, unit, quantity,
               unit_price, tax_rate, total_price, import_cost
        FROM stock_receipt_items
        ORDER BY id ASC
      `;

      const itemsByReceipt = new Map();
      itemsRes.rows.forEach(item => {
        const rid = Number(item.receipt_id);
        if (filterById && !idSet.has(rid)) return;
        if (!itemsByReceipt.has(rid)) itemsByReceipt.set(rid, []);
        itemsByReceipt.get(rid).push({
          product_sku: item.product_sku || '',
          product_name: item.product_name || '',
          unit: item.unit || '',
          quantity: Number(item.quantity) || 0,
          unit_price: Number(item.unit_price) || 0,
          tax_rate: Number(item.tax_rate) || 0,
          total_price: Number(item.total_price) || 0,
          import_cost: Number(item.import_cost) || 0
        });
      });

      const result = selectedReceipts.map(r => ({
        id: r.id,
        receipt_code: r.receipt_code || '',
        import_date: r.import_date || '',
        supplier_name: r.supplier_name || '',
        note: r.note || '',
        warehouse_name: r.warehouse_name || 'Kho chính',
        total_amount: Math.round(Number(r.total_amount || 0)),
        tax_code: r.tax_code || '',
        invoice_number: r.invoice_number || '',
        serial_number: r.serial_number || '',
        created_at: r.created_at,
        items: itemsByReceipt.get(Number(r.id)) || []
      }));

      return res.json({ ok: true, receipts: result });
    }

    const baseList = [...stockReceipts].reverse();
    const selectedReceipts = filterById
      ? baseList.filter(r => idSet.has(Number(r.id)))
      : baseList;

    const result = selectedReceipts.map(r => ({
      id: r.id,
      receipt_code: r.receipt_code || '',
      import_date: r.import_date || '',
      supplier_name: r.supplier_name || '',
      note: r.note || '',
      warehouse_name: r.warehouse_name || 'Kho chính',
      total_amount: Math.round(Number(r.total_amount || 0)),
      tax_code: r.tax_code || '',
      invoice_number: r.invoice_number || '',
      serial_number: r.serial_number || '',
      created_at: r.created_at,
      items: Array.isArray(r.items) ? r.items : []
    }));

    return res.json({ ok: true, receipts: result });
  } catch (err) {
    console.error('Lỗi export dữ liệu phiếu nhập kho:', err);
    return res.status(500).json({ ok: false, message: 'Lỗi hệ thống: ' + err.message });
  }
});

app.delete('/api/admin/inventory/receipts/:id', requireAdmin, async (req, res) => {
  const receiptId = parseInt(req.params.id);
  if (isNaN(receiptId)) {
    return res.status(400).json({ ok: false, message: 'Mã phiếu nhập không hợp lệ.' });
  }

  try {
    if (IS_VERCEL) {
      const check = await sql`SELECT id FROM stock_receipts WHERE id = ${receiptId}`;
      if (check.rows.length === 0) {
        return res.status(404).json({ ok: false, message: 'Không tìm thấy chứng từ nhập kho.' });
      }
      await sql`DELETE FROM stock_receipts WHERE id = ${receiptId}`;
    } else {
      const index = stockReceipts.findIndex(r => r.id === receiptId);
      if (index === -1) {
        return res.status(404).json({ ok: false, message: 'Không tìm thấy chứng từ nhập kho.' });
      }
      stockReceipts.splice(index, 1);
      await saveStockReceipts(stockReceipts);
    }

    res.json({ ok: true, message: 'Xóa chứng từ nhập kho thành công!' });
  } catch (err) {
    console.error('Lỗi khi xóa chứng từ nhập kho:', err);
    res.status(500).json({ ok: false, message: 'Lỗi khi xóa chứng từ: ' + err.message });
  }
});

// Hàm chuẩn hóa mã SP dùng chung giữa import-images và cleanup.
// Phải nhất quán với hàm normalizeCode() phía client trong admin.js.
function normalizeProductCode(c) {
  if (!c) return '';
  return String(c)
    .trim()
    .toLowerCase()
    .replace(/[/:*?"<>|]/g, '_')   // ký tự cấm
    .replace(/[-\s]/g, '_');        // gạch ngang và khoảng trắng → _
}

app.post('/api/admin/products/import-images', requireAdmin, uploadFolderImages.array('images', 3), async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ ok: false, message: 'Kh\u00f4ng nh\u1eadn \u0111\u01b0\u1ee3c file \u1ea3nh n\u00e0o.' });
    }

    // \u2500\u2500 Tr\u00ean Vercel: \u0111\u1ecdc fresh products t\u1eeb DB \u0111\u1ec3 tr\u00e1nh ghi \u0111\u00e8 stale RAM cache \u2500\u2500
    let productsList;
    if (IS_VERCEL) {
      try {
        const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
        productsList = rows.length > 0 ? JSON.parse(rows[0].value) : [];
      } catch (err) {
        console.error('L\u1ed7i \u0111\u1ecdc products t\u1eeb DB (import-images):', err);
        return res.status(500).json({ ok: false, message: 'L\u1ed7i \u0111\u1ecdc d\u1eef li\u1ec7u s\u1ea3n ph\u1ea9m t\u1eeb DB.' });
      }
    } else {
      productsList = products;
    }

    let updatedCount = 0;
    const failedFiles = []; // { filename, reason } — upload th\u1ea5t b\u1ea1i th\u1ef1c s\u1ef1

    for (const file of req.files) {
      // multer m\u00e3 h\u00f3a originalname b\u1eb1ng latin1; decode l\u1ea1i sang utf8
      const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8').replace(/\\/g, '/');
      const ext = path.extname(originalName).toLowerCase();
      const code = path.basename(originalName, ext).trim();

      // D\u00f9ng h\u00e0m normalizeProductCode nh\u1ea5t qu\u00e1n v\u1edbi client
      const targetNorm = normalizeProductCode(code);
      const product = productsList.find(p => normalizeProductCode(p.ma) === targetNorm);

      if (product) {
        const filename = code + ext;
        try {
          const newImagePath = await uploadImageFile({ ...file, filename }, 'products');
          // uploadImageFile \u0111\u00e3 verify HTTP 200 \u2014 n\u1ebfu kh\u00f4ng throw th\u00ec upload th\u00e0nh c\u00f4ng
          if (product.image && product.image !== newImagePath) {
            await deleteImageFile(product.image, 'products');
          }
          product.image = newImagePath;
          product.updatedAt = Date.now();
          updatedCount++;
          file.buffer = null; // Gi\u1ea3i ph\u00f3ng RAM
        } catch (err) {
          console.error(`L\u1ed7i upload \u1ea3nh ${filename}:`, err.message);
          // Kh\u00f4ng ghi URL v\u00e0o DB \u2014 ch\u1ec9 b\u00e1o l\u1ed7i cho client
          failedFiles.push({ filename, reason: err.message });
        }
      }
      // Kh\u00f4ng match m\u00e3 \u2192 b\u1ecf qua (\u0111\u00e3 \u0111\u01b0\u1ee3c l\u1ecdc ph\u00eda client)
    }

    if (updatedCount > 0) {
      if (IS_VERCEL) products = productsList;
      await saveProducts(productsList);
      await broadcastUpdate('products_updated');
    }

    res.json({ ok: true, updated: updatedCount, failedFiles });

  } catch (err) {
    console.error('\u274c L\u1ed7i nghi\u00eam tr\u1ecdng trong import-images:', err);
    if (!res.headersSent) {
      res.status(500).json({ ok: false, message: 'L\u1ed7i m\u00e1y ch\u1ee7 khi upload \u1ea3nh: ' + err.message });
    }
  }
});

// \u2500\u2500 D\u1ecdn d\u1eb9p URL \u1ea3nh broken trong DB \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
// So s\u00e1nh image URL trong DB v\u1edbi danh s\u00e1ch object th\u1ef1c t\u1ebf tr\u00ean R2.
// URL n\u00e0o kh\u00f4ng c\u00f3 tr\u00ean R2 \u2192 x\u00f3a kh\u1ecfi DB \u0111\u1ec3 filter "Ch\u01b0a c\u00f3 \u1ea3nh" ho\u1ea1t \u0111\u1ed9ng \u0111\u00fang.
app.post('/api/admin/products/cleanup-broken-images', requireAdmin, async (req, res) => {
  try {
    const { listFiles } = require('./lib/storage');

    // L\u1ea5y danh s\u00e1ch key th\u1ef1c t\u1ebf tr\u00ean R2
    const r2Objects = await listFiles('products');
    const r2Urls = new Set(r2Objects.map(o => o.url));

    let productsList;
    if (IS_VERCEL) {
      const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
      productsList = rows.length > 0 ? JSON.parse(rows[0].value) : [];
    } else {
      productsList = products;
    }

    const cleaned = [];
    for (const p of productsList) {
      if (p.image && !r2Urls.has(p.image)) {
        console.log(`\u1f9f9 X\u00f3a URL \u1ea3nh broken cho SP ${p.ma}: ${p.image}`);
        cleaned.push({ ma: p.ma, ten: p.ten, oldImage: p.image });
        p.image = null;
        p.updatedAt = Date.now();
      }
    }

    if (cleaned.length > 0) {
      if (IS_VERCEL) products = productsList;
      await saveProducts(productsList);
      await broadcastUpdate('products_updated');
    }

    res.json({ ok: true, cleaned: cleaned.length, details: cleaned });

  } catch (err) {
    console.error('L\u1ed7i cleanup-broken-images:', err);
    res.status(500).json({ ok: false, message: 'L\u1ed7i khi d\u1ecdn d\u1eb9p \u1ea3nh: ' + err.message });
  }
});


app.put('/api/admin/settings', requireAdmin, async (req, res) => {
  const { address, phone, email, mapUrl, geminiApiKey, geminiKeySource } = req.body || {};

  if (address !== undefined) settings.address = String(address).trim();
  if (phone !== undefined) settings.phone = String(phone).trim();
  if (email !== undefined) settings.email = String(email).trim();
  if (geminiApiKey !== undefined) settings.geminiApiKey = String(geminiApiKey).trim();
  if (geminiKeySource !== undefined) settings.geminiKeySource = String(geminiKeySource).trim();

  if (mapUrl !== undefined) {
    let cleanMapUrl = String(mapUrl).trim();
    if (cleanMapUrl.includes('<iframe')) {
      const match = cleanMapUrl.match(/src=["']([^"']+)["']/);
      if (match && match[1]) {
        cleanMapUrl = match[1];
      }
    } else if (cleanMapUrl && !cleanMapUrl.includes('output=embed') && !cleanMapUrl.includes('google.com/maps/embed')) {
      // Tự động chuyển đổi địa chỉ hoặc link thường thành link nhúng Google Maps
      cleanMapUrl = `https://maps.google.com/maps?q=${encodeURIComponent(cleanMapUrl)}&t=&z=15&ie=UTF8&iwloc=&output=embed`;
    }
    settings.mapUrl = cleanMapUrl;
  }

  try {
    await saveSettings(settings);
    await broadcastUpdate('settings_updated');
  } catch (err) {
    return res.status(500).json({ ok: false, message: 'Lỗi lưu cấu hình.' });
  }
  res.json({ ok: true, settings });
});

app.post('/api/admin/slides', requireAdmin, uploadSlide.single('image'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, message: 'Vui lòng chọn ảnh để tải lên.' });
  }

  const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
  const ext = path.extname(req.file.originalname);
  const filename = 'slide-' + uniqueSuffix + ext;

  try {
    const url = await uploadImageFile({ ...req.file, filename }, 'slides');
    await broadcastUpdate('slides_updated');
    console.log(`✅ Đã upload ảnh slide: ${filename}`);
    res.json({ ok: true, url });
  } catch (err) {
    console.error('Lỗi upload slide:', err);
    res.status(500).json({ ok: false, message: 'Lỗi upload ảnh slide: ' + err.message });
  }
});

app.delete('/api/admin/slides', requireAdmin, async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ ok: false, message: 'Đường dẫn ảnh không hợp lệ.' });

  try {
    await deleteImageFile(url, 'slides'); // url là Blob URL đầy đủ
    await broadcastUpdate('slides_updated');
    res.json({ ok: true });
  } catch (err) {
    console.error('Lỗi xoá slide:', err);
    res.status(500).json({ ok: false, message: 'Không tìm thấy ảnh slide hoặc lỗi khi xoá.' });
  }
});

// API thêm mới nhà cung cấp
app.post('/api/admin/suppliers', requireAdmin, async (req, res) => {
  const { name, phone, email, address, tax_code, contact_person, contact_title, note, status } = req.body || {};
  if (!name || !name.trim()) {
    return res.status(400).json({ ok: false, message: 'Vui lòng nhập tên nhà cung cấp.' });
  }

  try {
    const trimmedName = name.trim();
    const cleanTax = (tax_code || '').replace(/\D/g, '');
    const cleanName = trimmedName.toLowerCase();

    // Đồng bộ danh sách mới nhất nếu trên Vercel
    if (IS_VERCEL && sql) {
      try {
        const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'suppliers'`;
        if (rows.length > 0) suppliers = JSON.parse(rows[0].value);
      } catch (e) { /* ignore */ }
    }

    // Kiểm tra xem đã tồn tại nhà cung cấp trùng mã thuế hoặc trùng tên chưa
    const existing = (suppliers || []).find(s => {
      const sTax = (s.tax_code || '').replace(/\D/g, '');
      if (cleanTax && sTax && cleanTax === sTax) return true;
      const sName = (s.name || '').trim().toLowerCase();
      return sName === cleanName;
    });

    if (existing) {
      return res.json({ ok: true, supplier: existing, alreadyExisted: true });
    }

    // Tự động sinh mã nhà cung cấp NCC001, NCC002...
    let maxNum = 0;
    (suppliers || []).forEach(s => {
      const match = (s.code || '').match(/^NCC(\d+)$/);
      if (match) {
        const num = parseInt(match[1]);
        if (num > maxNum) maxNum = num;
      }
    });
    const nextNum = maxNum + 1;
    const code = 'NCC' + String(nextNum).padStart(3, '0');

    const newSupplier = {
      code,
      name: trimmedName,
      phone: (phone || '').trim(),
      email: (email || '').trim(),
      address: (address || '').trim(),
      tax_code: (tax_code || '').trim(),
      contact_person: (contact_person || '').trim(),
      contact_title: (contact_title || '').trim(),
      note: (note || '').trim(),
      status: status || 'Đang theo dõi'
    };

    suppliers.push(newSupplier);
    await saveSuppliers(suppliers);
    await broadcastUpdate('suppliers_updated');
    res.json({ ok: true, supplier: newSupplier });
  } catch (err) {
    console.error('Lỗi thêm nhà cung cấp:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi thêm nhà cung cấp.' });
  }
});

// API cập nhật nhà cung cấp
app.put('/api/admin/suppliers/:code', requireAdmin, async (req, res) => {
  const code = req.params.code;
  const { name, phone, email, address, tax_code, contact_person, contact_title, note, status } = req.body || {};
  if (!name || !name.trim()) {
    return res.status(400).json({ ok: false, message: 'Vui lòng nhập tên nhà cung cấp.' });
  }

  try {
    if (IS_VERCEL && sql) {
      try {
        const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'suppliers'`;
        if (rows.length > 0) suppliers = JSON.parse(rows[0].value);
      } catch (e) { /* ignore */ }
    }

    const s = (suppliers || []).find(x => x.code === code);
    if (!s) {
      return res.status(404).json({ ok: false, message: 'Không tìm thấy nhà cung cấp.' });
    }

    s.name = name.trim();
    s.phone = (phone || '').trim();
    s.email = (email || '').trim();
    s.address = (address || '').trim();
    s.tax_code = (tax_code || '').trim();
    s.contact_person = (contact_person || '').trim();
    s.contact_title = (contact_title || '').trim();
    s.note = (note || '').trim();
    s.status = status || 'Đang theo dõi';

    await saveSuppliers(suppliers);
    await broadcastUpdate('suppliers_updated');
    res.json({ ok: true, supplier: s });
  } catch (err) {
    console.error('Lỗi cập nhật nhà cung cấp:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi cập nhật nhà cung cấp.' });
  }
});

// API xoá nhà cung cấp
app.delete('/api/admin/suppliers/:code', requireAdmin, async (req, res) => {
  const code = req.params.code;

  try {
    if (IS_VERCEL && sql) {
      try {
        const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'suppliers'`;
        if (rows.length > 0) suppliers = JSON.parse(rows[0].value);
      } catch (e) { /* ignore */ }
    }

    const idx = (suppliers || []).findIndex(x => x.code === code);
    if (idx === -1) {
      return res.status(404).json({ ok: false, message: 'Không tìm thấy nhà cung cấp.' });
    }

    suppliers.splice(idx, 1);
    await saveSuppliers(suppliers);
    await broadcastUpdate('suppliers_updated');
    res.json({ ok: true });
  } catch (err) {
    console.error('Lỗi xoá nhà cung cấp:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi xoá nhà cung cấp.' });
  }
});

// API lấy danh sách nhà cung cấp (đọc fresh DB trên Vercel, tuyệt đối không cache)
app.get(['/api/suppliers', '/api/admin/suppliers'], requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  let suppliersList = suppliers;
  if (IS_VERCEL && sql) {
    try {
      const { rows } = await sql`SELECT value FROM app_settings WHERE key = 'suppliers'`;
      if (rows.length > 0) {
        suppliersList = JSON.parse(rows[0].value);
        suppliers = suppliersList;
      }
    } catch (err) {
      console.error('Lỗi đọc suppliers từ DB trong GET /api/suppliers:', err);
    }
  }
  res.json(suppliersList);
});

// =====================================================================
// API QUẢN LÝ LOẠI SẢN PHẨM (PRODUCT TYPES CRUD)
// =====================================================================
app.get('/api/admin/product-types', requireAdmin, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  let list = await getLatestAppSettingList('product_types', productTypes);
  list = mergeProductTypesList(list);
  productTypes = list;
  res.json({ ok: true, types: list });
});

app.post('/api/admin/product-types', requireAdmin, async (req, res) => {
  const { name, note } = req.body || {};
  const cleanName = String(name || '').trim();
  if (!cleanName) {
    return res.status(400).json({ ok: false, message: 'Vui lòng nhập tên loại sản phẩm.' });
  }

  try {
    let list = mergeProductTypesList(await getLatestAppSettingList('product_types', productTypes));
    if (list.some(t => t.name.toLowerCase() === cleanName.toLowerCase())) {
      return res.status(409).json({ ok: false, message: `Loại sản phẩm "${cleanName}" đã tồn tại.` });
    }

    const newEntry = {
      name: cleanName,
      note: String(note || '').trim(),
      createdAt: Date.now()
    };
    list = mergeProductTypesList([...list, newEntry]);
    productTypes = list;
    await saveProductTypes(list);
    await broadcastUpdate('product_types_updated');
    res.json({ ok: true, type: newEntry, types: list });
  } catch (err) {
    console.error('Lỗi thêm loại sản phẩm:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi thêm loại sản phẩm.' });
  }
});

app.put('/api/admin/product-types', requireAdmin, async (req, res) => {
  const { oldName, newName, note, updateProducts } = req.body || {};
  const cleanOld = String(oldName || '').trim();
  const cleanNew = String(newName || '').trim();

  if (!cleanOld) {
    return res.status(400).json({ ok: false, message: 'Thiếu tên loại sản phẩm cần sửa.' });
  }
  if (!cleanNew) {
    return res.status(400).json({ ok: false, message: 'Tên loại sản phẩm mới không được để trống.' });
  }

  try {
    let list = mergeProductTypesList(await getLatestAppSettingList('product_types', productTypes));
    const idx = list.findIndex(t => t.name.toLowerCase() === cleanOld.toLowerCase());
    if (idx === -1) {
      return res.status(404).json({ ok: false, message: `Không tìm thấy loại "${cleanOld}".` });
    }

    const duplicateIdx = list.findIndex(t => t.name.toLowerCase() === cleanNew.toLowerCase());
    if (duplicateIdx !== -1 && duplicateIdx !== idx) {
      return res.status(409).json({ ok: false, message: `Loại sản phẩm "${cleanNew}" đã tồn tại.` });
    }

    const actualOldName = list[idx].name;
    list[idx] = {
      ...list[idx],
      name: cleanNew,
      note: note !== undefined ? String(note || '').trim() : (list[idx].note || ''),
      updatedAt: Date.now()
    };
    list = mergeProductTypesList(list);
    productTypes = list;
    await saveProductTypes(list);
    await broadcastUpdate('product_types_updated');

    let updatedProductsCount = 0;
    const shouldSyncProducts = updateProducts !== false && updateProducts !== 'false';
    if (shouldSyncProducts && actualOldName !== cleanNew) {
      let productsList = await getLatestAppSettingList('products', products);
      productsList.forEach(p => {
        if (p && String(p.loai || '').trim().toLowerCase() === actualOldName.toLowerCase()) {
          p.loai = cleanNew;
          p.updatedAt = Date.now();
          updatedProductsCount++;
        }
      });
      if (updatedProductsCount > 0) {
        if (IS_VERCEL) {
          products = productsList;
        } else {
          products = productsList;
        }
        await saveProducts(productsList);
        await broadcastUpdate('products_updated');
      }
    }

    res.json({ ok: true, type: list.find(t => t.name === cleanNew), updatedProductsCount, types: list });
  } catch (err) {
    console.error('Lỗi cập nhật loại sản phẩm:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi cập nhật loại sản phẩm.' });
  }
});

app.delete('/api/admin/product-types', requireAdmin, async (req, res) => {
  const rawName = (req.body && req.body.name) || req.query.name;
  const rawReassign = (req.body && req.body.reassignTo !== undefined) ? req.body.reassignTo : req.query.reassignTo;
  const cleanName = String(rawName || '').trim();
  const cleanReassign = rawReassign !== undefined && rawReassign !== null ? String(rawReassign).trim() : '';

  if (!cleanName) {
    return res.status(400).json({ ok: false, message: 'Thiếu tên loại sản phẩm cần xoá.' });
  }

  try {
    let list = mergeProductTypesList(await getLatestAppSettingList('product_types', productTypes));
    const targetIdx = list.findIndex(t => t.name.toLowerCase() === cleanName.toLowerCase());
    if (targetIdx === -1) {
      return res.status(404).json({ ok: false, message: `Không tìm thấy loại "${cleanName}".` });
    }

    const removedName = list[targetIdx].name;
    list.splice(targetIdx, 1);

    let reassignedCount = 0;
    let productsList = await getLatestAppSettingList('products', products);
    productsList.forEach(p => {
      if (p && String(p.loai || '').trim().toLowerCase() === removedName.toLowerCase()) {
        p.loai = cleanReassign;
        p.updatedAt = Date.now();
        reassignedCount++;
      }
    });

    if (reassignedCount > 0) {
      if (cleanReassign) {
        list = mergeProductTypesList(list, [cleanReassign]);
      }
      products = productsList;
      await saveProducts(productsList);
      await broadcastUpdate('products_updated');
    }

    productTypes = list;
    await saveProductTypes(list);
    await broadcastUpdate('product_types_updated');
    res.json({ ok: true, reassignedCount, types: list });
  } catch (err) {
    console.error('Lỗi xoá loại sản phẩm:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi xoá loại sản phẩm.' });
  }
});

app.post('/api/admin/product-types/sync', requireAdmin, async (req, res) => {
  try {
    const productsList = await getLatestAppSettingList('products', products);
    let list = mergeProductTypesList(await getLatestAppSettingList('product_types', productTypes));
    const beforeCount = list.length;
    list = mergeProductTypesList(list, productsList.map(p => p.loai));
    const addedCount = Math.max(0, list.length - beforeCount);

    productTypes = list;
    if (addedCount > 0 || !IS_VERCEL) {
      await saveProductTypes(list);
      await broadcastUpdate('product_types_updated');
    }
    res.json({ ok: true, addedCount, types: list });
  } catch (err) {
    console.error('Lỗi đồng bộ loại sản phẩm:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi đồng bộ loại sản phẩm.' });
  }
});

// =====================================================================
// KHỞI ĐỘNG SERVER (chỉ chạy khi KHÔNG ở trên Vercel)
// =====================================================================
if (!IS_VERCEL) {
  // Bắt lỗi không mong muốn để tránh thoát im lặng
  process.on('uncaughtException', (err) => {
    console.error('❌ uncaughtException:', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('❌ unhandledRejection:', reason);
  });

  app.listen(PORT, () => {
    console.log(`🚀 Server đang chạy tại http://localhost:${PORT}`);
    console.log(`🔑 Trang quản trị: http://localhost:${PORT}${ADMIN_PATH}`);
  });
}

module.exports = app;