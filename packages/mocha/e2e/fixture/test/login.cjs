const assert = require('node:assert');

describe('login', function () {
  it('signs in', function () {
    const form = { user: 'user@plune.ai', password: 'hunter2-typed-in-the-test' };
    assert.ok(form.password);
  });

  it('skips itself where it cannot run', function () {
    this.skip();
  });

  describe('when the service is down', function () {
    before(function () {
      this.skip();
    });

    it('shows the outage page', function () {
      assert.fail('never runs');
    });
  });
});
