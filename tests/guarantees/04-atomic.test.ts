// Guarantee 4, Atomic: a failed save writes nothing; a late or refused answer changes nothing.

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { initSchema } from "../../src/db/database.js";
import { countArticles, saveRefresh } from "../../src/db/articleRepo.js";
import { getFeed, syncSeedFeeds } from "../../src/db/feedRepo.js";
import { must } from "../must.js";
import { fake, flush, refresherFor } from "./helpers.js";
import { saved } from "../../src/feed/feedMachine.js";

const article = (guid: string) => ({
  guid, title: guid, link: `https://x/${guid}`, date: "", ts: Date.now(), image: "", summary: "", body: "", author: "",
  tags: ["cardiology"], metaTags: [], keywords: [],
});

test("if one article cannot be written, none are, and the feed's metadata is unchanged", async () => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  must(await syncSeedFeeds(db, [{ id: "f1", name: "F", url: "http://f" }]));
  // A trigger refuses one article inside the database: the whole transaction must roll back.
  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON articles WHEN NEW.guid = 'bad' BEGIN SELECT RAISE(ABORT, 'refused'); END;");
  const result = await saveRefresh(db, "f1", { format: "rss", name: "Changed", url: "http://changed", articles: [article("good"), article("bad")] });
  assert.equal(!result.ok && result.error.code, "DB_ERROR");
  assert.equal(must(await countArticles(db, "f1")), 0);
  assert.equal(must(await getFeed(db, "f1"))?.name, "F");
});

test("an answer from an earlier download (an old ticket) is refused and changes nothing", async () => {
  const deps = fake(() => new Promise(() => undefined));
  const { refresher } = refresherFor(deps);
  void refresher.refresh("f1");
  await flush();
  const machine = refresher.machineOf("f1");
  assert.ok(machine);
  const before = machine.snapshot();
  const late = await machine.send(saved, { ticket: before.context.ticket - 1, count: 99, url: "http://old" });
  assert.equal(!late.ok && late.error.code, "GUARD_REJECTED");
  assert.equal(machine.snapshot().revision, before.revision);
  assert.equal(machine.snapshot().context.count, 0);
});
