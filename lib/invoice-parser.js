'use strict';

const zlib = require('zlib');

/**
 * Chuẩn hóa chuỗi tiếng Việt để so khớp tiêu đề (không dấu, chữ thường, gọn khoảng trắng).
 */
function normalizeText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Giải mã XML entities và bỏ CDATA wrapper.
 */
function decodeXmlText(str) {
  if (!str) return '';
  let s = String(str).trim();
  s = s.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1');
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .trim();
}

/**
 * Đọc số hỗ trợ cả định dạng Việt Nam (1.500.000 / 1.500,5) lẫn quốc tế (1,500,000 / 1,500.5).
 */
function parseVnNumber(str, { decimalCommaPreferred = true } = {}) {
  if (str === null || str === undefined || str === '') return 0;
  if (typeof str === 'number') return isNaN(str) ? 0 : str;
  let clean = String(str).replace(/[^\d.,-]/g, '').trim();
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
      // Nhiều dấu chấm (1.500.000) -> phân cách hàng nghìn
      clean = parts.join('');
    } else if (parts.length === 2) {
      if (parts[1].length === 3 && decimalCommaPreferred) {
        // 150.000 -> 150000
        clean = parts.join('');
      }
      // Ngược lại (vd 10.5 hoặc 10.50) giữ dấu thập phân
    }
  } else if (lastComma !== -1) {
    const parts = clean.split(',');
    if (parts.length > 2) {
      // Nhiều dấu phẩy (1,500,000) -> phân cách hàng nghìn
      clean = parts.join('');
    } else if (parts.length === 2) {
      if (parts[1].length === 3 && parts[0].length >= 1 && !decimalCommaPreferred) {
        clean = parts.join('');
      } else if (parts[1].length === 3 && Number(parts[0]) >= 10) {
        // VD 50,000 -> 50000
        clean = parts.join('');
      } else {
        clean = clean.replace(/,/g, '.');
      }
    }
  }

  const num = parseFloat(clean);
  return isNaN(num) ? 0 : num;
}

/**
 * Thử các cách hiểu dấu phân cách của chuỗi số (đặc biệt trường hợp "1.000" = 1 hoặc 1000).
 */
function parseNumberCandidates(rawStr) {
  if (!rawStr) return [0];
  const s = String(rawStr).replace(/[^\d.,-]/g, '').trim();
  if (!s) return [0];
  const primary = parseVnNumber(s, { decimalCommaPreferred: true });
  const alt = parseVnNumber(s, { decimalCommaPreferred: false });
  const asDecimal = parseFloat(s.replace(/,/g, '.'));
  const candidates = [primary];
  if (!isNaN(alt) && !candidates.includes(alt)) candidates.push(alt);
  if (!isNaN(asDecimal) && !candidates.includes(asDecimal) && /^[0-9]+[.,][0-9]{3}$/.test(s)) {
    candidates.push(asDecimal);
  }
  return candidates;
}

/**
 * Đối chiếu toán học SL * Đơn giá ≈ Thành tiền để chọn đúng cách phân tích số thập phân/hàng nghìn.
 */
function resolveLineNumbers({ qtyRaw, priceRaw, amountRaw, discountRaw }) {
  const qtyCands = qtyRaw ? parseNumberCandidates(qtyRaw) : [1];
  const price = priceRaw ? Math.round(parseVnNumber(priceRaw)) : 0;
  const amount = amountRaw ? Math.round(parseVnNumber(amountRaw)) : 0;
  const discount = discountRaw ? parseVnNumber(discountRaw) : 0;

  let bestQty = qtyCands[0] || 0;
  let bestPrice = price;
  let bestAmount = amount;

  if (qtyRaw && price > 0 && amount > 0) {
    let bestErr = Infinity;
    for (const q of qtyCands) {
      if (q <= 0) continue;
      const expected = q * price - discount;
      const base = Math.max(Math.abs(amount), Math.abs(expected), 1);
      const err = Math.abs(expected - amount) / base;
      if (err < bestErr) {
        bestErr = err;
        bestQty = q;
      }
    }
  } else {
    if (!bestQty && bestPrice > 0 && bestAmount > 0) {
      bestQty = Math.round((bestAmount / bestPrice) * 1000) / 1000;
    }
    if (!bestPrice && bestQty > 0 && bestAmount > 0) {
      bestPrice = Math.round(bestAmount / bestQty);
    }
    if (!bestAmount && bestQty > 0 && bestPrice > 0) {
      bestAmount = Math.round(bestQty * bestPrice - discount);
    }
  }

  return {
    quantity: bestQty || (bestAmount > 0 ? 1 : 0),
    price: bestPrice,
    amount: bestAmount,
  };
}

