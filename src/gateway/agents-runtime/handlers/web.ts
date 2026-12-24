import { executeShoppingSearchProducts } from './../../../tools/web';
import type { createWorkspaceHelpers } from '../workspace-helpers';

export interface handleWebToolContext extends ReturnType<typeof createWorkspaceHelpers> {
 name: string;
 args: Parameters<typeof import('../subagent-executor').executeTool>[1];
 workspacePath: string;
 deps: import('../subagent-executor').ExecuteToolDeps;
 sessionId: string;
 __dirname: string;
}
export async function handleWebTool(ctx: handleWebToolContext): Promise<Awaited<ReturnType<typeof import('../subagent-executor').executeTool>>> {
 const { name, args, workspacePath, deps, sessionId, __dirname } = ctx;
 switch (name) {

      case 'shopping_search_products': {
        const tr = await executeShoppingSearchProducts({
          query: args.query || '',
          merchant: args.merchant != null ? String(args.merchant) : undefined,
          max_results: args.max_results != null ? Number(args.max_results) : undefined,
          provider: args.provider != null ? String(args.provider).toLowerCase() as any : undefined,
          include_metadata: typeof args.include_metadata === 'boolean' ? args.include_metadata : undefined,
          include_images: typeof args.include_images === 'boolean' ? args.include_images : undefined,
          metadata_timeout_ms: args.metadata_timeout_ms != null ? Number(args.metadata_timeout_ms) : undefined,
          image_timeout_ms: args.image_timeout_ms != null ? Number(args.image_timeout_ms) : undefined,
        }) as any;
        return {
          name,
          args,
          result: tr?.stdout || tr?.error || JSON.stringify(tr || {}),
          error: tr?.success === false,
          data: tr?.data,
          extra: tr?.extra,
        };
      }
 }
 throw new Error(`Unsupported web tool: ${name}`);
}
