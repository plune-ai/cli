describe('Cart', () => {
  it('adds an item', async () => {
    await $('#add').click();
  });

  describe.skip('with a gift card', () => {
    it('applies the gift card', async () => {
      await $('#gift').setValue('GIFT-1');
    });
  });
});
