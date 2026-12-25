/**
 * For a handler that finishes its work by running another tool by name.
 *
 * The executor imports the handlers, so a handler importing the executor back
 * made both depend on load order. This resolves it at call time instead; the
 * call still goes through every policy and approval check in executeTool.
 */
export const executeTool: typeof import('./subagent-executor')['executeTool'] = (...args) => {
  const executor = require('./subagent-executor') as typeof import('./subagent-executor');
  return executor.executeTool(...args);
};