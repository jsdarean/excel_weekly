import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import xlsx from 'xlsx';
import AdmZip from 'adm-zip';
import { createApp } from '../src/app.js';
import { getPool } from '../src/db.js';
import { resetDb } from './helpers/db.js';

function buildPmsBuffer(rows) {
  const header = ['项目编码', '项目名称', '项目阶段', '工程管理经理-主', '第一次立项批复完成时间', '第一次立项批复金额', '项目年份'];
  const ws = xlsx.utils.aoa_to_sheet([header, ...rows.map((r) => [...r, '2026'])]);
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, 'PMS');
  return xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

// 带「总体进度计划-割接上线计划完成时间」与金额列的宽表
function buildPmsBufferWithCutover(rows) {
  const header = ['项目编码', '项目名称', '项目阶段', '工程管理经理-主', '第一次立项批复完成时间', '第一次立项批复金额', '总体进度计划-割接上线计划完成时间', '累计资本开支金额', '累计转资金额', '项目年份'];
  const ws = xlsx.utils.aoa_to_sheet([header, ...rows.map((r) => [...r, '2026'])]);
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, 'PMS');
  return xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function buildPmsZipBuffer(rows) {
  const xlsxBuf = buildPmsBuffer(rows);
  const zip = new AdmZip();
  zip.addFile('pms.xlsx', xlsxBuf);
  return zip.toBuffer();
}

// 带「项目状态」列的宽表
function buildPmsBufferWithStatus(rows) {
  const header = ['项目编码', '项目名称', '项目阶段', '工程管理经理-主', '项目年份', '项目状态'];
  const ws = xlsx.utils.aoa_to_sheet([header, ...rows]);
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, 'PMS');
  return xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

