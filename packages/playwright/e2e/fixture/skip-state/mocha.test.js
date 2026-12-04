describe('Array', function () {
  before(function () {
    if (process.env.SKIP_ARRAY) this.skip();
  });

  it('finds an index', function () {
    [1, 2, 3].indexOf(4);
  });

  describe.skip('#sort', function () {
    it('sorts numbers', function () {
      [3, 1, 2].sort();
    });
  });
});

describe('String', function () {
  it('trims', function () {
    ' a '.trim();
  });
});
