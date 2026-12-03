// A foreign project's spec, in the idioms of Mocha's own docs. Nothing in it knows Plune exists.
const assert = require('node:assert');

describe('Array', function () {
  describe('#indexOf()', function () {
    context('when not present', function () {
      it('should return -1', function () {
        assert.equal([1, 2, 3].indexOf(4), -1);
      });
    });

    context('when present', function () {
      specify('should return the index where the element first appears', function () {
        assert.equal([1, 2, 3].indexOf(3), 2);
      });
    });

    it('should find a value that is not there', function () {
      assert.equal([1, 2, 3].indexOf(5), 0, 'found at: expected -1 to equal 0');
    });

    it.skip('should return -1 unless present', function () {
      assert.equal([1, 2, 3].indexOf(5), -1);
    });

    it('should return -1 when the value is not present');
  });

  describe.skip('#lastIndexOf()', function () {
    it('should return -1 unless present', function () {
      assert.equal([1, 2, 3].lastIndexOf(4), -1);
    });
  });

  describe('#retry', function () {
    this.retries(1);
    let attempts = 0;
    it('passes the second time', function () {
      attempts += 1;
      assert.equal(attempts, 2);
    });
  });
});
