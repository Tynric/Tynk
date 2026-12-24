// Never publish a partially streamed internal tool call as an assistant answer.
export function incompleteCommand(text: string) {
  const value = text.trim().replace(/^`{3}(?:json)?\s*/i, '');
  if (/^TYNK-(?:H(?:I(?:S(?:T-?)?)?)?)?[a-f0-9]{0,8}$/i.test(value)) return true;
  const command = /^TYNK-(?:HIST-)?[a-f0-9]{8}\s+([\s\S]*)$/i.exec(value);
  if (!command) return false;
  try {
    JSON.parse(command[1]);
    return false;
  } catch {
    return true;
  }
}
