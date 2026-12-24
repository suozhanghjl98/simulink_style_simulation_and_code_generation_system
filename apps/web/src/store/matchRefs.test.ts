import { describe, expect, it } from 'vitest';
import type { ModelDocument, SubsystemDef } from '@ode/contracts';
import { emptyModelDocument } from './index';
import { collectMatchRefs, type MatchRef } from './matchRefs';

const FRAME_A: MatchRef['stack'][number] = { definitionId: 'def_child', instanceId: 'subA' };
const FRAME_B: MatchRef['stack'][number] = { definitionId: 'def_child', instanceId: 'subB' };
const FRAME_A_INNER: MatchRef['stack'][number] = {
  definitionId: 'def_inner',
  instanceId: 'child_inner',
};
const FRAME_B_INNER: MatchRef['stack'][number] = {
  definitionId: 'def_inner',
  instanceId: 'child_inner',
};
const FRAME_OTHER: MatchRef['stack'][number] = {
  definitionId: 'def_other',
  instanceId: 'subOther',
};

function modelWithMatches(): ModelDocument {
  const base = emptyModelDocument();
  const childDef: SubsystemDef = {
    blocks: [
      { id: 'f_r', type: 'From', params: { tag: 'r' } },
      { id: 'f_g', type: 'From', params: { tag: 'g' } },
      { id: 'g_local', type: 'Goto', params: { tag: 'x', scope: 'local' } },
      { id: 'f_x', type: 'From', params: { tag: 'x' } },
      { id: 'child_inner', type: 'Subsystem', params: { definition: 'def_inner' } },
      { id: 'sr_child', type: 'SignalRead', params: { name: 'shared' } },
      { id: 'sr_multi_child', type: 'SignalRead', params: { name: 'multi' } },
      { id: 'sw_multi_child', type: 'SignalWrite', params: { name: 'multi' } },
    ],
    lines: [],
  };
  const innerDef: SubsystemDef = {
    blocks: [
      { id: 'g_shadow', type: 'Goto', params: { tag: 'r', scope: 'local' } },
      { id: 'f_shadow', type: 'From', params: { tag: 'r' } },
      { id: 'f_g_inner', type: 'From', params: { tag: 'g' } },
      { id: 'f_x_inner', type: 'From', params: { tag: 'x' } },
      { id: 'sr_inner', type: 'SignalRead', params: { name: 'shared' } },
    ],
    lines: [],
  };
  const otherDef: SubsystemDef = {
    blocks: [
      { id: 'f_r_other', type: 'From', params: { tag: 'r' } },
      { id: 'f_g_other', type: 'From', params: { tag: 'g' } },
      { id: 'sr_other', type: 'SignalRead', params: { name: 'shared' } },
      { id: 'sw_multi_other', type: 'SignalWrite', params: { name: 'multi' } },
    ],
    lines: [],
  };
  return {
    ...base,
    semantic: {
      ...base.semantic,
      blocks: [
        { id: 'g_root', type: 'Goto', params: { tag: 'r', scope: 'local' } },
        { id: 'g_global', type: 'Goto', params: { tag: 'g', scope: 'global' } },
        { id: 'subA', type: 'Subsystem', params: { definition: 'def_child' } },
        { id: 'subB', type: 'Subsystem', params: { definition: 'def_child' } },
        { id: 'subOther', type: 'Subsystem', params: { definition: 'def_other' } },
        { id: 'sr_root', type: 'SignalRead', params: { name: 'shared' } },
        { id: 'sw_root', type: 'SignalWrite', params: { name: 'shared' } },
        { id: 'g_empty', type: 'Goto', params: { tag: '   ', scope: 'local' } },
        { id: 'f_empty', type: 'From', params: { tag: '  ' } },
        { id: 'sw_empty', type: 'SignalWrite', params: { name: '  ' } },
      ],
      lines: [],
      subsystems: {
        def_child: childDef,
        def_inner: innerDef,
        def_other: otherDef,
      },
    },
  };
}

