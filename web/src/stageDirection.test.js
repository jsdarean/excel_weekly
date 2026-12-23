import { describe, it, expect } from 'vitest';
import { stageDirection } from './stageDirection.js';

describe('stageDirection', () => {
  it('逐级正向为 forward', () => {
    expect(stageDirection('勘察设计阶段', '项目实施阶段')).toBe('forward');
    expect(stageDirection('项目实施阶段', '工程验收阶段')).toBe('forward');
    expect(stageDirection('工程验收阶段', '终验归档阶段')).toBe('forward');
  });
  it('跳级仍属正向（forward）', () => {
    expect(stageDirection('勘察设计阶段', '工程验收阶段')).toBe('forward');
    expect(stageDirection('勘察设计阶段', '终验归档阶段')).toBe('forward');
    expect(stageDirection('项目实施阶段', '终验归档阶段')).toBe('forward');
  });
  it('逆向为 backward', () => {
    expect(stageDirection('项目实施阶段', '勘察设计阶段')).toBe('backward');
    expect(stageDirection('终验归档阶段', '工程验收阶段')).toBe('backward');
    expect(stageDirection('终验归档阶段', '勘察设计阶段')).toBe('backward');
  });
  it('相同或未知阶段为 same', () => {
    expect(stageDirection('项目实施阶段', '项目实施阶段')).toBe('same');
    expect(stageDirection('', '项目实施阶段')).toBe('same');
  });
});
