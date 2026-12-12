'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const XLSX = require('xlsx');
const ExcelJS = require('exceljs');
const { startIsolatedServer, ROOT_DIR } = require('./helpers/test-server');
const { resolveReceiptCodeForInvoice } = require('../../lib/receipt-code');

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

    // Kiểm tra ngược lại & khi cả 2 cùng là MST khác nhau -> khác hóa đơn thì vẫn nối DDMMYY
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
    assert.equal(resolveReceiptCodeForInvoice({ ...baseInv, taxCode: '1809999999' }, existingMst).isDuplicate, false);
    assert.equal(resolveReceiptCodeForInvoice({ ...baseInv, taxCode: '1809999999' }, existingMst).resolvedDocumentNumber, '12631C26THA081026');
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