describe('collectMatchRefs：Goto / From 作用域匹配', () => {
  it('局部 Goto 匹配本实例与下级 From，内层同名局部 Goto 遮蔽的 From 不列入', () => {
    const doc = modelWithMatches();
    expect(
      collectMatchRefs(doc, { kind: 'Goto', blockId: 'g_root', stack: [] }),
    ).toEqual({
      kind: 'Goto',
      title: '匹配的 From',
      items: [
        { blockId: 'f_r', stack: [FRAME_A] },
        { blockId: 'f_r', stack: [FRAME_B] },
        { blockId: 'f_r_other', stack: [FRAME_OTHER] },
      ],
    });
    expect(
      collectMatchRefs(doc, { kind: 'Goto', blockId: 'g_shadow', stack: [FRAME_A, FRAME_A_INNER] })
        .items,
    ).toEqual([{ blockId: 'f_shadow', stack: [FRAME_A, FRAME_A_INNER] }]);
  });

  it('全局 Goto 匹配所有未被局部同名 tag 遮蔽的 From', () => {
    const doc = modelWithMatches();
    expect(
      collectMatchRefs(doc, { kind: 'Goto', blockId: 'g_global', stack: [] }).items,
    ).toEqual([
      { blockId: 'f_g', stack: [FRAME_A] },
      { blockId: 'f_g_inner', stack: [FRAME_A, FRAME_A_INNER] },
      { blockId: 'f_g', stack: [FRAME_B] },
      { blockId: 'f_g_inner', stack: [FRAME_B, FRAME_B_INNER] },
      { blockId: 'f_g_other', stack: [FRAME_OTHER] },
    ]);
  });

  it('多实例消歧：同一子模块定义的局部 Goto 仅匹配所属实例路径及其下级', () => {
    const doc = modelWithMatches();
    expect(
      collectMatchRefs(doc, { kind: 'Goto', blockId: 'g_local', stack: [FRAME_A] }).items,
    ).toEqual([
      { blockId: 'f_x', stack: [FRAME_A] },
      { blockId: 'f_x_inner', stack: [FRAME_A, FRAME_A_INNER] },
    ]);
    expect(
      collectMatchRefs(doc, { kind: 'Goto', blockId: 'g_local', stack: [FRAME_B] }).items,
    ).toEqual([
      { blockId: 'f_x', stack: [FRAME_B] },
      { blockId: 'f_x_inner', stack: [FRAME_B, FRAME_B_INNER] },
    ]);
  });

  it('From 返回唯一实际解析到的 Goto（局部遮蔽优先，其次外层局部，最后全局）', () => {
    const doc = modelWithMatches();
    expect(
      collectMatchRefs(doc, {
        kind: 'From',
        blockId: 'f_shadow',
        stack: [FRAME_A, FRAME_A_INNER],
      }),
    ).toEqual({
      kind: 'From',
      title: '匹配的 Goto',
      items: [{ blockId: 'g_shadow', stack: [FRAME_A, FRAME_A_INNER] }],
    });
    expect(
      collectMatchRefs(doc, {
        kind: 'From',
        blockId: 'f_x_inner',
        stack: [FRAME_B, FRAME_B_INNER],
      }).items,
    ).toEqual([{ blockId: 'g_local', stack: [FRAME_B] }]);
    expect(
      collectMatchRefs(doc, { kind: 'From', blockId: 'f_r', stack: [FRAME_A] }).items,
    ).toEqual([{ blockId: 'g_root', stack: [] }]);
    expect(
      collectMatchRefs(doc, {
        kind: 'From',
        blockId: 'f_g_inner',
        stack: [FRAME_A, FRAME_A_INNER],
      }).items,
    ).toEqual([{ blockId: 'g_global', stack: [] }]);
  });

  it('tag 为空串或缺失时返回空 items，title 仍按 kind 固定', () => {
    const doc = modelWithMatches();
    expect(collectMatchRefs(doc, { kind: 'Goto', blockId: 'g_empty', stack: [] })).toEqual({
      kind: 'Goto',
      title: '匹配的 From',
      items: [],
    });
    expect(collectMatchRefs(doc, { kind: 'From', blockId: 'f_empty', stack: [] })).toEqual({
      kind: 'From',
      title: '匹配的 Goto',
      items: [],
    });
    expect(
      collectMatchRefs(doc, { kind: 'Goto', blockId: 'not_found', stack: [] }).title,
    ).toBe('匹配的 From');
  });

  it('target.stack 无效时保守回退到按 scopeId 查找', () => {
    const doc = modelWithMatches();
    const missing = collectMatchRefs(doc, {
      kind: 'From',
      blockId: 'f_g',
      stack: [{ definitionId: 'def_missing', instanceId: 'sub_missing' }],
    });
    expect(missing.title).toBe('匹配的 Goto');
    expect(missing.items.map((item) => item.blockId)).toEqual(['g_global']);

    const ghostInstance = collectMatchRefs(doc, {
      kind: 'From',
      blockId: 'f_x',
      stack: [{ definitionId: 'def_child', instanceId: 'ghost' }],
    });
    expect(ghostInstance.items.map((item) => item.blockId)).toEqual(['g_local']);
  });
});