// =====================================================================
// 1. PARSE XML HÓA ĐƠN ĐIỆN TỬ (TT78 / TT32)
// =====================================================================
function parseSingleXmlInvoice(xmlStr) {
  if (!xmlStr || typeof xmlStr !== 'string') return null;

  const getTag = (tag, str) => {
    const m = str.match(new RegExp(`<(?:[a-z0-9_]+:)?${tag}[^>]*>([\\s\\S]*?)<\\/(?:[a-z0-9_]+:)?${tag}>`, 'i'));
    return m ? decodeXmlText(m[1]) : '';
  };

  const getTagAny = (tags, str) => {
    for (const t of tags) {
      const v = getTag(t, str);
      if (v) return v;
    }
    return '';
  };

  const ttChung = getTagAny(['TTChung', 'InvoiceHeader'], xmlStr) || xmlStr;
  const khmshd = getTagAny(['KHMSHDon', 'MauSo'], ttChung);
  const khhd = getTagAny(['KHHDon', 'KyHieu'], ttChung);
  const serial = khmshd && khhd ? (khhd.startsWith(khmshd) ? khhd : khmshd + khhd) : (khhd || khmshd || '');
  let invoiceNumber = getTagAny(['SHDon', 'SoHoaDon', 'InvoiceNumber', 'SoHD'], ttChung);
  if (invoiceNumber) invoiceNumber = invoiceNumber.replace(/\D/g, '').padStart(7, '0');

  const nlap = getTagAny(['NLap', 'NgayLap', 'InvoiceDate', 'NgayHD'], ttChung);
  let invoiceDate = { date: '', month: '', year: '' };
  if (nlap) {
    const mDate = nlap.match(/(\d{4})-(\d{1,2})-(\d{1,2})/) || nlap.match(/(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
    if (mDate) {
      if (mDate[1].length === 4) {
        invoiceDate = { year: mDate[1], month: mDate[2].padStart(2, '0'), date: mDate[3].padStart(2, '0') };
      } else {
        invoiceDate = { date: mDate[1].padStart(2, '0'), month: mDate[2].padStart(2, '0'), year: mDate[3] };
      }
    }
  }

  const nBan = getTagAny(['NBan', 'Seller', 'NguoiBan'], xmlStr) || xmlStr;
  const sellerName = getTagAny(['Ten', 'TenNBan', 'SellerName', 'Name'], nBan);
  const taxCode = getTagAny(['MST', 'MSTNBan', 'SellerTaxCode', 'TaxCode'], nBan);

  const products = [];
  const hhdRegex = /<(?:[a-z0-9_]+:)?(?:HHDVu|ChiTietHHDVu|InvoiceItem|Item)[^>]*>([\s\S]*?)<\/(?:[a-z0-9_]+:)?(?:HHDVu|ChiTietHHDVu|InvoiceItem|Item)>/gi;
  let itemMatch;
  while ((itemMatch = hhdRegex.exec(xmlStr)) !== null) {
    const itemBlock = itemMatch[1];
    const tchat = getTagAny(['TChat'], itemBlock);
    const name = getTagAny(['THHVu', 'TenHHDVu', 'ItemName', 'Ten'], itemBlock);
    if (!name) continue;
    const code = getTagAny(['MHHDVu', 'MaHHDVu', 'ItemCode', 'Ma'], itemBlock);
    const unit = getTagAny(['DVTinh', 'DonViTinh', 'Unit'], itemBlock) || 'Cái';
    const quantity = parseFloat(getTagAny(['SLuong', 'SoLuong', 'Quantity'], itemBlock).replace(/,/g, '.')) || 0;
    const price = Math.round(parseFloat(getTagAny(['DGia', 'DonGia', 'Price'], itemBlock).replace(/,/g, '.')) || 0);
    const amountRaw = getTagAny(['ThTien', 'ThanhTien', 'Amount'], itemBlock);
    const amount = amountRaw !== '' ? Math.round(parseFloat(amountRaw.replace(/,/g, '.')) || 0) : Math.round(quantity * price);

    // TChat = 4 là dòng ghi chú/diễn giải không có số lượng và giá trị
    if (tchat === '4' && quantity === 0 && price === 0 && amount === 0) continue;

    const tsuatStr = getTagAny(['TSuat', 'ThueSuat', 'VATRate', 'TaxRate'], itemBlock);
    let taxPercent = 0;
    const mTax = tsuatStr.match(/(\d+)/);
    if (mTax) taxPercent = parseInt(mTax[1], 10);

    products.push({
      code,
      name,
      unit,
      quantity,
      price,
      amount,
      taxPercent,
    });
  }

  if (!sellerName && products.length === 0) return null;

  return {
    sellerName,
    serial,
    invoiceNumber,
    taxCode,
    invoiceDate,
    products,
  };
}

function parseXmlInvoice(xmlStr) {
  if (!xmlStr || typeof xmlStr !== 'string') return [];

  const hdonMatches = xmlStr.match(/<HDon[\s\S]*?<\/HDon>/gi) || xmlStr.match(/<DLHDon[\s\S]*?<\/DLHDon>/gi);
  if (hdonMatches && hdonMatches.length > 1) {
    const list = [];
    for (const hdonStr of hdonMatches) {
      const inv = parseSingleXmlInvoice(hdonStr);
      if (inv) list.push(inv);
    }
    if (list.length > 0) return list;
  }

  const single = parseSingleXmlInvoice(xmlStr);
  return single ? [single] : [];
}

function extractEmbeddedXmlFromPdf(pdfBuffer) {
  try {
    const bufStr = pdfBuffer.toString('utf8');
    const xmlMatch = bufStr.match(/<(?:\?xml|HDon|DLHDon)[\s\S]*?<\/(?:HDon|DLHDon)>/i);
    if (xmlMatch) return xmlMatch[0];

    let pos = 0;
    const streamStartMarker = Buffer.from('stream');
    const streamEndMarker = Buffer.from('endstream');

    while (pos < pdfBuffer.length) {
      const start = pdfBuffer.indexOf(streamStartMarker, pos);
      if (start === -1) break;
      const end = pdfBuffer.indexOf(streamEndMarker, start);
      if (end === -1) break;

      let streamDataStart = start + 6;
      if (pdfBuffer[streamDataStart] === 0x0d && pdfBuffer[streamDataStart + 1] === 0x0a) {
        streamDataStart += 2;
      } else if (pdfBuffer[streamDataStart] === 0x0a) {
        streamDataStart += 1;
      }

      const streamBuffer = pdfBuffer.slice(streamDataStart, end);
      try {
        const decompressed = zlib.inflateSync(streamBuffer);
        const decStr = decompressed.toString('utf8');
        if (/<(?:HDon|DLHDon)[\s\S]*?<\/(?:HDon|DLHDon)>/i.test(decStr)) {
          const m = decStr.match(/<(?:\?xml|HDon|DLHDon)[\s\S]*?<\/(?:HDon|DLHDon)>/i);
          if (m) return m[0];
        }
      } catch (e) {
        // Bỏ qua stream không phải FlateDecode
      }

      pos = end + 9;
    }
  } catch (err) {
    console.warn('[extractEmbeddedXmlFromPdf] Lỗi quét XML nhúng:', err.message);
  }
  return null;
}

// =====================================================================
// 2. XÂY DỰNG DÒNG THEO TỌA ĐỘ X/Y TỪ PDF.JS
// =====================================================================
function buildVisualLinesFromItems(rawItems) {
  const cleaned = [];
  for (const it of rawItems || []) {
    if (!it || typeof it.str !== 'string') continue;
    const str = it.str.normalize('NFC').replace(/\u00A0/g, ' ').replace(/[\u2010-\u2015]/g, '-');
    if (!str.trim()) continue;
    const t = Array.isArray(it.transform) ? it.transform : [10, 0, 0, 10, 0, 0];
    const x = Number(t[4]) || 0;
    const y = Number(t[5]) || 0;
    const fontSize = Math.max(Math.abs(t[0]) || 0, Math.abs(t[3]) || 0, 8);
    const w = (typeof it.width === 'number' && it.width > 0) ? it.width : str.length * fontSize * 0.48;
    cleaned.push({
      str: str.trim(),
      rawStr: str,
      x,
      y,
      w,
      xEnd: x + w,
      centerX: x + w / 2,
      h: fontSize,
    });
  }

  // Sắp xếp từ trên xuống dưới (PDF Y giảm dần), cùng Y thì từ trái sang phải
  cleaned.sort((a, b) => {
    if (Math.abs(b.y - a.y) > 2.5) return b.y - a.y;
    return a.x - b.x;
  });

  const lines = [];
  const Y_TOLERANCE = 3.5;

  for (const item of cleaned) {
    let targetLine = null;
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 5); i--) {
      if (Math.abs(lines[i].y - item.y) <= Y_TOLERANCE) {
        targetLine = lines[i];
        break;
      }
    }
    if (!targetLine) {
      targetLine = { y: item.y, items: [] };
      lines.push(targetLine);
    }
    targetLine.items.push(item);
  }

  // Sắp xếp item trong từng dòng theo X tăng dần & ghép text thông minh theo khoảng cách X
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    line.text = line.items
      .reduce((acc, it, idx) => {
        if (idx === 0) return it.str;
        const prevItem = line.items[idx - 1];
        const gap = it.x - prevItem.xEnd;
        return acc + (gap < 0.8 ? '' : ' ') + it.str;
      }, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Đảm bảo thứ tự dòng từ trên xuống
  lines.sort((a, b) => b.y - a.y);
  return lines;
}

// =====================================================================
// 3. NHẬN DIỆN HEADER BẢNG SẢN PHẨM ĐỘNG THEO TỌA ĐỘ CỘT
// =====================================================================
const TABLE_COL_RULES = [
  { role: 'stt', exact: ['stt', 'so tt', 'tt', 'no', 'no.'], contains: ['stt'] },
  { role: 'code', exact: ['ma hang', 'ma hang hoa', 'ma hh', 'ma sp', 'ma san pham', 'ma vat tu', 'code'], contains: ['ma hang', 'ma vat tu', 'ma sp'] },
  {
    role: 'name',
    exact: ['ten hang hoa dich vu', 'ten hang hoa, dich vu', 'ten hang hoa', 'ten hang', 'ten vat tu', 'ten san pham', 'hang hoa dich vu', 'hang hoa, dich vu', 'dien giai'],
    contains: ['ten hang', 'hang hoa', 'ten vat tu', 'ten san pham'],
  },
  { role: 'unit', exact: ['dvt', 'don vi tinh', 'don vi', 'unit'], contains: ['don vi tinh', 'dvt'] },
  { role: 'quantity', exact: ['so luong', 'sl', 'qty', 'quantity'], contains: ['so luong'] },
  { role: 'price', exact: ['don gia', 'gia ban', 'gia', 'unit price', 'price'], contains: ['don gia'] },
  { role: 'discountPercent', exact: ['% ck', '% chiet khau', 'ty le ck', 'tl ck', 'ti le ck'], contains: ['% ck', 'chiet khau (%)', 'ty le ck'] },
  { role: 'discountAmount', exact: ['chiet khau', 'tien ck', 'tien chiet khau', 'giam gia', 'ck'], contains: ['tien ck', 'chiet khau'] },
  { role: 'amount', exact: ['thanh tien', 'thanh tien chua thue', 'tien hang', 'amount'], contains: ['thanh tien'] },
  { role: 'taxPercent', exact: ['thue suat', '% thue', 'thue (%)', 'ts gtgt', 'vat (%)', 'vat rate', 'thue suat gtgt'], contains: ['thue suat', '% thue'] },
  { role: 'taxAmount', exact: ['tien thue', 'tien thue gtgt', 'thue gtgt', 'tien gtgt', 'vat amount'], contains: ['tien thue', 'tien gtgt'] },
  { role: 'totalAmount', exact: ['tong cong', 'thanh toan', 'tong tien thanh toan', 'tong tien', 'thanh tien sau thue'], contains: ['tong cong', 'sau thue', 'thanh toan'] },
];

function classifyHeaderText(normText) {
  if (!normText) return null;
  const hasPercentMarker = normText.includes('%');
  const cleaned = normText.replace(/\([^)]*\)/g, '').replace(/[.:]/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;

  if (hasPercentMarker) {
    if (cleaned.includes('thue') || cleaned.includes('gtgt') || cleaned.includes('vat')) return 'taxPercent';
    if (cleaned.includes('chiet khau') || cleaned.includes('ck')) return 'discountPercent';
  }

  for (const rule of TABLE_COL_RULES) {
    if (rule.exact.includes(cleaned)) return rule.role;
  }
  for (const rule of TABLE_COL_RULES) {
    if (rule.contains.some(k => cleaned.includes(k))) return rule.role;
  }
  return null;
}

function isNumberingHelperLine(line) {
  const t = normalizeText(line.text);
  // VD: "1 2 3 4 5 6" hoặc "(1) (2) (3) (4)" hoặc "A B C D 1 2 3"
  const tokens = t.replace(/[()]/g, '').split(/\s+/).filter(Boolean);
  if (tokens.length < 4) return false;
  let seqHits = 0;
  for (const tk of tokens) {
    if (/^\d{1,2}$/.test(tk) || /^[a-z]$/.test(tk)) seqHits++;
  }
  return seqHits >= 4 && seqHits / tokens.length >= 0.7;
}

function isEnglishSubtitleLine(line) {
  const t = normalizeText(line.text);
  return /^\((?:no|name|unit|quantity|qty|price|amount|vat|rate|tax|discount)/i.test(t)
    || /\(name of goods|\(unit price\)|\(amount\)|\(quantity\)/i.test(t);
}

function detectInvoiceTableHeader(lines) {
  for (let i = 0; i < lines.length; i++) {
    const t = normalizeText(lines[i].text);
    const hasNameKw = t.includes('ten hang') || t.includes('hang hoa') || t.includes('ten vat tu') || t.includes('ten san pham');
    const hasPriceOrAmountKw = t.includes('so luong') || t.includes('don gia') || t.includes('thanh tien') || t.includes('don vi') || t.includes('dvt');
    if (!hasNameKw && !hasPriceOrAmountKw) continue;

    // Gom tối đa 2-3 dòng liền kề theo chiều dọc thuộc cùng phần header
    // Quét cả dòng NGAY PHÍA TRÊN (vd "Đơn" / "Số" / "Thành" nằm cao hơn chữ "Tên hàng hóa" căn giữa dọc)
    const headerZoneLines = [];
    if (i > 0 && lines[i - 1].y - lines[i].y <= 22) {
      const prevNorm = normalizeText(lines[i - 1].text);
      const isBuyerOrMeta = /(?:nguoi mua|don vi mua|dia chi|hinh thuc|so tai khoan|ma so thue|mst|ngay \d|ky hieu|hoa don)/.test(prevNorm);
      if (!isBuyerOrMeta && (/(?:don|so|thanh|thue|chiet|ma|ten|tong)/.test(prevNorm) || prevNorm.split(/\s+/).length <= 6)) {
        headerZoneLines.push(lines[i - 1]);
      }
    }
    headerZoneLines.push(lines[i]);
    let headerEndIdx = i;
    for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
      const dy = lines[i].y - lines[j].y;
      if (dy > 38) break;
      if (isNumberingHelperLine(lines[j]) || isEnglishSubtitleLine(lines[j])) {
        headerEndIdx = j;
        continue;
      }
      const jt = normalizeText(lines[j].text);
      // Nếu dòng dưới đã có số thứ tự dòng 1 + tên sản phẩm dài -> thoát
      if (/^1\s+\S{4,}/.test(jt) && !/(luong|tinh|tien|gia|suat|thue|khau|vach|hang)/.test(jt)) break;
      if (/(vi tinh|luong|gia|tien|suat|gtgt|dich vu|chiet khau)/.test(jt) || jt.split(/\s+/).length <= 8) {
        headerZoneLines.push(lines[j]);
        headerEndIdx = j;
      } else {
        break;
      }
    }

    // Kiểm tra xem có dòng đánh số (1 2 3 4...) ngay dưới không
    if (headerEndIdx + 1 < lines.length && lines[headerEndIdx].y - lines[headerEndIdx + 1].y <= 24) {
      if (isNumberingHelperLine(lines[headerEndIdx + 1]) || isEnglishSubtitleLine(lines[headerEndIdx + 1])) {
        headerEndIdx++;
      }
    }

    // Gom các item trong headerZoneLines theo X gần nhau -> mỗi cụm là 1 cột
    const allHeaderItems = [];
    for (const hl of headerZoneLines) {
      for (const it of hl.items) allHeaderItems.push({ ...it });
    }
    allHeaderItems.sort((a, b) => a.centerX - b.centerX);

    const clusters = [];
    for (const it of allHeaderItems) {
      const itRole = classifyHeaderText(normalizeText(it.str));
      let target = null;
      for (const cl of clusters) {
        const horizOverlap = Math.min(it.xEnd, cl.xMax) - Math.max(it.x, cl.xMin);
        const sameY = cl.items.some(ex => Math.abs(ex.y - it.y) <= 3.5);
        if (sameY) {
          const clRole = classifyHeaderText(normalizeText(cl.items.map(x => x.str).join(' ')));
          // Không gộp nếu 2 item cùng dòng đã là 2 tiêu đề cột khác nhau (vd: STT và Mã hàng, ĐVT và SL)
          if (itRole && clRole && itRole !== clRole) continue;
          // Cùng một dòng: chỉ gộp khi gap <= 3.5pt
          if (horizOverlap >= -3.5) {
            target = cl;
            break;
          }
        } else {
          // Khác dòng (header 2 tầng như "Đơn" / "vị tính"): gộp khi chồng lấn hoặc cùng trục tâm X
          if (horizOverlap > -2 || Math.abs(it.centerX - cl.centerX) <= 16) {
            target = cl;
            break;
          }
        }
      }
      if (!target) {
        target = {
          items: [it],
          xMin: it.x,
          xMax: it.xEnd,
          centerX: it.centerX,
        };
        clusters.push(target);
      } else {
        target.items.push(it);
        target.xMin = Math.min(target.xMin, it.x);
        target.xMax = Math.max(target.xMax, it.xEnd);
        target.centerX = (target.xMin + target.xMax) / 2;
      }
    }

    // Gán vai trò cho từng cụm cột
    const columns = [];
    const usedRoles = new Set();
    for (const cl of clusters) {
      // Sắp xếp từ trên xuống, trái sang phải
      cl.items.sort((a, b) => (Math.abs(b.y - a.y) > 2.5 ? b.y - a.y : a.x - b.x));
      const fullNorm = normalizeText(cl.items.map(x => x.str).join(' '));
      const role = classifyHeaderText(fullNorm);
      if (role && !usedRoles.has(role)) {
        usedRoles.add(role);
        columns.push({
          role,
          xMin: cl.xMin,
          xMax: cl.xMax,
          centerX: cl.centerX,
          label: fullNorm,
        });
      }
    }

    // Cần ít nhất 3 cột chính (trong đó có Tên hàng hoặc SL/Đơn giá/Thành tiền)
    const coreCount = ['name', 'unit', 'quantity', 'price', 'amount', 'totalAmount'].filter(r => usedRoles.has(r)).length;
    if (columns.length >= 3 && coreCount >= 3) {
      columns.sort((a, b) => a.centerX - b.centerX);

      // Tính ranh giới X [leftBound, rightBound] cho từng cột
      for (let c = 0; c < columns.length; c++) {
        const prev = c > 0 ? columns[c - 1] : null;
        const next = c < columns.length - 1 ? columns[c + 1] : null;

        if (!prev) {
          columns[c].leftBound = -Infinity;
        } else if (prev.role === 'name') {
          // Cột tên hàng rất rộng về bên phải, chặn sát cột ĐVT/SL
          columns[c].leftBound = Math.min(columns[c].xMin - 8, (prev.xMax + columns[c].xMin) / 2);
          columns[c].leftBound = Math.max(prev.xMin + 25, columns[c].xMin - 10);
        } else {
          columns[c].leftBound = (prev.xMax + columns[c].xMin) / 2;
          // Nếu hai header gối nhẹ hoặc sát nhau, lấy midpoint giữa centerX
          if (prev.xMax > columns[c].xMin) {
            columns[c].leftBound = (prev.centerX + columns[c].centerX) / 2;
          }
        }

        if (!next) {
          columns[c].rightBound = Infinity;
        } else if (columns[c].role === 'name') {
          columns[c].rightBound = Math.max(columns[c].xMax + 5, next.xMin - 10);
        } else {
          columns[c].rightBound = (columns[c].xMax + next.xMin) / 2;
          if (columns[c].xMax > next.xMin) {
            columns[c].rightBound = (columns[c].centerX + next.centerX) / 2;
          }
        }
      }

      // Đảm bảo tính liên tục không bị khoảng hở giữa rightBound[c] và leftBound[c+1]
      for (let c = 0; c < columns.length - 1; c++) {
        const mid = columns[c].role === 'name'
          ? Math.max(columns[c].xMin + 25, columns[c + 1].xMin - 10)
          : (columns[c].xMax <= columns[c + 1].xMin
            ? (columns[c].xMax + columns[c + 1].xMin) / 2
            : (columns[c].centerX + columns[c + 1].centerX) / 2);
        columns[c].rightBound = mid;
        columns[c + 1].leftBound = mid;
      }

      return {
        headerStartIdx: i,
        headerEndIdx,
        columns,
      };
    }
  }
  return null;
}

// =====================================================================
// 4. BÓC TÁCH BẢNG SẢN PHẨM DỰA TRÊN TỌA ĐỘ CỘT
// =====================================================================
const FOOTER_STOP_REGEX = /^(?:cong tien hang|cong tien ban hang|tong tien hang|tong tien chua co thue|tong tien thue|thue suat gtgt|tien thue gtgt|tong cong tien thanh toan|tong tien thanh toan|tong cong|so tien viet bang chu|nguoi mua hang|nguoi ban hang|dai dien ben mua|dai dien ben ban|tra cuu tai|website tra cuu|ma cua co quan thue|ky boi|signature valid|don vi cung cap giai phap)/i;

const PAGE_FOOTER_SKIP_REGEX = /^(?:trang\s*\d+\s*\/\s*\d+|\(trang tiep theo\)|tiep theo trang truoc|ban the hien cua hoa don)/i;

function assignItemToColumn(item, columns) {
  // Cột tên hàng dùng x bắt đầu; cột số/đơn vị dùng centerX
  let bestCol = null;
  let bestOverlap = -Infinity;

  for (const col of columns) {
    const overlap = Math.min(item.xEnd, col.rightBound) - Math.max(item.x, col.leftBound);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestCol = col;
    }
  }
  if (bestCol && bestOverlap > 0) return bestCol.role;

  // Fallback theo khoảng cách gần nhất tới centerX
  let nearest = columns[0];
  let minDist = Infinity;
  for (const col of columns) {
    const d = Math.abs(item.centerX - col.centerX);
    if (d < minDist) {
      minDist = d;
      nearest = col;
    }
  }
  return nearest ? nearest.role : 'name';
}

function parseProductsFromSpatialTable(lines, headerInfo) {
  const { headerEndIdx, columns } = headerInfo;
  const rows = [];

  for (let i = headerEndIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const normLine = normalizeText(line.text);
    if (!normLine) continue;

    if (FOOTER_STOP_REGEX.test(normLine)) break;
    if (PAGE_FOOTER_SKIP_REGEX.test(normLine)) continue;
    if (isNumberingHelperLine(line) || isEnglishSubtitleLine(line)) continue;

    const cells = {};
    for (const it of line.items) {
      const role = assignItemToColumn(it, columns);
      cells[role] = cells[role] ? (cells[role] + ' ' + it.str) : it.str;
    }

    rows.push({
      y: line.y,
      cells,
      rawText: line.text,
    });
  }

  // Gom các dòng thành từng sản phẩm hoàn chỉnh (xử lý tên hàng dài xuống 2-3 dòng)
  const products = [];
  let pendingBefore = [];

  const isDataRow = (r) => {
    const c = r.cells;
    const hasNumericMoneyOrQty = Boolean(
      (c.quantity && /\d/.test(c.quantity))
      || (c.price && /\d/.test(c.price))
      || (c.amount && /\d/.test(c.amount))
      || (c.totalAmount && /\d/.test(c.totalAmount))
    );
    const hasStt = Boolean(c.stt && /^\d{1,3}$/.test(c.stt.trim()));
    return hasNumericMoneyOrQty || (hasStt && Boolean(c.name));
  };

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (isDataRow(r)) {
      const c = r.cells;
      let name = (c.name || '').trim();
      if (pendingBefore.length > 0) {
        const pre = pendingBefore.join(' ').trim();
        name = pre ? (name ? `${pre} ${name}` : pre) : name;
        pendingBefore = [];
      }

      // Nhìn xuống các dòng ngay sau không có số/STT để nối nốt phần tên hàng bị xuống dòng
      while (i + 1 < rows.length && !isDataRow(rows[i + 1])) {
        const nextR = rows[i + 1];
        const nextNorm = normalizeText(nextR.rawText);
        // Nếu dòng sau là dòng ghi chú riêng biệt quá xa hoặc là STT lẻ thì dừng
        if (nextR.y < r.y - 28) break;
        if (/^(ghi chu|luu y)\b/i.test(nextNorm)) break;
        const extraName = (nextR.cells.name || nextR.rawText || '').trim();
        if (extraName && !/^\d{1,3}$/.test(extraName)) {
          name = name ? `${name} ${extraName}` : extraName;
        }
        i++;
      }

      // Bỏ các dòng tổng kết hoặc ghi chú lọt vào bảng
      const normName = normalizeText(name);
      if (!name || /^(cong|tong cong|cong tien|thue gtgt|tien thue|chiet khau thuong mai)\b/i.test(normName)) {
        continue;
      }

      const qtyRaw = c.quantity || '';
      const priceRaw = c.price || '';
      // Ưu tiên "Thành tiền" trước thuế; nếu hóa đơn chỉ có cột "Tổng cộng" thì dùng totalAmount
      const amountRaw = c.amount || c.totalAmount || '';
      const discountRaw = c.discountAmount || '';

      const { quantity, price, amount } = resolveLineNumbers({
        qtyRaw,
        priceRaw,
        amountRaw,
        discountRaw,
      });

      let taxPercent = 0;
      if (c.taxPercent) {
        const mTax = String(c.taxPercent).match(/(\d+(?:[.,]\d+)?)/);
        if (mTax) taxPercent = parseFloat(mTax[1].replace(',', '.')) || 0;
      } else if (c.taxAmount && amount > 0) {
        const taxAmt = parseVnNumber(c.taxAmount);
        if (taxAmt > 0) {
          const pct = Math.round((taxAmt / amount) * 100);
          if ([0, 5, 8, 10].includes(pct)) taxPercent = pct;
        }
      }

      const unitRaw = (c.unit || '').trim();
      const unit = unitRaw ? (unitRaw.charAt(0).toUpperCase() + unitRaw.slice(1)) : 'Cái';
      const code = (c.code || '').trim();

      products.push({
        ...(code ? { code } : {}),
        name: name.replace(/\s+/g, ' ').trim(),
        unit,
        quantity,
        price,
        amount,
        taxPercent,
      });
    } else {
      // Dòng chỉ có tên hàng (nằm trên dòng chứa SL/Giá, khi cột SL căn đáy)
      const part = (r.cells.name || '').trim();
      if (part && !/^\d{1,3}$/.test(part)) {
        pendingBefore.push(part);
      }
    }
  }

  return products;
}

