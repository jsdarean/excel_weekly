import { Router } from 'express';
import multer from 'multer';
import ExcelJS from 'exceljs';
import { Readable } from 'node:stream';
import { getPool } from '../db.js';

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
});

const REQUIRED_COLS = ['项目编码', '转资合计金额', '审批状态', '导入状态'];

// exceljs 单元格取值：兼容富文本/公式结果等对象形态
function cellText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if (v.text !== undefined) return String(v.text);
    if (v.result !== undefined) return String(v.result);
    if (v instanceof Date) return v.toISOString();
    return String(v);
  }
  return String(v);
}

// 流式解析转资工单：只读需要的四列，逐行过滤汇总（审批通过+导入成功，元 → 万元）
// 返回 { sumMap: Map<code, 万元>, countedRows }
async function parseTransferWorkbook(buffer) {
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([buffer]), {
    entries: 'emit',
    sharedStrings: 'cache',
    styles: 'ignore',
    hyperlinks: 'ignore',
    worksheets: 'emit',
  });

  let idx = null; // 列索引（0 基）
  const sumMap = new Map();
  let countedRows = 0;

  for await (const worksheet of reader) {
    for await (const row of worksheet) {
      const values = row.values; // 1 基数组
      if (idx === null) {
        // 表头行
        const header = values.slice(1).map((v) => cellText(v).trim());
        idx = {};
        for (const name of REQUIRED_COLS) idx[name] = header.indexOf(name);
        const missing = REQUIRED_COLS.filter((n) => idx[n] === -1);
        if (missing.length) {
          const err = new Error(`Excel 缺少关键列：${missing.join('、')}`);
          err.status = 400;
          throw err;
        }
        continue;
      }
      const code = cellText(values[idx['项目编码'] + 1]).trim();
      if (!code) continue;
      const approval = cellText(values[idx['审批状态'] + 1]).trim();
      const importStatus = cellText(values[idx['导入状态'] + 1]).trim();
      if (approval !== '审批通过' || importStatus !== '成功') continue;
      const rawAmt = cellText(values[idx['转资合计金额'] + 1]).replace(/,/g, '').trim();
      // 空值视为 0（计入统计但不影响求和；非法值跳过）
      const yuan = rawAmt === '' ? 0 : Number(rawAmt);
      if (!Number.isFinite(yuan)) continue;
      sumMap.set(code, (sumMap.get(code) || 0) + yuan / 10000);
      countedRows++;
    }
    break; // 只读第一个 sheet
  }
  if (idx === null) {
    const err = new Error('Excel 内容为空');
    err.status = 400;
    throw err;
  }
  return { sumMap, countedRows };
}

// 转资工单导入：按项目编码汇总「转资合计金额」写入 projects.transferred_amount（万元）
// 只统计：审批状态=审批通过 且 导入状态=成功 的行；同一项目多行求和；以本表为权威来源
// 取大原则：导入值大于库内值才覆盖，否则保留库内值；空值按 0 处理
router.post('/', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: '缺少上传文件 file' });

    let parsed;
    try {
      parsed = await parseTransferWorkbook(req.file.buffer);
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.status ? e.message : `Excel 解析失败：${e.message}` });
    }
    const { sumMap, countedRows } = parsed;

    const pool = getPool();
    const codes = [...sumMap.keys()];
    const newVal = new Map(codes.map((c) => [c, Math.round(sumMap.get(c) * 100) / 100]));

    // 批量读出现值：一次 IN 查询替代逐条 SELECT
    const dbVal = new Map();
    const CHUNK = 500;
    for (let i = 0; i < codes.length; i += CHUNK) {
      const part = codes.slice(i, i + CHUNK);
      const [rows] = await pool.query(
        `SELECT project_code, transferred_amount FROM projects WHERE project_code IN (${part.map(() => '?').join(',')})`,
        part
      );
      for (const r of rows) dbVal.set(r.project_code, r.transferred_amount == null ? null : Number(r.transferred_amount));
    }

    // 取大原则：导入值 > 库内值（或库内为空）才覆盖
    const toUpdate = [];
    let kept = 0;
    const unmatched = [];
    for (const code of codes) {
      if (!dbVal.has(code)) {
        unmatched.push(code);
        continue;
      }
      const old = dbVal.get(code);
      const nv = newVal.get(code);
      if (old === null || nv > old) toUpdate.push([code, nv]);
      else kept++;
    }

    // 批量写入：CASE 批量 UPDATE，每 500 条一次往返
    let updated = 0;
    for (let i = 0; i < toUpdate.length; i += CHUNK) {
      const part = toUpdate.slice(i, i + CHUNK);
      const cases = part.map(() => 'WHEN ? THEN ?').join(' ');
      const params = part.flatMap(([code, v]) => [code, v]);
      const inList = part.map(() => '?').join(',');
      const [r] = await pool.query(
        `UPDATE projects
         SET transferred_amount = CASE project_code ${cases} END
         WHERE project_code IN (${inList})`,
        [...params, ...part.map(([code]) => code)]
      );
      updated += r.affectedRows;
    }

    // 异常项目清单：累计资本开支金额 < 累计转资金额（转资超过开支，需关注）
    const [anomalies] = await pool.query(
      `SELECT project_code, project_name, capex_amount, transferred_amount
       FROM projects
       WHERE capex_amount IS NOT NULL AND transferred_amount IS NOT NULL
         AND transferred_amount > capex_amount
       ORDER BY transferred_amount - capex_amount DESC`
    );

    res.json({
      updated,
      kept,
      countedRows,
      projectsInFile: sumMap.size,
      unmatched: unmatched.length,
      anomalies: anomalies.map((r) => ({
        projectCode: r.project_code,
        projectName: r.project_name,
        capexAmount: Number(r.capex_amount),
        transferredAmount: Number(r.transferred_amount),
      })),
    });
  } catch (e) {
    res.status(500).json({ error: `导入失败：${e.message}` });
  }
});

export default router;
