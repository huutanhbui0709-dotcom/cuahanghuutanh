'use strict';
require('dotenv').config();

// Dọn dẹp dấu nháy kép/đơn và khoảng trắng thừa của biến môi trường
for (const key in process.env) {
  if (typeof process.env[key] === 'string') {
    process.env[key] = process.env[key].replace(/^["']|["']$/g, '').trim();
  }
}

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cookieParser = require('cookie');
const express = require('express');
const multer = require('multer');
const zlib = require('zlib');

const { neon } = require('@neondatabase/serverless');
const dbUrl = process.env.POSTGRES_URL || process.env.DATABASE_URL;
const sql = dbUrl ? neon(dbUrl, { fullResults: true }) : null;

// ── Storage (Cloudflare R2) ───────────────────────────────────────────
const { uploadImageFile, listFiles } = require('../lib/storage');
const {
  detectWorksheetAndHeaders,
  detectDataStartRow,
  NEW_PRODUCTS_SCHEMA,
  INVENTORY_IMPORT_SCHEMA,
} = require('../lib/misa-template');
const { parseInvoiceDirectly } = require('../lib/invoice-parser');
const {
  loadExistingReceiptsForCheck,
  resolveReceiptCodeForInvoice,
} = require('../lib/receipt-code');

const IS_VERCEL = !!process.env.VERCEL;
const SESSION_SECRET = process.env.SESSION_SECRET || 'change-this-secret-please';

// ── Auth helper (giống server.js) ─────────────────────────────────────
function parseCookies(request) {
  const cookieHeader = request.headers.cookie || '';
  try {
    return cookieParser.parse(cookieHeader);
  } catch (err) {
    return {};
  }
}

function requireAdmin(req, res, next) {
  const cookies = parseCookies(req);
  const token = cookies.admin_token;
  const expectedToken = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update('admin')
    .digest('hex');
  if (token === expectedToken) return next();
  return res.status(401).json({ ok: false, message: 'Chưa đăng nhập quản trị.' });
}

// ── ExcelJS monkey-patch (chống crash MISA template) ─────────────────
let isExcelJsPatched = false;
function applyExcelJsPatch() {
  if (isExcelJsPatched) return;
  try {
    const CfRuleXform = require('exceljs/lib/xlsx/xform/sheet/cf/cf-rule-xform');
    const _origRender = CfRuleXform.prototype.render;
    CfRuleXform.prototype.render = function (xmlStream, model) {
      if (model) { if (!model.formulae) model.formulae = []; }
      try { return _origRender.call(this, xmlStream, model); } catch (e) {
        console.warn('[ExcelJS Warning] Bỏ qua lỗi CfRuleXform.render:', e.message);
      }
    };
    const _origRenderExpression = CfRuleXform.prototype.renderExpression;
    CfRuleXform.prototype.renderExpression = function (xmlStream, model) {
      if (model) {
        if (!model.formulae) model.formulae = [];
        if (model.formulae.length === 0) model.formulae.push('');
      }
      try { return _origRenderExpression.call(this, xmlStream, model); } catch (e) {
        console.warn('[ExcelJS Warning] Bỏ qua lỗi renderExpression:', e.message);
      }
    };
    const _origRenderCellIs = CfRuleXform.prototype.renderCellIs;
    CfRuleXform.prototype.renderCellIs = function (xmlStream, model) {
      if (model) { if (!model.formulae) model.formulae = []; }
      try { return _origRenderCellIs.call(this, xmlStream, model); } catch (e) {
        console.warn('[ExcelJS Warning] Bỏ qua lỗi renderCellIs:', e.message);
      }
    };
    isExcelJsPatched = true;
  } catch (ignored) { }
}

// ── Load shared state tối thiểu từ DB ────────────────────────────────
// (tools function cần products, suppliers, settings để đối chiếu sản phẩm)
let products = [];
let suppliers = [];
let settings = {};
let isInitialized = false;
let initPromise = null;

// Timestamps để phát hiện dữ liệu mới — giống syncVercelCache() trong server.js
const instanceTimestamps = { products: 0, suppliers: 0, settings: 0 };

async function loadSharedState() {
  const prodPath = path.join(__dirname, '..', 'data', 'products.json');
  const supPath = path.join(__dirname, '..', 'data', 'suppliers.json');
  const setPath = path.join(__dirname, '..', 'data', 'settings.json');

  if (sql && typeof sql === 'function') {
    try {
      const [prodResult, supResult, setResult, updatesResult] = await Promise.all([
        sql`SELECT value FROM app_settings WHERE key = 'products'`,
        sql`SELECT value FROM app_settings WHERE key = 'suppliers'`,
        sql`SELECT value FROM app_settings WHERE key = 'settings'`,
        sql`SELECT topic, updated_at FROM last_updates`.catch(() => ({ rows: [] })),
      ]);
      const prodRows = prodResult.rows ?? prodResult;
      const supRows = supResult.rows ?? supResult;
      const setRows = setResult.rows ?? setResult;

      if (prodRows.length > 0) products = JSON.parse(prodRows[0].value);
      if (supRows.length > 0) suppliers = JSON.parse(supRows[0].value);
      if (setRows.length > 0) settings = JSON.parse(setRows[0].value);

      // Lấy timestamp từ DB để syncToolsCache sau này so sánh đúng
      // (dùng Date.now() sẽ luôn lớn hơn last_updates, làm sync không bao giờ chạy)
      const updRows = updatesResult.rows ?? updatesResult;
      updRows.forEach(r => {
        const topic = r.topic;
        if (topic in instanceTimestamps) instanceTimestamps[topic] = Number(r.updated_at);
      });

      console.log(`[tools] Đã load: ${products.length} sản phẩm, ${suppliers.length} nhà cung cấp từ Vercel DB.`);
      isInitialized = true;
      return;
    } catch (err) {
      console.error('[tools] Lỗi load shared state từ DB:', err.message);
    }
  }

  // Fallback to local files
  try {
    if (fs.existsSync(prodPath)) products = JSON.parse(fs.readFileSync(prodPath, 'utf8'));
    if (fs.existsSync(supPath)) suppliers = JSON.parse(fs.readFileSync(supPath, 'utf8'));
    if (fs.existsSync(setPath)) settings = JSON.parse(fs.readFileSync(setPath, 'utf8'));
    console.log(`[tools] Đã load: ${products.length} sản phẩm, ${suppliers.length} nhà cung cấp từ File cục bộ.`);
  } catch (err) {
    console.error('[tools] Lỗi load shared state từ File cục bộ:', err.message);
  }
  isInitialized = true;
}

// Đồng bộ cache theo last_updates — đảm bảo tools luôn dùng dữ liệu mới nhất từ DB.
// Giống hệt syncVercelCache() trong server.js để không bao giờ bị stale cache.
async function syncToolsCache() {
  if (!sql || typeof sql !== 'function') return;
  try {
    const updatesResult = await sql`SELECT topic, updated_at FROM last_updates`;
    const rows = updatesResult.rows ?? updatesResult;
    const updates = {};
    rows.forEach(r => { updates[r.topic] = Number(r.updated_at); });

    if (updates.products && updates.products > instanceTimestamps.products) {
      const r = await sql`SELECT value FROM app_settings WHERE key = 'products'`;
      const pr = r.rows ?? r;
      if (pr.length > 0) {
        products = JSON.parse(pr[0].value);
        instanceTimestamps.products = updates.products;
        console.log(`[tools] Sync: đã cập nhật ${products.length} sản phẩm từ DB.`);
      }
    }
    if (updates.suppliers && updates.suppliers > instanceTimestamps.suppliers) {
      const r = await sql`SELECT value FROM app_settings WHERE key = 'suppliers'`;
      const sr = r.rows ?? r;
      if (sr.length > 0) {
        suppliers = JSON.parse(sr[0].value);
        instanceTimestamps.suppliers = updates.suppliers;
        console.log(`[tools] Sync: đã cập nhật ${suppliers.length} nhà cung cấp từ DB.`);
      }
    }
    if (updates.settings && updates.settings > instanceTimestamps.settings) {
      const r = await sql`SELECT value FROM app_settings WHERE key = 'settings'`;
      const sr = r.rows ?? r;
      if (sr.length > 0) {
        settings = JSON.parse(sr[0].value);
        instanceTimestamps.settings = updates.settings;
      }
    }
  } catch (err) {
    console.error('[tools] Lỗi sync cache:', err.message);
  }
}

async function ensureInitialized() {
  if (isInitialized) return;
  if (!initPromise) initPromise = loadSharedState();
  await initPromise;
}

async function getFreshProductsAndSuppliers() {
  await ensureInitialized();
  if (IS_VERCEL && sql) {
    try {
      const [prodRes, supRes] = await Promise.all([
        sql`SELECT value FROM app_settings WHERE key = 'products'`,
        sql`SELECT value FROM app_settings WHERE key = 'suppliers'`,
      ]);
      const prodRows = prodRes.rows ?? prodRes;
      const supRows = supRes.rows ?? supRes;
      if (prodRows.length > 0) products = JSON.parse(prodRows[0].value);
      if (supRows.length > 0) suppliers = JSON.parse(supRows[0].value);
    } catch (e) {
      console.warn('[tools] Lỗi đọc fresh products/suppliers từ DB:', e.message);
    }
  } else {
    const prodPath = path.join(__dirname, '..', 'data', 'products.json');
    const supPath = path.join(__dirname, '..', 'data', 'suppliers.json');
    try {
      if (fs.existsSync(prodPath)) products = JSON.parse(fs.readFileSync(prodPath, 'utf8'));
      if (fs.existsSync(supPath)) suppliers = JSON.parse(fs.readFileSync(supPath, 'utf8'));
    } catch (e) {
      console.warn('[tools] Lỗi đọc fresh products/suppliers từ file cục bộ:', e.message);
    }
  }
  return { products, suppliers };
}

// ── Multer configs ────────────────────────────────────────────────────
const uploadInvoice = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    if (/\.(pdf|xml|png|jpe?g|webp|bmp|jfif)$/i.test(file.originalname)) cb(null, true);
    else cb(new Error('Chỉ chấp nhận file PDF, XML hoặc hình ảnh (PNG, JPG, WEBP, BMP, JFIF).'));
  },
  limits: { fileSize: 5 * 1024 * 1024 },
});

