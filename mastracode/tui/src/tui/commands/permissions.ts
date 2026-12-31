import type { SlashCommandContext } from './types.js';

const validCategories = ['read', 'edit', 'execute', 'mcp'];

export async function handlePermissionsCommand(ctx: SlashCommandContext, args: string[]): Promise<void> {
  if (args[0] === 'set' && args.length >= 3) {
    const category = args[1] as any;
    const policy = args[2] as any;
    const validPolicies = ['allow', 'ask', 'deny'];
    if (!validCategories.includes(category)) {
      ctx.showInfo(`Invalid category: ${category}. Must be one of: ${validCategories.join(', ')}`);
      return;
    }
    if (!validPolicies.includes(policy)) {
      ctx.showInfo(`Invalid policy: ${policy}. Must be one of: ${validPolicies.join(', ')}`);
      return;
    }
    await ctx.state.session.permissions.setForCategory({ category, policy });
    ctx.showInfo(`Set ${category} policy to: ${policy}`);
    return;
  }
  if (args[0] === 'revoke' && args.length >= 2) {
    const category = args[1] as any;
    if (!validCategories.includes(category)) {
      ctx.showInfo(`Invalid category: ${category}. Must be one of: ${validCategories.join(', ')}`);
      return;
    }
    let revoked: boolean;
    try {
      revoked = await ctx.state.session.revokeCategoryGrant(category);
    } catch (error) {
      ctx.showError(
        `Could not revoke "always allow" for ${category}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    ctx.showInfo(
      revoked
        ? `Revoked "always allow" for ${category} on this thread.`
        : `No "always allow" grant for ${category} on this thread.`,
    );
    return;
  }
  await showPermissions(ctx);
}

async function showPermissions(ctx: SlashCommandContext): Promise<void> {
  const { TOOL_CATEGORIES, getToolsForCategory } = await import('@mastra/code-sdk/permissions');
  const rules = ctx.state.session.permissions.getRules();
  const grants = ctx.state.session.getGrants();
  const isYolo = (ctx.state.session.state.get() as any)?.yolo === true;

  const lines: string[] = [];
  lines.push('Tool Approval Permissions');
  lines.push('─'.repeat(40));

  if (isYolo) {
    lines.push('');
    lines.push('⚡ YOLO mode is ON — all tools are auto-approved');
    lines.push('  Use /yolo to toggle off');
  }

  lines.push('');
  lines.push('Category Policies:');
  for (const [cat, meta] of Object.entries(TOOL_CATEGORIES)) {
    const policy = rules.categories[cat as keyof typeof rules.categories] || 'ask';
    const sessionGranted = grants.categories.includes(cat as any);
    const tools = getToolsForCategory(cat as any);
    const status = sessionGranted ? `${policy} (always allow)` : policy;
    lines.push(`  ${meta.label.padEnd(12)} ${status.padEnd(16)} tools: ${tools.join(', ')}`);
  }

  if (Object.keys(rules.tools).length > 0) {
    lines.push('');
    lines.push('Per-tool Overrides:');
    for (const [tool, policy] of Object.entries(rules.tools)) {
      lines.push(`  ${tool.padEnd(24)} ${policy}`);
    }
  }

  if (grants.categories.length > 0) {
    lines.push('');
    lines.push('Always Allowed on This Thread (until revoked or /yolo is turned off on this thread):');
    lines.push(`  Categories: ${grants.categories.join(', ')}`);
  }
  if (grants.tools.length > 0) {
    lines.push('');
    lines.push('Session Tool Grants (reset on restart):');
    lines.push(`  Tools: ${grants.tools.join(', ')}`);
  }

  lines.push('');
  lines.push('Commands:');
  lines.push('  /permissions set <category> <allow|ask|deny>');
  lines.push('  /permissions revoke <category> — undo "always allow" for this thread');
  lines.push('  /yolo — toggle auto-approve all tools');

  ctx.showInfo(lines.join('\n'));
}
