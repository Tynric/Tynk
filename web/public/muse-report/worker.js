// Generated separately for each member. The key stays in this extension worker.
const config = /*TY_NK_CONFIG*/ null;
chrome.action.onClicked.addListener(async (tab) => {
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['parse.js', 'reader.js'] });
  } catch {
    await chrome.action.setBadgeText({ tabId: tab.id, text: '!' });
  }
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.tab || message?.kind !== 'muse-balance') return;
  const { remainingTokens, totalTokens, usedTokens, approximate } = message.balance;
  const values = [remainingTokens, totalTokens, usedTokens];
  if (values.some((v) => v !== undefined && (!Number.isSafeInteger(v) || v < 0))) return;
  const { weeklyUsedPercent, extraUsedPercent, weeklyResetLabel, neverExpires, freePlan } = message.balance;
  const sentAt = Date.now();
  fetch(config.origin + '/api/usage/muse/report', {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.key },
    body: JSON.stringify({
      sentAt,
      status: 'ok',
      balance: {
        remainingTokens,
        totalTokens,
        usedTokens,
        approximate: !!approximate,
        weeklyUsedPercent,
        extraUsedPercent,
        weeklyResetLabel,
        neverExpires,
        freePlan,
      },
    }),
  })
    .then((res) => reply(res.status))
    .catch(() => reply(0));
  return true;
});
