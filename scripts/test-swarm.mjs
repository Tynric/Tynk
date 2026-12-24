import assert from 'node:assert/strict';

export async function exerciseSwarm({ page, roomId }) {
  const route = '**/api/rooms/' + roomId + '/threads';
  const calls = [];
  // Drop the second response, then verify a retry after reopening does not
  // duplicate the first task and uses the same idempotency key for the second.
  const handler = async (r) => {
    const payload = r.request().postDataJSON();
    calls.push(payload);
    if (calls.length === 2) return r.fulfill({ status: 409, json: { error: '模拟创建中断' } });
    const id = 'thread-' + payload.requestId;
    return r.fulfill({
      json: {
        room: {
          id,
          name: payload.name,
          thread: {
            parentId: roomId,
            kind: 'thread',
            dependsOn: payload.dependsOn,
            requestId: payload.requestId,
          },
        },
      },
    });
  };
  await page.route(route, handler);
  try {
    await page.evaluate(() => dispatchEvent(new CustomEvent('tynk-view', { detail: 4 })));
    const open = page.getByRole('button', { name: '启动 Swarm', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Swarm 编排启动' });
    await open.click();
    await dialog.getByText(/Git ·/).waitFor();
    await dialog.getByPlaceholder(/描述你要完成/).fill('评审首页交互');
    await dialog.getByText(/本地模板拆解/).click();
    await dialog.getByText(/一键启动 Swarm/).click();
    await dialog.getByText('模拟创建中断').waitFor();
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await open.click();
    assert.equal(await dialog.getByLabel('分任务名称').first().isDisabled(), true);
    await dialog.getByRole('button', { name: /继续启动/ }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(calls.length, 4);
    for (const call of calls) {
      assert.notEqual(call.swarm.executor, call.swarm.reviewer);
      assert.ok(call.members.includes(call.swarm.executor));
      assert.ok(call.members.includes(call.swarm.reviewer));
      assert.equal(new Set(call.members).size, call.members.length);
    }
    assert.equal(calls[1].requestId, calls[2].requestId);
    assert.deepEqual(calls[2].dependsOn, ['thread-' + calls[0].requestId]);
    assert.deepEqual(calls[3].dependsOn, ['thread-' + calls[2].requestId]);
    console.log('Swarm 中断后续建、请求去重、前置依赖通过');
  } finally {
    await page.unroute(route, handler);
  }
}
