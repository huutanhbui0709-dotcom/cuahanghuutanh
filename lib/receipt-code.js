'use strict';

const fs = require('fs');
const path = require('path');

function cleanMetaField(val) {
  const s = String(val || '').trim();
  if (!s || /^(?:n\/a|null|undefined|-+|none)$/i.test(s)) return '';
  return s;
}

function normalizeDateStr(raw) {
  if (!raw) return '';
  if (typeof raw === 'object') {
    const d = raw.date ? String(raw.date).padStart(2, '0') : '';
    const m = raw.month ? String(raw.month).padStart(2, '0') : '';
    const y = raw.year ? String(raw.year).trim() : '';
    if (d && m && y) return `${d}/${m}/${y}`;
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

function normalizeSupplierCompare(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .replace(/\b(cong ty|cty|tnhh|co phan|cp|mtv|mot thanh vien|ho kinh doanh|hkd|cua hang|chi nhanh|tm|dv|tmdv|sx)\b/g, ' ')
    .replace(/[^a-z0-9]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanTaxDigits(tax) {
  return String(tax || '').replace(/\D/g, '');
}

function parseCleanNum(val) {
  if (val === undefined || val === null) return 0;
  if (typeof val === 'number') return isNaN(val) ? 0 : val;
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

function computeInvoiceSummary(inv) {
  const invoiceNum = cleanMetaField(inv.invoiceNumber);
  const invoiceNumStripped = invoiceNum.replace(/^0+/, '');
  const serial = cleanMetaField(inv.serial);
  const taxCode = cleanMetaField(inv.taxCode);
  const sellerName = cleanMetaField(
    (inv.matchedSupplier && inv.matchedSupplier.name) || inv.sellerName
  );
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
    taxCode,
    sellerName,
    importDate,
    dateDDMMYY,
    preTaxTotal,
    totalWithTax,
    itemCount: products.length,
    baseCode,
  };
}

/**
 * So sánh hóa đơn đầu vào với một phiếu nhập kho đã có trong hệ thống.
 * Chỉ coi là trùng khi cùng ngày, cùng nhà cung cấp, cùng giá trị và cùng số lượng mặt hàng.
 */
function isSameInvoiceAsReceipt(invSummary, existing) {
  if (!existing) return false;

  // 1. Nếu cả hai đều có Số hóa đơn rõ ràng mà khác nhau -> khác hóa đơn
  const exInvNum = cleanMetaField(existing.invoice_number).replace(/^0+/, '');
  if (invSummary.invoiceNumStripped && exInvNum && invSummary.invoiceNumStripped !== exInvNum) {
    return false;
  }

  // 2. So sánh ngày hóa đơn / ngày nhập kho
  const exDate = normalizeDateStr(existing.import_date);
  if (invSummary.importDate && exDate && invSummary.importDate !== exDate) {
    return false;
  }

  // 3. So sánh nhà cung cấp (ưu tiên MST nếu cùng là MST 10-14 chữ số, sau đó tới tên NCC)
  const invTax = cleanTaxDigits(invSummary.taxCode);
  const exTax = cleanTaxDigits(existing.tax_code);
  if (invTax.length >= 10 && exTax.length >= 10 && invTax !== exTax) {
    return false;
  }
  const invSupNorm = normalizeSupplierCompare(invSummary.sellerName);
  const exSupNorm = normalizeSupplierCompare(existing.supplier_name);
  if (invSupNorm && exSupNorm) {
    const sameName = invSupNorm === exSupNorm
      || invSupNorm.includes(exSupNorm)
      || exSupNorm.includes(invSupNorm);
    if (!sameName) {
      // Kiểm tra tỷ lệ từ chung để tránh khác biệt nhỏ
      const invWords = new Set(invSupNorm.split(' '));
      const exWords = exSupNorm.split(' ');
      const overlap = exWords.filter(w => w.length >= 2 && invWords.has(w)).length;
      if (overlap === 0) return false;
    }
  }

  // 4. So sánh tổng tiền (cho phép sai lệch làm tròn tối đa max(1.000đ, 2%))
  const exTotal = Math.round(Number(existing.total_amount || 0));
  if (exTotal > 0 && invSummary.totalWithTax > 0) {
    const diffWithTax = Math.abs(exTotal - invSummary.totalWithTax);
    const diffPreTax = Math.abs(exTotal - invSummary.preTaxTotal);
    const minDiff = Math.min(diffWithTax, diffPreTax);
    const tolerance = Math.max(1000, Math.round(exTotal * 0.02));
    if (minDiff > tolerance) {
      return false;
    }
  }

  // 5. So sánh số lượng dòng mặt hàng
  const exItemCount = existing.item_count !== undefined
    ? Number(existing.item_count)
    : (Array.isArray(existing.items) ? existing.items.length : 0);
  if (exItemCount > 0 && invSummary.itemCount > 0 && exItemCount !== invSummary.itemCount) {
    return false;
  }

  // Cần ít nhất một dấu hiệu khớp cụ thể (ngày khớp, hoặc tổng tiền khớp, hoặc số HĐ khớp)
  const hasDateMatch = Boolean(invSummary.importDate && exDate && invSummary.importDate === exDate);
  const hasAmountMatch = exTotal > 0 && invSummary.totalWithTax > 0;
  const hasInvNumMatch = Boolean(invSummary.invoiceNumStripped && exInvNum && invSummary.invoiceNumStripped === exInvNum);

  return hasDateMatch || hasAmountMatch || hasInvNumMatch;
}

/**
 * Tải danh sách phiếu nhập kho ứng viên để kiểm tra trùng mã/chứng từ.
 */
async function loadExistingReceiptsForCheck({ sql, isVercel, localReceipts, dataDir }) {
  if (isVercel && sql) {
    try {
      const res = await sql`
        SELECT r.id, r.receipt_code, r.import_date, r.supplier_name, r.total_amount,
               r.invoice_number, r.serial_number, r.tax_code,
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
 * Nếu bị trùng mã với một phiếu KHÁC thông tin (vd Số HĐ N/A), tự động nối ngày DDMMYY (vd 2C26MAB021126).
 */
function resolveReceiptCodeForInvoice(inv, existingReceipts, reservedCodes = new Set()) {
  const summary = computeInvoiceSummary(inv);
  const fallbackBase = summary.baseCode || `HDAI${summary.dateDDMMYY || ''}` || `HDAI-${Date.now()}`;

  const usedLower = new Set(
    [...reservedCodes].map(c => String(c || '').trim().toLowerCase()).filter(Boolean)
  );
  for (const r of existingReceipts || []) {
    const rc = String(r.receipt_code || '').trim().toLowerCase();
    if (rc) usedLower.add(rc);
  }

  // Tìm tất cả phiếu có liên quan tới baseCode hoặc cùng (invoice_number, serial_number)
  const baseLower = fallbackBase.toLowerCase();
  const candidates = (existingReceipts || []).filter(r => {
    const rc = String(r.receipt_code || '').trim().toLowerCase();
    if (rc === baseLower || rc.startsWith(baseLower)) return true;
    const rInv = cleanMetaField(r.invoice_number).replace(/^0+/, '');
    const rSer = cleanMetaField(r.serial_number).toLowerCase();
    if (summary.invoiceNumStripped && summary.serial) {
      return rInv === summary.invoiceNumStripped && rSer === summary.serial.toLowerCase();
    }
    return false;
  });

  // 1. Kiểm tra có phiếu nào thực sự TRÙNG toàn bộ thông tin hóa đơn hay không
  const exactDup = candidates.find(r => isSameInvoiceAsReceipt(summary, r));
  if (exactDup) {
    const dupCode = String(exactDup.receipt_code || fallbackBase).trim();
    return {
      resolvedDocumentNumber: dupCode,
      originalDocumentNumber: fallbackBase,
      wasCodeAdjusted: dupCode.toLowerCase() !== baseLower,
      adjustmentReason: null,
      isDuplicate: true,
      duplicateReceipt: {
        id: exactDup.id,
        receipt_code: exactDup.receipt_code,
        import_date: exactDup.import_date,
        total_amount: Number(exactDup.total_amount || 0),
        supplier_name: exactDup.supplier_name || '',
      },
      summary,
    };
  }

  // 2. Nếu chưa trùng nội dung -> kiểm tra mã base đã bị chiếm bởi phiếu khác chưa
  if (!usedLower.has(baseLower)) {
    reservedCodes.add(fallbackBase);
    return {
      resolvedDocumentNumber: fallbackBase,
      originalDocumentNumber: fallbackBase,
      wasCodeAdjusted: false,
      adjustmentReason: null,
      isDuplicate: false,
      duplicateReceipt: null,
      summary,
    };
  }

  // Tìm phiếu đang chiếm baseCode để ghi chú nguyên nhân rõ ràng
  const collidingReceipt = (existingReceipts || []).find(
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

  const collisionDesc = collidingReceipt
    ? `phiếu ${collidingReceipt.receipt_code} (ngày ${collidingReceipt.import_date || 'N/A'}, ${Math.round(Number(collidingReceipt.total_amount || 0)).toLocaleString('vi-VN')}đ)`
    : `mã ${fallbackBase} đã dùng`;

  return {
    resolvedDocumentNumber: chosen,
    originalDocumentNumber: fallbackBase,
    wasCodeAdjusted: true,
    adjustmentReason: `Trùng ${collisionDesc} nhưng khác thông tin hóa đơn — tự động đổi thành ${chosen}`,
    isDuplicate: false,
    duplicateReceipt: null,
    summary,
  };
}

module.exports = {
  cleanMetaField,
  normalizeDateStr,
  getDateSuffixDDMMYY,
  computeInvoiceSummary,
  isSameInvoiceAsReceipt,
  loadExistingReceiptsForCheck,
  resolveReceiptCodeForInvoice,
};
