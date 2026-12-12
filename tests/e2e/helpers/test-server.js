'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function createSeedData() {
  return {
    products: [
      {
        stt: 1,
        ma: 'CB-PANA-2P40A',
        ten: 'Cau dao tep chong giat Panasonic 2P 40A (Goc)',
        display_name: 'Cầu dao chống giật Panasonic 2P 40A',
        gia: 563727,
        cost_price: 420000,
        stock: 20,
        donvi: 'Cái',
        loai: 'Đồ điện',
        trangthai: 'Đang theo dõi',
        isBestSeller: true,
        updatedAt: 1700000001000,
      },
      {
        stt: 2,
        ma: 'TL-SAMSUNG-25M',
        ten: 'Tu lanh Samsung Inverter 380L (Goc)',
        display_name: 'Tủ lạnh Samsung Inverter 380L',
        gia: 25000000,
        cost_price: 21500000,
        stock: 5,
        donvi: 'Cái',
        loai: 'Đồ điện',
        trangthai: 'Đang theo dõi',
        isBestSeller: true,
        image: '/img/logo.png',
        updatedAt: 1700000002000,
      },
      {
        stt: 3,
        ma: 'ONG-BM-21',
        ten: 'Ong nhua Binh Minh phi 21 (Goc)',
        display_name: '',
        gia: 35000,
        cost_price: 24000,
        stock: 50,
        donvi: 'Cây',
        loai: 'Ống nước',
        trangthai: 'Đang theo dõi',
        isBestSeller: true,
        updatedAt: 1700000003000,
      },
      {
        stt: 4,
        ma: 'KIM-LUXTOP-8',
        ten: 'Kim hieu Luxtop size 8in (Goc)',
        display_name: 'Kìm điện Luxtop 8 inch',
        gia: 0,
        cost_price: 65000,
        stock: 15,
        donvi: 'Cây',
        loai: 'Dụng cụ',
        trangthai: 'Đang theo dõi',
        isBestSeller: true,
        updatedAt: 1700000004000,
      },
      {
        stt: 5,
        ma: 'DAY-CADIVI-25',
        ten: 'Day dien Cadivi CV 2.5 (Goc)',
        display_name: 'Dây điện Cadivi 2.5mm',
        gia: 120000,
        cost_price: 92000,
        stock: 30,
        donvi: 'Cuộn',
        loai: 'Đồ điện',
        trangthai: 'Đang theo dõi',
        isBestSeller: false,
        updatedAt: 1700000005000,
      },
      {
        stt: 6,
        ma: 'SP-NGUNG-TD',
        ten: 'San pham ngung theo doi',
        display_name: 'Sản phẩm ngừng bán',
        gia: 99000,
        cost_price: 50000,
        stock: 2,
        donvi: 'Cái',
        loai: 'Hàng hóa thường',
        trangthai: 'Ngừng theo dõi',
        isBestSeller: false,
        updatedAt: 1700000006000,
      },
    ],
    settings: {
      shopName: 'CỬA HÀNG ĐIỆN NƯỚC HỮU TÁNH (E2E)',
      address: 'Số 182 Nguyễn Trọng Quyến, Thốt Nốt, Cần Thơ',
      phone: '0945 592 209 | 0987 201 889',
      email: 'cuahanghuutanh@gmail.com',
      openHours: '07:00 – 18:00 (Thứ 2 – CN)',
      mapUrl: '',
      geminiApiKey: 'SECRET-GEMINI-KEY-SHOULD-NEVER-LEAK',
      geminiKeySource: 'custom',
    },
    suppliers: [
      {
        code: 'NCC001',
        name: 'CÔNG TY TNHH THIẾT BỊ ĐIỆN AN PHÁT',
        phone: '0901234567',
        email: 'anphat@example.com',
        address: 'Cần Thơ',
        tax_code: '1801234567',
        contact_person: 'Nguyễn Văn A',
        contact_title: 'Kinh doanh',
        note: 'NCC mẫu E2E',
        status: 'Đang theo dõi',
      },
    ],
    product_types: ['Đồ điện', 'Ống nước', 'Dụng cụ', 'Hàng hóa thường'],
    orders: [],
    stock_receipts: [],
    order_returns: [],
    spam_devices: [],
  };
}

async function startIsolatedServer(options = {}) {
  const port = await findFreePort();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huutanh-e2e-'));
  const seed = createSeedData();

  for (const [name, data] of Object.entries(seed)) {
    fs.writeFileSync(path.join(tempDir, `${name}.json`), JSON.stringify(data, null, 2), 'utf8');
  }

  const adminPassword = options.adminPassword || 'e2e-admin-pass-2026';
  const sessionSecret = options.sessionSecret || 'e2e-session-secret-2026';
  const adminPath = options.adminPath || '/admin-e2e';
  const adminToken = crypto.createHmac('sha256', sessionSecret).update('admin').digest('hex');

  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: tempDir,
    ADMIN_PASSWORD: adminPassword,
    SESSION_SECRET: sessionSecret,
    ADMIN_PATH: adminPath,
    // Cô lập tuyệt đối khỏi môi trường Production (dotenv sẽ không ghi đè các key đã tồn tại trong env)
    VERCEL: '',
    POSTGRES_URL: '',
    DATABASE_URL: '',
    R2_ACCOUNT_ID: '',
    R2_ACCESS_KEY_ID: '',
    R2_SECRET_ACCESS_KEY: '',
    R2_BUCKET_NAME: '',
    R2_PUBLIC_URL: '',
    EMAIL_USER: '',
    EMAIL_PASS: '',
    GEMINI_API_KEY: '',
  };

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutLog = '';
  let stderrLog = '';
  let isReady = false;

  child.stdout.on('data', (chunk) => {
    const str = String(chunk);
    stdoutLog += str;
    if (str.includes(`http://localhost:${port}`)) isReady = true;
  });
  child.stderr.on('data', (chunk) => {
    stderrLog += String(chunk);
  });

  const startDeadline = Date.now() + 15000;
  while (!isReady && Date.now() < startDeadline) {
    if (child.exitCode !== null) {
      throw new Error(`E2E server exited early (${child.exitCode}):\n${stderrLog}\n${stdoutLog}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!isReady) {
    child.kill();
    throw new Error(`E2E server failed to start within 15s:\n${stderrLog}\n${stdoutLog}`);
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  const adminCookie = `admin_token=${adminToken}`;

  return {
    port,
    baseUrl,
    tempDir,
    adminPath,
    adminPassword,
    adminToken,
    adminCookie,
    getLogs: () => ({ stdout: stdoutLog, stderr: stderrLog }),
    async stop() {
      if (child.exitCode === null) {
        child.kill();
        await new Promise((r) => setTimeout(r, 250));
      }
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (_) {}
    },
  };
}

module.exports = {
  ROOT_DIR,
  startIsolatedServer,
  createSeedData,
};
