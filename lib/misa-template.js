'use strict';

/**
 * Trích xuất chuỗi văn bản thuần từ giá trị cell của ExcelJS
 * (hỗ trợ string, number, richText, formula result, hyperlink).
 */
function extractCellText(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'object') {
    if (Array.isArray(raw.richText)) {
      return raw.richText.map(rt => rt.text || '').join('');
    }
    if (raw.result !== undefined && raw.result !== null) {
      return String(raw.result);
    }
    if (raw.text !== undefined && raw.text !== null) {
      return String(raw.text);
    }
    if (raw.formula) return '';
  }
  return String(raw);
}

/**
 * Chuẩn hóa tên tiêu đề cột để so khớp không phụ thuộc dấu, hoa/thường, dấu (*), khoảng trắng.
 */
function normalizeHeaderText(raw) {
  return extractCellText(raw)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .replace(/\(\*\)/g, '')
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * So khớp các cột trong 1 hàng với schema đã định nghĩa.
 * Ưu tiên khớp chính xác (exact) trước, sau đó mới xét fallback chứa từ khóa (contains).
 */
function matchRowColumns(row, maxCol, schema) {
  const cells = [];
  for (let c = 1; c <= maxCol; c++) {
    const norm = normalizeHeaderText(row.getCell(c).value);
    if (norm) cells.push({ col: c, norm });
  }
  if (cells.length === 0) return { colMap: {}, matchedCount: 0, requiredMatched: 0 };

  const colMap = {};
  const claimedCols = new Set();

  // Pass 1: Khớp chính xác theo danh sách alias ưu tiên
  for (const [field, def] of Object.entries(schema)) {
    const exactList = def.exact || [];
    for (const target of exactList) {
      const hit = cells.find(cell => !claimedCols.has(cell.col) && cell.norm === target);
      if (hit) {
        colMap[field] = hit.col;
        claimedCols.add(hit.col);
        break;
      }
    }
  }

  // Pass 2: Fallback theo từ khóa chứa (chỉ áp dụng nếu Pass 1 chưa khớp)
  for (const [field, def] of Object.entries(schema)) {
    if (colMap[field]) continue;
    const containsList = def.contains || [];
    const excludeList = def.exclude || [];
    if (containsList.length === 0) continue;

    for (const kw of containsList) {
      const hit = cells.find(cell => {
        if (claimedCols.has(cell.col)) return false;
        if (!cell.norm.includes(kw)) return false;
        if (excludeList.some(ex => cell.norm.includes(ex))) return false;
        return true;
      });
      if (hit) {
        colMap[field] = hit.col;
        claimedCols.add(hit.col);
        break;
      }
    }
  }

  let matchedCount = 0;
  let requiredMatched = 0;
  for (const [field, def] of Object.entries(schema)) {
    if (colMap[field]) {
      matchedCount++;
      if (def.required) requiredMatched++;
    }
  }

  return { colMap, matchedCount, requiredMatched };
}

/**
 * Quét các sheet và các hàng đầu để tìm sheet nhập khẩu, hàng tiêu đề và ánh xạ cột.
 */
function detectWorksheetAndHeaders(workbook, schema, options = {}) {
  const {
    maxScanRows = 30,
    minMatchedFields = 3,
    preferredSheetNames = [],
    excludeSheetKeywords = ['huong dan'],
  } = options;

  const worksheets = workbook.worksheets || [];
  let best = null;

  for (const ws of worksheets) {
    const wsNorm = normalizeHeaderText(ws.name);
    const isExcluded = excludeSheetKeywords.some(kw => wsNorm.includes(kw));
    const isPreferred = preferredSheetNames.some(kw => wsNorm.includes(kw));
    const maxCol = Math.max(ws.columnCount || 0, ws.actualColumnCount || 0, 60);
    const scanLimit = Math.min(maxScanRows, Math.max(ws.rowCount || 0, 20));

    for (let r = 1; r <= scanLimit; r++) {
      const row = ws.getRow(r);
      const { colMap, matchedCount, requiredMatched } = matchRowColumns(row, maxCol, schema);
      if (matchedCount < minMatchedFields) continue;

      // Tính điểm ưu tiên: số cột khớp + trọng số cột bắt buộc + ưu tiên sheet đúng tên
      const score = requiredMatched * 100 + matchedCount * 10 + (isPreferred ? 5 : 0) - (isExcluded ? 200 : 0);
      if (!best || score > best.score) {
        best = {
          worksheet: ws,
          headerRowNumber: r,
          colMap,
          matchedCount,
          requiredMatched,
          score,
        };
      }
    }
  }

  return best;
}

const REQUIREMENT_KEYWORDS = new Set([
  'bat buoc',
  'khong bat buoc',
  'bat buoc co dieu kien',
  'khong duoc sua',
]);

const INSTRUCTION_PHRASES = [
  'chon 1 trong',
  'nhap ma hang',
  'nhap gia ban',
  'nhap thong tin',
  'neu khong nhap',
  'he thong se',
  'vui long chon',
  'gioi han 50 ky tu',
  'chon trong danh sach',
  'tu sinh khi bo trong',
  'neu la hh',
  'voi hh cha',
  'chon % tinh thue',
];

/**
 * Tìm dòng dữ liệu đầu tiên ngay sau hàng tiêu đề (tự động bỏ qua dòng "Bắt buộc" và dòng hướng dẫn).
 */
function detectDataStartRow(worksheet, headerRowNumber, colMap) {
  const mappedCols = Object.values(colMap).filter(Boolean);
  const scanLimit = Math.min(headerRowNumber + 12, Math.max(worksheet.rowCount || 0, headerRowNumber + 6));

  for (let r = headerRowNumber + 1; r <= scanLimit; r++) {
    const row = worksheet.getRow(r);
    const texts = mappedCols
      .map(c => normalizeHeaderText(row.getCell(c).value))
      .filter(Boolean);

    if (texts.length === 0) {
      // Dòng hoàn toàn trống sau tiêu đề -> chính là dòng bắt đầu nhập dữ liệu
      return r;
    }

    const reqHits = texts.filter(t => REQUIREMENT_KEYWORDS.has(t)).length;
    if (reqHits >= 2) continue;

    const instrHits = texts.filter(t => INSTRUCTION_PHRASES.some(p => t.includes(p))).length;
    if (instrHits >= 2) continue;

    // Nếu 1 dòng có mô tả quá dài ở nhiều cột hướng dẫn
    const longHelpHits = texts.filter(t => t.length > 45 && (t.includes('nhap ') || t.includes('chon '))).length;
    if (longHelpHits >= 2) continue;

    return r;
  }

  return headerRowNumber + 1;
}

/**
 * Schema cho tệp nhập khẩu hàng hóa MISA (Nhap_khau_hang_hoa.xlsx)
 */
const NEW_PRODUCTS_SCHEMA = {
  productType: {
    required: true,
    exact: ['loai hang hoa', 'loai hang', 'loai san pham', 'loai hh'],
    contains: ['loai hang hoa', 'loai san pham'],
  },
  productCode: {
    required: true,
    exact: ['ma hang hoa', 'ma hang', 'ma sp', 'ma san pham', 'sku'],
    contains: ['ma hang hoa', 'ma san pham'],
    exclude: ['cha', 'nhom', 'chuyen doi', 'ncc', 'nha cung cap', 'kho', 'vi tri', 'vach'],
  },
  barcode: {
    required: false,
    exact: ['ma vach', 'barcode'],
    contains: ['ma vach'],
    exclude: ['dvt', 'don vi tinh'],
  },
  parentCode: {
    required: false,
    exact: ['ma hang hoa cha', 'ma hh cha', 'ma hang cha', 'ma sp cha'],
    contains: ['hang hoa cha', 'ma hh cha'],
  },
  productName: {
    required: true,
    exact: ['ten hang hoa', 'ten hang', 'ten san pham', 'ten sp'],
    contains: ['ten hang hoa', 'ten san pham'],
    exclude: ['tren hoa don', 'nhom', 'thuoc tinh', 'truong'],
  },
  price: {
    required: true,
    exact: ['gia ban', 'don gia ban', 'gia ban le'],
    contains: ['gia ban'],
    exclude: ['theo dvt', 'don vi tinh'],
  },
  unit: {
    required: true,
    exact: ['don vi tinh', 'dvt', 'don vi'],
    contains: ['don vi tinh'],
    exclude: ['chuyen doi', 'theo dvt', 'ban mac dinh', 'nhap mac dinh', 'ma vach', 'con'],
  },
  invoiceProductName: {
    required: false,
    exact: ['ten hang hoa tren hoa don'],
  },
  imageUrl: {
    required: false,
    exact: ['link anh hang hoa', 'link anh', 'hinh anh'],
  },
  description: {
    required: false,
    exact: ['mo ta', 'mo ta san pham'],
  },
};

/**
 * Schema cho tệp nhập khẩu phiếu nhập kho MISA (Nhap_khau_phieu_nhap_kho.xlsx)
 */
const INVENTORY_IMPORT_SCHEMA = {
  importType: {
    required: false,
    exact: ['loai nhap kho', 'loai phieu nhap'],
    contains: ['loai nhap kho'],
  },
  date: {
    required: true,
    exact: ['ngay chung tu', 'ngay hoa don', 'ngay ct', 'ngay'],
    contains: ['ngay chung tu', 'ngay hoa don', 'ngay ct'],
  },
  serial: {
    required: true,
    exact: ['so chung tu', 'so hoa don', 'so ct', 'ky hieu'],
    contains: ['so chung tu', 'so hoa don'],
  },
  supplierCode: {
    required: false,
    exact: ['ma doi tuong', 'ma nha cung cap', 'ma ncc', 'ma khach'],
    contains: ['ma doi tuong', 'ma nha cung cap'],
  },
  supplierName: {
    required: false,
    exact: ['ten doi tuong', 'ten nha cung cap', 'ten ncc', 'ten khach'],
    contains: ['ten doi tuong', 'ten nha cung cap'],
  },
  description: {
    required: false,
    exact: ['dien giai', 'noi dung', 'ghi chu'],
    contains: ['dien giai'],
  },
  paymentMethod: {
    required: false,
    exact: ['hinh thuc thanh toan', 'hinh thuc tt', 'phuong thuc thanh toan'],
    contains: ['hinh thuc thanh toan', 'hinh thuc'],
  },
  productCode: {
    required: true,
    exact: ['ma hang', 'ma hang hoa', 'ma san pham', 'ma sp', 'ma vat tu'],
    contains: ['ma hang', 'ma san pham', 'ma vat tu'],
    exclude: ['nhom', 'kho', 'vi tri', 'cha', 'vach', 'doi tuong'],
  },
  productName: {
    required: true,
    exact: ['ten hang', 'ten hang hoa', 'ten san pham', 'ten sp', 'ten vat tu'],
    contains: ['ten hang', 'ten san pham', 'ten vat tu'],
    exclude: ['doi tuong', 'nha cung cap', 'nhom'],
  },
  warehouseCode: {
    required: false,
    exact: ['ma kho', 'kho', 'ma kho nhap'],
    contains: ['ma kho'],
  },
  unit: {
    required: true,
    exact: ['dvt', 'don vi tinh', 'don vi'],
    contains: ['don vi tinh'],
    exclude: ['chuyen doi', 'theo dvt'],
  },
  quantity: {
    required: true,
    exact: ['so luong', 'sl'],
    contains: ['so luong'],
  },
  price: {
    required: true,
    exact: ['don gia', 'gia nhap'],
    contains: ['don gia'],
  },
  amount: {
    required: true,
    exact: ['thanh tien', 'tien hang'],
    contains: ['thanh tien'],
  },
  discountPercent: {
    required: false,
    exact: ['% chiet khau', 'ty le chiet khau', 'chiet khau (%)', '% ck'],
    contains: ['% chiet khau', 'ty le chiet khau'],
  },
  discountAmount: {
    required: false,
    exact: ['tien chiet khau', 'so tien chiet khau', 'ck'],
    contains: ['tien chiet khau'],
  },
  taxPercent: {
    required: false,
    exact: ['thue suat', 'thue suat (%)', 'thue (%)', '% thue'],
    contains: ['thue suat', '% thue'],
  },
  taxAmount: {
    required: false,
    exact: ['tien thue', 'thue gtgt', 'tien thue gtgt'],
    contains: ['tien thue', 'thue gtgt'],
    exclude: ['suat', '%'],
  },
  paymentAmount: {
    required: false,
    exact: ['tien thanh toan', 'tong thanh toan', 'thanh toan'],
    contains: ['tien thanh toan', 'tong thanh toan'],
  },
};

module.exports = {
  extractCellText,
  normalizeHeaderText,
  matchRowColumns,
  detectWorksheetAndHeaders,
  detectDataStartRow,
  NEW_PRODUCTS_SCHEMA,
  INVENTORY_IMPORT_SCHEMA,
};