const uploadExcel = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    if (/\.(xlsx|xls)$/i.test(file.originalname)) cb(null, true);
    else cb(new Error('Chỉ chấp nhận file Excel (.xlsx hoặc .xls).'));
  },
  limits: { fileSize: 10 * 1024 * 1024 },
});

// ── Helper functions ──────────────────────────────────────────────────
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

function normalizeProductCode(c) {
  if (!c) return '';
  return String(c).trim().toLowerCase()
    .replace(/[/:*?"<>|]/g, '_')
    .replace(/[-\s]/g, '_');
}

function compactName(str) {
  if (!str) return '';
  return str.toLowerCase()
    .replace(/[\s\-×x\/\.]/g, '') // bỏ space, gạch ngang, dấu x/×, dấu chấm, dấu slash
    .trim();
}

function cleanTaxCode(tax) {
  if (!tax) return '';
  const s = String(tax).trim();
  if (/[A-Za-z]/.test(s)) return ''; // Bỏ qua Mã CQT dạng hex, chỉ giữ MST số
  const digits = s.replace(/\D/g, '');
  return (digits.length >= 10 && digits.length <= 14) ? digits : '';
}

function cleanCompanyName(name) {
  if (!name) return '';
  return String(name)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(cong ty|cty|tnhh|co phan|cp|mtv|mot thanh vien|1tv|2tv|hai thanh vien|trach nhiem huu han|doanh nghiep tu nhan|dntn|ho kinh doanh|hkd|thuong mai|dich vu|tm dv|tmdv|san xuat|sx|xuat nhap khau|xnk)\b/g, ' ')
    .replace(/\s+/g, ' ')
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

// ── Express app ───────────────────────────────────────────────────────
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

const TOOLS_ROUTE_PREFIXES = ['/api/tools', '/api/admin/tools', '/api/suppliers/import'];
function isToolsRoute(reqPath) {
  const p = String(reqPath || '');
  return TOOLS_ROUTE_PREFIXES.some(prefix => p === prefix || p.startsWith(prefix + '/'));
}

// Middleware: chỉ chạy cho các route thuộc nhóm tools để không ảnh hưởng route khác (kể cả trên local)
app.use(async (req, res, next) => {
  if (!isToolsRoute(req.path)) return next();
  try {
    await ensureInitialized();
    // Đồng bộ cache mỗi request — phát hiện sản phẩm/nhà cung cấp mới được thêm
    await syncToolsCache();
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  } catch (err) {
    console.error('[tools] Lỗi khởi tạo:', err);
    res.status(500).send('Lỗi khởi tạo tools server.');
  }
});

// Hàm bốc tách hóa đơn trực tiếp được tách sang lib/invoice-parser.js

function matchInvoiceProductsAndSuppliers(inv, systemProducts, systemSuppliers) {
  if (!inv) return;

  if (inv.products && Array.isArray(inv.products) && systemProducts && systemProducts.length > 0) {
    for (const prod of inv.products) {
      const prodNameLower = (prod.name || '').toLowerCase().trim();
      const prodCodeLower = (prod.code || '').toLowerCase().trim();
      const hasMatch = systemProducts.some(sysP => {
        const sysCodeRaw = (sysP.ma || '').toLowerCase().trim();
        const sysNameLower = (sysP.ten || '').toLowerCase().trim();

        // 1. Khớp chính xác theo mã SP
        if (prodCodeLower && sysCodeRaw && sysCodeRaw === prodCodeLower) return true;
        // 2. Mã SP có trong tên sản phẩm hóa đơn (vd: "...model COV-22-RS")
        if (sysCodeRaw && prodNameLower.includes(sysCodeRaw)) return true;
        if (sysCodeRaw.length >= 6 && sysCodeRaw.includes(prodNameLower)) return true;

        // 3. So sánh tên rút gọn: bỏ khoảng trắng/dấu phân cách
        // VD: "màn phủ 1mx100m" ↔ "màn phủ 1m x 100m" → compact khớp
        const prodCompact = compactName(prodNameLower);
        const sysCompact = compactName(sysNameLower);
        if (prodCompact && sysCompact) {
          if (prodCompact === sysCompact) return true;
          const minLen = Math.min(prodCompact.length, sysCompact.length);
          if (minLen >= 5 && (prodCompact.includes(sysCompact) || sysCompact.includes(prodCompact))) return true;
        }

        // 4. Số chứa trong tên (soft guard — chỉ loại nếu cả hai có số VÀ khác nhau rõ ràng)
        const prodNums = (prodNameLower.match(/\d+/g) || []).sort().join(',');
        const sysNums = (sysNameLower.match(/\d+/g) || []).sort().join(',');
        if (prodNums && sysNums && prodNums !== sysNums) return false;

        // 5. Độ tương đồng Levenshtein (ngưỡng 0.80)
        const sim = calculateSimilarity(prodNameLower, sysNameLower);
        if (sim >= 0.80) return true;

        // 6. Tên nằm trong nhau (tên dài bao tên ngắn)
        if (prodNameLower.length >= 5 && sysNameLower.length >= 5) {
          if (prodNameLower.includes(sysNameLower) || sysNameLower.includes(prodNameLower)) return true;
        }
        return false;
      });
      if (!hasMatch) prod.isNewSystemProduct = true;
    }
  }

  if (systemSuppliers && systemSuppliers.length > 0) {
    const sellerLower = (inv.sellerName || '').toLowerCase().trim();
    const invTax = cleanTaxCode(inv.taxCode);
    const sellerClean = cleanCompanyName(sellerLower);

    const matchedSup = systemSuppliers.find(sup => {
      // 1. So khớp chính xác theo Mã số thuế (MST) - tiêu chí tuyệt đối
      const supTax = cleanTaxCode(sup.tax_code);
      if (invTax && supTax && invTax === supTax) return true;

      if (!sellerLower) return false;
      const supName = (sup.name || '').toLowerCase().trim();
      if (!supName) return false;

      // 2. Tên chính xác hoặc chứa nhau
      if (sellerLower === supName) return true;
      if (sellerLower.length >= 6 && (sellerLower.includes(supName) || supName.includes(sellerLower))) return true;

      // 3. Tên sau khi chuẩn hóa (loại bỏ Cty, TNHH, TM, DV...)
      const supClean = cleanCompanyName(supName);
      if (sellerClean && supClean) {
        if (sellerClean === supClean) return true;
        if (sellerClean.length >= 4 && supClean.length >= 4 && (sellerClean.includes(supClean) || supClean.includes(sellerClean))) return true;
        if (calculateSimilarity(sellerClean, supClean) >= 0.75) return true;
        return false;
      }

      // 4. Fallback khi tên sau chuẩn hóa bị rỗng (tên toàn từ chung)
      const sim = calculateSimilarity(sellerLower, supName);
      return sim >= 0.85;
    });

    if (matchedSup) {
      inv.isNewSupplier = false;
      inv.matchedSupplier = { code: matchedSup.code, name: matchedSup.name, tax_code: matchedSup.tax_code };
    } else {
      inv.isNewSupplier = true;
    }
  } else {
    if (inv.sellerName) inv.isNewSupplier = true;
  }
}

// =====================================================================
// ROUTE: POST /api/tools/parse-invoice (Đọc hóa đơn GTGT: Trực tiếp hoặc AI)
// =====================================================================
app.post('/api/tools/parse-invoice', requireAdmin, uploadInvoice.array('files', 15), async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ ok: false, message: 'Không có file PDF, XML hoặc hình ảnh nào được tải lên.' });
    }

    const mode = (req.body && req.body.mode) || req.query.mode || 'ai';
    let reservedArr = [];
    if (req.body && req.body.reservedCodes) {
      try {
        const parsedRes = typeof req.body.reservedCodes === 'string'
          ? JSON.parse(req.body.reservedCodes)
          : req.body.reservedCodes;
        if (Array.isArray(parsedRes)) reservedArr = parsedRes;
      } catch (_) {}
    }
    const reservedCodes = new Set(reservedArr);

    const [{ products: systemProducts, suppliers: systemSuppliers }, existingReceipts] = await Promise.all([
      getFreshProductsAndSuppliers(),
      loadExistingReceiptsForCheck({ sql, isVercel: IS_VERCEL, dataDir: path.join(__dirname, '..', 'data') }),
    ]);

    function attachReceiptResolution(inv) {
      const resolution = resolveReceiptCodeForInvoice(inv, existingReceipts, reservedCodes);
      inv.resolvedDocumentNumber = resolution.resolvedDocumentNumber;
      inv.originalDocumentNumber = resolution.originalDocumentNumber;
      inv.wasCodeAdjusted = resolution.wasCodeAdjusted;
      inv.adjustmentReason = resolution.adjustmentReason;
      inv.isDuplicateInInventory = resolution.isDuplicate;
      inv.duplicateReceipt = resolution.duplicateReceipt;
    }

    const results = [];

    // ── CHẾ ĐỘ 1: PHÂN TÍCH TRỰC TIẾP KHÔNG DÙNG AI (NHANH, MIỄN PHÍ) ───
    if (mode === 'direct') {
      for (const file of req.files) {
        const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
        try {
          const invoiceList = await parseInvoiceDirectly(file.buffer, originalName, file.mimetype);

          for (let invIdx = 0; invIdx < invoiceList.length; invIdx++) {
            const inv = invoiceList[invIdx];
            matchInvoiceProductsAndSuppliers(inv, systemProducts, systemSuppliers);
            attachReceiptResolution(inv);

            const displayFileName = invoiceList.length > 1
              ? `${originalName} (HĐ ${invIdx + 1}${inv.invoiceNumber ? ` - Số ${inv.invoiceNumber}` : ''})`
              : originalName;

            results.push({
              ok: true,
              fileName: displayFileName,
              originalFileName: originalName,
              invoiceIndex: invIdx + 1,
              totalInFile: invoiceList.length,
              data: inv
            });
          }
        } catch (err) {
          console.error(`[Direct Parse] Lỗi xử lý file ${originalName}:`, err.message);
          results.push({ ok: false, fileName: originalName, message: err.message });
        } finally {
          file.buffer = null;
        }
      }

      return res.json({ ok: true, results });
    }

    // ── CHẾ ĐỘ 2: PHÂN TÍCH BẰNG GOOGLE GEMINI AI ─────────────────────
    const apiKey = (settings.geminiKeySource === 'custom' && settings.geminiApiKey)
      ? settings.geminiApiKey
      : process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ ok: false, message: 'Chưa cấu hình Gemini API Key trong hệ thống. Vui lòng nhập ở phần Công cụ hoặc kiểm tra cấu hình file .env.' });
    }

    // Lazy-load heavy lib
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const genAI = new GoogleGenerativeAI(apiKey);
    const candidateModels = [
      'gemini-3.6-flash',
      'gemini-3-flash-preview',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.5-flash',
      'gemini-flash-latest',
      'gemini-flash-lite-latest',
      'gemini-3.7-flash',
      'gemini-3.8-flash'
    ];

    const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const skippedModels = new Set();
    let preferredModel = null;

    async function generateWithFallback(parts) {
      let lastError = null;
      const orderedModels = preferredModel
        ? [preferredModel, ...candidateModels.filter(m => m !== preferredModel)]
        : candidateModels;

      for (const modelName of orderedModels) {
        if (skippedModels.has(modelName)) continue;

        for (let attempt = 1; attempt <= 2; attempt++) {
          let timer = null;
          try {
            const m = genAI.getGenerativeModel({
              model: modelName,
              generationConfig: { responseMimeType: 'application/json' }
            });
            const callPromise = m.generateContent(parts);
            const timeoutPromise = new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error(`Model ${modelName} timeout sau 22 giây`)), 22000);
            });
            const res = await Promise.race([callPromise, timeoutPromise]);
            clearTimeout(timer);
            preferredModel = modelName;
            console.log(`[Gemini AI] Xử lý hóa đơn thành công với model: ${modelName}`);
            return res;
          } catch (err) {
            if (timer) clearTimeout(timer);
            lastError = err;
            const msg = err.message || '';
            const isQuotaOrMissing = /429|resource exhausted|quota|404|not found/i.test(msg);
            if (isQuotaOrMissing) {
              console.warn(`[Gemini AI] Model ${modelName} hết quota/không khả dụng, chuyển nhanh sang model khác:`, msg.split('\n')[0]);
              skippedModels.add(modelName);
              if (preferredModel === modelName) preferredModel = null;
              break; // Không retry 429/quota, nhảy ngay sang model tiếp theo
            }
            const isTransient = /503|high demand|timeout|temporar/i.test(msg);
            console.warn(`[Gemini AI] Model ${modelName} (lần ${attempt}) gặp lỗi:`, msg.split('\n')[0]);
            if (isTransient && attempt < 2) {
              await delay(600);
              continue;
            }
            break;
          }
        }
      }

      // Thông báo lỗi rõ ràng nếu tất cả models đều gặp sự cố
      let friendlyMsg = lastError ? lastError.message : 'Không thể xử lý hóa đơn qua AI.';
      if (/503|high demand/i.test(friendlyMsg)) {
        friendlyMsg = 'Hệ thống Google Gemini AI hiện đang quá tải tạm thời (503 High Demand). Vui lòng bấm "Thử lại xử lý hóa đơn" sau vài giây.';
      } else if (/429|resource exhausted|quota/i.test(friendlyMsg)) {
        friendlyMsg = 'Gemini API Key đã vượt quá hạn ngạch gọi (429 Rate Limit). Vui lòng thử lại sau giây lát hoặc cấu hình API Key khác trong tab Cấu hình Gemini Key.';
      } else if (/API_KEY_INVALID|API key not valid/i.test(friendlyMsg)) {
        friendlyMsg = 'Gemini API Key không hợp lệ hoặc chưa được kích hoạt. Vui lòng kiểm tra lại cấu hình Key trong tab Cấu hình Gemini Key hoặc file .env.';
      }

      const customErr = new Error(friendlyMsg);
      customErr.originalMessage = lastError ? lastError.message : '';
      throw customErr;
    }

    for (const file of req.files) {
      const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
      try {
        const prompt = `Hãy đọc kỹ tài liệu hóa đơn GTGT (dạng PDF hoặc hình ảnh) được cung cấp. File có thể chứa 1 hóa đơn hoặc NHIỀU HÓA ĐƠN KHÁC NHAU (nhiều trang, mỗi trang hoặc mỗi phần có thể là một hóa đơn riêng).

YÊU CẦU BẮT BUỘC:
1. Phát hiện và trích xuất TẤT CẢ các hóa đơn có trong file thành một MẢNG JSON các đối tượng hóa đơn: [ { ... }, { ... } ].
2. QUY TẮC TÁCH HÓA ĐƠN: Tách thành các hóa đơn riêng biệt khi phát hiện:
   - Số hóa đơn (Số / No.) thay đổi
   - Ký hiệu (Serial) thay đổi
   - Mã CQT / Mã tra cứu thay đổi
   - Ngày hóa đơn hoặc Đơn vị bán/mua thay đổi
   - Xuất hiện tiêu đề "HÓA ĐƠN GIÁ TRỊ GIA TĂNG" mới hoặc chữ ký số mới của hóa đơn khác.
3. QUY TẮC GỘP HÓA ĐƠN NHIỀU TRANG: Nếu một hóa đơn kéo dài qua nhiều trang (cùng Số hóa đơn, cùng Ký hiệu / Mã CQT / Đơn vị bán), hãy GỘP TOÀN BỘ danh sách sản phẩm từ tất cả các trang đó vào DUY NHẤT 1 đối tượng hóa đơn trong mảng.
4. ĐỊNH DẠNG JSON TRẢ VỀ: Luôn luôn là một MẢNG JSON [ { ... } ] theo cấu trúc:
[
  {
    "sellerName": "Tên đơn vị bán hàng",
    "serial": "Ký hiệu hóa đơn (Ký hiệu / Serial, ví dụ: 1C26TAA)",
    "invoiceNumber": "Số hóa đơn (Số / No., ví dụ: 00034652)",
    "taxCode": "Mã của cơ quan thuế hoặc Mã số thuế người bán",
    "invoiceDate": {
      "date": "Ngày (dạng số ví dụ: 27)",
      "month": "Tháng (dạng số ví dụ: 08)",
      "year": "Năm (dạng số ví dụ: 2026)"
    },
    "products": [
      {
        "name": "Tên sản phẩm / hàng hóa",
        "unit": "ĐVT",
        "quantity": 10,
        "price": 5000,
        "amount": 50000,
        "taxPercent": 8
      }
    ]
  }
]
Lưu ý: "taxPercent" là phần trăm thuế suất GTGT (VAT) áp dụng riêng cho sản phẩm (ví dụ: 0, 5, 8, 10). Nếu không ghi hoặc thuế suất 0% thì trả về 0.`;

        const response = await generateWithFallback([
          prompt,
          {
            inlineData: {
              data: file.buffer.toString('base64'),
              mimeType: file.mimetype || 'application/pdf'
            }
          }
        ]);

        const textResult = response.response.text();
        let cleanedText = textResult
          .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
          .replace(/\/\/[^\n]*/g, '')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/,\s*([}\]])/g, '$1')
          .trim();

        if (!cleanedText.startsWith('{') && !cleanedText.startsWith('[')) {
          const firstBrace = cleanedText.indexOf('{');
          const firstBracket = cleanedText.indexOf('[');
          const start = firstBrace === -1 ? firstBracket : (firstBracket === -1 ? firstBrace : Math.min(firstBrace, firstBracket));
          if (start !== -1) cleanedText = cleanedText.slice(start);
        }

        const parsed = JSON.parse(cleanedText);

        // Chuẩn hóa kết quả thành danh sách hóa đơn (hỗ trợ cả Array và Object đơn)
        let invoiceList = [];
        if (Array.isArray(parsed)) {
          invoiceList = parsed;
        } else if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed.invoices)) invoiceList = parsed.invoices;
          else if (Array.isArray(parsed.data)) invoiceList = parsed.data;
          else invoiceList = [parsed];
        }

        // Lọc bỏ phần tử không hợp lệ
        invoiceList = invoiceList.filter(inv => inv && typeof inv === 'object');
        if (invoiceList.length === 0) {
          invoiceList = [parsed];
        }

        for (let invIdx = 0; invIdx < invoiceList.length; invIdx++) {
          const inv = invoiceList[invIdx];

          matchInvoiceProductsAndSuppliers(inv, systemProducts, systemSuppliers);
          attachReceiptResolution(inv);

          const displayFileName = invoiceList.length > 1
            ? `${originalName} (HĐ ${invIdx + 1}${inv.invoiceNumber ? ` - Số ${inv.invoiceNumber}` : ''})`
            : originalName;

          results.push({
            ok: true,
            fileName: displayFileName,
            originalFileName: originalName,
            invoiceIndex: invIdx + 1,
            totalInFile: invoiceList.length,
            data: inv
          });
        }
      } catch (err) {
        console.error(`Lỗi xử lý file ${originalName}:`, err);
        results.push({ ok: false, fileName: originalName, message: err.message });
      } finally {
        file.buffer = null;
      }
    }

    res.json({ ok: true, results });
  } catch (err) {
    console.error('Lỗi API parse-invoice:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi xử lý hóa đơn: ' + err.message });
  }
});

