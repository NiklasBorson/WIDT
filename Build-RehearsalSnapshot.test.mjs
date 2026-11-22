import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const script = fileURLToPath(new URL("./Build-RehearsalSnapshot.ps1", import.meta.url));

async function fixture(t, { timed = true } = {}) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const part = type => parts.find(value => value.type === type).value;
  const tomorrow = new Date(Date.UTC(Number(part("year")), Number(part("month")) - 1, Number(part("day")) + 1));
  const date = tomorrow.toISOString().slice(0, 10).replaceAll("-", "");
  const nextDate = new Date(tomorrow.getTime() + 86400000).toISOString().slice(0, 10).replaceAll("-", "");
  const allDay = [
    "BEGIN:VEVENT", "UID:logistics", `DTSTART;VALUE=DATE:${date}`,
    `DTEND;VALUE=DATE:${nextDate}`, "SUMMARY:Costume transfer", "END:VEVENT",
  ];
  const rehearsal = [
    "BEGIN:VEVENT", "UID:rehearsal", `DTSTART;TZID=America/Los_Angeles:${date}T140000`,
    `DTEND;TZID=America/Los_Angeles:${date}T150000`, "SUMMARY:Rehearsal", "END:VEVENT",
  ];
  const secondAllDay = allDay.map(line => line === "UID:logistics" ? "UID:reminder" :
    line === "SUMMARY:Costume transfer" ? "SUMMARY:Logistics reminder" : line);
  const feed = ["BEGIN:VCALENDAR", "VERSION:2.0", ...allDay, ...secondAllDay,
    ...(timed ? rehearsal : []), "END:VCALENDAR", ""].join("\r\n");
  const server = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8" });
    response.end(feed);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const directory = await mkdtemp(join(tmpdir(), "widt-snapshot-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "rehearsals.json");
  return {
    directory, output, date,
    run: () => execute("pwsh", ["-NoProfile", "-File", script, "-CalendarUrl",
      `http://127.0.0.1:${server.address().port}/calendar.ics`, "-OutputPath", output]),
  };
}

test("snapshot warns and skips all-day entries while exporting timed rehearsals", async t => {
  const h = await fixture(t);
  const { stdout } = await h.run();
  assert.match(stdout, /Skipping all-day calendar event 'Costume transfer' on \d{4}-\d{2}-\d{2}/);
  const snapshot = JSON.parse(await readFile(h.output, "utf8"));
  assert.equal(snapshot.events.length, 1);
  const event = snapshot.events[0];
  assert.equal(event.title, "Rehearsal");
  assert.equal(event.date.replaceAll("-", ""), h.date);
  assert.equal(event.startTime, "14:00");
  assert.equal(event.endTime, "15:00");
  const files = await readdir(join(h.directory, "events"));
  assert.deepEqual(files, [`WIDT_${event.uniqueId}.ics`]);
  assert.match(await readFile(join(h.directory, "events", files[0]), "utf8"), /SUMMARY:Rehearsal/);
});

test("an all-day-only feed warns and fails without replacing an existing snapshot", async t => {
  const h = await fixture(t, { timed: false });
  await writeFile(h.output, "previous snapshot");
  await assert.rejects(h.run(), error => {
    assert.match(error.stderr, /no timed events in the snapshot range/);
    assert.match(error.stdout + error.stderr, /Skipping all-day calendar event 'Costume transfer'/);
    return true;
  });
  assert.equal(await readFile(h.output, "utf8"), "previous snapshot");
  assert.deepEqual(await readdir(h.directory), ["rehearsals.json"]);
});
