export const EXPORT_TOOL = {
  name: 'rsi_export',
  method: 'rsi.export',
  description: '只读导出获准发布的 RSI v1 周期、探索登记或增量索引。每次指定完整评估项 ID 及一个选择器，调用需独立导出授权。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['schemaVersion', 'objectiveId'],
    properties: {
      schemaVersion: { const: 1 }, objectiveId: { type: 'string', minLength: 1 },
      cycle: { type: 'integer', minimum: 1 }, explorationId: { type: 'string', minLength: 1 },
      index: { type: 'object', additionalProperties: false, properties: { sinceRevision: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } } },
    },
  },
};
