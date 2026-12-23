// PMS 阶段变化方向：勘察设计 → 项目实施 → 工程验收 → 终验归档 为正向（允许跳级），反之为逆向
const STAGE_ORDER = {
  勘察设计阶段: 0,
  项目实施阶段: 1,
  工程验收阶段: 2,
  终验归档阶段: 3,
};

// 返回 'forward'（正向，含跳级）/ 'backward'（逆向）/ 'same'（无变化）
export function stageDirection(from, to) {
  const a = STAGE_ORDER[from];
  const b = STAGE_ORDER[to];
  if (a === undefined || b === undefined) return 'same';
  if (b > a) return 'forward';
  if (b < a) return 'backward';
  return 'same';
}
