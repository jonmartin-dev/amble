// The steps of a script that clicks through Amble: each is named, a failed one is reported with a
// screenshot and the rest still run, and any console error counts as a failure.
import type { Page } from 'playwright-core';

/** Visible only: the tabs stay built in the background, and one may say the same thing. */
export const until = (page: Page, text: string | RegExp) => page.getByText(text).locator('visible=true').first().waitFor({ timeout: 5000 });

export function steps(script: string) {
  const errors: string[] = [];
  let step = 0;
  return {
    /** Counts this page's console errors, other than ones a step brings about itself. */
    watch(page: Page, expected: RegExp[] = []) {
      const note = (text: string) => !expected.some((e) => e.test(text)) && errors.push(`step ${step}: ${text}`);
      page.on('pageerror', (e) => note(e.message));
      // An ad blocker on this computer adds scripts of its own to pages, and those aren't Amble's.
      page.on('console', (m) => m.type() === 'error' && !m.location().url.includes('//local.adguard.org/') && note(m.text().trim()));
    },
    async check(page: Page, name: string, fn: (page: Page) => Promise<void>) {
      step++;
      try {
        await fn(page);
        console.log(`ok ${step} ${name}`);
      } catch (err) {
        // The error, and from Playwright's call log what it was waiting for, which says which wait gave up.
        const waiting = err instanceof Error ? /waiting for (.+)/.exec(err.message)?.[1]?.replace(/\x1b\[\d+m/g, '') : undefined;
        console.error(`FAILED ${step} ${name}: ${err instanceof Error ? err.message.split('\n')[0] : err}${waiting ? ` (waiting for ${waiting})` : ''}`);
        await page.screenshot({ path: `design/screens/_${script}-fail-${step}.png`, fullPage: true });
        process.exitCode = 1;
      }
    },
    finish() {
      if (errors.length) {
        console.error(`\n${errors.length} console errors:\n${errors.join('\n')}`);
        process.exitCode = 1;
      }
      console.log(process.exitCode ? `${script}: FAILED` : `${script}: all passed`);
    },
  };
}
