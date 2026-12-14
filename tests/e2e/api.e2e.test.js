'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const XLSX = require('xlsx');
const ExcelJS = require('exceljs');
const { startIsolatedServer, ROOT_DIR } = require('./helpers/test-server');
const {
  resolveReceiptCodeForInvoice,
  parseCleanNum,
  compareSupplierNames,
  extractReceiptInvoiceIdentity,
} = require('../../lib/receipt-code');

let srv;

test.before(async () => {
  srv = await startIsolatedServer();
});

test.after(async () => {
  if (srv) await srv.stop();
});

function authHeaders(extra = {}) {
  return { Cookie: srv.adminCookie, ...extra };
}

function jsonAuthHeaders(extra = {}) {
  return {
    Cookie: srv.adminCookie,
    'Content-Type': 'application/json',
    ...extra,
  };
}

// =====================================================================
// TS-01: HẠ TẦNG, CACHE HEADERS, STATIC TAILWIND & BẢO MẬT PHÂN TÁCH API
// =====================================================================
test('TS-01: Static assets, Edge CDN cache headers, and strict public/admin isolation', async (t) => {
  await t.test('E2E-01.1: GET /, /css/tailwind.min.css, /healthz return clean headers without Play CDN or FB SDK', async () => {
    const rHome = await fetch(`${srv.baseUrl}/`);
    const html = await rHome.text();
    assert.equal(rHome.status, 200);
    const cc = rHome.headers.get('cache-control') || '';
    assert.match(cc, /s-maxage=3600/);
    assert.match(cc, /stale-while-revalidate=86400/);
    assert.equal(rHome.headers.get('pragma'), null);
    assert.match(html, /css\/tailwind\.min\.css(\?v=[\d.]+)?/);
    assert.ok(!html.includes('cdn.tailwindcss.com'), 'Must not load Tailwind Play CDN');
    assert.ok(!html.includes('xfbml.customerchat.js'), 'Must not load deprecated FB Customer Chat SDK');

    const rCss = await fetch(`${srv.baseUrl}/css/tailwind.min.css?v=1.0`);
    const css = await rCss.text();
    assert.equal(rCss.status, 200);
    assert.match(rCss.headers.get('content-type') || '', /text\/css/);
    assert.ok(css.length > 20000);

    const rHealth = await fetch(`${srv.baseUrl}/healthz`);
    assert.equal(rHealth.status, 200);
    assert.deepEqual(await rHealth.json(), { ok: true });
  });

  await t.test('E2E-01.2: GET /api/products is CDN-cacheable (no Vary: Cookie) and hides cost_price/stock/stt', async () => {
    const r = await fetch(`${srv.baseUrl}/api/products`, {
      headers: { Cookie: `${srv.adminCookie}; cart=%5B%5D` },
    });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control') || '', /s-maxage=300/);
    assert.ok(!(r.headers.get('vary') || '').toLowerCase().includes('cookie'));
    assert.equal(r.headers.get('pragma'), null);
    const list = await r.json();
    assert.ok(Array.isArray(list) && list.length >= 5);
    for (const item of list) {
      assert.equal('cost_price' in item, false, 'Public API must never expose cost_price');
      assert.equal('stock' in item, false, 'Public API must never expose stock');
      assert.equal('stt' in item, false, 'Public API must never expose stt');
    }
  });

  await t.test('E2E-01.3: GET /api/settings never leaks geminiApiKey or geminiKeySource (even with admin cookie)', async () => {
    const r = await fetch(`${srv.baseUrl}/api/settings`, {
      headers: authHeaders(),
    });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control') || '', /s-maxage=3600/);
    assert.equal(r.headers.get('pragma'), null);
    const data = await r.json();
    assert.equal('geminiApiKey' in data, false);
    assert.equal('geminiKeySource' in data, false);
    assert.ok(data.phone);
  });

  await t.test('E2E-01.4: GET /api/slides and /api/updates/poll respond cleanly', async () => {
    const rSlides = await fetch(`${srv.baseUrl}/api/slides`);
    assert.equal(rSlides.status, 200);
    assert.match(rSlides.headers.get('cache-control') || '', /s-maxage=3600/);
    assert.equal(rSlides.headers.get('pragma'), null);
    assert.ok(Array.isArray(await rSlides.json()));

    const rPoll = await fetch(`${srv.baseUrl}/api/updates/poll`);
    assert.equal(rPoll.status, 200);
    const poll = await rPoll.json();
    assert.equal(poll.ok, true);
    assert.equal(typeof poll.serverTime, 'number');
  });

  await t.test('E2E-01.5: All Admin & Tools routes reject unauthenticated requests with 401 + no-store', async () => {
    const protectedEndpoints = [
      ['GET', '/api/admin/products'],
      ['GET', '/api/admin/settings'],
      ['GET', '/api/admin/slides'],
      ['GET', '/api/admin/orders'],
      ['GET', '/api/admin/returns'],
      ['GET', '/api/admin/suppliers'],
      ['GET', '/api/admin/product-types'],
      ['GET', '/api/admin/inventory/receipts'],
      ['POST', '/api/admin/inventory/receipts/export-data'],
      ['POST', '/api/tools/parse-invoice'],
      ['POST', '/api/tools/export-inventory'],
      ['POST', '/api/tools/export-new-products'],
      ['POST', '/api/suppliers/import'],
      ['GET', '/api/admin/tools/download-images-zip'],
    ];

    for (const [method, endpoint] of protectedEndpoints) {
      const r = await fetch(`${srv.baseUrl}${endpoint}`, { method });
      assert.equal(r.status, 401, `${method} ${endpoint} expected 401, got ${r.status}`);
      assert.match(r.headers.get('cache-control') || '', /no-store/, `${method} ${endpoint} must be no-store`);
    }
  });
});