// =====================================================================
// 5. FALLBACK PARSER (KHI FILE KHÔNG NHẬN DIỆN ĐƯỢC CỘT HEADER)
// =====================================================================
function parseProductsFromTextFallback(lines, startIdx) {
  const unitList = [
    'Cuộn', 'Cái', 'Mét', 'Bộ', 'Cây', 'Kg', 'Ống', 'Thùng', 'Hộp', 'Bao', 'Lít',
    'Gói', 'Tấm', 'Túi', 'Lon', 'Chiếc', 'Chai', 'Can', 'Bình', 'Thanh', 'Viên',
    'Đôi', 'Cuốn', 'Quyển', 'Sợi', 'Quả', 'Bành', 'Lốc', 'Bóng', 'Chục', 'Vỉ',
    'Cặp', 'Set', 'Tá', 'Lọ', 'Tuýp', 'Bịch', 'Xấp', 'Tệp', 'Đoạn', 'Kiện', 'M2', 'M3', 'M', 'L',
  ];
  const unitNormAlt = unitList
    .map(u => normalizeText(u))
    .filter((v, idx, arr) => arr.indexOf(v) === idx)
    .sort((a, b) => b.length - a.length);

  // Tìm từ cuối dòng ngược lên: ĐVT đứng ngay trước cụm số [SL] [Đơn giá] [Thành tiền]
  const unitGroup = unitNormAlt.join('|');
  const tailPattern = new RegExp(`(?:^|\\s)(${unitGroup})\\s+(\\d+(?:[.,]\\d+)*)(?:\\s+(.*))?$`, 'i');

  const products = [];
  let pendingNames = [];

  for (let i = startIdx; i < lines.length; i++) {
    const rawLine = lines[i].text;
    const normLine = normalizeText(rawLine);
    if (!normLine) continue;
    if (FOOTER_STOP_REGEX.test(normLine)) break;
    if (PAGE_FOOTER_SKIP_REGEX.test(normLine) || isNumberingHelperLine(lines[i]) || isEnglishSubtitleLine(lines[i])) continue;

    const m = normLine.match(tailPattern);
    if (m) {
      const unitNormMatched = m[1];
      const qtyStr = m[2];
      const rest = (m[3] || '').trim();

      // Lấy lại ĐVT có dấu từ dòng gốc dựa theo vị trí tương ứng
      const wordsRaw = rawLine.split(/\s+/);
      let unitOrig = unitNormMatched;
      for (let wIdx = wordsRaw.length - 1; wIdx >= 0; wIdx--) {
        if (normalizeText(wordsRaw[wIdx]) === unitNormMatched) {
          unitOrig = wordsRaw[wIdx];
          break;
        }
      }

      // Phần tên nằm trước ĐVT cuối cùng
      const idxInNorm = normLine.lastIndexOf(unitNormMatched + ' ' + qtyStr);
      let namePart = rawLine.substring(0, Math.min(idxInNorm, rawLine.length)).trim();
      namePart = namePart.replace(/^\d+[\s.)-]+/, '').trim();
      const fullName = [...pendingNames, namePart].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      pendingNames = [];

      let taxPercent = 0;
      const mTax = rest.match(/\b(0|5|8|10)\s*%/);
      if (mTax) taxPercent = parseInt(mTax[1], 10);

      const numTokens = rest.split(/\s+/).filter(t => /^\d+(?:[.,]\d+)*$/.test(t));
      let priceRaw = '';
      let amountRaw = '';
      if (numTokens.length >= 2) {
        priceRaw = numTokens[0];
        amountRaw = numTokens[1];
      } else if (numTokens.length === 1) {
        amountRaw = numTokens[0];
      }

      const { quantity, price, amount } = resolveLineNumbers({
        qtyRaw: qtyStr,
        priceRaw,
        amountRaw,
      });

      products.push({
        name: fullName,
        unit: unitOrig.charAt(0).toUpperCase() + unitOrig.slice(1).toLowerCase(),
        quantity,
        price,
        amount,
        taxPercent,
      });
    } else if (!/^\d{1,3}$/.test(normLine)) {
      pendingNames.push(rawLine.replace(/^\d+[\s.)-]+/, '').trim());
    }
  }

  return products;
}

