// 新增项目分类推断（仅 PMS 导入新增时调用；存量项目不改动）
// 规则：只填高置信——歧义词（智算/算力，变现方向需人工判断）一律留白；
// 基础/支撑词只命中一族才填，两边都沾或都不沾留白。回测覆盖率约 70%、准确率约 97%。
const AMBIGUOUS = ['智算', '算力'];
const BASE_KEYWORDS = ['专网', 'UPF', '核心网', 'CMNET', '承载', 'IDC', '传输', '路由'];
const SUPPORT_KEYWORDS = ['软件开发', '系统', '平台', '安全', '网管', '运营', '支撑'];

export function inferCategory(projectName) {
  const n = String(projectName ?? '');
  if (!n) return null;
  if (AMBIGUOUS.some((k) => n.includes(k))) return null;
  const hitBase = BASE_KEYWORDS.some((k) => n.includes(k));
  const hitSupport = SUPPORT_KEYWORDS.some((k) => n.includes(k));
  if (hitBase && !hitSupport) return '基础能力';
  if (hitSupport && !hitBase) return '支撑后端';
  return null;
}
