import assert from 'node:assert/strict';

describe('cart', () => {
  it('adds an item', async () => {
    await browser.url('data:text/html,<h1>cart</h1>');
    assert.equal(await $('h1').getText(), 'cart');
  });

  describe('checkout', () => {
    it('pays with a card', async () => {
      await browser.url('data:text/html,<h1>checkout</h1>');
      // Fails on purpose: the afterTest hook takes the screenshot the reporter must attach to this result.
      assert.equal(1, 2, 'paid amount: expected 1 to equal 2');
    });
  });

  it.skip('removes an item', async () => {
    assert.equal(true, false);
  });
});