// =====================================================================
// 6. BÓC TÁCH METADATA (TÊN NCC, MST, KÝ HIỆU, SỐ HĐ, NGÀY, THUẾ)
// =====================================================================
function extractMetadataFromLines(lines, tableHeaderIdx) {
  const fullText = lines.map(l => l.text).join('\n');

  // Xác định vùng thông tin người bán (trước phần người mua và trước bảng sản phẩm)
  let buyerStartIdx = lines.findIndex(l => /^(?:ho ten nguoi mua|ten don vi mua|don vi mua|nguoi mua hang|buyer)/i.test(normalizeText(l.text)));
  if (buyerStartIdx === -1 && tableHeaderIdx > 0) buyerStartIdx = tableHeaderIdx;
  if (buyerStartIdx === -1) buyerStartIdx = lines.length;

  const sellerLimit = tableHeaderIdx > 0 ? Math.min(buyerStartIdx, tableHeaderIdx) : buyerStartIdx;
  const sellerLines = lines.slice(0, sellerLimit);
  const sellerText = sellerLines.map(l => l.text).join('\n');

  // 1. Tên đơn vị bán hàng (chỉ quét trong sellerLines để không dính tên người mua)
  let sellerName = '';
  const sellerLabelMatch = sellerText.match(/(?:Đơn\s*vị\s*bán(?:\s*hàng)?|Tên\s*đơn\s*vị\s*bán|Tên\s*người\s*bán|Seller(?:'s)?\s*name)(?:\s*\([^\)]*\))?\s*[:.\s]*([^\n]+)/i);
  if (sellerLabelMatch && !/chữ\s*ký/i.test(sellerLabelMatch[1])) {
    sellerName = sellerLabelMatch[1]
      .replace(/\s+(?:Mã\s*số\s*thuế|MST|Ký\s*hiệu|Số\s*:|Mẫu\s*số|Địa\s*chỉ|Điện\s*thoại).*$/i, '')
      .trim();
  }

  if (!sellerName) {
    const compLine = sellerLines.find(l => {
      const t = l.text.trim();
      return /^(?:CÔNG TY|CTY|DNTN|DOANH NGHIỆP|HỘ KINH DOANH|CỬA HÀNG|CHI NHÁNH|HTX|HỢP TÁC XÃ)/i.test(t)
        && !/MISA|VNPT|VIETTEL|BKAV|EASYINVOICE|THÁI SƠN/i.test(t);
    });
    if (compLine) {
      sellerName = compLine.text
        .replace(/\s+(?:Mã\s*số\s*thuế|MST|Ký\s*hiệu|Mẫu\s*số|Số\s*:).*$/i, '')
        .trim();
    }
  }

  if (!sellerName) {
    const mstIdx = sellerLines.findIndex(l => /^(?:Mã\s*số\s*thuế|MST)/i.test(l.text));
    if (mstIdx > 0 && sellerLines[mstIdx - 1].text.length > 3) {
      const candidate = sellerLines[mstIdx - 1].text.trim();
      if (!/HÓA\s*ĐƠN|BẢN\s*THỂ\s*HIỆN|Ký\s*hiệu|Mẫu\s*số/i.test(candidate)) {
        sellerName = candidate;
      }
    }
  }

  if (!sellerName) {
    const sigLine = lines.find(l => /^Ký\s*bởi\s*:\s*/i.test(l.text));
    if (sigLine) {
      sellerName = sigLine.text
        .replace(/^Ký\s*bởi\s*:\s*/i, '')
        .replace(/\s*(?:Ngày\s*ký|Ký\s*ngày|Signing\s*time).*$/i, '')
        .trim();
    }
  }
  if (sellerName) {
    sellerName = sellerName.replace(/^(?:\([^\)]*\)\s*)?:?\s*/, '').trim();
  }

  // 2. Mã số thuế người bán (ưu tiên MST trong vùng người bán, KHÔNG lấy nhầm Mã CQT hay MST người mua)
  let taxCode = '';
  const mSellerMst = sellerText.match(/(?:Mã\s*số\s*thuế|Tax\s*code|MST)(?:\s*\([^\)]*\))?[^:\n]*:\s*([0-9][0-9\s-]{8,24}[0-9])/i);
  if (mSellerMst) {
    taxCode = mSellerMst[1].replace(/\s+/g, '');
  } else {
    // Nếu không tìm thấy trong vùng seller (bố cục đặc biệt), tìm MST đầu tiên trong toàn trang
    const mAnyMst = fullText.match(/(?:Mã\s*số\s*thuế|Tax\s*code|MST)(?:\s*\([^\)]*\))?[^:\n]*:\s*([0-9][0-9\s-]{8,24}[0-9])/i);
    if (mAnyMst) {
      taxCode = mAnyMst[1].replace(/\s+/g, '');
    } else {
      const mCqt = fullText.match(/Mã\s*(?:của\s*cơ\s*quan\s*thuế|CQT)(?:\s*\([^\)]*\))?\s*:\s*([A-Z0-9-]+)/i);
      if (mCqt) taxCode = mCqt[1];
    }
  }

  // 3. Ký hiệu (Serial) & Mẫu số
  let serial = '';
  const mForm = fullText.match(/(?:Mẫu\s*số|Form)(?:\s*\([^\)]*\))?\s*:\s*([0-9])/i);
  const mSerial = fullText.match(/(?:Ký\s*hiệu|Serial|Mẫu\s*số\s*[-–]\s*Ký\s*hiệu)(?:\s*\([^\)]*\))?\s*[:\s]*([12]?[CK][0-9]{2}[A-Z]{2,3}|[A-Z]{2}\/[0-9]{2}[ETP]|[A-Z0-9]{6,8})/i)
    || fullText.match(/\b([12][CK][0-9]{2}[A-Z]{2,3})\b/);
  if (mSerial) {
    serial = mSerial[1].toUpperCase();
    if (mForm && mForm[1] && /^\d?[CK]\d{2}/.test(serial) && !serial.startsWith(mForm[1])) {
      serial = mForm[1] + serial;
    }
  }

  // 4. Số hóa đơn
  let invoiceNumber = '';
  const hdIdx = lines.findIndex(l => /HÓA\s*ĐƠN|Ký\s*hiệu/i.test(l.text));
  const searchLines = hdIdx !== -1 ? lines.slice(hdIdx, Math.min(hdIdx + 15, lines.length)) : lines;
  for (let i = 0; i < searchLines.length; i++) {
    const lineText = searchLines[i].text;
    if (/^(?:Số|No\.?)(?:\s*\([^\)]*\))?\s*[:.\s]*$/i.test(lineText)) {
      if (i + 1 < searchLines.length && /^\d{1,8}$/.test(searchLines[i + 1].text.trim())) {
        invoiceNumber = searchLines[i + 1].text.trim();
        break;
      }
    } else {
      const m = lineText.match(/(?<!Mẫu\s*|đường\s*|tài\s*khoản\s*|điện\s*thoại\s*|thuế\s*)\b(?:Số|No\.?)(?:\s*\([^\)]*\))?\s*[:.\s]+0*(\d{1,8})\b/i);
      if (m) {
        invoiceNumber = m[1];
        break;
      }
    }
  }
  if (invoiceNumber) invoiceNumber = invoiceNumber.padStart(8, '0');

  // 5. Ngày hóa đơn (ưu tiên ngày hóa đơn ở phần đầu, tránh lấy nhầm Ngày ký)
  let invoiceDate = { date: '', month: '', year: '' };
  const topSection = lines.slice(0, Math.min(lines.length, (tableHeaderIdx > 0 ? tableHeaderIdx : 25))).map(l => l.text).join('\n');
  const mDate = topSection.match(/Ngày(?:\s*\([^\)]*\))?\s*([0-9]{1,2})\s*tháng(?:\s*\([^\)]*\))?\s*([0-9]{1,2})\s*năm(?:\s*\([^\)]*\))?\s*([0-9]{4})/i)
    || fullText.match(/Ngày(?:\s*\([^\)]*\))?\s*([0-9]{1,2})\s*tháng(?:\s*\([^\)]*\))?\s*([0-9]{1,2})\s*năm(?:\s*\([^\)]*\))?\s*([0-9]{4})/i)
    || topSection.match(/(?:Ngày|Date)[^:\n]*[:\s]+(\d{1,2})[/-](\d{1,2})[/-](\d{4})/i);
  if (mDate) {
    invoiceDate = {
      date: mDate[1].padStart(2, '0'),
      month: mDate[2].padStart(2, '0'),
      year: mDate[3],
    };
  }

  // 6. Thuế suất GTGT chung ở footer của chính hóa đơn này
  let pageGlobalTax = 0;
  const footerText = tableHeaderIdx > 0 ? lines.slice(tableHeaderIdx).map(l => l.text).join('\n') : fullText;
  const mTaxRate = footerText.match(/Thuế\s*suất(?:\s*GTGT)?(?:\s*\([^\)]*\))?\s*[:\s]+(\d+)\s*%/i)
    || footerText.match(/Tiền\s*thuế\s*GTGT\s*\((\d+)\s*%\)/i);
  if (mTaxRate) pageGlobalTax = parseInt(mTaxRate[1], 10) || 0;

  return {
    sellerName,
    serial,
    invoiceNumber,
    taxCode,
    invoiceDate,
    pageGlobalTax,
  };
}

