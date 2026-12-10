export const executions = ['default', 'auto-edit', 'yolo'];

export function allowedExecutions(maximum = 'yolo') {
  return executions.slice(0, executions.indexOf(maximum) + 1);
}
