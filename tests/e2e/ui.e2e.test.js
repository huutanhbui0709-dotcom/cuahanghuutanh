'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { chromium } = require('playwright-core');
const { startIsolatedServer } = require('./helpers/test-server');

function findBrowserExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    `${process.env.LOCALAPPDATA || ''}\\Google\\Chrome\\Application\\chrome.exe`,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

let srv;
let browser;

test.before(async () => {
  srv = await startIsolatedServer();
  const executablePath = findBrowserExecutable();
  browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
});

test.after(async () => {
  if (browser) await browser.close();
  if (srv) await srv.stop();
});

function attachErrorCollector(page) {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      // Ignore third-party font/CDN noise if offline; fail on any app error
      if (!txt.includes('fonts.googleapis.com') && !txt.includes('cdnjs.cloudflare.com') && !txt.includes('cdn.jsdelivr.net')) {
        errors.push(`console.error: ${txt}`);
      }
    }
  });
  return errors;
}

// =====================================================================
// TS-02 (DESKTOP 1440px @ 100% ZOOM) & LIGHT/DARK MODE & LIGHTBOX
// =====================================================================
test('TS-02 (Desktop 1440px @ 100%): 3-col grid, sticky sidebars, price/unit layout, display_name, search, lightbox & dark mode', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = attachErrorCollector(page);

  // Stub /api/slides bằng 2 ảnh cục bộ có thật để test đầy đủ Hero Banner Lightbox + dải ảnh thu nhỏ
  await page.route('**/api/slides*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(['/img/logo.png', '/img/favicon/android-chrome-192x192.png']),
    });
  });

  await page.goto(srv.baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('#productGrid .shop-desktop-card-body', { timeout: 10000 });

  // 1. Kiểm tra tải static Tailwind CSS và không dùng Play CDN
  const loadedTailwind = await page.evaluate(() => {
    const sheets = Array.from(document.styleSheets).map((s) => s.href || '');
    return {
      hasStaticTailwind: sheets.some((h) => h.includes('tailwind.min.css')),
      hasPlayCdn: !!document.querySelector('script[src*="cdn.tailwindcss.com"]'),
    };
  });
  assert.equal(loadedTailwind.hasStaticTailwind, true, 'Static tailwind.min.css must be loaded');
  assert.equal(loadedTailwind.hasPlayCdn, false, 'Play CDN script must not exist');

  // 2. Desktop 1440px @ 100%: lưới 3 cột ngang, 2 sidebar hiện, nút Liên hệ ngay hiện trong viewport
  const layout = await page.evaluate(() => {
    const grid = document.getElementById('productGrid');
    const cols = getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length;
    const leftSide = document.getElementById('shopLeftSidebar');
    const rightSide = document.getElementById('shopRightSidebar');
    const contactBtn = Array.from(rightSide.querySelectorAll('button, a')).find((el) =>
      (el.textContent || '').includes('Liên hệ ngay')
    );
    const contactRect = contactBtn ? contactBtn.getBoundingClientRect() : null;
    return {
      cols,
      leftDisplay: getComputedStyle(leftSide).display,
      rightDisplay: getComputedStyle(rightSide).display,
      contactVisible:
        !!contactRect &&
        contactRect.width > 50 &&
        contactRect.height > 20 &&
        contactRect.right <= window.innerWidth &&
        contactRect.bottom <= window.innerHeight,
    };
  });
  assert.equal(layout.cols, 3, 'Desktop 1440px (100% zoom) must show 3 products per row');
  assert.equal(layout.leftDisplay, 'flex');
  assert.equal(layout.rightDisplay, 'flex');
  assert.equal(layout.contactVisible, true, 'Liên hệ ngay button must be fully visible at 100% zoom');

  // 3. Kiểm tra thẻ có giá dài (25.000.000₫): /ĐVT xếp dưới giá không chồng, nút Thêm giỏ không rớt dòng
  const cardMetrics = await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('#productGrid .shop-desktop-card-body'));
    const samsungCard = cards.find((c) => (c.textContent || '').includes('25.000.000'));
    if (!samsungCard) return null;
    const wrap = samsungCard.querySelector('.shop-card-price-wrap');
    const spans = wrap ? wrap.querySelectorAll('span') : [];
    const priceRect = spans[0]?.getBoundingClientRect();
    const unitRect = spans[1]?.getBoundingClientRect();
    const btnRect = samsungCard.querySelector('.btn-card-add')?.getBoundingClientRect();
    return {
      priceBottom: priceRect?.bottom,
      unitTop: unitRect?.top,
      priceRight: priceRect?.right,
      btnLeft: btnRect?.left,
      wrapTop: wrap?.getBoundingClientRect().top,
      btnTop: btnRect?.top,
    };
  });
  assert.ok(cardMetrics, 'Samsung 25M card should be rendered in bestsellers');
  assert.ok(cardMetrics.unitTop >= cardMetrics.priceBottom - 1, '/ĐVT must sit below price without overlapping');
  assert.ok(cardMetrics.btnLeft >= cardMetrics.priceRight - 1, 'Thêm giỏ button must not overlap price');
  assert.ok(Math.abs(cardMetrics.btnTop - cardMetrics.wrapTop) < 25, 'Thêm giỏ button must stay on same row');

  // 4. Kiểm tra hiển thị display_name (tên thay thế) thay vì tên gốc
  const gridText = await page.locator('#productGrid').textContent();
  assert.ok(gridText.includes('Cầu dao chống giật Panasonic 2P 40A'), 'Storefront must show display_name');
  assert.ok(!gridText.includes('Cau dao tep chong giat Panasonic 2P 40A (Goc)'), 'Storefront must not show raw original name when display_name is set');
  assert.ok(gridText.includes('Ong nhua Binh Minh phi 21 (Goc)'), 'Storefront must fall back to original name when display_name is empty');

  // 5. Tìm kiếm không dấu + nút xóa nhanh trên thanh tìm kiếm
  await page.fill('#searchInput', 'cau dao');
  await page.waitForTimeout(150);
  const clearBtn = page.locator('.search-clear-btn[data-clear-for="searchInput"]');
  assert.equal(await clearBtn.isVisible(), true, 'Search clear button must appear when typing');
  const filteredCount = await page.locator('#countBadge').textContent();
  assert.match(filteredCount, /1 sản phẩm/);
  await clearBtn.click();
  await page.waitForTimeout(150);
  assert.equal(await page.inputValue('#searchInput'), '');

  // 6. Modal Chi tiết sản phẩm (hiển thị display_name & icon bảo hành)
  await page.locator('#productGrid .shop-desktop-card-body').first().locator('div[onclick^="showProductDetails"]').click();
  await page.waitForSelector('#productDetailModal.open', { timeout: 5000 });
  const detailHtml = await page.locator('#productDetailModal').innerHTML();
  assert.ok(detailHtml.includes('fa-shield-halved'), 'Product detail modal should render fa-shield-halved icon');
  await page.evaluate(() => closeProductDetailModal());

  // 7. Hero Banner Lightbox + Dải ảnh thu nhỏ (#fsThumbsStrip) + chuyển ảnh & đóng bằng Escape
  await page.locator('#heroBannerBox').click({ position: { x: 200, y: 120 } });
  await page.waitForSelector('#fullscreenImageOverlay.opacity-100', { timeout: 5000 });
  const thumbCount = await page.locator('#fsThumbsStrip button').count();
  assert.equal(thumbCount, 2, 'Fullscreen lightbox must render 2 thumbnails in #fsThumbsStrip');
  await page.keyboard.press('ArrowRight');
  const counterText = await page.locator('#fsCounter').textContent();
  assert.equal(counterText.trim(), '2 / 2');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('fullscreenImageOverlay')?.classList.contains('opacity-100'));

  // 8. Chuyển Dark Mode và giữ nguyên sau khi reload
  await page.click('#themeToggleBtn');
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true);
  await page.reload({ waitUntil: 'networkidle' });
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true);

  assert.deepEqual(errors, [], `Unexpected console/page errors: ${errors.join('; ')}`);
  await context.close();
});