describe('POST /api/import-pms', () => {
  beforeEach(async () => {
    await resetDb();
    const pool = getPool();
    await pool.query("INSERT INTO persons (name) VALUES ('张三'), ('李四')");
    await pool.query(
      `INSERT INTO projects (project_code, project_name, stage, owner)
       VALUES ('P001', '已有项目甲', '项目实施阶段', '张三'),
              ('P002', '已有项目乙', '勘察设计阶段', '李四')`
    );
  });

  it('筛选人员→阶段映射→匹配更新/未匹配新增，返回统计', async () => {
    const buf = buildPmsBuffer([
      // 阶段映射后一致：不更新（日期/金额列留空）
      ['P001', '已有项目甲', '工程实施阶段', '张三', null, null],
      // 阶段映射后不一致：更新（勘察设计 → 终验归档），同时补充缺失的日期/金额
      ['P002', '已有项目乙', '审计归档阶段', '李四', '2025/6/1', '12,000,000'],
      // 库里没有的新项目：新增（映射为项目实施阶段）
      ['P999', '新项目丙', '工程实施阶段', '张三', new Date(2025, 0, 1), 8000000],
      // 经理不在人员配置里：跳过
      ['P998', '外人项目', '工程实施阶段', '王五', '2025-01-01', 1000000],
      // 立项阶段：不管（即使库里没有也不新增）
      ['P997', '立项项目', '立项阶段', '张三', '2025-01-01', 1000000],
    ]);
    const res = await request(createApp())
      .post('/api/import-pms')
      .attach('file', buf, 'pms.xlsx');
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);
    expect(res.body.inserted).toBe(1);
    expect(res.body.unchanged).toBe(1);
    expect(res.body.skippedNoPerson).toBe(1);
    expect(res.body.skippedStage).toBe(1);

    const pool = getPool();
    const [p2] = await pool.query("SELECT stage, approval_date, budget_wan FROM projects WHERE project_code = 'P002'");
    expect(p2[0].stage).toBe('终验归档阶段');
    expect(p2[0].approval_date).toBe('2025-06-01');
    expect(Number(p2[0].budget_wan)).toBe(1200);
    const [p9] = await pool.query(
      "SELECT project_name, stage, owner, approval_date, budget_wan FROM projects WHERE project_code = 'P999'"
    );
    expect(p9[0]).toMatchObject({
      project_name: '新项目丙',
      stage: '项目实施阶段',
      owner: '张三',
      approval_date: '2025-01-01',
    });
    expect(Number(p9[0].budget_wan)).toBe(800);
    const [p7] = await pool.query("SELECT 1 AS x FROM projects WHERE project_code = 'P997'");
    expect(p7).toHaveLength(0);

    // 明细
    expect(res.body.updatedList).toEqual([
      { projectCode: 'P002', projectName: '已有项目乙', manager: '李四', from: '勘察设计阶段', to: '终验归档阶段' },
    ]);
    expect(res.body.insertedList).toEqual([
      { projectCode: 'P999', projectName: '新项目丙', manager: '张三' },
    ]);
  });

  it('累计资本开支金额：每次导入覆盖更新（宽表为准；转资金额改由转资工单导入维护）', async () => {
    const app = createApp();
    const pool = getPool();
    await pool.query("INSERT INTO persons (name) VALUES ('张三')");
    const buf1 = buildPmsBufferWithCutover([
      ['P001', '项目甲', '工程实施阶段', '张三', '2025/9/9', 320, null, 1005000, 600000],
    ]);
    const r1 = await request(app).post('/api/import-pms').attach('file', buf1, 'pms.xlsx');
    expect(r1.status).toBe(200);
    const [a] = await pool.query("SELECT capex_amount, transferred_amount FROM projects WHERE project_code='P001'");
    expect(Number(a[0].capex_amount)).toBe(100.5);
    expect(a[0].transferred_amount).toBeNull(); // 宽表的转资列不再入库

    // 再次导入：金额变化即覆盖（与割接时间"只补空"不同）
    const buf2 = buildPmsBufferWithCutover([
      ['P001', '项目甲', '工程实施阶段', '张三', '2025/9/9', 320, null, 2007500, 888000],
    ]);
    const r2 = await request(app).post('/api/import-pms').attach('file', buf2, 'pms.xlsx');
    expect(r2.status).toBe(200);
    const [b] = await pool.query("SELECT capex_amount FROM projects WHERE project_code='P001'");
    expect(Number(b[0].capex_amount)).toBe(200.75);

    // 取大原则：导入值更小 → 保留库内值
    const buf3 = buildPmsBufferWithCutover([
      ['P001', '项目甲', '工程实施阶段', '张三', '2025/9/9', 320, null, 500000, null],
    ]);
    await request(app).post('/api/import-pms').attach('file', buf3, 'pms.xlsx');
    const [c] = await pool.query("SELECT capex_amount FROM projects WHERE project_code='P001'");
    expect(Number(c[0].capex_amount)).toBe(200.75);
  });

  it('apply 的 moneyRows：阶段未变化的项目也刷新累计资本开支金额', async () => {
    const app = createApp();
    const pool = getPool();
    await pool.query("INSERT INTO persons (name) VALUES ('张三')");
    await pool.query(
      "INSERT INTO projects (project_code, project_name, stage, owner) VALUES ('P100', '项目百', '项目实施阶段', '张三')"
    );
    // apply 不带 stageChanges（用户全部选择"不变更"），只带 moneyRows
    const res = await request(app).post('/api/import-pms/apply').send({
      toInsert: [],
      confirmedUpdates: [],
      moneyRows: [{ projectCode: 'P100', capexAmount: 123.45 }],
    });
    expect(res.status).toBe(200);
    const [r] = await pool.query("SELECT capex_amount FROM projects WHERE project_code='P100'");
    expect(Number(r[0].capex_amount)).toBe(123.45);
  });

  it('新增项目：专业类别取自宽表「二级专业名称」', async () => {
    const app = createApp();
    const pool = getPool();
    await pool.query("INSERT INTO persons (name) VALUES ('张三')");
    const buf = xlsx.write(
      (() => {
        const ws = xlsx.utils.aoa_to_sheet([
          ['项目编码', '项目名称', '项目阶段', '工程管理经理-主', '项目年份', '二级专业名称'],
          ['PN001', '新项目甲', '工程实施阶段', '张三', '2026', '核心网'],
        ]);
        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, ws, 'PMS');
        return wb;
      })(),
      { type: 'buffer', bookType: 'xlsx' }
    );
    const res = await request(app).post('/api/import-pms').attach('file', buf, 'pms.xlsx');
    expect(res.status).toBe(200);
    const [r] = await pool.query("SELECT category_major FROM projects WHERE project_code='PN001'");
    expect(r[0].category_major).toBe('核心网');
  });

  it('新增项目：高置信名称自动填充分类，歧义名称留白', async () => {
    const app = createApp();
    const pool = getPool();
    await pool.query("INSERT INTO persons (name) VALUES ('张三')");
    const mk = (rows) => xlsx.write(
      (() => {
        const ws = xlsx.utils.aoa_to_sheet([
          ['项目编码', '项目名称', '项目阶段', '工程管理经理-主', '项目年份'],
          ...rows,
        ]);
        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, ws, 'PMS');
        return wb;
      })(),
      { type: 'buffer', bookType: 'xlsx' }
    );
    const buf = mk([
      ['PC001', '2026年5G专网UPF扩容工程', '工程实施阶段', '张三', '2026'],
      ['PC002', '2026年网管系统软件开发项目', '工程实施阶段', '张三', '2026'],
      ['PC003', '2026年省中心智算X节点工程', '工程实施阶段', '张三', '2026'],
    ]);
    const res = await request(app).post('/api/import-pms').attach('file', buf, 'pms.xlsx');
    expect(res.status).toBe(200);
    const [rows] = await pool.query(
      "SELECT project_code, category FROM projects WHERE project_code IN ('PC001','PC002','PC003') ORDER BY project_code"
    );
    expect(rows[0].category).toBe('基础能力');
    expect(rows[1].category).toBe('支撑后端');
    expect(rows[2].category).toBeNull(); // 智算 → 留白
  });

  it('新增年份门槛：项目年份早于 2026 不新增；存量项目不受年份限制', async () => {
    const app = createApp();
    const pool = getPool();
    await pool.query("INSERT INTO persons (name) VALUES ('张三')");
    await pool.query("INSERT INTO projects (project_code, project_name, stage, owner) VALUES ('POLD', '存量老项目', '项目实施阶段', '张三')");
    const buf = xlsx.write(
      (() => {
        const ws = xlsx.utils.aoa_to_sheet([
          ['项目编码', '项目名称', '项目阶段', '工程管理经理-主', '项目年份'],
          ['P2025', '老项目新行', '工程实施阶段', '张三', '2025'], // 2025 → 不新增
          ['P2026', '新项目', '工程实施阶段', '张三', '2026'],   // 2026 → 新增
          ['POLD', '存量老项目', '工程验收阶段', '张三', '2023'], // 存量 → 阶段变化仍列出
        ]);
        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, ws, 'PMS');
        return wb;
      })(),
      { type: 'buffer', bookType: 'xlsx' }
    );
    const res = await request(app).post('/api/import-pms/preview').attach('file', buf, 'pms.xlsx');
    expect(res.status).toBe(200);
    expect(res.body.skippedOldYear).toBe(1);
    expect(res.body.toInsert.map((p) => p.projectCode)).toEqual(['P2026']);
    expect(res.body.stageChanges.map((c) => c.projectCode)).toEqual(['POLD']);
  });

  it('割接上线计划完成时间：新增写入，空值补充，已有值不覆盖', async () => {
    const pool = getPool();
    await pool.query(
      "UPDATE projects SET plan_cutover_date = '2026-05-01' WHERE project_code = 'P001'"
    );
    const buf = buildPmsBufferWithCutover([
      // 已有值 → 不覆盖
      ['P001', '已有项目甲', '工程实施阶段', '张三', null, null, '2026/9/30'],
      // 无值 → 补充
      ['P002', '已有项目乙', '勘察设计阶段', '李四', null, null, '2026-10-01'],
      // 新增项目 → 直接写入
      ['P999', '新项目丙', '工程实施阶段', '张三', null, null, new Date(2026, 11, 31)],
    ]);
    const res = await request(createApp())
      .post('/api/import-pms')
      .attach('file', buf, 'pms.xlsx');
    expect(res.status).toBe(200);

    const [p1] = await pool.query("SELECT plan_cutover_date FROM projects WHERE project_code = 'P001'");
    expect(p1[0].plan_cutover_date).toBe('2026-05-01');
    const [p2] = await pool.query("SELECT plan_cutover_date FROM projects WHERE project_code = 'P002'");
    expect(p2[0].plan_cutover_date).toBe('2026-10-01');
    const [p9] = await pool.query("SELECT plan_cutover_date FROM projects WHERE project_code = 'P999'");
    expect(p9[0].plan_cutover_date).toBe('2026-12-31');
  });

  it('已有日期/金额时不被宽表覆盖', async () => {    const pool = getPool();
    await pool.query(
      "UPDATE projects SET approval_date = '2024-01-01', budget_wan = 999 WHERE project_code = 'P002'"
    );
    const buf = buildPmsBuffer([
      ['P002', '已有项目乙', '审计归档阶段', '李四', '2025-06-01', '12,000,000'],
    ]);
    const res = await request(createApp())
      .post('/api/import-pms')
      .attach('file', buf, 'pms.xlsx');
    expect(res.status).toBe(200);
    const [p2] = await pool.query("SELECT approval_date, budget_wan FROM projects WHERE project_code = 'P002'");
    expect(p2[0].approval_date).toBe('2024-01-01');
    expect(Number(p2[0].budget_wan)).toBe(999);
  });

  it('幂等：重复导入第二次全是 unchanged', async () => {
    const buf = buildPmsBuffer([
      ['P002', '已有项目乙', '审计归档阶段', '李四'],
      ['P999', '新项目丙', '工程实施阶段', '张三'],
    ]);
    const app = createApp();
    await request(app).post('/api/import-pms').attach('file', buf, 'pms.xlsx');
    const res2 = await request(app).post('/api/import-pms').attach('file', buf, 'pms.xlsx');
    expect(res2.body.updated).toBe(0);
    expect(res2.body.inserted).toBe(0);
    expect(res2.body.unchanged).toBe(2);
  });

  it('支持上传 zip 压缩包，自动解压其中的 xlsx 导入', async () => {
    const buf = buildPmsZipBuffer([
      ['P001', '已有项目甲', '工程实施阶段', '张三', null, null],
      ['P002', '已有项目乙', '审计归档阶段', '李四', '2025/6/1', '12,000,000'],
      ['P999', '新项目丙', '工程实施阶段', '张三', '2025-01-01', 8000000],
    ]);
    const res = await request(createApp())
      .post('/api/import-pms')
      .attach('file', buf, 'pms.zip');
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);
    expect(res.body.inserted).toBe(1);
    expect(res.body.unchanged).toBe(1);
    expect(res.body.updatedList).toEqual([
      { projectCode: 'P002', projectName: '已有项目乙', manager: '李四', from: '勘察设计阶段', to: '终验归档阶段' },
    ]);
    expect(res.body.insertedList).toEqual([
      { projectCode: 'P999', projectName: '新项目丙', manager: '张三' },
    ]);
  });

  it('zip 中无 xlsx 返回 400', async () => {
    const zip = new AdmZip();
    zip.addFile('readme.txt', Buffer.from('hello'));
    const res = await request(createApp())
      .post('/api/import-pms')
      .attach('file', zip.toBuffer(), 'empty.zip');
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('ZIP');
  });

  it('preview 返回待新增和阶段变化列表', async () => {
    const buf = buildPmsBuffer([
      ['P001', '已有项目甲', '工程实施阶段', '张三', null, null],
      ['P002', '已有项目乙', '审计归档阶段', '李四', '2025/6/1', '12,000,000'],
      ['P999', '新项目丙', '工程实施阶段', '张三', '2025-01-01', 8000000],
      ['P998', '外人项目', '工程实施阶段', '王五', '2025-01-01', 1000000],
      ['P997', '立项项目', '立项阶段', '张三', '2025-01-01', 1000000],
    ]);
    const res = await request(createApp())
      .post('/api/import-pms/preview')
      .attach('file', buf, 'pms.xlsx');
    expect(res.status).toBe(200);
    expect(res.body.toInsert).toHaveLength(1);
    expect(res.body.toInsert[0].projectCode).toBe('P999');
    expect(res.body.stageChanges).toHaveLength(1);
    expect(res.body.stageChanges[0]).toMatchObject({
      projectCode: 'P002',
      projectName: '已有项目乙',
      manager: '李四',
      from: '勘察设计阶段',
      to: '终验归档阶段',
      hasFill: true,
    });
    expect(res.body.unchanged).toBe(1);
    expect(res.body.skippedNoPerson).toBe(1);
    expect(res.body.skippedStage).toBe(1);
  });

  it('apply 只更新用户确认的阶段变化；未确认的不更新', async () => {
    const app = createApp();
    const preview = await request(app)
      .post('/api/import-pms/preview')
      .attach(
        'file',
        buildPmsBuffer([
          ['P001', '已有项目甲', '工程实施阶段', '张三', null, null],
          ['P002', '已有项目乙', '审计归档阶段', '李四', '2025/6/1', '12,000,000'],
          ['P999', '新项目丙', '工程实施阶段', '张三', '2025-01-01', 8000000],
        ]),
        'pms.xlsx'
      );

    // 只确认 P002 的阶段变化，P001 不变更
    const apply = await request(app)
      .post('/api/import-pms/apply')
      .send({
        toInsert: preview.body.toInsert,
        confirmedUpdates: preview.body.stageChanges.filter((u) => u.projectCode === 'P002'),
      });
    expect(apply.status).toBe(200);
    expect(apply.body.updated).toBe(1);
    expect(apply.body.inserted).toBe(1);

    const pool = getPool();
    const [p1] = await pool.query("SELECT stage FROM projects WHERE project_code = 'P001'");
    expect(p1[0].stage).toBe('项目实施阶段');
    const [p2] = await pool.query("SELECT stage, approval_date, budget_wan FROM projects WHERE project_code = 'P002'");
    expect(p2[0].stage).toBe('终验归档阶段');
    expect(p2[0].approval_date).toBe('2025-06-01');
    expect(Number(p2[0].budget_wan)).toBe(1200);
  });

  it('preview 对缺失日期/金额但阶段不变的项目标记 onlyFill', async () => {
    const pool = getPool();
    await pool.query(
      "INSERT INTO projects (project_code, project_name, stage, owner) VALUES ('P003', '已有项目丙', '项目实施阶段', '张三')"
    );
    const res = await request(createApp())
      .post('/api/import-pms/preview')
      .attach(
        'file',
        buildPmsBuffer([['P003', '已有项目丙', '工程实施阶段', '张三', '2025-03-01', 5000000]]),
        'pms.xlsx'
      );
    expect(res.status).toBe(200);
    expect(res.body.stageChanges).toHaveLength(1);
    expect(res.body.stageChanges[0].onlyFill).toBe(true);
    expect(res.body.stageChanges[0].hasFill).toBe(true);
    expect(res.body.unchanged).toBe(0);
  });

  it('项目状态=已取消：库里已有的列入待删除，不存在的不入库', async () => {
    const pool = getPool();
    await pool.query(
      `INSERT INTO weekly_progress (project_code, report_date, progress) VALUES ('P001', '2026-08-14', '老进展')`
    );
    const buf = buildPmsBufferWithStatus([
      ['P001', '已有项目甲', '工程实施阶段', '张三', '2026', '已取消'],
      ['P002', '已有项目乙', '勘察设计阶段', '李四', '2026', '正常/未变更'],
      ['P999', '新项目丙', '工程实施阶段', '张三', '2026', '已取消'],
    ]);
    const res = await request(createApp())
      .post('/api/import-pms/preview')
      .attach('file', buf, 'pms.xlsx');
    expect(res.status).toBe(200);
    expect(res.body.toDelete).toEqual([
      { projectCode: 'P001', projectName: '已有项目甲', manager: '张三', stage: '项目实施阶段' },
    ]);
    expect(res.body.cancelledNotInDb).toBe(1);
    // 已取消的行不参与新增/阶段变化
    expect(res.body.toInsert).toHaveLength(0);
    expect(res.body.stageChanges).toHaveLength(0);
    expect(res.body.unchanged).toBe(1);
    // 预览阶段不落库
    const [p1] = await pool.query("SELECT 1 AS x FROM projects WHERE project_code = 'P001'");
    expect(p1).toHaveLength(1);
  });

  it('apply 按 toDelete 删除项目并清理周进展/关注进展', async () => {
    const pool = getPool();
    await pool.query(
      `INSERT INTO weekly_progress (project_code, report_date, progress) VALUES ('P001', '2026-08-14', '老进展')`
    );
    await pool.query("INSERT INTO watched_projects (project_code) VALUES ('P001')");
    await pool.query(
      `INSERT INTO watch_progress (project_code, report_date, detail) VALUES ('P001', '2026-08-14', '关注进展')`
    );
    await pool.query(
      `INSERT INTO project_contacts (project_code, name) VALUES ('P001', '联系人甲')`
    );
    const res = await request(createApp()).post('/api/import-pms/apply').send({
      toInsert: [],
      confirmedUpdates: [],
      toDelete: [{ projectCode: 'P001', projectName: '已有项目甲', manager: '张三', stage: '项目实施阶段' }],
    });
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(1);
    expect(res.body.deletedList).toEqual([
      { projectCode: 'P001', projectName: '已有项目甲', manager: '张三', stage: '项目实施阶段' },
    ]);
    const [p] = await pool.query("SELECT 1 AS x FROM projects WHERE project_code = 'P001'");
    expect(p).toHaveLength(0);
    const [wp] = await pool.query("SELECT 1 AS x FROM weekly_progress WHERE project_code = 'P001'");
    expect(wp).toHaveLength(0);
    const [w] = await pool.query("SELECT 1 AS x FROM watched_projects WHERE project_code = 'P001'");
    expect(w).toHaveLength(0);
    const [wpr] = await pool.query("SELECT 1 AS x FROM watch_progress WHERE project_code = 'P001'");
    expect(wpr).toHaveLength(0);
    const [c] = await pool.query("SELECT 1 AS x FROM project_contacts WHERE project_code = 'P001'");
    expect(c).toHaveLength(0);
    // 另一项目不受影响
    const [p2] = await pool.query("SELECT 1 AS x FROM projects WHERE project_code = 'P002'");
    expect(p2).toHaveLength(1);
  });

  it('一键导入接口：已取消项目从库中删除，且不再入库', async () => {
    const buf = buildPmsBufferWithStatus([
      ['P001', '已有项目甲', '工程实施阶段', '张三', '2026', '已取消'],
      ['P002', '已有项目乙', '审计归档阶段', '李四', '2026', '变更中'],
      ['P999', '新项目丙', '工程实施阶段', '张三', '2026', '已取消'],
    ]);
    const res = await request(createApp()).post('/api/import-pms').attach('file', buf, 'pms.xlsx');
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(1);
    expect(res.body.deletedList).toEqual([
      { projectCode: 'P001', projectName: '已有项目甲', manager: '张三', stage: '项目实施阶段' },
    ]);
    expect(res.body.inserted).toBe(0);
    expect(res.body.updated).toBe(1);
    const pool = getPool();
    const [p1] = await pool.query("SELECT 1 AS x FROM projects WHERE project_code = 'P001'");
    expect(p1).toHaveLength(0);
    const [p9] = await pool.query("SELECT 1 AS x FROM projects WHERE project_code = 'P999'");
    expect(p9).toHaveLength(0);
    const [p2] = await pool.query("SELECT stage FROM projects WHERE project_code = 'P002'");
    expect(p2[0].stage).toBe('终验归档阶段');
  });

  it('缺文件 400；缺关键列 400', async () => {
    const app = createApp();
    const noFile = await request(app).post('/api/import-pms');
    expect(noFile.status).toBe(400);
    const badBuf = xlsx.write(
      (() => {
        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet([['项目编码', '其他列']]), 'x');
        return wb;
      })(),
      { type: 'buffer', bookType: 'xlsx' }
    );
    const bad = await request(app).post('/api/import-pms').attach('file', badBuf, 'x.xlsx');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain('项目阶段');
  });
});
