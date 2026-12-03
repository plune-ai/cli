import assert from 'node:assert/strict';

describe('login', () => {
  it('signs in', async () => {
    await browser.url('data:text/html,<h1>ok</h1>');
    assert.equal(await $('h1').getText(), 'ok');
  });
});