// =====================================================================
// ROUTE: POST /api/tools/export-inventory (ExcelJS — xuất phiếu nhập kho)
// =====================================================================
app.post('/api/tools/export-inventory', requireAdmin, async (req, res) => {
  try {
    let body = req.body;
    if (!body) return res.status(400).json({ ok: false, message: 'Dữ liệu hóa đơn không hợp lệ.' });
    let invoices = Array.isArray(body) ? body : (Array.isArray(body.invoices) ? body.invoices : [body]);
    const reservedCodes = new Set(Array.isArray(body.reservedCodes) ? body.reservedCodes : []);

    const templatePath = path.join(__dirname, '..', 'data', 'template', 'Nhap_khau_phieu_nhap_kho.xlsx');
    if (!fs.existsSync(templatePath)) {
      return res.status(404).json({ ok: false, message: 'Không tìm thấy file template Nhap_khau_phieu_nhap_kho.xlsx' });
    }

    const existingReceipts = await loadExistingReceiptsForCheck({
      sql,
      isVercel: IS_VERCEL,
      dataDir: path.join(__dirname, '..', 'data'),
    });

    applyExcelJsPatch();
    const ExcelJS = require('exceljs');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(templatePath);

    const detected = detectWorksheetAndHeaders(workbook, INVENTORY_IMPORT_SCHEMA, {
      preferredSheetNames: ['nhap kho'],
      minMatchedFields: 4,
    });

    let worksheet = detected ? detected.worksheet : workbook.getWorksheet(1);
    const headerRowNumber = detected ? detected.headerRowNumber : 8;
    const colIndices = detected ? detected.colMap : {
      importType: 1, date: 2, serial: 3, supplierCode: 4, supplierName: 5, description: 6,
      paymentMethod: 7, productCode: 8, productName: 9, warehouseCode: 12,
      unit: 14, quantity: 15, price: 16, amount: 17,
      discountPercent: 18, discountAmount: 19, taxPercent: 20, taxAmount: 21, paymentAmount: 22
    };
    const dataStartRow = detectDataStartRow(worksheet, headerRowNumber, colIndices);

    const suppliersList = suppliers;
    const systemProducts = products;

    const normalizeName = (str) => {
      if (!str) return '';
      return str.toLowerCase().replace(/\s+/g, ' ').replace(/[.,-]/g, '').trim();
    };

    const sampleRow = worksheet.getRow(dataStartRow);
    const importTypeCol = colIndices.importType || 1;
    const defaultImportType = sampleRow.getCell(importTypeCol).value;
    const defaultWarehouseCode = colIndices.warehouseCode ? sampleRow.getCell(colIndices.warehouseCode).value : null;

    worksheet.eachRow({ includeEmpty: true }, (row) => {
      row.eachCell({ includeEmpty: true }, (cell) => {
        const v = cell.value;
        if (v && typeof v === 'object' && (v.formula || v.sharedFormula)) {
          cell.value = (v.result !== undefined && v.result !== null) ? v.result : null;
        }
      });
    });

    const _cleanBuf = await workbook.xlsx.writeBuffer();
    await workbook.xlsx.load(_cleanBuf);
    worksheet = detected
      ? (workbook.getWorksheet(detected.worksheet.name) || workbook.getWorksheet(1))
      : workbook.getWorksheet(1);

    const firstDataRow = worksheet.getRow(dataStartRow);
    const lastTemplateRow = worksheet.rowCount;
    for (let r = dataStartRow; r <= lastTemplateRow; r++) {
      const tplRow = worksheet.getRow(r);
      tplRow.eachCell({ includeEmpty: true }, (cell) => { cell.value = null; });
      tplRow.commit();
    }

    let currentRow = dataStartRow;
    const resolvedDocNumbers = [];
    let anyAdjusted = false;
    let anyDuplicate = false;

    for (const inv of invoices) {
      const resolution = resolveReceiptCodeForInvoice(inv, existingReceipts, reservedCodes);
      const documentNumber = resolution.resolvedDocumentNumber;
      resolvedDocNumbers.push(documentNumber);
      if (resolution.wasCodeAdjusted) anyAdjusted = true;
      if (resolution.isDuplicate) anyDuplicate = true;

      const sellerNameNormalized = normalizeName(inv.sellerName);
      const foundSupplier = suppliersList.find(s => {
        const supNorm = normalizeName(s.name);
        if (!supNorm) return false;
        const sim = calculateSimilarity(supNorm, sellerNameNormalized);
        return supNorm === sellerNameNormalized || sim >= 0.8 || supNorm.includes(sellerNameNormalized) || sellerNameNormalized.includes(supNorm);
      });

      let supplierCode = 'NCC_MOI';
      let supplierName = inv.sellerName || 'N/A';
      if (foundSupplier) { supplierCode = foundSupplier.code; supplierName = foundSupplier.name; }

      let dateStr = '';
      if (inv.invoiceDate) {
        const d = String(inv.invoiceDate.date || '').padStart(2, '0');
        const m = String(inv.invoiceDate.month || '').padStart(2, '0');
        const y = inv.invoiceDate.year || '';
        if (d && m && y) dateStr = `${d}/${m}/${y}`;
      }

      const invRefLabel = (inv.invoiceNumber && !/^(?:n\/a|null|undefined|-+)$/i.test(String(inv.invoiceNumber).trim()))
        ? inv.invoiceNumber
        : documentNumber;
      const descriptionText = `Nhập kho hàng hóa hóa đơn của NCC ${supplierCode} - Số HĐ: ${invRefLabel} ngày ${dateStr}`;
      const invProducts = inv.products || [];

      for (let pIdx = 0; pIdx < invProducts.length; pIdx++) {
        const p = invProducts[pIdx];
        const row = worksheet.getRow(currentRow);

        if (currentRow > dataStartRow) {
          row.height = firstDataRow.height;
          firstDataRow.eachCell({ includeEmpty: true }, (srcCell, colNumber) => {
            const destCell = row.getCell(colNumber);
            destCell.style = JSON.parse(JSON.stringify(srcCell.style));
            destCell.value = null;
          });
        }

        if (colIndices.importType || !detected) row.getCell(importTypeCol).value = defaultImportType;
        if (colIndices.warehouseCode) row.getCell(colIndices.warehouseCode).value = defaultWarehouseCode;
        if (colIndices.date) row.getCell(colIndices.date).value = dateStr;

        if (colIndices.serial) row.getCell(colIndices.serial).value = documentNumber;
        if (colIndices.supplierCode) row.getCell(colIndices.supplierCode).value = supplierCode;
        if (colIndices.supplierName) row.getCell(colIndices.supplierName).value = supplierName;
        if (colIndices.description) row.getCell(colIndices.description).value = descriptionText;
        if (colIndices.paymentMethod) row.getCell(colIndices.paymentMethod).value = inv.paymentMethod || 'Tiền mặt';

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
        let pUnit = p.unit || '';
        if (systemMatch) { pCode = systemMatch.ma; pName = systemMatch.ten; pUnit = systemMatch.donvi || pUnit; }

        const qty = parseCleanNumber(p.quantity);
        const price = parseCleanNumber(p.price);
        const amount = parseCleanNumber(p.amount);

        if (colIndices.productCode) row.getCell(colIndices.productCode).value = pCode;
        if (colIndices.productName) row.getCell(colIndices.productName).value = pName;
        if (colIndices.unit) row.getCell(colIndices.unit).value = pUnit;
        if (colIndices.quantity) row.getCell(colIndices.quantity).value = qty;
        if (colIndices.price) row.getCell(colIndices.price).value = price;
        if (colIndices.amount) row.getCell(colIndices.amount).value = amount;

        const taxRate = p.taxPercent !== undefined ? Number(p.taxPercent) : 0;
        const taxAmt = Math.round(amount * taxRate / 100);

        if (colIndices.discountPercent) row.getCell(colIndices.discountPercent).value = 0;
        if (colIndices.discountAmount) row.getCell(colIndices.discountAmount).value = 0;
        if (colIndices.taxPercent) row.getCell(colIndices.taxPercent).value = taxRate / 100;
        if (colIndices.taxAmount) row.getCell(colIndices.taxAmount).value = taxAmt;
        if (colIndices.paymentAmount) row.getCell(colIndices.paymentAmount).value = amount + taxAmt;

        row.commit();
        currentRow++;
      }
    }

    const resolvedHeaderVal = resolvedDocNumbers.join(',');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=Nhap_khau_phieu_nhap_kho_export.xlsx');
    if (resolvedHeaderVal) res.setHeader('X-Resolved-Document-Number', resolvedHeaderVal);
    res.setHeader('X-Code-Adjusted', anyAdjusted ? '1' : '0');
    res.setHeader('X-Duplicate-In-Inventory', anyDuplicate ? '1' : '0');
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('Lỗi API export-inventory:', err);
    res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi xuất Excel: ' + err.message });
  }
});