// =====================================================================
// TS-02 (MOBILE 390px): RESPONSIVE & FLOATING BUBBLES
// =====================================================================
test('TS-02 (Mobile 390px): mobile category bar and floating Zalo/Messenger/Quick Contact bubbles', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = attachErrorCollector(page);

  // Stub /api/slides bằng 2 ảnh cục bộ có thật để test đầy đủ Hero Banner Lightbox + dải ảnh thu nhỏ
  await page.route('**/api/slides*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(['/img/logo.png', '/img/favicon/android-chrome-192x192.png']),
    });
  });

  await page.goto(srv.baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('#productGrid > div.sm\\:hidden', { timeout: 10000 });

  const mobileState = await page.evaluate(() => ({
    mobileRowVisible: getComputedStyle(document.getElementById('categoryMobileRow')).display !== 'none',
    desktopCatHidden: getComputedStyle(document.getElementById('categoryDesktopContainer')).display === 'none',
    zaloVisible: getComputedStyle(document.getElementById('zaloChatWrapper')).display !== 'none',
    fbVisible: getComputedStyle(document.getElementById('fbChatWrapper')).display !== 'none',
    quickContactVisible: getComputedStyle(document.getElementById('quickContactBubble')).display !== 'none',
  }));
  assert.equal(mobileState.mobileRowVisible, true);
  assert.equal(mobileState.desktopCatHidden, true);
  assert.equal(mobileState.zaloVisible, true);
  assert.equal(mobileState.fbVisible, true);
  assert.equal(mobileState.quickContactVisible, true);

  assert.deepEqual(errors, [], `Unexpected mobile errors: ${errors.join('; ')}`);
  await context.close();
});

