// Shared by the mobile paste form and the active-tab extension. Only return allowlisted quota fields.
globalThis.museReadNumbers = (input) => {
  const text = String(input).normalize('NFKC').replace(/\s+/g, ' ').trim();
  const sections = text.split(/额外(?:的)?(?:使用)?额度|additional (?:usage|allowance)/i);
  if (sections.length > 2) return;
  const pct = (s) => {
    const m = s.match(/已使用?\s*(\d+(?:\.\d+)?)\s*%/i) ?? s.match(/(\d+(?:\.\d+)?)\s*%\s*used/i);
    if (m && Number(m[1]) <= 100) return Number(m[1]);
  };
  const out = {};
  const week = sections[0];
  if (/周限额|每周额度|weekly\s*(?:limit|quota)/i.test(week)) {
    const reset = week.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
    if (reset) out.weeklyResetLabel = Number(reset[1]) + '月' + Number(reset[2]) + '日';
    if (/免费版|\bfree\b/i.test(week)) out.freePlan = true;
    out.weeklyUsedPercent = pct(week);
  }
  const extra = sections[1] ?? text;
  const left =
    extra.match(/剩余\s*([\d,]+(?:\.\d+)?)\s*([万亿KMB])?\s*(?:个)?\s*(?:词元|令牌|tokens?)/i) ??
    extra.match(/([\d,]+(?:\.\d+)?)\s*([KMB])?\s*tokens?\s*(?:left|remaining)/i);
  if (left && /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(left[1])) {
    const unit = left[2]?.toUpperCase();
    const n = Number(left[1].replaceAll(',', '')) * ({ 万: 1e4, 亿: 1e8, K: 1e3, M: 1e6, B: 1e9 }[unit] ?? 1);
    if (Number.isSafeInteger(Math.round(n)) && Math.abs(n - Math.round(n)) < 0.0001) {
      out.remainingTokens = Math.round(n);
      out.approximate = !!unit;
    }
  }
  if (sections[1] || (!/周限额|每周额度|weekly/i.test(text) && left)) out.extraUsedPercent = pct(extra);
  if (/从不过期|永不过期|never expires/i.test(extra)) out.neverExpires = true;
  if (out.weeklyUsedPercent != null || out.extraUsedPercent != null || out.remainingTokens != null) return out;
};