// =====================================================================
// TS-04: ĐĂNG NHẬP QUẢN TRỊ & PHIÊN LÀM VIỆC
// =====================================================================
test('TS-04: Admin page, login/logout session flow, and authenticated admin settings', async (t) => {
  await t.test('E2E-04.1: ADMIN_PATH returns no-store HTML using static Tailwind CSS', async () => {
    const r = await fetch(`${srv.baseUrl}${srv.adminPath}`);
    const html = await r.text();
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control') || '', /no-store/);
    assert.match(html, /css\/tailwind\.min\.css(\?v=[\d.]+)?/);
    assert.ok(!html.includes('cdn.tailwindcss.com'));

    const rMe = await fetch(`${srv.baseUrl}/api/admin/me`);
    const me = await rMe.json();
    assert.equal(me.authenticated, false);
  });

  await t.test('E2E-04.2: Login rejects wrong password, accepts valid password, and logout clears session', async () => {
    const rBad = await fetch(`${srv.baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(rBad.status, 401);

    const rOk = await fetch(`${srv.baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: srv.adminPassword }),
    });
    assert.equal(rOk.status, 200);
    const setCookie = rOk.headers.get('set-cookie') || '';
    assert.match(setCookie, /admin_token=/);
    const cookieVal = setCookie.split(';')[0];

    const rMe = await fetch(`${srv.baseUrl}/api/admin/me`, { headers: { Cookie: cookieVal } });
    assert.equal((await rMe.json()).authenticated, true);

    const rOut = await fetch(`${srv.baseUrl}/api/admin/logout`, {
      method: 'POST',
      headers: { Cookie: cookieVal },
    });
    assert.equal(rOut.status, 200);
  });
});

// =====================================================================
// TS-05: SẢN PHẨM, TÊN THAY THẾ, GIÁ VỐN/GIÁ BÁN, LOẠI SP & IMPORT
// =====================================================================
test('TS-05: Product CRUD, locked original name, cost_price preservation, display_name, bestseller & Product Types', async (t) => {
  const newCode = 'E2E-SP-001';

  await t.test('E2E-05.1: Create product defaults gia=0 when omitted and stores cost_price separately', async () => {
    const r = await fetch(`${srv.baseUrl}/api/admin/products`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({
        ma: newCode,
        ten: 'Cong tac den Sino 1 chieu (Goc)',
        display_name: '',
        cost_price: 28000,
        donvi: 'Cái',
        loai: 'Đồ điện',
      }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.product.gia, 0);
    assert.equal(body.product.cost_price, 28000);
    assert.equal(body.product.ten, 'Cong tac den Sino 1 chieu (Goc)');
  });

  await t.test('E2E-05.2 & 05.3: Update selling price keeps cost_price intact AND locks original name (ten)', async () => {
    const r = await fetch(`${srv.baseUrl}/api/admin/products/update?ma=${encodeURIComponent(newCode)}`, {
      method: 'PUT',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({
        ten: 'TEN GIA MAO KHONG DUOC PHEP DOI',
        display_name: 'Công tắc đèn Sino 1 chiều chính hãng',
        gia: 45000,
        // Cố tình không gửi cost_price (giống form sửa giá bán)
      }),
    });
    assert.equal(r.status, 200);
    const updated = (await r.json()).product;
    assert.equal(updated.ten, 'Cong tac den Sino 1 chieu (Goc)', 'Original name (ten) must remain locked');
    assert.equal(updated.display_name, 'Công tắc đèn Sino 1 chiều chính hãng');
    assert.equal(updated.gia, 45000);
    assert.equal(updated.cost_price, 28000, 'Updating gia must NOT reset cost_price to 0');

    // Kiểm tra trang khách nhận được display_name mới
    const rPub = await fetch(`${srv.baseUrl}/api/products?v=${Date.now()}`);
    const pubList = await rPub.json();
    const pubItem = pubList.find((p) => p.ma === newCode);
    assert.ok(pubItem);
    assert.equal(pubItem.display_name, 'Công tắc đèn Sino 1 chiều chính hãng');
    assert.equal(pubItem.gia, 45000);
  });

  await t.test('E2E-05.5: Toggle bestseller and delete product', async () => {
    const rBest = await fetch(`${srv.baseUrl}/api/products/bestseller`, {
      method: 'PATCH',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ id: newCode, isBestSeller: true }),
    });
    assert.equal(rBest.status, 200);
    assert.equal((await rBest.json()).ok, true);

    const rDel = await fetch(`${srv.baseUrl}/api/admin/products/remove?ma=${encodeURIComponent(newCode)}`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    assert.equal(rDel.status, 200);

    const rList = await fetch(`${srv.baseUrl}/api/admin/products`, { headers: authHeaders() });
    const list = await rList.json();
    assert.equal(list.some((p) => p.ma === newCode), false);
  });

  await t.test('E2E-05.6: Product Types CRUD (add, rename syncing products, sync, delete)', async () => {
    // Add
    let r = await fetch(`${srv.baseUrl}/api/admin/product-types`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ name: 'Đèn LED E2E' }),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);

    // Rename
    r = await fetch(`${srv.baseUrl}/api/admin/product-types`, {
      method: 'PUT',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ oldName: 'Đèn LED E2E', newName: 'Đèn chiếu sáng E2E' }),
    });
    assert.equal(r.status, 200);
    assert.ok((await r.json()).types.some((t) => t.name === 'Đèn chiếu sáng E2E'));

    // Sync
    r = await fetch(`${srv.baseUrl}/api/admin/product-types/sync`, {
      method: 'POST',
      headers: authHeaders(),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).ok, true);

    // Delete
    r = await fetch(`${srv.baseUrl}/api/admin/product-types`, {
      method: 'DELETE',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ name: 'Đèn chiếu sáng E2E' }),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).types.some((t) => t.name === 'Đèn chiếu sáng E2E'), false);
  });

  await t.test('E2E-05.7: Bulk product import stores imported price as cost_price and defaults gia=0', async () => {
    const r = await fetch(`${srv.baseUrl}/api/admin/products/import`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify([
        { ma: 'IMP-E2E-01', ten: 'SP Import Gia Von', cost_price: 75000, donvi: 'Hộp', loai: 'Dụng cụ' },
      ]),
    });
    assert.equal(r.status, 200);
    const resData = await r.json();
    assert.equal(resData.ok, true);
    assert.equal(resData.added, 1);

    const rProds = await fetch(`${srv.baseUrl}/api/admin/products`, { headers: authHeaders() });
    const imp = (await rProds.json()).find((p) => p.ma === 'IMP-E2E-01');
    assert.ok(imp);
    assert.equal(imp.cost_price, 75000);
    assert.equal(imp.gia, 0);
  });
});

