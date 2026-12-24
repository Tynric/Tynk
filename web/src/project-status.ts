export function projectStatusRequest(lead: string): string {
  return `@${lead} 请根据群聊、任务和已有产物更新项目进展。回复以 [STATUS] 开头，使用五个 Markdown 二级标题：当前目标、已完成、进行中、下一步、阻塞点。完成项写明可核对的结果，未验证的内容注明待核实。「进行中／阻塞点」请一项一行，格式为「事项｜负责人：姓名｜更新：带时区的 ISO 时间｜等谁：姓名或无｜截止：带时区的 ISO 时间或未定」，不清楚的字段标未定。若可调用 write_artifact，也可把同样内容保存为「项目状态.md」。`;
}
