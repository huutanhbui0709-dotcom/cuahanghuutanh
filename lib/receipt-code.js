'use strict';

const fs = require('fs');
const path = require('path');

const SERIAL_TOKEN_REGEX = /([12][CK]\d{2}[A-Z]{2,3}|[A-Z]{2}\/\d{2}[ETP])/i;
const GENERIC_SUPPLIER_PLACEHOLDER_REGEX = /^(nha cung cap vang lai|ncc vang lai|vang lai|khach le|khong xac dinh|chua xac dinh|n a|none)$/i;

function cleanMetaField(val) {
  const s = String(val || '').trim();
  if (!s || /^(?:n\/a|null|undefined|-+|none)$/i.test(s)) return '';
  return s;
}

function normalizeDateStr(raw) {
  if (!raw) return '';
  if (typeof raw === 'object') {
    const d = raw.date ? String(raw.date).trim().padStart(2, '0') : '';
    const m = raw.month ? String(raw.month).trim().padStart(2, '0') : '';
    const y = raw.year ? String(raw.year).trim() : '';
    if (/^\d{2}$/.test(d) && /^\d{2}$/.test(m) && /^\d{4}$/.test(y)) return `${d}/${m}/${y}`;
    return '';
  }
  const s = String(raw).trim();
  const m1 = s.match(/(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m1) return `${m1[1].padStart(2, '0')}/${m1[2].padStart(2, '0')}/${m1[3]}`;
  const m2 = s.match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (m2) return `${m2[3].padStart(2, '0')}/${m2[2].padStart(2, '0')}/${m2[1]}`;
  return '';
}

function getDateSuffixDDMMYY(importDateStr) {
  if (!importDateStr) {
    const now = new Date();
    const d = String(now.getDate()).padStart(2, '0');
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const y = String(now.getFullYear()).slice(-2);
    return `${d}${m}${y}`;
  }
  const m = importDateStr.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? `${m[1]}${m[2]}${m[3].slice(-2)}` : '';
}

function stripDiacriticsBase(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGenericSupplierPlaceholder(str) {
  const base = stripDiacriticsBase(str);
  return !base || GENERIC_SUPPLIER_PLACEHOLDER_REGEX.test(base);
}

/**
 * Chuẩn hóa tên nhà cung cấp về phần tên thương hiệu cốt lõi:
 * bỏ tiền tố pháp lý (Cty, TNHH, MTV, HKD...), ngành chung (TM, DV, SX, thiết bị, điện, xây dựng...),
 * từ nối ("và") và hậu tố đợt nhập cũ ("Lần 1", "Lần 2"...).
 */
function normalizeSupplierCompare(str) {
  const baseNoBatch = stripDiacriticsBase(str)
    .replace(/\blan\s*\d+\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!baseNoBatch) return '';

  const stripped = baseNoBatch
    .replace(
      /\b(cong ty|cty|tnhh|co phan|cp|mtv|mot thanh vien|1tv|2tv|hai thanh vien|trach nhiem huu han|doanh nghiep tu nhan|dntn|ho kinh doanh|hkd|thuong mai|dich vu|tm dv|tmdv|san xuat|sx|xuat nhap khau|xnk|cua hang|chi nhanh|thiet bi|dien gia dung|gia dung|xay dung|vat lieu|vat tu|dien nuoc|dien|tm|dv|va)\b/g,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
  return stripped || baseNoBatch;
}

function calcSimilarity(str1, str2) {
  if (!str1 || !str2) return 0;
  if (str1 === str2) return 1;
  const len1 = str1.length;
  const len2 = str2.length;
  const prev = new Array(len1 + 1);
  const curr = new Array(len1 + 1);
  for (let i = 0; i <= len1; i++) prev[i] = i;
  for (let j = 1; j <= len2; j++) {
    curr[0] = j;
    for (let i = 1; i <= len1; i++) {
      const cost = str1[i - 1] === str2[j - 1] ? 0 : 1;
      curr[i] = Math.min(curr[i - 1] + 1, prev[i] + 1, prev[i - 1] + cost);
    }
    for (let i = 0; i <= len1; i++) prev[i] = curr[i];
  }
  const maxLen = Math.max(len1, len2);
  return maxLen === 0 ? 1 : (maxLen - prev[len1]) / maxLen;
}

/**
 * So sánh tên 2 nhà cung cấp một cách chặt chẽ (tránh ghép nhầm các NCC chỉ trùng 1 từ phổ thông như "minh", "quốc", "thành", "gia", "và").
 * Trả về: 'strong_match' | 'match' | 'mismatch' | 'unknown'
 */
function compareSupplierNames(candidateName, existingName) {
  if (isGenericSupplierPlaceholder(candidateName) || isGenericSupplierPlaceholder(existingName)) {
    return 'unknown';
  }
  const a = normalizeSupplierCompare(candidateName);
  const b = normalizeSupplierCompare(existingName);
  if (!a || !b) return 'unknown';

  const aCompact = a.replace(/\s+/g, '');
  const bCompact = b.replace(/\s+/g, '');
  if (a === b || aCompact === bCompact) {
    return 'strong_match';
  }

  // Kiểm tra bao hàm theo ranh giới từ (chỉ cho phép khi tên ngắn có >= 2 từ hoặc >= 5 ký tự)
  const aTokens = a.split(' ').filter(Boolean);
  const bTokens = b.split(' ').filter(Boolean);
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  const shorterTokens = a.length <= b.length ? aTokens : bTokens;
  if ((shorterTokens.length >= 2 || shorter.length >= 5) && ` ${longer} `.includes(` ${shorter} `)) {
    return 'match';
  }

  // Kiểm tra chồng lấp token có nghĩa (yêu cầu >= 2 token trùng và tỷ lệ Dice >= 0.70)
  const setA = new Set(aTokens.filter(t => t.length >= 2));
  const setB = new Set(bTokens.filter(t => t.length >= 2));
  if (setA.size >= 2 && setB.size >= 2) {
    let shared = 0;
    for (const tok of setA) {
      if (setB.has(tok)) shared++;
    }
    const minSize = Math.min(setA.size, setB.size);
    const dice = (2 * shared) / (setA.size + setB.size);
    if (shared >= 2 && (dice >= 0.7 || shared / minSize >= 0.8)) {
      return 'match';
    }
  }

  // Chấp nhận lỗi chính tả/OCR rất nhẹ (1 ký tự) trên tên thương hiệu đủ dài
  if (Math.min(aCompact.length, bCompact.length) >= 5 && calcSimilarity(aCompact, bCompact) >= 0.84) {
    return 'match';
  }

  return 'mismatch';
}

function isSupplierNameMatch(candidateName, existingName) {
  const status = compareSupplierNames(candidateName, existingName);
  return status === 'strong_match' || status === 'match';
}

function cleanTaxDigits(tax) {
  return String(tax || '').replace(/\D/g, '');
}

/**
 * Phân biệt Mã số thuế (MST: chỉ gồm số/gạch, 10–14 chữ số) và Mã CQT (chuỗi hex/chữ-số >= 15 ký tự).
 */
function classifyTaxOrCqt(raw) {
  const s = cleanMetaField(raw);
  if (!s) return { type: 'none', value: '' };
  const compact = s.replace(/[\s\-_.]/g, '');
  if (/[A-Za-z]/.test(compact) || /^\d{15,}$/.test(compact)) {
    return { type: 'cqt', value: compact.toUpperCase() };
  }
  const digits = cleanTaxDigits(s);
  if (digits.length >= 10 && digits.length <= 14) {
    return { type: 'mst', value: digits };
  }
  return { type: 'other', value: digits };
}

/**
 * Đọc số hỗ trợ cả định dạng Việt Nam (1.070.370 / 205.334 / 10.703,7 / 8.814,81)
 * lẫn định dạng quốc tế (1,070,370 / 10,703.7 / 10703.7).
 */
function parseCleanNum(val) {
  if (val === undefined || val === null || val === '') return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;

  let clean = String(val).replace(/[^\d.,-]/g, '').trim();
  if (!clean || clean === '-') return 0;

  const lastDot = clean.lastIndexOf('.');
  const lastComma = clean.lastIndexOf(',');

  if (lastDot !== -1 && lastComma !== -1) {
    // Có cả dấu chấm và dấu phẩy -> dấu đứng sau là dấu thập phân
    if (lastDot > lastComma) {
      clean = clean.replace(/,/g, '');
    } else {
      clean = clean.replace(/\./g, '').replace(/,/g, '.');
    }
  } else if (lastDot !== -1) {
    const parts = clean.split('.');
    if (parts.length > 2) {
      // Nhiều dấu chấm (1.070.370) -> phân cách hàng nghìn
      clean = parts.join('');
    } else if (parts.length === 2) {
      // Dạng 205.334 (đứng trước khác 0, sau có đúng 3 chữ số) -> phân cách hàng nghìn VN
      if (parts[1].length === 3 && parts[0] !== '0' && parts[0] !== '-0' && parts[0] !== '') {
        clean = parts.join('');
      }
      // Ngược lại (vd 10703.7, 8814.81, 0.500) giữ dấu thập phân
    }
  } else if (lastComma !== -1) {
    const parts = clean.split(',');
    if (parts.length > 2) {
      // Nhiều dấu phẩy (1,070,370) -> phân cách hàng nghìn
      clean = parts.join('');
    } else if (parts.length === 2) {
      if (parts[1].length === 3 && Math.abs(Number(parts[0])) >= 10) {
        // VD 50,000 hoặc 205,334 -> phân cách hàng nghìn
        clean = parts.join('');
      } else {
        clean = clean.replace(/,/g, '.');
      }
    }
  }

  const num = parseFloat(clean);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Chuẩn hóa số hóa đơn hợp lệ (chỉ nhận dãy số khác 0, không nhận nhầm chuỗi ký hiệu serial như 2C26MAB).
 */
function normalizeInvoiceNumber(raw) {
  const s = cleanMetaField(raw);
  if (!s) return '';
  if (SERIAL_TOKEN_REGEX.test(s) || /[A-Za-z]/.test(s)) return '';
  const digits = s.replace(/\D/g, '');
  if (!digits) return '';
  return digits.replace(/^0+/, '');
}

/**
 * Trích xuất định danh hóa đơn (Số HĐ, Ký hiệu/Serial) từ một phiếu nhập kho trong DB/JSON.
 * Hỗ trợ cả phiếu mới (có cột invoice_number, serial_number) lẫn phiếu MISA cũ (NULL ở 2 cột,
 * thông tin nằm trong note hoặc receipt_code dạng <SốHĐ><Serial> hoặc đảo ngược <Serial><SốHĐ>).
 */
function extractReceiptInvoiceIdentity(existing) {
  if (!existing) {
    return { invNum: '', serial: '', serialLower: '', source: 'none' };
  }

  const hasExplicitEmptyInv = typeof existing.invoice_number === 'string' && existing.invoice_number.trim() === '';
  let invNum = normalizeInvoiceNumber(existing.invoice_number);
  let serial = cleanMetaField(existing.serial_number);
  let source = (invNum || serial) ? 'columns' : 'none';

  const note = String(existing.note || '');
  const rc = String(existing.receipt_code || '').trim();
  const exDate = normalizeDateStr(existing.import_date);
  const dateDDMMYY = exDate ? getDateSuffixDDMMYY(exDate) : '';
  const dateDDMM = dateDDMMYY ? dateDDMMYY.slice(0, 4) : '';

  if (!serial) {
    const mNoteSer = note.match(/(?:Serial|Ký\s*hiệu|Ky\s*hieu)\s*[:\-]?\s*([12][CK]\d{2}[A-Z]{2,3}|[A-Z]{2}\/\d{2}[ETP])/i);
    if (mNoteSer) {
      serial = mNoteSer[1].toUpperCase();
      if (source === 'none') source = 'note';
    } else {
      const mRcSer = rc.match(SERIAL_TOKEN_REGEX);
      if (mRcSer) {
        serial = mRcSer[1].toUpperCase();
        if (source === 'none') source = 'receipt_code';
      }
    }
  }

  if (!invNum && !hasExplicitEmptyInv) {
    // Tìm trong diễn giải/ghi chú (VD: "Số HĐ: 00027514 ngày 09/07/2026"), loại trừ trường hợp "Số HĐ: 2C26MAB"
    const mNoteInv = note.match(/(?:Số\s*HĐ|So\s*HD|Số\s*hóa\s*đơn|So\s*hoa\s*don)\s*[:\-]?\s*([^\s/,;]+)/i);
    if (mNoteInv) {
      const candidate = normalizeInvoiceNumber(mNoteInv[1]);
      if (candidate) {
        invNum = candidate;
        if (source === 'none') source = 'note';
      }
    }
  }

  if (!invNum && !hasExplicitEmptyInv && serial && rc) {
    const rcUpper = rc.toUpperCase();
    const serUpper = serial.toUpperCase();
    const serIdx = rcUpper.indexOf(serUpper);
    if (serIdx !== -1) {
      const prefix = rcUpper.slice(0, serIdx);
      const suffix = rcUpper.slice(serIdx + serUpper.length);
      if (/^\d{1,8}$/.test(prefix)) {
        // Dạng chuẩn: <SốHĐ><Serial> (VD: 486011C26TAA, 275141C26TAA)
        invNum = prefix.replace(/^0+/, '');
        if (source === 'none') source = 'receipt_code';
      } else if (!prefix && /^\d{4,8}$/.test(suffix)) {
        // Dạng cũ đảo ngược: <Serial><SốHĐ> (VD: 1C26TAA00026657)
        // Loại trừ hậu tố ngày DDMMYY hoặc DDMM (VD: 2C26MAB021126)
        const isDateSuffix = (dateDDMMYY && suffix === dateDDMMYY) || (dateDDMM && suffix === dateDDMM);
        if (!isDateSuffix) {
          invNum = suffix.replace(/^0+/, '');
          if (source === 'none') source = 'receipt_code';
        }
      }
    }
  }

  return {
    invNum,
    serial,
    serialLower: serial.toLowerCase(),
    source,
  };
}

function computeInvoiceSummary(inv) {
  const invoiceNum = cleanMetaField(inv.invoiceNumber);
  const invoiceNumStripped = normalizeInvoiceNumber(invoiceNum);
  const serial = cleanMetaField(inv.serial);
  const serialLower = serial.toLowerCase();
  const taxCode = cleanMetaField(inv.taxCode);
  const matchedTaxCode = cleanMetaField(inv.matchedSupplier && inv.matchedSupplier.tax_code);
  const rawSellerName = cleanMetaField(inv.sellerName);
  const matchedSellerName = cleanMetaField(inv.matchedSupplier && inv.matchedSupplier.name);
  const sellerName = matchedSellerName || rawSellerName;
  const sellerNames = [...new Set([rawSellerName, matchedSellerName].filter(Boolean))];
  const importDate = normalizeDateStr(inv.invoiceDate || inv.importDate);
  const dateDDMMYY = getDateSuffixDDMMYY(importDate);

  const products = Array.isArray(inv.products) ? inv.products : [];
  let preTaxTotal = 0;
  let totalWithTax = 0;
  for (const p of products) {
    const amt = parseCleanNum(p.amount);
    const taxPct = p.taxPercent !== undefined ? parseCleanNum(p.taxPercent) : 0;
    preTaxTotal += amt;
    totalWithTax += amt + Math.round((amt * taxPct) / 100);
  }
  preTaxTotal = Math.round(preTaxTotal);
  totalWithTax = Math.round(totalWithTax);

  const baseCode = (invoiceNumStripped + serial) || '';

  return {
    invoiceNum,
    invoiceNumStripped,
    serial,
    serialLower,
    taxCode,
    matchedTaxCode,
    sellerName,
    sellerNames,
    importDate,
    dateDDMMYY,
    preTaxTotal,
    totalWithTax,
    itemCount: products.length,
    baseCode,
  };
}

/**
 * Đánh giá quan hệ Nhà cung cấp giữa hóa đơn và phiếu đã lưu.
 * Trả về: { status: 'same' | 'different' | 'unknown', cqtExactMatch: boolean, warning: string | null }
 */
function evaluateSupplierRelation(invSummary, existing, { dateStatus, amountStatus }) {
  const invTaxInfo = classifyTaxOrCqt(invSummary.taxCode);
  const matchedTaxInfo = classifyTaxOrCqt(invSummary.matchedTaxCode);
  const exTaxInfo = classifyTaxOrCqt(existing.tax_code);

  // 1. Mã CQT 34 ký tự trùng tuyệt đối -> duy nhất trên toàn quốc cho 1 hóa đơn
  const cqtExactMatch = invTaxInfo.type === 'cqt'
    && exTaxInfo.type === 'cqt'
    && invTaxInfo.value === exTaxInfo.value;

  // 2. So sánh MST (chỉ khi cùng là MST 10-14 chữ số; hỗ trợ mã chi nhánh 10 số gốc)
  const effectiveInvMst = invTaxInfo.type === 'mst'
    ? invTaxInfo
    : (matchedTaxInfo.type === 'mst' ? matchedTaxInfo : { type: 'none', value: '' });

  let mstStatus = 'unknown';
  if (effectiveInvMst.type === 'mst' && exTaxInfo.type === 'mst') {
    const sameMst = effectiveInvMst.value === exTaxInfo.value
      || effectiveInvMst.value.slice(0, 10) === exTaxInfo.value.slice(0, 10);
    mstStatus = sameMst ? 'match' : 'mismatch';
  }

  // 3. So sánh tên NCC (kiểm tra cả tên gốc AI đọc và tên NCC khớp trong hệ thống)
  const sellerCandidates = Array.isArray(invSummary.sellerNames) && invSummary.sellerNames.length > 0
    ? invSummary.sellerNames
    : (invSummary.sellerName ? [invSummary.sellerName] : []);

  let nameStatus = 'unknown';
  if (sellerCandidates.length > 0 && !isGenericSupplierPlaceholder(existing.supplier_name)) {
    const statuses = sellerCandidates
      .map(name => compareSupplierNames(name, existing.supplier_name))
      .filter(s => s !== 'unknown');
    if (statuses.includes('strong_match')) nameStatus = 'strong_match';
    else if (statuses.includes('match')) nameStatus = 'match';
    else if (statuses.length > 0) nameStatus = 'mismatch';
  }

  // 4. Kết hợp theo bảng chân trị
  if (mstStatus === 'match') {
    if (nameStatus !== 'mismatch') {
      return { status: 'same', cqtExactMatch, warning: null };
    }
    // Phòng trường hợp cả 2 hóa đơn cùng bị dính nhầm MST người mua nhưng tên 2 NCC hoàn toàn khác nhau
    if (dateStatus === 'match' || amountStatus === 'match') {
      return { status: 'same', cqtExactMatch, warning: 'tên nhà cung cấp có khác biệt so với phiếu cũ' };
    }
    return { status: 'different', cqtExactMatch, warning: null };
  }

  if (mstStatus === 'mismatch') {
    // Nếu tên thương hiệu cốt lõi trùng khớp tuyệt đối (VD cùng "huynh gia") mà MST khác -> nhiều khả năng AI đọc nhầm MST người mua
    if (nameStatus === 'strong_match') {
      return {
        status: 'same',
        cqtExactMatch,
        warning: `khác mã số thuế (${effectiveInvMst.value} vs ${exTaxInfo.value})`,
      };
    }
    return { status: 'different', cqtExactMatch, warning: null };
  }

  // mstStatus === 'unknown' (1 bên rỗng hoặc là Mã CQT)
  if (nameStatus === 'strong_match' || nameStatus === 'match') {
    return { status: 'same', cqtExactMatch, warning: null };
  }
  if (nameStatus === 'mismatch') {
    return { status: 'different', cqtExactMatch, warning: null };
  }
  return { status: 'unknown', cqtExactMatch, warning: null };
}

/**
 * So sánh chi tiết một hóa đơn đầu vào với một phiếu nhập kho đã có theo ma trận nghiệp vụ 8 trường hợp.
 * Trả về: { isMatch, matchType, mismatchReasons, warnings }
 */
function compareInvoiceWithReceipt(invSummary, existing) {
  if (!existing) {
    return { isMatch: false, matchType: 'none', mismatchReasons: [], warnings: [] };
  }

  const exId = extractReceiptInvoiceIdentity(existing);
  const invNum = invSummary.invoiceNumStripped;
  const invSerialLower = invSummary.serialLower || String(invSummary.serial || '').toLowerCase();

  // 1. Nếu cả hai đều có Số hóa đơn hợp lệ mà khác nhau -> chắc chắn khác hóa đơn
  if (invNum && exId.invNum && invNum !== exId.invNum) {
    return {
      isMatch: false,
      matchType: 'different_invoice_number',
      mismatchReasons: [`khác số hóa đơn (${invSummary.invoiceNum || invNum} vs ${existing.invoice_number || exId.invNum})`],
      warnings: [],
    };
  }

  // 2. Nếu cả hai đều có Ký hiệu (Serial) mà khác nhau -> khác hóa đơn
  if (invSerialLower && exId.serialLower && invSerialLower !== exId.serialLower) {
    return {
      isMatch: false,
      matchType: 'different_serial',
      mismatchReasons: [`khác ký hiệu (${invSummary.serial} vs ${exId.serial})`],
      warnings: [],
    };
  }

  // 3. So sánh ngày, tổng tiền, số dòng hàng
  const exDate = normalizeDateStr(existing.import_date);
  let dateStatus = 'unknown';
  if (invSummary.importDate && exDate) {
    dateStatus = invSummary.importDate === exDate ? 'match' : 'mismatch';
  }

  const exTotal = Math.round(parseCleanNum(existing.total_amount));
  let amountStatus = 'unknown';
  let minAmountDiff = Infinity;
  if (exTotal > 0 && invSummary.totalWithTax > 0) {
    const diffWithTax = Math.abs(exTotal - invSummary.totalWithTax);
    const diffPreTax = Math.abs(exTotal - invSummary.preTaxTotal);
    minAmountDiff = Math.min(diffWithTax, diffPreTax);
    const tolerance = Math.max(1000, Math.round(exTotal * 0.02));
    amountStatus = minAmountDiff <= tolerance ? 'match' : 'mismatch';
  }

  const exItemCount = existing.item_count !== undefined
    ? Number(existing.item_count)
    : (Array.isArray(existing.items) ? existing.items.length : 0);
  let itemCountStatus = 'unknown';
  if (exItemCount > 0 && invSummary.itemCount > 0) {
    itemCountStatus = exItemCount === invSummary.itemCount ? 'match' : 'mismatch';
  }

  const supRel = evaluateSupplierRelation(invSummary, existing, { dateStatus, amountStatus });

  // Shortcut 0: Trùng Mã của Cơ quan Thuế (34 ký tự duy nhất toàn quốc)
  if (supRel.cqtExactMatch) {
    const warnings = [];
    if (dateStatus === 'mismatch') warnings.push(`lệch ngày (${invSummary.importDate} vs ${exDate})`);
    if (amountStatus === 'mismatch') {
      warnings.push(`lệch tổng tiền (${invSummary.totalWithTax.toLocaleString('vi-VN')}đ vs ${exTotal.toLocaleString('vi-VN')}đ)`);
    }
    if (itemCountStatus === 'mismatch') warnings.push(`lệch số mặt hàng (${invSummary.itemCount} vs ${exItemCount})`);
    return { isMatch: true, matchType: 'cqt_exact', mismatchReasons: [], warnings };
  }

  // NHÓM A: Cả 2 phía đều có đủ (Số HĐ hợp lệ + Ký hiệu/Serial) trùng khớp nhau
  const hasStrongInvoiceKeyMatch = Boolean(
    invNum && exId.invNum && invNum === exId.invNum
    && invSerialLower && exId.serialLower && invSerialLower === exId.serialLower
  );

  if (hasStrongInvoiceKeyMatch) {
    // Case A1 & A2: Cùng NCC + Trùng (Serial, Số HĐ) => CHẮC CHẮN TRÙNG theo quy định HĐĐT Việt Nam
    if (supRel.status === 'same') {
      const warnings = [];
      if (supRel.warning) warnings.push(supRel.warning);
      if (dateStatus === 'mismatch') warnings.push(`lệch ngày (${invSummary.importDate} vs ${exDate})`);
      if (amountStatus === 'mismatch') {
        warnings.push(`lệch tổng tiền (${invSummary.totalWithTax.toLocaleString('vi-VN')}đ vs ${exTotal.toLocaleString('vi-VN')}đ)`);
      }
      if (itemCountStatus === 'mismatch') warnings.push(`lệch số mặt hàng (${invSummary.itemCount} vs ${exItemCount})`);
      return {
        isMatch: true,
        matchType: warnings.length > 0 ? 'supplier_invoice_key_with_diff' : 'supplier_invoice_key',
        mismatchReasons: [],
        warnings,
      };
    }

    // Case A3: Khác NCC hoàn toàn (VD 2 NCC cùng dùng ký hiệu 1C26TAA và trùng số HĐ)
    if (supRel.status === 'different') {
      return {
        isMatch: false,
        matchType: 'different_supplier',
        mismatchReasons: ['khác nhà cung cấp'],
        warnings: [],
      };
    }

    // Case A5: Không xác định được NCC (VD phiếu cũ ghi "Nhà cung cấp vãng lai") -> đối chiếu ngày & tổng tiền
    const reasons = [];
    if (dateStatus === 'mismatch') reasons.push(`khác ngày (${invSummary.importDate} vs ${exDate})`);
    if (amountStatus === 'mismatch') {
      reasons.push(`khác tổng tiền (${invSummary.totalWithTax.toLocaleString('vi-VN')}đ vs ${exTotal.toLocaleString('vi-VN')}đ)`);
    }
    if (reasons.length === 0 && (dateStatus === 'match' || amountStatus === 'match')) {
      const warnings = itemCountStatus === 'mismatch'
        ? [`lệch số mặt hàng (${invSummary.itemCount} vs ${exItemCount})`]
        : [];
      return { isMatch: true, matchType: 'invoice_key_content', mismatchReasons: [], warnings };
    }
    return {
      isMatch: false,
      matchType: 'invoice_key_unverified',
      mismatchReasons: reasons.length > 0 ? reasons : ['không xác định được nhà cung cấp'],
      warnings: [],
    };
  }

  // NHÓM B: Thiếu Số HĐ (N/A) hoặc 1 phía không có bộ (Số HĐ, Serial) đầy đủ -> so sánh nội dung chi tiết
  const mismatchReasons = [];
  if (supRel.status === 'different') mismatchReasons.push('khác nhà cung cấp');
  if (dateStatus === 'mismatch') mismatchReasons.push(`khác ngày (${invSummary.importDate} vs ${exDate})`);
  if (amountStatus === 'mismatch') {
    mismatchReasons.push(`khác tổng tiền (${invSummary.totalWithTax.toLocaleString('vi-VN')}đ vs ${exTotal.toLocaleString('vi-VN')}đ)`);
  }

  // Với hóa đơn thiếu Số HĐ: nếu cùng NCC + cùng ngày + tổng tiền khớp sát (<= 1.000đ) thì vẫn nhận diện trùng kể cả AI gộp/tách 1 dòng
  const isExactSameDayAndTotal = supRel.status === 'same'
    && dateStatus === 'match'
    && exTotal > 0
    && minAmountDiff <= 1000;

  if (itemCountStatus === 'mismatch' && !isExactSameDayAndTotal) {
    mismatchReasons.push(`khác số mặt hàng (${invSummary.itemCount} vs ${exItemCount})`);
  }

  if (mismatchReasons.length > 0) {
    return { isMatch: false, matchType: 'content_mismatch', mismatchReasons, warnings: [] };
  }

  const hasPositiveAnchor = (dateStatus === 'match' && (amountStatus === 'match' || supRel.status === 'same'))
    || (amountStatus === 'match' && supRel.status === 'same')
    || Boolean(invNum && exId.invNum && invNum === exId.invNum && supRel.status === 'same');

  if (!hasPositiveAnchor) {
    return {
      isMatch: false,
      matchType: 'insufficient_evidence',
      mismatchReasons: ['thiếu thông tin đối chiếu'],
      warnings: [],
    };
  }

  const warnings = [];
  if (supRel.warning) warnings.push(supRel.warning);
  if (itemCountStatus === 'mismatch') warnings.push(`lệch số mặt hàng (${invSummary.itemCount} vs ${exItemCount})`);
  return { isMatch: true, matchType: 'content_match', mismatchReasons: [], warnings };
}

/**
 * Tương thích ngược: trả về boolean hóa đơn có trùng với phiếu nhập kho đã có hay không.
 */
function isSameInvoiceAsReceipt(invSummary, existing) {
  return compareInvoiceWithReceipt(invSummary, existing).isMatch;
}

/**
 * Tải danh sách phiếu nhập kho ứng viên để kiểm tra trùng mã/chứng từ.
 */
async function loadExistingReceiptsForCheck({ sql, isVercel, localReceipts, dataDir }) {
  if (isVercel && sql) {
    try {
      const res = await sql`
        SELECT r.id, r.receipt_code, r.import_date, r.supplier_name, r.total_amount,
               r.invoice_number, r.serial_number, r.tax_code, r.note,
               COUNT(i.id)::int AS item_count
        FROM stock_receipts r
        LEFT JOIN stock_receipt_items i ON i.receipt_id = r.id
        GROUP BY r.id
      `;
      return res.rows ?? res;
    } catch (err) {
      console.warn('[receipt-code] Lỗi query stock_receipts từ DB:', err.message);
      return [];
    }
  }

  if (Array.isArray(localReceipts)) {
    return localReceipts;
  }

  try {
    const filePath = path.join(dataDir || path.join(__dirname, '..', 'data'), 'stock_receipts.json');
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (err) {
    console.warn('[receipt-code] Lỗi đọc stock_receipts.json:', err.message);
  }
  return [];
}

/**
 * Kiểm tra trùng và cấp Số chứng từ nhập kho hợp lệ cho 1 hóa đơn.
 * - Nhóm A (có đủ Số HĐ + Serial + cùng NCC): luôn nhận diện trùng tuyệt đối, không đổi mã lách lưu.
 * - Nhóm A khác NCC hoặc Nhóm B (thiếu Số HĐ / N/A khác nội dung): tự động nối DDMMYY (hoặc -2 nếu trùng ngày)
 *   và ghi rõ nguyên nhân khác biệt.
 */
function resolveReceiptCodeForInvoice(inv, existingReceipts, reservedCodes = new Set(), options = {}) {
  const summary = computeInvoiceSummary(inv);
  const fallbackBase = summary.baseCode || `HDAI${summary.dateDDMMYY || ''}` || `HDAI-${Date.now()}`;
  const invTaxInfo = classifyTaxOrCqt(summary.taxCode);
  const sessionReceipts = Array.isArray(options.sessionReceipts) ? options.sessionReceipts : null;

  const usedLower = new Set(
    [...reservedCodes].map(c => String(c || '').trim().toLowerCase()).filter(Boolean)
  );
  for (const r of existingReceipts || []) {
    const rc = String(r.receipt_code || '').trim().toLowerCase();
    if (rc) usedLower.add(rc);
  }
  if (sessionReceipts) {
    for (const r of sessionReceipts) {
      const rc = String(r.receipt_code || '').trim().toLowerCase();
      if (rc) usedLower.add(rc);
    }
  }

  function makeSessionEntry(resolvedCode) {
    return {
      id: null,
      receipt_code: resolvedCode,
      import_date: summary.importDate,
      supplier_name: summary.sellerName,
      total_amount: summary.totalWithTax,
      invoice_number: summary.invoiceNum,
      serial_number: summary.serial,
      tax_code: summary.taxCode,
      note: '',
      item_count: summary.itemCount,
    };
  }

  // Tìm tất cả phiếu ứng viên liên quan tới baseCode, (invoice_number, serial_number) [kể cả phiếu MISA cũ], hoặc Mã CQT
  const baseLower = fallbackBase.toLowerCase();
  const candidates = (existingReceipts || []).filter(r => {
    const rc = String(r.receipt_code || '').trim().toLowerCase();
    if (rc === baseLower || rc.startsWith(baseLower)) return true;

    const rId = extractReceiptInvoiceIdentity(r);
    if (summary.invoiceNumStripped && summary.serialLower) {
      if (rId.invNum === summary.invoiceNumStripped && rId.serialLower === summary.serialLower) {
        return true;
      }
    } else if (!summary.invoiceNumStripped && summary.serialLower) {
      // Hóa đơn thiếu Số HĐ -> chỉ lấy ứng viên cùng serial mà cũng không có số HĐ khác
      if (!rId.invNum && rId.serialLower === summary.serialLower) {
        return true;
      }
    } else if (summary.invoiceNumStripped && !summary.serialLower) {
      if (rId.invNum && rId.invNum === summary.invoiceNumStripped) {
        return true;
      }
    }

    if (invTaxInfo.type === 'cqt') {
      const rTaxInfo = classifyTaxOrCqt(r.tax_code);
      if (rTaxInfo.type === 'cqt' && rTaxInfo.value === invTaxInfo.value) return true;
    }

    return false;
  });

  // Ưu tiên kiểm tra phiếu có mã trùng chính xác hoặc cùng (Số HĐ, Serial) trước
  candidates.sort((a, b) => {
    const aExact = String(a.receipt_code || '').trim().toLowerCase() === baseLower ? 0 : 1;
    const bExact = String(b.receipt_code || '').trim().toLowerCase() === baseLower ? 0 : 1;
    return aExact - bExact;
  });

  // 1. Kiểm tra có phiếu nào trùng hóa đơn hay không
  let exactDup = null;
  let dupComparison = null;
  for (const r of candidates) {
    const cmp = compareInvoiceWithReceipt(summary, r);
    if (cmp.isMatch) {
      exactDup = r;
      dupComparison = cmp;
      break;
    }
  }

  if (exactDup) {
    const dupCode = String(exactDup.receipt_code || fallbackBase).trim();
    const duplicateWarning = (dupComparison && dupComparison.warnings.length > 0)
      ? `Dữ liệu vừa đọc có sai lệch nhẹ so với phiếu đã lưu (${dupComparison.warnings.join(', ')})`
      : null;

    return {
      resolvedDocumentNumber: dupCode,
      originalDocumentNumber: fallbackBase,
      wasCodeAdjusted: dupCode.toLowerCase() !== baseLower,
      adjustmentReason: null,
      duplicateWarning,
      matchType: dupComparison ? dupComparison.matchType : 'exact',
      isDuplicate: true,
      isDuplicateInBatch: false,
      duplicateReceipt: {
        id: exactDup.id,
        receipt_code: exactDup.receipt_code,
        import_date: exactDup.import_date,
        total_amount: Math.round(parseCleanNum(exactDup.total_amount)),
        supplier_name: exactDup.supplier_name || '',
      },
      summary,
    };
  }

  // 1b. Kiểm tra trùng ngay trong cùng đợt tải lên (sessionReceipts) — tránh cấp mã giả ...DDMMYY cho 2 bản sao giống hệt nhau
  if (sessionReceipts && sessionReceipts.length > 0) {
    const batchMatch = sessionReceipts.find(sr => compareInvoiceWithReceipt(summary, sr).isMatch);
    if (batchMatch) {
      const batchCode = String(batchMatch.receipt_code || fallbackBase).trim();
      return {
        resolvedDocumentNumber: batchCode,
        originalDocumentNumber: fallbackBase,
        wasCodeAdjusted: false,
        adjustmentReason: null,
        duplicateWarning: `Trùng hóa đơn với hóa đơn trước đó trong cùng đợt tải lên (${batchCode}) — chỉ nên lưu 1 bản`,
        matchType: 'batch_duplicate',
        isDuplicate: false,
        isDuplicateInBatch: true,
        duplicateReceipt: null,
        summary,
      };
    }
  }

  // 2. Chưa trùng nội dung -> kiểm tra mã base đã bị chiếm bởi phiếu khác chưa
  if (!usedLower.has(baseLower)) {
    reservedCodes.add(fallbackBase);
    if (sessionReceipts) sessionReceipts.push(makeSessionEntry(fallbackBase));
    return {
      resolvedDocumentNumber: fallbackBase,
      originalDocumentNumber: fallbackBase,
      wasCodeAdjusted: false,
      adjustmentReason: null,
      duplicateWarning: null,
      matchType: 'none',
      isDuplicate: false,
      isDuplicateInBatch: false,
      duplicateReceipt: null,
      summary,
    };
  }

  // Tìm phiếu đang chiếm baseCode để ghi chú chính xác trường khác biệt
  const collidingReceipt = (existingReceipts || []).find(
    r => String(r.receipt_code || '').trim().toLowerCase() === baseLower
  ) || (sessionReceipts || []).find(
    r => String(r.receipt_code || '').trim().toLowerCase() === baseLower
  );

  // Ưu tiên gắn DDMMYY (VD: 2C26MAB021126)
  const withDate = summary.dateDDMMYY ? `${fallbackBase}${summary.dateDDMMYY}` : fallbackBase;
  let chosen = withDate;
  if (usedLower.has(chosen.toLowerCase())) {
    let suffix = 2;
    while (usedLower.has(`${withDate}-${suffix}`.toLowerCase())) {
      suffix++;
    }
    chosen = `${withDate}-${suffix}`;
  }

  reservedCodes.add(chosen);
  if (sessionReceipts) sessionReceipts.push(makeSessionEntry(chosen));

  let diffDetail = 'khác thông tin hóa đơn';
  if (collidingReceipt) {
    const cmp = compareInvoiceWithReceipt(summary, collidingReceipt);
    if (cmp.mismatchReasons && cmp.mismatchReasons.length > 0) {
      diffDetail = cmp.mismatchReasons.join(', ');
    }
  }

  const isSessionCollision = Boolean(collidingReceipt && collidingReceipt.id === null);
  const collisionDesc = collidingReceipt
    ? (isSessionCollision
      ? `hóa đơn ${collidingReceipt.receipt_code} trong cùng đợt (ngày ${collidingReceipt.import_date || 'N/A'}, ${Math.round(parseCleanNum(collidingReceipt.total_amount)).toLocaleString('vi-VN')}đ)`
      : `phiếu ${collidingReceipt.receipt_code} (ngày ${collidingReceipt.import_date || 'N/A'}, ${Math.round(parseCleanNum(collidingReceipt.total_amount)).toLocaleString('vi-VN')}đ)`)
    : `mã ${fallbackBase} đã dùng trong đợt này`;

  return {
    resolvedDocumentNumber: chosen,
    originalDocumentNumber: fallbackBase,
    wasCodeAdjusted: true,
    adjustmentReason: `Trùng ${collisionDesc} nhưng ${diffDetail} — tự động đổi thành ${chosen}`,
    duplicateWarning: null,
    matchType: 'code_collision_adjusted',
    isDuplicate: false,
    isDuplicateInBatch: false,
    duplicateReceipt: null,
    summary,
  };
}

module.exports = {
  cleanMetaField,
  normalizeDateStr,
  getDateSuffixDDMMYY,
  normalizeSupplierCompare,
  compareSupplierNames,
  isSupplierNameMatch,
  classifyTaxOrCqt,
  parseCleanNum,
  normalizeInvoiceNumber,
  extractReceiptInvoiceIdentity,
  computeInvoiceSummary,
  compareInvoiceWithReceipt,
  isSameInvoiceAsReceipt,
  loadExistingReceiptsForCheck,
  resolveReceiptCodeForInvoice,
};
