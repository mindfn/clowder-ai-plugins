import { createRsi } from './backend.js';
import type { OwnerContext, RsiHost, ToolContext } from './types.js';

export default {
  create() {
    return {
      start(host: RsiHost) {
        const handle = createRsi(host);
        return {
          actions: {
            'rsi.view': (input: unknown, _native?: unknown, context?: OwnerContext) =>
              handle.view(input, context?.pluginInstanceId === host.pluginInstanceId ? context : undefined),
            'rsi.act': (input: unknown, _native?: unknown, context?: OwnerContext) =>
              handle.act(input, context?.pluginInstanceId === host.pluginInstanceId ? context : undefined),
            'rsi.task': (input: unknown, ctx?: ToolContext) => handle.tool('rsi.task', input, ctx),
            'rsi.submit': (input: unknown, ctx?: ToolContext) => handle.tool('rsi.submit', input, ctx),
            'rsi.executor': (input: unknown, ctx?: ToolContext) => handle.tool('rsi.executor', input, ctx),
            'rsi.version': (input: unknown, ctx?: ToolContext) => handle.tool('rsi.version', input, ctx),
            'rsi.conclude': (input: unknown, ctx?: ToolContext) => handle.tool('rsi.conclude', input, ctx),
            'rsi.propose': (input: unknown, ctx?: ToolContext) => handle.tool('rsi.propose', input, ctx),
            'rsi.status': (input: unknown, ctx?: ToolContext) => handle.tool('rsi.status', input, ctx),
            'rsi.operate': (input: unknown, ctx?: ToolContext) => handle.tool('rsi.operate', input, ctx),
            'rsi.explore': (input: unknown, ctx?: ToolContext) => handle.tool('rsi.explore', input, ctx),
            'rsi.export': (input: unknown, ctx?: ToolContext) => handle.tool('rsi.export', input, ctx),
            'rsi.tick': () => handle.tick(),
            'rsi.delivery': (input: unknown) => handle.deliver(input),
          },
          webhook: {
            async handle({ contributionId, request }: { contributionId: string; request: unknown }) {
              if (contributionId !== 'rsi-export-mcp') throw new Error('Undeclared RSI webhook');
              return handle.exportWebhook(request);
            },
          },
          deliver: handle.deliver,
          stop: handle.stop,
        };
      },
    };
  },
};
