# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a public issue for a vulnerability.

Include what you found, how to reproduce it, and what an attacker could do with it. A minimal repository or diff that shows the problem helps most.

You will get a first answer within 7 days. A fix and a public advisory follow once the problem is confirmed; you will be credited unless you ask not to be.

## What counts

In scope:

- A change that makes P25 Verify report PASS although a test was deleted, skipped, weakened or edited, or the test command or check configuration was changed, in a way the README does not list as a known limit.
- Anything that lets the change under review alter which test command runs.
- Command injection through action inputs, file names or repository content.
- Markdown or HTML injection into the job summary.
- The frozen copy deleting or modifying files outside `.p25/`.

Known limits (see the README) are not vulnerabilities: special-casing the tested inputs, behaviour that no test covers, and the hooks being bypassable by a determined agent. Better detection for these is still welcome as a regular issue.

## Supported versions

Only the latest release receives fixes.
