import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import AdmZip from 'adm-zip';
import { createApp } from '../src/app.js';
import { getPool } from '../src/db.js';
import { resetDb } from './helpers/db.js';

// 用 exceljs 生成测试文件；exceljs 写出的 zip 带目录条目，流式解析器不兼容，需剥离
async function xlsxBuffer(aoa) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  for (const r of aoa) ws.addRow(r);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const zip = new AdmZip(buf);
  const out = new AdmZip();
  for (const e of zip.getEntries()) if (!e.isDirectory) out.addFile(e.entryName, e.getData());
  return out.toBuffer();
}

const HEADER = ['转资申请工单号', '项目编码', '转资合计金额', '审批状态', '导入状态', '失败原因'];

function row(code, yuan, approval = '审批通过', status = '成功') {
  return ['JS-ZZSQ-1', code, yuan, approval, status, ''];
}

describe('POST /api/import-transfer', () => {
  beforeEach(resetDb);

  it('只统计 审批通过+成功；同项目多行求和；元转万元覆盖写入', async () => {
    const app = createApp();
    const pool = getPool();
    await pool.query(
      "INSERT INTO projects (project_code, project_name) VALUES ('P001', '甲'), ('P002', '乙'), ('P003', '丙')"
    );
    const buf = await xlsxBuffer([
      HEADER,
      row('P001', 1000000),                    // 100 万
      row('P001', 500000),                     // 50 万 → P001 合计 150 万
      row('P002', 200000, '审批中'),           // 未审批通过 → 跳过
      row('P002', 300000, '审批通过', '失败'), // 导入失败 → 跳过
      row('P003', '1,000,000.50'),             // 千分位字符串
      row('P999', 999000),                     // 库中无此项目
    ]);
    const res = await request(app).post('/api/import-transfer').attach('file', buf, 'transfer.xlsx');
    expect(res.status).toBe(200);
    expect(res.body.countedRows).toBe(4);
    expect(res.body.updated).toBe(2); // P001、P003；P002 无有效行、P999 不在库
    expect(res.body.unmatched).toBe(1);

    const [rows] = await pool.query('SELECT project_code, transferred_amount FROM projects ORDER BY project_code');
    const raw = Object.fromEntries(rows.map((r) => [r.project_code, r.transferred_amount]));
    expect(Number(raw.P001)).toBe(150);
    expect(raw.P002).toBeNull();
    expect(Number(raw.P003)).toBe(100); // DECIMAL(14,2) 保留两位（万元）
  });

  it('取大原则：导入值大于库内值才覆盖，否则保留；空值按 0 处理', async () => {
    const app = createApp();
    const pool = getPool();
    await pool.query("INSERT INTO projects (project_code, project_name, transferred_amount) VALUES ('P001', '甲', 999), ('P002', '乙', 5)");
    // 20万 < 999万 → 保留库内值
    const res = await request(app).post('/api/import-transfer').attach('file', await xlsxBuffer([HEADER, row('P001', 200000)]), 't.xlsx');
    expect(res.status).toBe(200);
    expect(res.body.kept).toBe(1);
    let [r] = await pool.query("SELECT transferred_amount FROM projects WHERE project_code='P001'");
    expect(Number(r[0].transferred_amount)).toBe(999);
    // 10万 > 5万 → 覆盖
    const res2 = await request(app).post('/api/import-transfer').attach('file', await xlsxBuffer([HEADER, row('P002', 100000)]), 't.xlsx');
    expect(res2.body.updated).toBe(1);
    [r] = await pool.query("SELECT transferred_amount FROM projects WHERE project_code='P002'");
    expect(Number(r[0].transferred_amount)).toBe(10);
    // 空金额按 0 计入（不覆盖任何已有值）
    const res3 = await request(app).post('/api/import-transfer').attach('file', await xlsxBuffer([HEADER, row('P001', '')]), 't.xlsx');
    expect(res3.body.countedRows).toBe(1);
    [r] = await pool.query("SELECT transferred_amount FROM projects WHERE project_code='P001'");
    expect(Number(r[0].transferred_amount)).toBe(999);
  });

  it('异常清单：累计资本开支金额 < 累计转资金额 的项目', async () => {
    const app = createApp();
    const pool = getPool();
    await pool.query("INSERT INTO projects (project_code, project_name, capex_amount) VALUES ('P001', '甲', 10)");
    const res = await request(app).post('/api/import-transfer').attach('file', await xlsxBuffer([HEADER, row('P001', 200000)]), 't.xlsx');
    expect(res.status).toBe(200);
    expect(res.body.anomalies).toHaveLength(1);
    expect(res.body.anomalies[0]).toMatchObject({ projectCode: 'P001', capexAmount: 10, transferredAmount: 20 });
  });

  it('缺关键列/缺文件 400', async () => {
    const app = createApp();

    expect((await request(app).post('/api/import-transfer').attach('file', await xlsxBuffer([['A', 'B'], [1, 2]]), 'bad.xlsx')).status).toBe(400);
    expect((await request(app).post('/api/import-transfer')).status).toBe(400);
  });
});