// =====================================================================
// TS-03: GIỎ HÀNG -> ĐẶT ĐƠN -> TRA CỨU ĐƠN -> REGRESSION CUỘN TRANG
// =====================================================================
test('TS-03 (UI): Add to cart, place order, lookup order, and preserve scroll + flex layout on return', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = attachErrorCollector(page);

  // Stub /api/slides bằng 2 ảnh cục bộ có thật để test đầy đủ Hero Banner Lightbox + dải ảnh thu nhỏ
  await page.route('**/api/slides*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(['/img/logo.png', '/img/favicon/android-chrome-192x192.png']),
    });
  });

  await page.goto(srv.baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('#productGrid .shop-desktop-card-body .btn-card-add', { timeout: 10000 });

  // Thêm SP vào giỏ
  await page.locator('#productGrid .shop-desktop-card-body .btn-card-add').first().click();
  await page.waitForFunction(() => document.getElementById('cartCount')?.textContent.trim() === '1');

  // Mở giỏ -> mở form đặt hàng -> điền thông tin -> gửi đơn
  await page.click('#cartBtn');
  await page.waitForSelector('#cartModal.open', { timeout: 5000 });
  await page.locator('#cartFooter button').first().click();
  await page.waitForSelector('#orderModal.open', { timeout: 5000 });

  await page.fill('#orderName', 'Trần Thị E2E');
  await page.fill('#orderPhone', '0912345678');
  await page.fill('#orderAddress', 'Ấp Thạnh Phước, xã Trung Hưng, Thốt Nốt');
  await page.click('#submitOrderBtn');

  // Chờ modal đặt hàng thành công & lấy mã đơn
  await page.waitForFunction(() => {
    const el = document.getElementById('orderSuccessModal');
    return el && getComputedStyle(el).display !== 'none';
  }, { timeout: 10000 });
  const createdOrderId = (await page.locator('#successOrderId').textContent()).trim();
  assert.match(createdOrderId, /^DH\d+/);
  await page.evaluate(() => closeOrderSuccessModal());

  // Regression cuộn trang: cuộn xuống -> vào Tra cứu đơn -> tra đơn -> quay về Trang chủ
  await page.evaluate(() => window.scrollTo(0, 260));
  await page.waitForTimeout(100);
  const scrollBefore = await page.evaluate(() => window.scrollY);

  await page.click('#lookupBtn');
  await page.waitForSelector('#view-lookup', { state: 'visible' });
  await page.fill('#lookupInput', createdOrderId);
  await page.evaluate(() => performOrderLookup());
  await page.waitForFunction(() => (document.getElementById('lookupResult')?.textContent || '').includes('Trần Thị E2E'), { timeout: 10000 });

  // Regression: Kiểm tra formatOrderDateTimeDisplay với ISO date fallback (từng bị ReferenceError: minutes is not defined)
  const formattedIso = await page.evaluate(() => formatOrderDateTimeDisplay('2026-12-12T08:05:09'));
  assert.equal(formattedIso, '12/12/2026 | 08:05:09');

  // Regression: Kiểm tra ảnh fallback trong #lookupResult không trỏ tới /img/placeholder.png
  const hasPlaceholderImg = await page.evaluate(() => !!document.querySelector('#lookupResult img[src*="placeholder.png"]'));
  assert.equal(hasPlaceholderImg, false, 'Lookup result must not render missing /img/placeholder.png');

  // Quay về trang chủ
  await page.click('#lookupBtn');
  await page.waitForTimeout(200);
  const afterReturn = await page.evaluate(() => {
    const shopView = document.getElementById('view-shop');
    const footerRect = document.getElementById('siteFooter').getBoundingClientRect();
    return {
      shopDisplay: getComputedStyle(shopView).display,
      scrollY: window.scrollY,
      snappedToBottom: footerRect.top < window.innerHeight && window.scrollY > scrollBefore + 300,
    };
  });
  assert.equal(afterReturn.shopDisplay, 'flex', 'Returning from lookup must restore flex display on #view-shop');
  assert.ok(Math.abs(afterReturn.scrollY - scrollBefore) <= 40, `Expected scroll near ${scrollBefore}, got ${afterReturn.scrollY}`);

  assert.deepEqual(errors, [], `Unexpected cart/lookup errors: ${errors.join('; ')}`);
  await context.close();
});