// =====================================================================
// 7. PHÂN TÍCH MỘT TRANG VÀ NHIỀU TRANG PDF
// =====================================================================
function parseSinglePageSpatial(pageObj) {
  const lines = pageObj && pageObj.lines ? pageObj.lines : [];
  if (lines.length === 0) return null;

  const headerInfo = detectInvoiceTableHeader(lines);
  const tableHeaderIdx = headerInfo ? headerInfo.headerStartIdx : -1;
  const meta = extractMetadataFromLines(lines, tableHeaderIdx);

  let products = [];
  if (headerInfo) {
    products = parseProductsFromSpatialTable(lines, headerInfo);
  }
  if (products.length === 0) {
    const startIdx = headerInfo ? headerInfo.headerEndIdx + 1 : 0;
    products = parseProductsFromTextFallback(lines, startIdx);
  }

  return {
    sellerName: meta.sellerName,
    serial: meta.serial,
    invoiceNumber: meta.invoiceNumber,
    taxCode: meta.taxCode,
    invoiceDate: meta.invoiceDate,
    pageGlobalTax: meta.pageGlobalTax,
    products,
    rawText: lines.map(l => l.text).join('\n'),
  };
}

async function parsePdfInvoices(pdfBuffer) {
  const pdfParse = require('pdf-parse');
  const pages = [];

  function render_page(pageData) {
    const render_options = { normalizeWhitespace: true, disableCombineTextItems: false };
    return pageData.getTextContent(render_options).then((textContent) => {
      const lines = buildVisualLinesFromItems(textContent.items || []);
      const text = lines.map(l => l.text).join('\n');
      pages.push({ lines, text });
      return text;
    });
  }

  await pdfParse(pdfBuffer, { pagerender: render_page });
  const parsedInvoices = [];

  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const pageObj = pages[pIdx];
    const inv = parseSinglePageSpatial(pageObj);
    if (!inv) continue;

    const isContinuation = parsedInvoices.length > 0 && (
      !inv.invoiceNumber
      || /Trang\s*([2-9]|\d{2,})\s*[/]/i.test(pageObj.text)
      || /(?:trang\s*tiep\s*theo|tiep\s*theo\s*trang\s*truoc)/i.test(normalizeText(pageObj.text))
      || (inv.invoiceNumber && parsedInvoices[parsedInvoices.length - 1].invoiceNumber === inv.invoiceNumber)
    );

    if (isContinuation) {
      const current = parsedInvoices[parsedInvoices.length - 1];
      if (inv.products && inv.products.length > 0) {
        current.products.push(...inv.products);
      }
      if (!current.taxCode && inv.taxCode) current.taxCode = inv.taxCode;
      if (!current.sellerName && inv.sellerName) current.sellerName = inv.sellerName;
      if (!current.pageGlobalTax && inv.pageGlobalTax) current.pageGlobalTax = inv.pageGlobalTax;
    } else if (inv.invoiceNumber || (inv.products && inv.products.length > 0)) {
      parsedInvoices.push(inv);
    }
  }

  // Áp dụng thuế suất chung của từng hóa đơn (thay vì dùng chung 1 thuế cho cả file PDF nhiều hóa đơn)
  for (const inv of parsedInvoices) {
    const taxRate = inv.pageGlobalTax || 0;
    if (taxRate > 0) {
      for (const p of inv.products) {
        if (p.taxPercent === 0 && p.price > 0) {
          p.taxPercent = taxRate;
        }
      }
    }
    delete inv.pageGlobalTax;
    delete inv.rawText;
  }

  return parsedInvoices;
}

