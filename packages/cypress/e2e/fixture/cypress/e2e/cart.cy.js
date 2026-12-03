describe('cart', () => {
  it('adds an item', () => {
    expect([1].length).to.equal(1);
  });

  context('checkout', () => {
    it('pays with a card', () => {
      // Fails on purpose: Cypress takes the screenshot the reporter must attach to this result.
      expect(1, 'paid amount').to.equal(2);
    });
  });

  it.skip('removes an item', () => {
    expect(true).to.equal(false);
  });
});
