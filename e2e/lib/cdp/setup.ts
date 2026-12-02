import { test } from './suite.ts';

// Start the worker runtime under the hook budget, rather than using the
// first test's timeout for Next.js compilation.
test.beforeEach(({ page }) => {
  page.assertNoRouteErrors();
});