// =====================================================================
// ROUTE: POST /api/tools/export-new-products (ExcelJS — xuất hàng hóa mới MISA)
// =====================================================================
app.post('/api/tools/export-new-products', requireAdmin, async (req, res) => {
  try {
    const newProducts = req.body;
    if (!newProducts || !Array.isArray(newProducts) || newProducts.length === 0) {
      return res.status(400).json({ ok: false, message: 'Danh sách sản phẩm không hợp lệ.' });
    }

    const templatePath = path.join(__dirname, '..', 'data', 'template', 'Nhap_khau_hang_hoa.xlsx');
    if (!fs.existsSync(templatePath)) {
      return res.status(404).json({ ok: false, message: 'Không tìm thấy file mẫu Nhap_khau_hang_hoa.xlsx' });
    }

    applyExcelJsPatch();
    const ExcelJS = require('exceljs');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(templatePath);

    const detected = detectWorksheetAndHeaders(workbook, NEW_PRODUCTS_SCHEMA, {
      preferredSheetNames: ['tep nhap khau', 'tep_nhap_khau', 'nhap khau'],
      excludeSheetKeywords: ['huong dan'],
      minMatchedFields: 3,
    });

    if (!detected) {
      return res.status(500).json({
        ok: false,
        message: 'Không nhận diện được bảng tiêu đề cột trong file mẫu Nhap_khau_hang_hoa.xlsx.',
      });
    }

    const worksheet = detected.worksheet;
    const colMap = detected.colMap;
    const dataStartRow = detectDataStartRow(worksheet, detected.headerRowNumber, colMap);

    const missingRequired = ['productType', 'productCode', 'productName', 'price', 'unit'].filter(k => !colMap[k]);
    if (missingRequired.length > 0) {
      return res.status(500).json({
        ok: false,
        message: `File mẫu thiếu các cột bắt buộc (${missingRequired.join(', ')}). Vui lòng kiểm tra lại tiêu đề cột trong template MISA.`,
      });
    }

    function generateSku(str) {
      if (!str) return 'SPMOI';
      let sku = str.normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[đĐ]/g, 'd')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '');
      if (sku.length > 20) sku = sku.substring(0, 20);
      return sku || 'SPMOI';
    }

    // Lưu giá trị mặc định từ dòng mẫu đầu tiên (vd: thuế GTGT, thuế TNCN, nhóm ngành nghề...)
    // nhưng loại trừ các cột thông tin riêng của sản phẩm mẫu.
    const productSpecificCols = new Set(
      [
        colMap.productType,
        colMap.productCode,
        colMap.barcode,
        colMap.parentCode,
        colMap.productName,
        colMap.price,
        colMap.unit,
        colMap.invoiceProductName,
        colMap.imageUrl,
        colMap.description,
      ].filter(Boolean)
    );

    const sourceRow = worksheet.getRow(dataStartRow);
    const sourceMap = {};
    const maxCol = Math.max(worksheet.columnCount || 0, worksheet.actualColumnCount || 0, 65);
    for (let c = 1; c <= maxCol; c++) {
      if (productSpecificCols.has(c)) continue;
      const val = sourceRow.getCell(c).value;
      if (val !== null && val !== undefined && val !== '') {
        sourceMap[c] = val;
      }
    }

    let currentLine = dataStartRow;

    for (let i = 0; i < newProducts.length; i++) {
      const p = newProducts[i];
      const row = worksheet.getRow(currentLine);

      for (let c = 1; c <= maxCol; c++) row.getCell(c).value = null;
      for (const [col, val] of Object.entries(sourceMap)) row.getCell(Number(col)).value = val;

      let priceVal = 0;
      if (p.price !== undefined && p.price !== null) {
        let raw = String(p.price).replace(/[^\d.,-]/g, '');
        const lastComma = raw.lastIndexOf(',');
        const lastDot = raw.lastIndexOf('.');
        if (lastComma > lastDot) { raw = raw.replace(/\./g, '').replace(/,/g, '.'); }
        else { raw = raw.replace(/,/g, ''); }
        priceVal = Number(raw) || parseFloat(raw);
        if (isNaN(priceVal)) priceVal = 0;
      }

      const pCode = (p.code && String(p.code).trim()) ? String(p.code).trim() : (p.sku ? String(p.sku).trim() : generateSku(p.name));
      const pName = p.name !== undefined && p.name !== null ? String(p.name).trim() : '';
      const pUnit = p.unit !== undefined && p.unit !== null ? String(p.unit).trim() : '';

      if (colMap.productType) row.getCell(colMap.productType).value = 'Hàng hóa không có thuộc tính';
      if (colMap.productCode) row.getCell(colMap.productCode).value = pCode;
      if (colMap.barcode) row.getCell(colMap.barcode).value = null;
      if (colMap.parentCode) row.getCell(colMap.parentCode).value = null;
      if (colMap.productName) row.getCell(colMap.productName).value = pName;
      if (colMap.price) row.getCell(colMap.price).value = Math.round(priceVal);
      if (colMap.unit) row.getCell(colMap.unit).value = pUnit;

      row.commit();
      currentLine++;
    }

    // Xóa dữ liệu thừa ở các dòng mẫu phía dưới (nếu template có nhiều dòng ví dụ)
    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowNumber >= currentLine) {
        for (let c = 1; c <= maxCol; c++) {
          if (row.getCell(c).value !== null) row.getCell(c).value = null;
        }
        row.commit();
      }
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=Danh_sach_hang_hoa_moi_MISA.xlsx');
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('Lỗi API export-new-products:', err);
    if (!res.headersSent) {
      res.status(500).json({ ok: false, message: 'Lỗi máy chủ khi xuất Excel hàng hóa mới: ' + err.message });
    }
  }
});