describe('collectMatchRefs：SignalWrite / SignalRead 全局配对', () => {
  it('SignalWrite 列出整份文档所有同名 SignalRead（含各实例栈）', () => {
    const doc = modelWithMatches();
    expect(
      collectMatchRefs(doc, { kind: 'SignalWrite', blockId: 'sw_root', stack: [] }),
    ).toEqual({
      kind: 'SignalWrite',
      title: '匹配的 Signal Read',
      items: [
        { blockId: 'sr_root', stack: [] },
        { blockId: 'sr_child', stack: [FRAME_A] },
        { blockId: 'sr_inner', stack: [FRAME_A, FRAME_A_INNER] },
        { blockId: 'sr_child', stack: [FRAME_B] },
        { blockId: 'sr_inner', stack: [FRAME_B, FRAME_B_INNER] },
        { blockId: 'sr_other', stack: [FRAME_OTHER] },
      ],
    });
  });

  it('SignalRead 如实列出全部同名 SignalWrite（多写者不去重）', () => {
    const doc = modelWithMatches();
    expect(
      collectMatchRefs(doc, {
        kind: 'SignalRead',
        blockId: 'sr_multi_child',
        stack: [FRAME_A],
      }),
    ).toEqual({
      kind: 'SignalRead',
      title: '匹配的 Signal Write',
      items: [
        { blockId: 'sw_multi_child', stack: [FRAME_A] },
        { blockId: 'sw_multi_child', stack: [FRAME_B] },
        { blockId: 'sw_multi_other', stack: [FRAME_OTHER] },
      ],
    });
    expect(
      collectMatchRefs(doc, {
        kind: 'SignalWrite',
        blockId: 'sw_multi_other',
        stack: [FRAME_OTHER],
      }).items,
    ).toEqual([
      { blockId: 'sr_multi_child', stack: [FRAME_A] },
      { blockId: 'sr_multi_child', stack: [FRAME_B] },
    ]);
  });

  it('name 为空串或缺失时返回空 items，title 仍按 kind 固定', () => {
    const doc = modelWithMatches();
    expect(collectMatchRefs(doc, { kind: 'SignalWrite', blockId: 'sw_empty', stack: [] })).toEqual({
      kind: 'SignalWrite',
      title: '匹配的 Signal Read',
      items: [],
    });
    expect(
      collectMatchRefs(doc, { kind: 'SignalRead', blockId: 'not_found', stack: [] }),
    ).toEqual({
      kind: 'SignalRead',
      title: '匹配的 Signal Write',
      items: [],
    });
  });
});
