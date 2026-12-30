import test from "node:test";
import assert from "node:assert/strict";
import { settings } from "../src/config/settings.js";
import { calculateSourceQuality } from "../src/feed/rankingCriteria.js";

test("source-quality criteria recognize journal, institution, news, blog, and unknown sources", () => {
  assert.equal(calculateSourceQuality("core-journal"), settings.ranking.systemPreference.coreJournal);
  assert.equal(calculateSourceQuality(" Journal "), settings.ranking.systemPreference.coreJournal);
  assert.equal(calculateSourceQuality("institution"), settings.ranking.systemPreference.institution);
  assert.equal(calculateSourceQuality("news"), settings.ranking.systemPreference.news);
  assert.equal(calculateSourceQuality("blog"), settings.ranking.systemPreference.blog);
  assert.equal(calculateSourceQuality("unclassified source"), settings.ranking.systemPreference.other);
});
