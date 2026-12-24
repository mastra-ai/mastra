/** The error a model gets back for a call that was not run because its arguments were unusable. */
export function formatInvalidToolArgsMessage(toolName: string, argsParseError?: string): string {
  const reason = argsParseError ? ` (${argsParseError})` : '';
  return (
    `Tool "${toolName}" received invalid arguments — the provided JSON could not be parsed${reason}. ` +
    'The tool was not run. If this call shows `{}` as its arguments, that is a placeholder, not what you sent. ' +
    'Please provide valid JSON arguments.'
  );
}