// =====================================================================
// ROUTE: POST /api/suppliers/import (xlsx — import nhà cung cấp từ Excel)
// =====================================================================
app.post('/api/suppliers/import', requireAdmin, uploadExcel.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, message: 'Không có file nào được tải lên.' });

    const XLSX = require('xlsx');
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const rawData = XLSX.utils.sheet_to_json(worksheet, { header: 1 });

    if (rawData.length < 3) {
      return res.status(400).json({ ok: false, message: 'File Excel không đúng định dạng hoặc không chứa đủ dữ liệu.' });
    }

    const headers = rawData[2];
    const colMap = {
      code: headers.findIndex(h => String(h || '').trim() === 'Mã nhà cung cấp'),
      name: headers.findIndex(h => String(h || '').trim() === 'Tên nhà cung cấp'),
      phone: headers.findIndex(h => String(h || '').trim() === 'Số điện thoại'),
      status: headers.findIndex(h => String(h || '').trim() === 'Trạng thái')
    };

    if (colMap.code === -1 || colMap.name === -1) {
      return res.status(400).json({ ok: false, message: 'File Excel thiếu các cột bắt buộc: "Mã nhà cung cấp", "Tên nhà cung cấp".' });
    }

    // Đọc fresh suppliers từ DB để tránh stale cache
    let currentSuppliers = [...suppliers];
    try {
      const rows = await sql`SELECT value FROM app_settings WHERE key = 'suppliers'`;
      if (rows.length > 0) currentSuppliers = JSON.parse(rows[0].value);
    } catch (err) {
      console.error('[tools] Lỗi đọc suppliers từ DB:', err.message);
    }

    let addedCount = 0;
    let updatedCount = 0;

    for (let i = 3; i < rawData.length; i++) {
      const row = rawData[i];
      if (!row || row.length === 0) continue;
      const code = String(row[colMap.code] || '').trim();
      const name = String(row[colMap.name] || '').trim();
      if (!code || !name) continue;
      const phone = colMap.phone !== -1 ? String(row[colMap.phone] || '').trim() : '';
      const status = colMap.status !== -1 ? String(row[colMap.status] || '').trim() : 'Đang theo dõi';
      const existingIndex = currentSuppliers.findIndex(s => s.code === code);
      if (existingIndex !== -1) {
        currentSuppliers[existingIndex] = { code, name, phone, status };
        updatedCount++;
      } else {
        currentSuppliers.push({ code, name, phone, status });
        addedCount++;
      }
    }

    const content = JSON.stringify(currentSuppliers);
    await sql`
      INSERT INTO app_settings (key, value, updated_at)
      VALUES ('suppliers', ${content}, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    `;
    // Cập nhật cache RAM của function này
    suppliers = currentSuppliers;

    res.json({ ok: true, message: `Import thành công! Thêm mới: ${addedCount}, Cập nhật: ${updatedCount}`, added: addedCount, updated: updatedCount });
  } catch (err) {
    console.error('Lỗi API import nhà cung cấp:', err);
    res.status(500).json({ ok: false, message: 'Lỗi xử lý file Excel: ' + err.message });
  } finally {
    if (req.file) req.file.buffer = null;
  }
});