// =====================================================================
// TS-06: KHO HÀNG, PHIẾU NHẬP KHO, CHỐNG TRÙNG DDMMYY & EXPORT PHIẾU NHẬP
// =====================================================================
test('TS-06: Stock receipt save, stock/cost update, duplicate DDMMYY suffix, and receipt export', async (t) => {
  let savedReceiptId = null;

  await t.test('E2E-06.1: Save stock receipt increases stock & updates cost_price WITHOUT overwriting selling price (gia)', async () => {
    const r = await fetch(`${srv.baseUrl}/api/admin/inventory/save-receipt`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({
        receipt: {
          receipt_code: 'PNK-E2E-001',
          import_date: '12/12/2026',
          supplier_name: 'CÔNG TY TNHH THIẾT BỊ ĐIỆN AN PHÁT',
          note: 'Nhập hàng E2E',
          warehouse_name: 'Kho chính',
          total_amount: 4500000,
        },
        items: [
          {
            product_sku: 'CB-PANA-2P40A',
            product_name: 'Cau dao tep chong giat Panasonic 2P 40A (Goc)',
            unit: 'Cái',
            quantity: 10,
            unit_price: 450000,
            tax_rate: 0,
            total_price: 4500000,
            import_cost: 450000,
          },
        ],
      }),
    });
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.equal(data.ok, true);
    savedReceiptId = data.receiptId;
    assert.ok(savedReceiptId);

    // Kiểm tra tồn kho từ 20 -> 30, giá vốn bình quân gia quyền (20*420k + 10*450k)/30 = 430000, gia bán giữ nguyên 563727
    const rProds = await fetch(`${srv.baseUrl}/api/admin/products`, { headers: authHeaders() });
    const prod = (await rProds.json()).find((p) => p.ma === 'CB-PANA-2P40A');
    assert.equal(prod.stock, 30);
    assert.equal(prod.cost_price, 430000);
    assert.equal(prod.gia, 563727, 'Stock receipt must NOT overwrite selling price');
  });

  await t.test('E2E-06.2: Duplicate receipt_code from invoice with different details appends DDMMYY suffix', async () => {
    // Lưu hóa đơn đầu tiên không có Số HĐ (Số HĐ = N/A -> mã gốc = 2C26MAB)
    const inv1 = {
      serial: '2C26MAB',
      invoiceNumber: 'N/A',
      invoiceDate: '02/11/2026',
      sellerName: 'CÔNG TY TNHH THIẾT BỊ ĐIỆN AN PHÁT',
      taxCode: '1801234567',
      products: [{ code: 'ONG-BM-21', name: 'Ong nhua Binh Minh phi 21 (Goc)', unit: 'Cây', quantity: 2, unitPrice: 25000, taxPercent: 0, amount: 50000 }],
    };
    const r1 = await fetch(`${srv.baseUrl}/api/admin/inventory/save-from-invoice`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ invoiceData: inv1 }),
    });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.ok, true);
    assert.equal(d1.receipt_code, '2C26MAB');

    // Lưu hóa đơn thứ 2 cùng serial 2C26MAB + Số HĐ N/A nhưng KHÁC NCC & tổng tiền -> tự thêm DDMMYY (021126)
    const inv2 = {
      serial: '2C26MAB',
      invoiceNumber: 'N/A',
      invoiceDate: '02/11/2026',
      sellerName: 'NHÀ CUNG CẤP KHÁC',
      taxCode: '1809999999',
      products: [{ code: 'ONG-BM-21', name: 'Ong nhua Binh Minh phi 21 (Goc)', unit: 'Cây', quantity: 3, unitPrice: 26000, taxPercent: 0, amount: 78000 }],
    };
    const r2 = await fetch(`${srv.baseUrl}/api/admin/inventory/save-from-invoice`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ invoiceData: inv2 }),
    });
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.ok, true);
    assert.equal(d2.receipt_code, '2C26MAB021126', 'Different invoice with colliding base code must append DDMMYY');

    // Lưu lại y hệt inv1 -> phải chặn 409 duplicate
    const rDup = await fetch(`${srv.baseUrl}/api/admin/inventory/save-from-invoice`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ invoiceData: inv1 }),
    });
    assert.equal(rDup.status, 409);
  });

  await t.test('E2E-06.3: Same invoice 12631C26THA is still detected as duplicate even when taxCode flips between Mã CQT and MST', async () => {
    const baseInv = {
      serial: '1C26THA',
      invoiceNumber: '1263',
      invoiceDate: { date: 8, month: 10, year: 2026 },
      sellerName: 'CÔNG TY TNHH THƯƠNG MẠI DỊCH VỤ THIẾT BỊ ĐIỆN QUỐC HÙNG',
      taxCode: '004628A7F6A3514F86B18BE5801A2F77DB',
      products: [
        { name: 'Ổ cắm wide có màn che WEV1081SW', unit: 'Cái', quantity: 60, price: 23600, amount: 1416000, taxPercent: 8 },
        { name: 'Công tắc B wide WEV5001Sw', unit: 'Cái', quantity: 50, price: 12900, amount: 645000, taxPercent: 8 },
        { name: 'Mặt dùng cho 3 thiết bị wide WEV68030SW', unit: 'Cái', quantity: 32, price: 10335, amount: 330720, taxPercent: 8 },
      ],
    };

    // Lưu lần đầu với Mã CQT (004628A7F6A3514F86B18BE5801A2F77DB)
    const rFirst = await fetch(`${srv.baseUrl}/api/admin/inventory/save-from-invoice`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ invoiceData: baseInv }),
    });
    assert.equal(rFirst.status, 200);
    const dFirst = await rFirst.json();
    assert.equal(dFirst.receipt_code, '12631C26THA');

    // Lần sau AI trả MST (1801636399) thay vì Mã CQT -> vẫn phải nhận diện ĐÃ TỒN TẠI (409), KHÔNG đổi thành 12631C26THA081026
    const invWithMst = { ...baseInv, taxCode: '1801636399' };
    const rAgain = await fetch(`${srv.baseUrl}/api/admin/inventory/save-from-invoice`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ invoiceData: invWithMst }),
    });
    assert.equal(rAgain.status, 409);
    const dAgain = await rAgain.json();
    assert.equal(dAgain.isDuplicate, true);
    assert.equal(dAgain.receipt_code, '12631C26THA');

    // Kiểm tra ngược lại (DB lưu MST, lần sau AI trả Mã CQT) -> vẫn là trùng
    const existingMst = [{
      id: 99,
      receipt_code: '12631C26THA',
      import_date: '08/10/2026',
      supplier_name: 'CÔNG TY TNHH THƯƠNG MẠI DỊCH VỤ THIẾT BỊ ĐIỆN QUỐC HÙNG',
      total_amount: 2583058,
      invoice_number: '1263',
      serial_number: '1C26THA',
      tax_code: '1801636399',
      item_count: 3,
    }];
    assert.equal(resolveReceiptCodeForInvoice(baseInv, existingMst).isDuplicate, true);
    // Cùng tên NCC cốt lõi (QUỐC HÙNG) nhưng AI đọc nhầm MST người mua -> vẫn chặn trùng và có duplicateWarning
    const resBuyerMst = resolveReceiptCodeForInvoice({ ...baseInv, taxCode: '1809999999' }, existingMst);
    assert.equal(resBuyerMst.isDuplicate, true);
    assert.equal(resBuyerMst.resolvedDocumentNumber, '12631C26THA');
    assert.ok(resBuyerMst.duplicateWarning);
    // Khác hẳn NCC + khác MST + trùng (Số HĐ, Serial) -> KHÔNG trùng, tự nối DDMMYY và nêu rõ lý do
    const resDiffSup = resolveReceiptCodeForInvoice(
      { ...baseInv, sellerName: 'CÔNG TY TNHH ĐẠI LỘC DUNG', taxCode: '1809999999' },
      existingMst
    );
    assert.equal(resDiffSup.isDuplicate, false);
    assert.equal(resDiffSup.resolvedDocumentNumber, '12631C26THA081026');
    assert.match(resDiffSup.adjustmentReason || '', /khác nhà cung cấp/i);
  });

  await t.test('E2E-06.4: Full 8-case duplicate invoice matrix (486011C26TAA, VN numbers, supplier isolation, legacy MISA, batch)', async () => {
    // 1. Kiểm tra parseCleanNum với số định dạng Việt Nam & quốc tế
    assert.equal(parseCleanNum('1.070.370'), 1070370);
    assert.equal(parseCleanNum('3.525.924'), 3525924);
    assert.equal(parseCleanNum('205.334'), 205334);
    assert.equal(parseCleanNum('181.481'), 181481);
    assert.equal(parseCleanNum('10.703,7'), 10703.7);
    assert.equal(parseCleanNum('8.814,81'), 8814.81);
    assert.equal(parseCleanNum('1,070,370'), 1070370);
    assert.equal(parseCleanNum('0.500'), 0.5);
    assert.equal(parseCleanNum('8%'), 8);

    // 2. Kiểm tra chống ghép nhầm giữa các NCC thực tế có chung từ phổ thông (minh, quốc, thành, gia, và)
    const distinctSuppliers = [
      'CÔNG TY TNHH 2TV HOÀNG MINH DI',
      'CÔNG TY TNHH MTV THƯƠNG MẠI VÀ DỊCH VỤ HUỲNH GIA',
      'CÔNG TY TNHH MỘT THÀNH VIÊN THƯƠNG MẠI XÂY DỰNG NGỌC THANH THANH',
      'CÔNG TY TNHH SẢN XUẤT THƯƠNG MẠI DỊCH VỤ V.I.P',
      'CÔNG TY TNHH THÀNH THẮNG MEKONG',
      'CÔNG TY TNHH THƯƠNG MẠI DUY MINH PHÁT',
      'CÔNG TY TNHH THƯƠNG MẠI DỊCH VỤ MTV TÂN QUỐC TRUNG',
      'CÔNG TY TNHH THƯƠNG MẠI DỊCH VỤ SẢN XUẤT CHÂU NGUYỄN',
      'CÔNG TY TNHH THƯƠNG MẠI DỊCH VỤ THIẾT BỊ ĐIỆN QUỐC HÙNG',
      'CÔNG TY TRÁCH NHIỆM HỮU HẠN MỘT THÀNH VIÊN ĐẠI LỘC DUNG',
      'HỘ KINH DOANH MINH TRÍ P.M.T',
      'HỘ KINH DOANH NGUYỄN TRIỀU ANH',
      'ĐIỆN GIA DỤNG KHẮC TÍNH',
    ];
    for (let i = 0; i < distinctSuppliers.length; i++) {
      for (let j = i + 1; j < distinctSuppliers.length; j++) {
        const status = compareSupplierNames(distinctSuppliers[i], distinctSuppliers[j]);
        assert.equal(status, 'mismatch', `Must NOT match distinct suppliers: ${distinctSuppliers[i]} vs ${distinctSuppliers[j]}`);
      }
    }
    assert.equal(
      compareSupplierNames('CÔNG TY TNHH MTV THƯƠNG MẠI VÀ DỊCH VỤ HUỲNH GIA', 'CÔNG TY TNHH MTV THƯƠNG MẠI VÀ DỊCH VỤ HUỲNH GIA Lần 1'),
      'strong_match'
    );

    // 3. Case A1 + A2: Lưu hóa đơn 486011C26TAA (HUỲNH GIA) qua API thật -> các lần đọc lại đều phải chặn 409
    const huynhGiaInv = {
      serial: '1C26TAA',
      invoiceNumber: '00048601',
      invoiceDate: { date: '03', month: '12', year: '2026' },
      sellerName: 'CÔNG TY TNHH MTV THƯƠNG MẠI VÀ DỊCH VỤ HUỲNH GIA',
      taxCode: '1800778009',
      products: [
        { name: 'TP - Ống cứng vuông 3 phân', unit: 'Cây', quantity: 100, price: 10703.7, amount: 1070370, taxPercent: 8 },
        { name: 'TP - Ống cứng vuông 2 phân 5', unit: 'Cây', quantity: 400, price: 8814.81, amount: 3525924, taxPercent: 8 },
        { name: 'TP - Ống ruột gà âm tường Ø 16 (HDPE)', unit: 'Cuộn', quantity: 3, price: 68444.67, amount: 205334, taxPercent: 8 },
        { name: 'TP - Ống ruột gà âm tường Ø 20 (HDPE)', unit: 'Cuộn', quantity: 2, price: 90740.5, amount: 181481, taxPercent: 8 },
      ],
    };
    const rSaveHG = await fetch(`${srv.baseUrl}/api/admin/inventory/save-from-invoice`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ invoiceData: huynhGiaInv }),
    });
    assert.equal(rSaveHG.status, 200);
    const dSaveHG = await rSaveHG.json();
    assert.equal(dSaveHG.receipt_code, '486011C26TAA');

    // A1 với chuỗi tiền VN ("1.070.370", "205.334") -> vẫn bị chặn 409 trùng
    const huynhGiaVnStrings = {
      ...huynhGiaInv,
      products: [
        { name: 'TP - Ống cứng vuông 3 phân', unit: 'Cây', quantity: '100', price: '10.703,7', amount: '1.070.370', taxPercent: '8%' },
        { name: 'TP - Ống cứng vuông 2 phân 5', unit: 'Cây', quantity: '400', price: '8.814,81', amount: '3.525.924', taxPercent: '8%' },
        { name: 'TP - Ống ruột gà âm tường Ø 16 (HDPE)', unit: 'Cuộn', quantity: '3', price: '68.444,67', amount: '205.334', taxPercent: '8%' },
        { name: 'TP - Ống ruột gà âm tường Ø 20 (HDPE)', unit: 'Cuộn', quantity: '2', price: '90.740,5', amount: '181.481', taxPercent: '8%' },
      ],
    };
    const rDupVnStr = await fetch(`${srv.baseUrl}/api/admin/inventory/save-from-invoice`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ invoiceData: huynhGiaVnStrings }),
    });
    assert.equal(rDupVnStr.status, 409);
    assert.equal((await rDupVnStr.json()).receipt_code, '486011C26TAA');

    // A2: Cùng NCC + Cùng (Serial, Số HĐ) nhưng AI đọc lệch số dòng (5 vs 4), lệch ngày ký (04/12), lệch tổng tiền -> VẪN CHẶN 409
    const huynhGiaAiDrift = {
      ...huynhGiaInv,
      invoiceDate: { date: '04', month: '12', year: '2026' },
      products: [
        ...huynhGiaInv.products,
        { name: 'Dòng ghi chú AI đọc thừa', unit: 'Cái', quantity: 1, price: 0, amount: 0, taxPercent: 0 },
      ],
    };
    const rDupDrift = await fetch(`${srv.baseUrl}/api/admin/inventory/save-from-invoice`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ invoiceData: huynhGiaAiDrift }),
    });
    assert.equal(rDupDrift.status, 409);
    const dDupDrift = await rDupDrift.json();
    assert.equal(dDupDrift.isDuplicate, true);
    assert.equal(dDupDrift.receipt_code, '486011C26TAA');
    assert.ok(dDupDrift.duplicateWarning);

    // 4. Case A3: Khác NCC hoàn toàn cùng dùng ký hiệu 1C26TAA + trùng số HĐ 00000564 -> tự đổi mã + DDMMYY
    const legacyReceipts = [
      {
        id: 85,
        receipt_code: '5641C26TAA',
        import_date: '01/07/2026',
        supplier_name: 'CÔNG TY TNHH THƯƠNG MẠI DỊCH VỤ SẢN XUẤT CHÂU NGUYỄN',
        total_amount: 11350800,
        invoice_number: null,
        serial_number: null,
        tax_code: null,
        note: 'Nhập kho hàng hóa hóa đơn của NCC NCCCHAUNGUYEN - Số HĐ: 00000564 ngày 01/07/2026',
        item_count: 4,
      },
      {
        id: 103,
        receipt_code: '1C26TAA00026657',
        import_date: '02/07/2026',
        supplier_name: 'CÔNG TY TNHH MTV THƯƠNG MẠI VÀ DỊCH VỤ HUỲNH GIA',
        total_amount: 1679741,
        invoice_number: null,
        serial_number: null,
        tax_code: null,
        note: 'Nhập kho hàng hóa lần 1 trong tháng từ hóa đơn của NCC NCCHUYNHGIA - Ký hiệu 1C26TAA ngày 02/07/2026',
        item_count: 3,
      },
      {
        id: 161,
        receipt_code: '2C26MAB021126',
        import_date: '02/11/2026',
        supplier_name: 'HỘ KINH DOANH MINH TRÍ P.M.T',
        total_amount: 9083540,
        invoice_number: '',
        serial_number: '2C26MAB',
        tax_code: '093096000675',
        note: 'Nhập từ hóa đơn GTGT - Số HĐ:  / Serial: 2C26MAB',
        item_count: 13,
      },
      {
        id: 61,
        receipt_code: '2C26MAB',
        import_date: '04/04/2026',
        supplier_name: 'HỘ KINH DOANH MINH TRÍ P.M.T',
        total_amount: 2512000,
        invoice_number: null,
        serial_number: null,
        tax_code: null,
        note: 'Nhập kho hàng hóa hóa đơn của NCC NCCMINHTRIPMT - Số HĐ: 2C26MAB ngày 04/04/2026',
        item_count: 7,
      },
      {
        id: 200,
        receipt_code: '7771C26TAA',
        import_date: '10/11/2026',
        supplier_name: 'Nhà cung cấp vãng lai',
        total_amount: 1500000,
        invoice_number: '00000777',
        serial_number: '1C26TAA',
        tax_code: null,
        note: '',
        item_count: 2,
      },
    ];

    // Trích xuất định danh phiếu cũ: 2C26MAB021126 KHÔNG được hiểu 021126 là Số HĐ, còn 1C26TAA00026657 phải trích ra 26657
    assert.equal(extractReceiptInvoiceIdentity(legacyReceipts[2]).invNum, '');
    assert.equal(extractReceiptInvoiceIdentity(legacyReceipts[1]).invNum, '26657');
    assert.equal(extractReceiptInvoiceIdentity(legacyReceipts[3]).invNum, '');

    // Case A3: HUỲNH GIA xuất 00000564 / 1C26TAA (khác CHÂU NGUYỄN) -> 5641C26TAA051226
    const resA3 = resolveReceiptCodeForInvoice({
      serial: '1C26TAA',
      invoiceNumber: '00000564',
      invoiceDate: { date: '05', month: '12', year: '2026' },
      sellerName: 'CÔNG TY TNHH MTV THƯƠNG MẠI VÀ DỊCH VỤ HUỲNH GIA',
      taxCode: '1800778009',
      products: [{ name: 'SP', amount: 1000000, taxPercent: 8 }],
    }, legacyReceipts);
    assert.equal(resA3.isDuplicate, false);
    assert.equal(resA3.resolvedDocumentNumber, '5641C26TAA051226');
    assert.match(resA3.adjustmentReason || '', /khác nhà cung cấp/i);

    // Case A4: Phiếu MISA cũ đảo ngược mã 1C26TAA00026657 -> nhận diện trùng
    const resA4 = resolveReceiptCodeForInvoice({
      serial: '1C26TAA',
      invoiceNumber: '00026657',
      invoiceDate: { date: '02', month: '07', year: '2026' },
      sellerName: 'CÔNG TY TNHH MTV THƯƠNG MẠI VÀ DỊCH VỤ HUỲNH GIA',
      taxCode: '1800778009',
      products: [{ name: 'SP', amount: 1555316, taxPercent: 8 }],
    }, legacyReceipts);
    assert.equal(resA4.isDuplicate, true);
    assert.equal(resA4.resolvedDocumentNumber, '1C26TAA00026657');

    // Case A5: Phiếu cũ "Nhà cung cấp vãng lai" -> khớp ngày & tổng tiền => trùng; khác ngày & tiền => đổi mã
    const resA5Dup = resolveReceiptCodeForInvoice({
      serial: '1C26TAA',
      invoiceNumber: '00000777',
      invoiceDate: { date: '10', month: '11', year: '2026' },
      sellerName: 'CÔNG TY TNHH MTV THƯƠNG MẠI VÀ DỊCH VỤ HUỲNH GIA',
      products: [{ name: 'SP', amount: 1500000, taxPercent: 0 }],
    }, legacyReceipts);
    assert.equal(resA5Dup.isDuplicate, true);
    const resA5Diff = resolveReceiptCodeForInvoice({
      serial: '1C26TAA',
      invoiceNumber: '00000777',
      invoiceDate: { date: '15', month: '12', year: '2026' },
      sellerName: 'CÔNG TY TNHH MTV THƯƠNG MẠI VÀ DỊCH VỤ HUỲNH GIA',
      products: [{ name: 'SP', amount: 9000000, taxPercent: 0 }],
    }, legacyReceipts);
    assert.equal(resA5Diff.isDuplicate, false);
    assert.equal(resA5Diff.resolvedDocumentNumber, '7771C26TAA151226');

    // Case B1 & B2: Thiếu Số HĐ (N/A) với 2C26MAB
    const resB1 = resolveReceiptCodeForInvoice({
      serial: '2C26MAB',
      invoiceNumber: 'N/A',
      invoiceDate: { date: '02', month: '11', year: '2026' },
      sellerName: 'HỘ KINH DOANH MINH TRÍ P.M.T',
      taxCode: '093096000675',
      products: [{ name: 'SP', amount: 9083540, taxPercent: 0 }],
    }, legacyReceipts);
    assert.equal(resB1.isDuplicate, true);
    assert.equal(resB1.resolvedDocumentNumber, '2C26MAB021126');

    const resB2SameDay = resolveReceiptCodeForInvoice({
      serial: '2C26MAB',
      invoiceNumber: 'N/A',
      invoiceDate: { date: '02', month: '11', year: '2026' },
      sellerName: 'HỘ KINH DOANH MINH TRÍ P.M.T',
      taxCode: '093096000675',
      products: [{ name: 'SP', amount: 3200000, taxPercent: 0 }],
    }, legacyReceipts);
    assert.equal(resB2SameDay.isDuplicate, false);
    assert.equal(resB2SameDay.resolvedDocumentNumber, '2C26MAB021126-2');

    // Case C1: Trùng hóa đơn trong cùng 1 đợt tải lên (sessionReceipts) -> không tự bịa mã ...DDMMYY
    const batchReserved = new Set();
    const batchSession = [];
    const brandNewInv = {
      serial: '1C26TAA',
      invoiceNumber: '00049622',
      invoiceDate: { date: '03', month: '12', year: '2026' },
      sellerName: 'CÔNG TY TNHH MTV THƯƠNG MẠI VÀ DỊCH VỤ HUỲNH GIA',
      taxCode: '1800778009',
      products: [{ name: 'SP mới', amount: 2500000, taxPercent: 8 }],
    };
    const rBatch1 = resolveReceiptCodeForInvoice(brandNewInv, legacyReceipts, batchReserved, { sessionReceipts: batchSession });
    const rBatch2 = resolveReceiptCodeForInvoice(brandNewInv, legacyReceipts, batchReserved, { sessionReceipts: batchSession });
    assert.equal(rBatch1.resolvedDocumentNumber, '496221C26TAA');
    assert.equal(rBatch1.isDuplicateInBatch, false);
    assert.equal(rBatch2.resolvedDocumentNumber, '496221C26TAA');
    assert.equal(rBatch2.isDuplicateInBatch, true);
    assert.equal(rBatch2.wasCodeAdjusted, false);
    assert.ok(rBatch2.duplicateWarning);
  });

  await t.test('E2E-06.5: Export stock receipts API returns full receipt + items payload', async () => {
    const rExp = await fetch(`${srv.baseUrl}/api/admin/inventory/receipts/export-data`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ ids: [savedReceiptId] }),
    });
    assert.equal(rExp.status, 200);
    const data = await rExp.json();
    assert.equal(data.ok, true);
    assert.equal(data.receipts.length, 1);
    assert.equal(data.receipts[0].receipt_code, 'PNK-E2E-001');
    assert.equal(data.receipts[0].items.length, 1);
    assert.equal(data.receipts[0].items[0].product_sku, 'CB-PANA-2P40A');
  });
});

