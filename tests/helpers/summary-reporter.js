// Playwright counts test.fail() reproductions as "passed" in its final total.
// Print the distinction explicitly so known product bugs never look like
// successful assertions. Retried tests replace their earlier attempt.
export default class SummaryReporter {
  results = new Map();
  onTestEnd(test, result) {
    this.results.set(test.id, {
      title: test.title,
      expectedIssue: test.expectedStatus === "failed" && result.status === "failed",
      passed: test.expectedStatus === "passed" && result.status === "passed",
      unexpected: result.status !== test.expectedStatus
    });
  }
  onEnd() {
    const results = [...this.results.values()];
    const count = key => results.filter(result => result[key]).length;
    console.log(`\nTests passed: ${count("passed")}. Known issues reproduced: ${count("expectedIssue")}. Unexpected results: ${count("unexpected")}.`);
    for (const result of results.filter(result => result.expectedIssue)) console.log(`  KNOWN ISSUE: ${result.title}`);
  }
}