// =====================================================================
// ROUTE: GET /api/admin/tools/download-images-zip (archiver — tải ZIP ảnh R2)
// =====================================================================
app.get('/api/admin/tools/download-images-zip', requireAdmin, async (req, res) => {
  try {
    // Lazy import archiver (heavy)
    const { ZipArchive } = await import('archiver');
    const { PassThrough } = require('stream');

    const allItems = await listFiles('');
    const imageItems = allItems.filter(item => /\.(png|jpe?g|gif|webp|bmp|jfif|pdf)$/i.test(item.key));

    const CONCURRENCY = 5;
    const fetched = [];
    for (let i = 0; i < imageItems.length; i += CONCURRENCY) {
      const batch = imageItems.slice(i, i + CONCURRENCY);
      const results = await Promise.allSettled(batch.map(async (item) => {
        const resp = await fetch(item.url);
        if (!resp.ok) { console.warn('Lỗi tải file từ R2:', item.url, resp.status); return null; }
        const arrayBuffer = await resp.arrayBuffer();
        return { key: item.key, buffer: Buffer.from(arrayBuffer) };
      }));
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value) fetched.push(r.value);
        else if (r.status === 'rejected') console.warn('Exception khi tải ảnh R2:', r.reason);
      }
    }

    const chunks = [];
    const passthrough = new PassThrough();
    passthrough.on('data', (chunk) => chunks.push(chunk));

    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on('error', (err) => {
      console.error('Lỗi khi tạo ZIP:', err);
      if (!res.headersSent) res.status(500).json({ ok: false, message: 'Lỗi tạo ZIP: ' + err.message });
    });

    archive.pipe(passthrough);
    for (const { key, buffer } of fetched) archive.append(buffer, { name: key });

    await new Promise((resolve, reject) => {
      passthrough.on('end', resolve);
      passthrough.on('error', reject);
      archive.finalize();
    });

    const zipBuffer = Buffer.concat(chunks);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="images.zip"');
    res.setHeader('Content-Length', zipBuffer.length);
    res.end(zipBuffer);
  } catch (err) {
    console.error('Lỗi API download-images-zip:', err);
    if (!res.headersSent) res.status(500).json({ ok: false, message: 'Lỗi tải ảnh: ' + err.message });
  }
});

module.exports = app;
