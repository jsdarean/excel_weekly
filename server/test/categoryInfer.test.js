import { describe, it, expect } from 'vitest';
import { inferCategory } from '../src/categoryInfer.js';

describe('inferCategory（PMS 新增项目分类推断）', () => {
  it('基础能力关键词单独命中 → 基础能力', () => {
    expect(inferCategory('2026年5G专网UPF扩容工程')).toBe('基础能力');
    expect(inferCategory('CMNET城域网扩容项目')).toBe('基础能力');
    expect(inferCategory('核心网九期工程_江苏节点')).toBe('基础能力');
  });
  it('支撑关键词单独命中 → 支撑后端', () => {
    expect(inferCategory('2026年网管系统软件开发项目')).toBe('支撑后端');
    expect(inferCategory('数据安全运营管理平台二期')).toBe('支撑后端');
  });
  it('智算/算力一律留白（变现方向人工判断）', () => {
    expect(inferCategory('2026年省中心智算X节点工程')).toBeNull();
    expect(inferCategory('2025年算力集群服务项目')).toBeNull();
  });
  it('两族都命中或都不命中 → 留白', () => {
    expect(inferCategory('核心网管控平台工程')).toBeNull(); // 核心网+平台
    expect(inferCategory('某某一期工程')).toBeNull();
    expect(inferCategory('')).toBeNull();
    expect(inferCategory(null)).toBeNull();
  });
});
