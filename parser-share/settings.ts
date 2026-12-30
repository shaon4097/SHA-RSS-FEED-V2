import type { FeedFormat } from "./parser/types";

export const settings = {
  parser: {
    formats: { rss: "rss", feed: "atom", rdf: "rss1" } as Record<string, FeedFormat>,
    itemTags: ["item", "entry"],
  },
};