async function parseInvoiceDirectly(fileBuffer, originalName, mimeType) {
  const isXml = /\.xml$/i.test(originalName) || mimeType === 'application/xml' || mimeType === 'text/xml';
  const isPdf = /\.pdf$/i.test(originalName) || mimeType === 'application/pdf';

  if (isXml) {
    const xmlStr = fileBuffer.toString('utf8');
    const invoiceList = parseXmlInvoice(xmlStr);
    if (!invoiceList || invoiceList.length === 0 || (!invoiceList[0].sellerName && (!invoiceList[0].products || invoiceList[0].products.length === 0))) {
      throw new Error('Không thể phân tích dữ liệu từ file XML. File có thể không đúng cấu trúc hóa đơn điện tử chuẩn.');
    }
    return invoiceList;
  }

  if (isPdf) {
    // 1. Ưu tiên đọc XML nhúng bên trong PDF (chính xác 100% bất kể mẫu trình bày)
    const embeddedXml = extractEmbeddedXmlFromPdf(fileBuffer);
    if (embeddedXml) {
      try {
        const invoiceList = parseXmlInvoice(embeddedXml);
        if (invoiceList && invoiceList.length > 0 && invoiceList[0].products && invoiceList[0].products.length > 0) {
          console.log(`[Direct Parse] Đọc thành công XML nhúng bên trong file PDF: ${originalName}`);
          return invoiceList;
        }
      } catch (e) {
        console.warn(`[Direct Parse] Lỗi parse XML nhúng từ PDF ${originalName}:`, e.message);
      }
    }

    // 2. Bốc tách PDF theo tọa độ bảng X/Y thông minh
    const invoiceList = await parsePdfInvoices(fileBuffer);
    if (!invoiceList || invoiceList.length === 0 || (!invoiceList[0].sellerName && (!invoiceList[0].products || invoiceList[0].products.length === 0))) {
      throw new Error('Không tìm thấy nội dung văn bản hóa đơn trong file PDF (file có thể là bản scan dạng ảnh thuần hoặc không có lớp text). Vui lòng dùng nút "Bắt đầu xử lý hóa đơn (AI)".');
    }
    return invoiceList;
  }

  throw new Error('File hình ảnh không có lớp dữ liệu text/xml để phân tích trực tiếp. Vui lòng sử dụng nút "Bắt đầu xử lý hóa đơn (AI)" đối với file hình ảnh.');
}

module.exports = {
  parseVnNumber,
  resolveLineNumbers,
  parseSingleXmlInvoice,
  parseXmlInvoice,
  extractEmbeddedXmlFromPdf,
  buildVisualLinesFromItems,
  detectInvoiceTableHeader,
  parseProductsFromSpatialTable,
  parseSinglePageSpatial,
  parsePdfInvoices,
  parseInvoiceDirectly,
};