// =====================================================================
// TS-03, TS-07 & TS-08: ĐƠN HÀNG KHÁCH, TRA CỨU, TRỪ/HOÀN KHO & TRẢ HÀNG
// =====================================================================
test('TS-03, TS-07 & TS-08: Customer order, lookup, status stock transitions, and order returns', async (t) => {
  let customerOrderId = null;
  let adminOrderId = null;
  let returnId = null;

  await t.test('E2E-03.2 & 03.4: Customer places order -> status pending (no stock deduction yet) & lookup returns display_name', async () => {
    const rOrder = await fetch(`${srv.baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-device-id': 'e2e-device-01',
        'x-visitor-id': 'e2e-visitor-01',
      },
      body: JSON.stringify({
        customer: 'Nguyễn Văn Khách',
        phone: '0912345678',
        address: 'Thốt Nốt, Cần Thơ',
        note: 'Giao giờ hành chính',
        items: [
          { ma: 'CB-PANA-2P40A', ten: 'Cau dao tep chong giat Panasonic 2P 40A (Goc)', qty: 2, gia: 563727, donvi: 'Cái' },
        ],
      }),
    });
    assert.equal(rOrder.status, 200);
    const body = await rOrder.json();
    assert.equal(body.ok, true);
    customerOrderId = body.order.id;
    assert.equal(body.order.status, 'Chờ xác nhận');

    // Tra cứu đơn hàng công khai
    const rLookup = await fetch(`${srv.baseUrl}/api/orders/${encodeURIComponent(customerOrderId)}`);
    assert.equal(rLookup.status, 200);
    const lookup = await rLookup.json();
    assert.equal(lookup.ok, true);
    assert.equal(lookup.order.items[0].display_name, 'Cầu dao chống giật Panasonic 2P 40A');
    assert.equal(lookup.order.items[0].image, '', 'Order lookup must NOT return broken /img/placeholder.png path');

    // Mã đơn không tồn tại -> 404
    const r404 = await fetch(`${srv.baseUrl}/api/orders/DH00000000`);
    assert.equal(r404.status, 404);
  });

  await t.test('E2E-07.2: Confirming order deducts stock by ma; cancelling refunds stock', async () => {
    const getStock = async (ma) => {
      const r = await fetch(`${srv.baseUrl}/api/admin/products`, { headers: authHeaders() });
      return (await r.json()).find((p) => p.ma === ma).stock;
    };

    const stockBefore = await getStock('CB-PANA-2P40A'); // 30

    // Chờ xác nhận -> Đã xác nhận (-2 => 28)
    let r = await fetch(`${srv.baseUrl}/api/admin/orders/${encodeURIComponent(customerOrderId)}`, {
      method: 'PUT',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ status: 'Đã xác nhận' }),
    });
    assert.equal(r.status, 200);
    assert.equal(await getStock('CB-PANA-2P40A'), stockBefore - 2);

    // Đã xác nhận -> Đã huỷ (+2 => 30)
    r = await fetch(`${srv.baseUrl}/api/admin/orders/${encodeURIComponent(customerOrderId)}`, {
      method: 'PUT',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({ status: 'Đã huỷ' }),
    });
    assert.equal(r.status, 200);
    assert.equal(await getStock('CB-PANA-2P40A'), stockBefore);

    // Xóa tất cả đơn đã huỷ
    r = await fetch(`${srv.baseUrl}/api/admin/orders-cancelled/all`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).deleted, 1);
  });

  await t.test('E2E-07.1 & TS-08: Admin manual confirmed order -> Return partial qty -> Delete return reverts stock', async () => {
    const getStock = async (ma) => {
      const r = await fetch(`${srv.baseUrl}/api/admin/products`, { headers: authHeaders() });
      return (await r.json()).find((p) => p.ma === ma).stock;
    };

    const initialStock = await getStock('DAY-CADIVI-25'); // 30

    // Tạo đơn thủ công Đã xác nhận (-5 => 25)
    let r = await fetch(`${srv.baseUrl}/api/admin/orders`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({
        customer: 'Khách Tại Quầy',
        phone: '0988777666',
        address: 'Trung Hưng',
        status: 'Đã xác nhận',
        items: [{ ma: 'DAY-CADIVI-25', ten: 'Day dien Cadivi CV 2.5 (Goc)', qty: 5, gia: 120000, donvi: 'Cuộn' }],
      }),
    });
    assert.equal(r.status, 200);
    adminOrderId = (await r.json()).orderId;
    assert.equal(await getStock('DAY-CADIVI-25'), initialStock - 5);

    // Trả quá số lượng mua (6 > 5) -> phải từ chối 400
    r = await fetch(`${srv.baseUrl}/api/admin/returns`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({
        orderId: adminOrderId,
        reason: 'Khách đổi ý',
        restock: true,
        items: [{ ma: 'DAY-CADIVI-25', returnQty: 6 }],
      }),
    });
    assert.equal(r.status, 400);

    // Trả hợp lệ 2 cuộn (+2 => 27)
    r = await fetch(`${srv.baseUrl}/api/admin/returns`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({
        orderId: adminOrderId,
        reason: 'Khách dư vật tư',
        restock: true,
        items: [{ ma: 'DAY-CADIVI-25', returnQty: 2 }],
      }),
    });
    assert.equal(r.status, 200);
    const retData = await r.json();
    assert.equal(retData.ok, true);
    returnId = retData.returnSlip.id;
    assert.equal(retData.returnSlip.totalRefund, 240000);
    assert.equal(await getStock('DAY-CADIVI-25'), initialStock - 3);

    // Xoá phiếu trả -> hoàn tác tồn kho (-2 => 25)
    r = await fetch(`${srv.baseUrl}/api/admin/returns/${encodeURIComponent(returnId)}`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    assert.equal(r.status, 200);
    assert.equal(await getStock('DAY-CADIVI-25'), initialStock - 5);
  });
});

// =====================================================================
// TS-09: NHÀ CUNG CẤP, CÀI ĐẶT ADMIN & BẢO MẬT GEMINI KEY
// =====================================================================
test('TS-09: Suppliers CRUD and Admin Settings (including geminiApiKey) vs Public Settings', async () => {
  // Supplier CRUD
  let r = await fetch(`${srv.baseUrl}/api/admin/suppliers`, {
    method: 'POST',
    headers: jsonAuthHeaders(),
    body: JSON.stringify({ name: 'NCC Test E2E', phone: '0909000111', tax_code: '1800000001' }),
  });
  assert.equal(r.status, 200);
  const sup = (await r.json()).supplier;
  assert.ok(sup && sup.code);

  r = await fetch(`${srv.baseUrl}/api/admin/suppliers/${encodeURIComponent(sup.code)}`, {
    method: 'PUT',
    headers: jsonAuthHeaders(),
    body: JSON.stringify({ name: 'NCC Test E2E Updated', phone: '0909000222' }),
  });
  assert.equal(r.status, 200);

  r = await fetch(`${srv.baseUrl}/api/admin/suppliers/${encodeURIComponent(sup.code)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  assert.equal(r.status, 200);

  // Settings update & isolation check
  r = await fetch(`${srv.baseUrl}/api/admin/settings`, {
    method: 'PUT',
    headers: jsonAuthHeaders(),
    body: JSON.stringify({
      phone: '0945 592 209',
      geminiKeySource: 'custom',
      geminiApiKey: 'AIza-E2E-PRIVATE-KEY',
    }),
  });
  assert.equal(r.status, 200);

  // Admin đọc được đầy đủ
  r = await fetch(`${srv.baseUrl}/api/admin/settings`, { headers: authHeaders() });
  assert.equal(r.status, 200);
  const admSet = await r.json();
  assert.equal(admSet.geminiApiKey, 'AIza-E2E-PRIVATE-KEY');
  assert.equal(admSet.geminiKeySource, 'custom');

  // Public không bao giờ thấy key
  r = await fetch(`${srv.baseUrl}/api/settings?v=${Date.now()}`);
  const pubSet = await r.json();
  assert.equal('geminiApiKey' in pubSet, false);
  assert.equal('geminiKeySource' in pubSet, false);
});

// =====================================================================
// TS-10: PHÂN HỆ CÔNG CỤ (api/tools.js) — PARSE XML, EXPORT MISA, ISOLATION
// =====================================================================
test('TS-10: Tools sub-app — Offline XML invoice parser, MISA Excel exports, and standalone Vercel mode', async (t) => {
  await t.test('E2E-10.1: POST /api/tools/parse-invoice parses electronic XML invoice offline cleanly', async () => {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<HDon>
  <DLHDon>
    <TTChung>
      <KHMSHDon>1</KHMSHDon>
      <KHHDon>C26TAA</KHHDon>
      <SHDon>00001234</SHDon>
      <NLap>2026-12-12</NLap>
    </TTChung>
    <NDHDon>
      <NBan>
        <Ten>CONG TY TNHH THIET BI DIEN AN PHAT</Ten>
        <MST>1801234567</MST>
      </NBan>
      <DSHHDVu>
        <HHDVu>
          <STT>1</STT>
          <MHHDVu>CB-PANA-2P40A</MHHDVu>
          <THHVu>Cau dao tep chong giat Panasonic 2P 40A</THHVu>
          <DVTinh>Cai</DVTinh>
          <SLuong>5</SLuong>
          <DGia>430000</DGia>
          <ThTien>2150000</ThTien>
          <TSuat>10%</TSuat>
        </HHDVu>
      </DSHHDVu>
      <TToan>
        <TgTCThue>2150000</TgTCThue>
        <TgTThue>215000</TgTThue>
        <TgTTTBSo>2365000</TgTTTBSo>
      </TToan>
    </NDHDon>
  </DLHDon>
</HDon>`;

    const form = new FormData();
    form.append('mode', 'direct');
    form.append('files', new Blob([sampleXml], { type: 'application/xml' }), 'hoadon-e2e.xml');

    const r = await fetch(`${srv.baseUrl}/api/tools/parse-invoice?mode=direct`, {
      method: 'POST',
      headers: authHeaders(),
      body: form,
    });
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.equal(data.ok, true);
    assert.equal(data.results.length, 1);
    const inv = data.results[0].data;
    assert.equal(inv.invoiceNumber, '00001234');
    assert.equal(inv.taxCode, '1801234567');
    assert.equal(inv.products.length, 1);
    assert.equal(inv.products[0].quantity, 5);
  });

  await t.test('E2E-10.2 & 10.3: MISA export-inventory and export-new-products generate valid .xlsx workbooks', async () => {
    const rInv = await fetch(`${srv.baseUrl}/api/tools/export-inventory`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify({
        invoices: [
          {
            serialNumber: '1C26TAA',
            invoiceNumber: '00001234',
            invoiceDate: '12/12/2026',
            sellerName: 'CÔNG TY TNHH THIẾT BỊ ĐIỆN AN PHÁT',
            sellerTaxCode: '1801234567',
            products: [
              { code: 'CB-PANA-2P40A', name: 'Cau dao tep chong giat Panasonic 2P 40A', unit: 'Cái', quantity: 5, unitPrice: 430000, taxRate: 10, amount: 2150000 },
            ],
          },
        ],
      }),
    });
    assert.equal(rInv.status, 200);
    assert.match(rInv.headers.get('content-type') || '', /spreadsheetml/);
    const bufInv = Buffer.from(await rInv.arrayBuffer());
    const wbInv = new ExcelJS.Workbook();
    await wbInv.xlsx.load(bufInv);
    assert.ok(wbInv.worksheets.length >= 1);

    const rNew = await fetch(`${srv.baseUrl}/api/tools/export-new-products`, {
      method: 'POST',
      headers: jsonAuthHeaders(),
      body: JSON.stringify([
        { code: 'NEW-MISA-01', name: 'San pham moi MISA E2E', unit: 'Cái', unitPrice: 150000 },
      ]),
    });
    assert.equal(rNew.status, 200);
    assert.match(rNew.headers.get('content-type') || '', /spreadsheetml/);
    const bufNew = Buffer.from(await rNew.arrayBuffer());
    const wbNew = new ExcelJS.Workbook();
    await wbNew.xlsx.load(bufNew);
    assert.ok(wbNew.worksheets.length >= 1);
  });

  await t.test('E2E-10.4: POST /api/suppliers/import rejects invalid Excel missing required headers with 400', async () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([['Row 1'], ['Row 2'], ['Wrong Col A', 'Wrong Col B'], ['A', 'B']]);
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    const form = new FormData();
    form.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'bad-sup.xlsx');
    const r = await fetch(`${srv.baseUrl}/api/suppliers/import`, {
      method: 'POST',
      headers: authHeaders(),
      body: form,
    });
    assert.equal(r.status, 400);
  });
});