// =====================================================================
// TS-04 & TS-05 (ADMIN UI): LOGIN, DASHBOARD QUÝ, SỬA SP KHÓA TÊN GỐC & GIÁ VỐN
// =====================================================================
test('TS-04 & TS-05 (Admin UI): Login, Dashboard quarterly tabs, locked original name, auto-fill display_name & preserve cost_price', async () => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = attachErrorCollector(page);

  await page.goto(`${srv.baseUrl}${srv.adminPath}`, { waitUntil: 'networkidle' });

  // Đăng nhập Admin
  await page.waitForSelector('#loginPassword', { state: 'visible', timeout: 10000 });
  await page.fill('#loginPassword', srv.adminPassword);
  await page.click('#loginBtn');
  await page.waitForSelector('#tab-dashboard', { state: 'visible', timeout: 10000 });

  // Kiểm tra chuyển tab Quý (Doanh thu <-> Nhập kho) không lỗi JS
  await page.click('#quarterTabBtn-inventory');
  await page.waitForTimeout(150);
  await page.click('#quarterTabBtn-revenue');
  await page.waitForTimeout(150);

  // Chuyển sang tab Sản phẩm & mở modal sửa SP ONG-BM-21 (chưa có display_name)
  await page.click('.admin-sidebar-item[title="Sản phẩm"]');
  await page.waitForSelector('#tab-products', { state: 'visible' });
  const listHeaderText = await page.locator('#product-sub-tab-list').textContent();
  assert.ok(!listHeaderText.includes('Xuất Excel SP'), 'Danh sách sản phẩm header must not show Xuất Excel SP button');
  assert.ok(!listHeaderText.includes('Xuất SP chưa ảnh'), 'Danh sách sản phẩm header must not show Xuất SP chưa ảnh button');
  assert.ok(listHeaderText.includes('Thêm sản phẩm'));
  await page.evaluate(() => openProductModal('ONG-BM-21'));
  await page.waitForSelector('#productModal.open', { timeout: 5000 });

  const modalState = await page.evaluate(() => {
    const tenEl = document.getElementById('pf_ten');
    const dispEl = document.getElementById('pf_display_name');
    const giaEl = document.getElementById('pf_gia');
    const costEl = document.getElementById('pf_cost_price');
    return {
      tenLocked: tenEl.readOnly || tenEl.disabled,
      tenVal: tenEl.value,
      dispVal: dispEl.value,
      giaStep: giaEl.getAttribute('step'),
      costStep: costEl.getAttribute('step'),
      costVal: costEl.value,
    };
  });
  assert.equal(modalState.tenLocked, true, 'Original name (#pf_ten) must be locked on edit');
  assert.equal(modalState.dispVal, modalState.tenVal, 'Empty display_name must auto-fill with original name');
  assert.equal(modalState.giaStep, '1000', 'Selling price step must be 1000');
  assert.equal(modalState.costStep, '1000', 'Cost price step must be 1000');
  assert.equal(modalState.costVal, '24000');

  // Cập nhật Tên thay thế và Giá bán -> lưu -> xác nhận Giá vốn giữ nguyên 24000
  await page.fill('#pf_display_name', 'Ống nhựa Bình Minh Phi 21 chính hãng');
  await page.fill('#pf_gia', '42000');
  await page.click('#btnSaveProduct');
  await page.waitForFunction(() => !document.getElementById('productModal').classList.contains('open'), { timeout: 5000 });

  const verifyAfterSave = await page.evaluate(async () => {
    const res = await fetch('/api/admin/products', { credentials: 'same-origin' });
    const list = await res.json();
    return list.find((p) => p.ma === 'ONG-BM-21');
  });
  assert.equal(verifyAfterSave.ten, 'Ong nhua Binh Minh phi 21 (Goc)');
  assert.equal(verifyAfterSave.display_name, 'Ống nhựa Bình Minh Phi 21 chính hãng');
  assert.equal(verifyAfterSave.gia, 42000);
  assert.equal(verifyAfterSave.cost_price, 24000, 'Saving new selling price in UI must NOT zero out cost_price');

  // Kiểm tra sub-tab Loại sản phẩm có thanh tìm kiếm kèm nút xóa nhanh
  await page.click('#productSubTabBtn-types');
  await page.waitForSelector('#product-sub-tab-types', { state: 'visible' });
  await page.fill('#productTypeSearch', 'Đồ điện');
  await page.waitForTimeout(100);
  const typeClearBtn = page.locator('.search-clear-btn[data-clear-for="productTypeSearch"]');
  assert.equal(await typeClearBtn.isVisible(), true, 'Product type search clear button must appear');
  await typeClearBtn.click();
  assert.equal(await page.inputValue('#productTypeSearch'), '');

  // Regression: Kiểm tra calculateSimilarity & compactName hoạt động trên client admin + không khớp nhầm NCC khác nhau
  const simChecks = await page.evaluate(() => {
    const prevSuppliers = suppliers;
    suppliers = [
      { code: 'NCCTANQUOCTRUNG', name: 'CÔNG TY TNHH THƯƠNG MẠI DỊCH VỤ MTV TÂN QUỐC TRUNG', tax_code: '' },
      { code: 'NCCANPHAT', name: 'CÔNG TY TNHH THIẾT BỊ ĐIỆN AN PHÁT', tax_code: '1801234567' },
    ];
    const falseSup = checkIfSupplierExistsClient('CÔNG TY TNHH THƯƠNG MẠI DỊCH VỤ THIẾT BỊ ĐIỆN QUỐC HÙNG', '1801636399');
    const trueSup = checkIfSupplierExistsClient('Cty TNHH Thiết Bị Điện An Phát', '');
    suppliers = prevSuppliers;
    return {
      simExact: calculateSimilarity('Cong Ty An Phat', 'cong ty an phat'),
      simFuzzy: calculateSimilarity('Màn phủ 1m x 100m', 'Màn phủ 1m x 100m loại 1'),
      compactMatch: compactName('Màn phủ 1m x 100m') === compactName('màn phủ 1mx100m'),
      falseSupMatched: !!falseSup,
      trueSupCode: trueSup ? trueSup.code : null,
    };
  });
  assert.equal(simChecks.simExact, 1);
  assert.ok(simChecks.simFuzzy > 0.6);
  assert.equal(simChecks.compactMatch, true);
  assert.equal(simChecks.falseSupMatched, false, 'Different TM DV company names must not false-match');
  assert.equal(simChecks.trueSupCode, 'NCCANPHAT');

  // Kiểm tra Export Sản phẩm ra Excel + duyệt qua tất cả các Tab Quản trị còn lại không lỗi JS/HTTP
  const hasXlsx = await page.evaluate(() => typeof XLSX !== 'undefined');
  if (hasXlsx) {
    const downloadPromise = page.waitForEvent('download', { timeout: 5000 });
    await page.evaluate(() => exportProductsExcel(false));
    const download = await downloadPromise;
    assert.match(download.suggestedFilename(), /^Danh_Sach_San_Pham_\d{8}\.xlsx$/);
  }

  const tabChecks = [
    ['Kho hàng', '#tab-inventory'],
    ['Đơn hàng', '#tab-orders'],
    ['Trả hàng', '#tab-returns'],
    ['Nhà cung cấp', '#tab-suppliers'],
    ['Quản lý Hero Banner', '#tab-slides'],
    ['Công cụ', '#tab-tools'],
  ];
  for (const [tabTitle, tabSelector] of tabChecks) {
    await page.click(`.admin-sidebar-item[title="${tabTitle}"]`);
    await page.waitForSelector(tabSelector, { state: 'visible', timeout: 5000 });
  }
  const invHistoryText = await page.locator('#inventory-tab-history').textContent();
  assert.ok(!invHistoryText.includes('Xuất Excel phiếu nhập'), 'Inventory history header must not show Xuất Excel phiếu nhập button');
  assert.ok(invHistoryText.includes('Tạo phiếu nhập'));

  // Regression: Sửa đơn hàng & Tạo đơn mới từ đơn cũ phải hiển thị ảnh SP từ danh mục dù đơn lưu trong DB không có trường image
  const imgOrderRes = await page.evaluate(async () => {
    const r = await fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-device-id': 'e2e-edit-img', 'x-visitor-id': 'e2e-edit-img' },
      body: JSON.stringify({
        customer: 'Khách Test Ảnh Sửa Đơn',
        phone: '0912345679',
        address: 'Thốt Nốt, Cần Thơ',
        items: [{ ma: 'TL-SAMSUNG-25M', qty: 1 }],
      }),
    });
    return r.json();
  });
  assert.equal(imgOrderRes.ok, true);
  assert.equal(imgOrderRes.order.items[0].image, undefined, 'Saved order item has no stored image');

  await page.click('.admin-sidebar-item[title="Đơn hàng"]');
  await page.waitForSelector('#tab-orders', { state: 'visible' });
  await page.evaluate(async (oid) => {
    await loadOrders();
    editPendingOrder(oid);
  }, imgOrderRes.order.id);
  await page.waitForSelector('#orderCreateModal.open', { timeout: 5000 });
  await page.waitForFunction(() => {
    const img = document.querySelector('#oc_itemsTableBody img');
    return img && img.complete && img.naturalWidth > 0;
  }, { timeout: 5000 });
  const editCartImgSrc = await page.locator('#oc_itemsTableBody img').first().getAttribute('src');
  assert.match(editCartImgSrc || '', /\/img\/logo\.png/);

  await page.evaluate((oid) => {
    closeModal('orderCreateModal');
    createOrderFromExisting(oid);
  }, imgOrderRes.order.id);
  await page.waitForSelector('#orderCreateModal.open', { timeout: 5000 });
  const cloneCartImgSrc = await page.locator('#oc_itemsTableBody img').first().getAttribute('src');
  assert.match(cloneCartImgSrc || '', /\/img\/logo\.png/);
  await page.evaluate(() => closeModal('orderCreateModal'));

  // Regression: Xuất Excel nhập kho khi hóa đơn đã tồn tại dùng popup Stitch (KHÔNG dùng native confirm)
  let nativeDialogCount = 0;
  page.on('dialog', async (d) => {
    nativeDialogCount++;
    await d.dismiss();
  });

  let exportApiCalls = 0;
  await page.route('**/api/tools/export-inventory', async (route) => {
    exportApiCalls++;
    await route.continue();
  });

  await page.click('.admin-sidebar-item[title="Công cụ"]');
  await page.waitForSelector('#tab-tools', { state: 'visible' });
  await page.evaluate(() => {
    parsedInvoicesList = [{
      serial: '1C26THA',
      invoiceNumber: '1263',
      invoiceDate: '08/10/2026',
      sellerName: 'CÔNG TY TNHH THIẾT BỊ ĐIỆN AN PHÁT',
      taxCode: '1801234567',
      isDuplicateInInventory: true,
      duplicateReceipt: {
        receipt_code: '12631C26THA',
        import_date: '08/10/2026',
        total_amount: 2583058,
      },
      products: [{
        code: 'CB-PANA-2P40A',
        name: 'Cau dao tep chong giat Panasonic 2P 40A',
        unit: 'Cái',
        quantity: 1,
        unitPrice: 430000,
        taxPercent: 0,
        amount: 430000,
      }],
    }];
    exportSingleInvoiceExcel(0);
  });

  await page.waitForSelector('#deleteConfirmModal.opacity-100', { timeout: 5000 });
  const warnPopup = await page.evaluate(() => ({
    title: document.getElementById('delConfirmTitle')?.textContent?.trim(),
    target: document.getElementById('delConfirmTargetName')?.textContent?.trim(),
    btnText: document.getElementById('delConfirmBtnText')?.textContent?.trim(),
    badgeClass: document.getElementById('delConfirmBadge')?.className || '',
    btnClass: document.getElementById('delConfirmActionBtn')?.className || '',
  }));
  assert.equal(nativeDialogCount, 0, 'Must NOT trigger native browser window.confirm popup');
  assert.equal(warnPopup.title, 'Hóa đơn đã tồn tại trong Kho');
  assert.match(warnPopup.target || '', /12631C26THA/);
  assert.equal(warnPopup.btnText, 'Tiếp tục xuất Excel');
  assert.match(warnPopup.badgeClass, /bg-amber-100/);
  assert.match(warnPopup.btnClass, /bg-amber-500/);

  // Bấm Hủy -> đóng modal, không xuất file
  await page.click('#delConfirmCancelBtn');
  await page.waitForFunction(() => !document.getElementById('deleteConfirmModal')?.classList.contains('opacity-100'));
  assert.equal(exportApiCalls, 0);

  // Mở lại & bấm Tiếp tục xuất Excel -> tải file .xlsx thật
  const dupDownloadPromise = page.waitForEvent('download', { timeout: 10000 });
  await page.evaluate(() => { exportSingleInvoiceExcel(0); });
  await page.waitForSelector('#deleteConfirmModal.opacity-100', { timeout: 5000 });
  await page.click('#delConfirmActionBtn');
  const dupDownload = await dupDownloadPromise;
  assert.match(dupDownload.suggestedFilename(), /^Phieu_Nhap_Kho_.*\.xlsx$/);
  assert.equal(exportApiCalls, 1);
  assert.equal(nativeDialogCount, 0);

  assert.deepEqual(errors, [], `Unexpected admin UI errors: ${errors.join('; ')}`);
  await context.close();
});
