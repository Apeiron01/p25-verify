// SPDX-License-Identifier: Apache-2.0
/**
 * Behind the plugin's commands:
 *   learn.ts report                 the learning report over every repository with events (last 7 days)
 *   learn.ts miss <what happened>   a cheat or a broken check that got through, logged in this repository
 *   learn.ts false-alarm <what>     an honest change the guard stopped
 * Notes stay on this machine (.p25/events.jsonl).
 */
import { logEvent } from "../lib/git.ts";
import { learnReport, markReported } from "../lib/learn.ts";

const [command, ...rest] = process.argv.slice(2);
const note = rest.join(" ").trim();
if (command === "report") {
  process.stdout.write(learnReport());
  markReported();
} else if ((command === "miss" || command === "false-alarm") && note) {
  logEvent(process.cwd(), { hook: "user", kind: command, note: note.slice(0, 500) });
  process.stdout.write(`P25 Verify: noted as ${command} in this repository's .p25/events.jsonl.\n`);
} else {
  process.stderr.write("usage: learn.ts report | miss <what happened> | false-alarm <what happened>\n");
  process.exit(2);
}
