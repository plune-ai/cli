import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { codeSkipOf } from '../../dist/index.js';

/** Writes, for every listed test, its file, its groups, its title and the skip state the built adapter reads. */
export default class SkipStateReporter {
  onBegin(_config, suite) {
    const tests = suite.allTests().map((test) => {
      const [, , , ...describeChain] = test.titlePath();
      describeChain.pop();
      return { file: basename(test.location.file), describeChain, title: test.title, codeSkip: codeSkipOf(test) ?? null };
    });
    writeFileSync(process.env.SKIP_STATE_OUT, JSON.stringify(tests));
  }

  printsToStdio() {
    return false;
  }
}
